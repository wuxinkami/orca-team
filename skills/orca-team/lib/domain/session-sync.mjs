import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder } from "../core/paths.mjs";
import { computeSessionRef, inspectTerminalInstance, rowBelongsToWorkspace, sessionRefsMatch } from "../orca/identity.mjs";
import { assertRuntimeConsistent, beginPendingOp, finishPendingOp } from "../runtime/intents.mjs";
import { assertControlCaller, readRoster } from "../runtime/roster-store.mjs";
import { memberRoundIds, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { resolveMemberWorkspace } from "./worktrees.mjs";
import { readWriteClaims } from "../runtime/claim-store.mjs";

/**
 * Secretary-only in-lock helper: corroborates a live host terminal instance against a managed
 * member's locked PTY/pane identity, pins the member's FIRST observed `orcaSessionId` (when null),
 * and hard-rejects if an already-pinned `orcaSessionId` was replaced on the same PTY (e.g. `/clear`).
 * Mutates `roster` (and optional `claimsDoc`) in memory — caller commits atomically under the same lock.
 */
export function verifyAndPinMemberLiveInstance({ member, liveInst, workspace = null, claimsDoc = null } = {}) {
  if (!member || !liveInst) return { pinned: false };
  if (workspace && !rowBelongsToWorkspace(liveInst, workspace)) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Terminal "${liveInst.handle}" does not belong to current workspace.`
    );
  }
  if (workspace?.hostId && liveInst.hostId && liveInst.hostId !== workspace.hostId) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Terminal "${liveInst.handle}" belongs to host "${liveInst.hostId}", not "${workspace.hostId}".`
    );
  }
  const expectedHandle = member.terminal_handle || member.address;
  if (expectedHandle && liveInst.handle && liveInst.handle !== expectedHandle) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Live terminal handle "${liveInst.handle}" does not match member "${member.member_id}" handle "${expectedHandle}".`
    );
  }
  if (member.pty_id && member.incarnation_id) {
    if (liveInst.ptyId !== member.pty_id || liveInst.incarnationId !== member.incarnation_id) {
      throw new OrcaTeamError(
        "ERR_TARGET_INSTANCE_MISMATCH",
        `Live terminal PTY "${liveInst.ptyId}:${liveInst.incarnationId}" does not match member "${member.member_id}" PTY "${member.pty_id}:${member.incarnation_id}".`
      );
    }
  } else if (member.pane_key && liveInst.paneKey && liveInst.paneKey !== member.pane_key) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Live terminal pane "${liveInst.paneKey}" does not match member "${member.member_id}" pane "${member.pane_key}".`
    );
  }

  const liveSess = liveInst.orcaSessionId
    ? String(liveInst.orcaSessionId).replace(/^orca_session_id:/, "").trim()
    : null;

  const pinned = !member.orca_session_id && Boolean(liveSess);
  if (member.orca_session_id) {
    // Once pinned for this generation, a different or disappeared session on the same PTY is a `/clear` swap -> FREEZE!
    if (liveSess !== member.orca_session_id) {
      throw new OrcaTeamError(
        "ERR_SESSION_IDENTITY_DRIFT",
        `Member "${member.member_id}" pinned session "${member.orca_session_id}" was replaced by "${liveSess}" in the same PTY; keeping generation frozen.`,
        { memberId: member.member_id, pinnedSessionId: member.orca_session_id, liveSessionId: liveSess }
      );
    }
    if (member.session_ref && liveInst.sessionRef && !sessionRefsMatch(member.session_ref, liveInst.sessionRef)) {
      throw new OrcaTeamError(
        "ERR_SESSION_IDENTITY_DRIFT",
        `Member "${member.member_id}" live session_ref "${liveInst.sessionRef}" does not match pinned "${member.session_ref}".`
      );
    }
  }

  if (!liveSess) {
    return { pinned: false };
  }

  if (pinned) {
    member.orca_session_id = liveSess;
    member.mail_sender_address = `orca_session_id:${liveSess}`;
    member.session_ref = computeSessionRef({
      surface: member.surface || "terminal",
      handle: expectedHandle,
      ptyId: member.pty_id || liveInst.ptyId || null,
      incarnationId: member.incarnation_id || liveInst.incarnationId || null,
      paneKey: member.pane_key || liveInst.paneKey || null,
      tabId: member.tab_id || liveInst.tabId || null,
      leafId: member.leaf_id || liveInst.leafId || null,
      orcaSessionId: liveSess
    });
  }

  let claimsUpdated = false;
  if (claimsDoc && claimsDoc.claims) {
    for (const c of Object.values(claimsDoc.claims)) {
      if (!c.recipient_orca_session_id && c.recipient_member_id === member.member_id &&
          (c.recipient_gen == null || c.recipient_gen === member.gen) && (c.status === "active" || c.status === "handoff_locked")) {
        c.recipient_orca_session_id = liveSess;
        c.recipient_mail_sender = `orca_session_id:${liveSess}`;
        c.recipient_session_ref = member.session_ref;
        claimsUpdated = true;
      }
    }
  }
  return { pinned, orcaSessionId: liveSess, claimsUpdated };
}

/**
 * Secretary-only command helper: explicitly pins a newly-reported host `orcaSessionId`
 * for a managed member (e.g. `active` or `pending_verification` or `pending_handoff`).
 */
export async function syncMemberSessionFromHost({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  memberId,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const preRoster = readRoster(runtimeDir);
  if (!preRoster) throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
  assertControlCaller(preRoster, caller, { action: "roster_manage" });
  const preMem = preRoster.members?.[memberId];
  if (!preMem || preMem.surface !== "terminal") {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Managed terminal member "${memberId}" not found.`);
  }
  const memWs = resolveMemberWorkspace(preRoster, preMem, workspace);
  const liveInst = await inspectTerminalInstance(orcaClient, preMem.terminal_handle || preMem.address, memWs);
  if (!liveInst) {
    throw new OrcaTeamError("ERR_TARGET_INSTANCE_UNVERIFIED", `Terminal "${preMem.address}" not found live on host.`);
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    assertControlCaller(roster, caller, { action: "roster_manage" });
    const mem = roster.members?.[memberId];
    if (!mem) throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${memberId}" not found.`);
    const claimsDoc = readWriteClaims(runtimeDir);
    const res = verifyAndPinMemberLiveInstance({ member: mem, liveInst, workspace: memWs, claimsDoc });
    // The current tenure has its own identity record. A secretary bound
    // before its first session report must be able to sync that record too.
    const tenurePinned = Boolean(roster.secretary && roster.secretary.member_id === memberId) &&
      verifyAndPinMemberLiveInstance({ member: roster.secretary, liveInst, workspace }).pinned;
    const reviewUpdates = [];
    const reviewsDir = path.join(runtimeDir, "reviews");
    if (mem.session_ref?.includes("|sess:") && fs.existsSync(reviewsDir)) {
      for (const file of fs.readdirSync(reviewsDir).filter(name => name.endsWith(".json"))) {
        const reviewPath = safeJoinUnder(runtimeDir, "reviews", file);
        const review = readJsonIfExists(reviewPath, null);
        if (!review || review.summarized) continue;
        let updated = false;
        for (const [cid, detail] of Object.entries(review.participant_details || {})) {
          if (detail.managed && detail.member_id === memberId && detail.session_ref &&
              !detail.session_ref.includes("|sess:") && detail.session_ref === mem.session_ref.split("|sess:")[0]) {
            detail.session_ref = mem.session_ref;
            if (review.lead === cid) review.lead_session_ref = mem.session_ref;
            updated = true;
          }
        }
        if (updated) reviewUpdates.push({ reviewPath, review });
      }
    }
    let logRes;
    if (res.pinned || tenurePinned || res.claimsUpdated || reviewUpdates.length) {
      const opId = `op_pin_sess_${crypto.randomUUID()}`;
      beginPendingOp(runtimeDir, { op_id: opId, kind: "pin_member_session", member_id: memberId });
      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, mem) }, () => {
        if (res.claimsUpdated) atomicWriteJson(path.join(runtimeDir, "write-claims.json"), claimsDoc);
        for (const { reviewPath, review } of reviewUpdates) atomicWriteJson(reviewPath, review);
        finishPendingOp(runtimeDir, opId);
      });
    }
    return withSessionLogWarning({ member: mem, pinned: res.pinned || tenurePinned }, logRes);
  } finally {
    lock.release();
  }
}
