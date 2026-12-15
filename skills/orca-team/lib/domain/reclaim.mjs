import { isDeepStrictEqual } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder } from "../core/paths.mjs";
import { verifyRenameReceipt } from "../orca-cli.mjs";
import {
  callerMatchesRecord,
  mailAddressMatchesRecord,
  sessionRefsMatch,
  verifyMemberAbsent
} from "../orca/identity.mjs";
import { assertRuntimeConsistent, beginPendingOp, finishPendingOp } from "../runtime/intents.mjs";
import { assertControlCaller, buildControllerRecord, readRoster } from "../runtime/roster-store.mjs";
import { memberRoundIds, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { resolveMemberWorkspace } from "./worktrees.mjs";
import {
  assertNotHermesChat,
  canonicalSeatRole,
  findActiveBusinessMemberForSession,
  findUnfinishedDispatchesForMember,
  hasInFlightMailForTarget,
  resolveJoinTargetLiveInstance
} from "./roster.mjs";
import {
  classifyReclaimContinuity,
  isReclaimEligibleMember,
  normalizeBareSessionId
} from "./reclaim-match.mjs";

function summarizeReclaimableMember(roster, member) {
  const seat = member.seat_id ? roster.seats?.[member.seat_id] : null;
  return {
    member_id: member.member_id,
    seat_id: member.seat_id || null,
    role: seat?.role || member.role,
    display_name: seat?.display_name || member.display_name || member.role,
    task_id: seat?.task_id || null,
    address: member.address || null,
    status: member.status || null
  };
}

function validateReclaimableTarget(roster, target, { seatId = null } = {}) {
  if (!target) {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", "Target member not found in roster.");
  }
  if (target.role === "router" || (roster.router && target.member_id === roster.router.member_id)) {
    throw new OrcaTeamError(
      "ERR_USE_ROUTER_TAKEOVER",
      'Use "router takeover --approval-ref <ref>" to reclaim or take over the on-duty router.',
      { memberId: target.member_id }
    );
  }
  if (!target.managed) {
    throw new OrcaTeamError(
      "ERR_UNMANAGED_MEMBER",
      `Member "${target.member_id}" is unmanaged and cannot be reclaimed.`,
      { memberId: target.member_id }
    );
  }
  if (seatId && target.seat_id !== seatId) {
    throw new OrcaTeamError(
      "ERR_INVALID_ARG",
      `Member "${target.member_id}" belongs to seat "${target.seat_id || "none"}", not "${seatId}".`,
      { memberId: target.member_id, seatId, actualSeatId: target.seat_id || null }
    );
  }
  const seat = target.seat_id ? roster.seats?.[target.seat_id] : null;
  if (!seat) {
    throw new OrcaTeamError(
      "ERR_SEAT_NOT_FOUND",
      `Seat "${target.seat_id || "missing"}" for member "${target.member_id}" was not found.`,
      { memberId: target.member_id, seatId: target.seat_id || null }
    );
  }
  if (target.status === "retired") {
    throw new OrcaTeamError(
      "ERR_MEMBER_ALREADY_RETIRED",
      `Member "${target.member_id}" is already retired; use "member join" or "member open" instead.`,
      { memberId: target.member_id, seatId: seat.seat_id }
    );
  }
  if (seat.current_member_id !== target.member_id) {
    throw new OrcaTeamError(
      "ERR_STALE_GENERATION",
      `Member "${target.member_id}" is no longer the current occupant of seat "${seat.seat_id}".`,
      { memberId: target.member_id, seatId: seat.seat_id, currentMemberId: seat.current_member_id || null }
    );
  }
  if (target.status === "closing") {
    throw new OrcaTeamError(
      "ERR_MEMBER_CLOSING_IN_PROGRESS",
      `Member "${target.member_id}" is currently closing and cannot be reclaimed.`,
      { memberId: target.member_id }
    );
  }
  if (target.status === "pending_handoff" || seat.handoff_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_IN_PROGRESS",
      `Seat "${seat.seat_id}" is in active handoff "${seat.handoff_id || "pending"}"; complete handoff instead of reclaiming.`,
      { memberId: target.member_id, seatId: seat.seat_id, handoffId: seat.handoff_id || null }
    );
  }
  if (target.status === "unverified" && (target.unverified_reason === "close_unconfirmed" || target.prompt_delivered === false)) {
    throw new OrcaTeamError(
      "ERR_MEMBER_NOT_RECLAIMABLE",
      `Member "${target.member_id}" has status "unverified" (${target.unverified_reason || "prompt_not_delivered"}) and cannot be reclaimed.`,
      { memberId: target.member_id, unverifiedReason: target.unverified_reason || null, promptDelivered: target.prompt_delivered ?? null }
    );
  }
  if (target.status !== "active" && target.status !== "unverified") {
    throw new OrcaTeamError(
      "ERR_MEMBER_NOT_RECLAIMABLE",
      `Member "${target.member_id}" has status "${target.status}" and cannot be reclaimed.`,
      { memberId: target.member_id, status: target.status }
    );
  }
  return seat;
}

function resolveReclaimTargetMember({
  roster,
  workspace,
  targetInfo,
  memberId = null,
  seatId = null,
  role = null,
  pack = null,
  homeDir = null
}) {
  const cleanMemberId = memberId && String(memberId).trim() ? String(memberId).trim() : null;
  const cleanSeatId = seatId && String(seatId).trim() ? String(seatId).trim() : null;
  const cleanRole = role && String(role).trim() ? String(role).trim() : null;

  if (cleanMemberId) {
    const mem = roster.members?.[cleanMemberId] || null;
    if (!mem) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${cleanMemberId}" not found in roster.`, { memberId: cleanMemberId });
    }
    const seat = validateReclaimableTarget(roster, mem, { seatId: cleanSeatId });
    return { target: mem, seat };
  }

  if (cleanSeatId) {
    const seat = roster.seats?.[cleanSeatId] || null;
    if (!seat) {
      throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${cleanSeatId}" not found in roster.`, { seatId: cleanSeatId });
    }
    if (!seat.current_member_id) {
      throw new OrcaTeamError(
        "ERR_MEMBER_NOT_FOUND",
        `Seat "${cleanSeatId}" has no active or offline member to reclaim; use "member join" or "member open" instead.`,
        { seatId: cleanSeatId }
      );
    }
    const mem = roster.members?.[seat.current_member_id] || null;
    validateReclaimableTarget(roster, mem, { seatId: cleanSeatId });
    return { target: mem, seat };
  }

  const eligible = Object.values(roster.members || {}).filter((m) => isReclaimEligibleMember(roster, m));
  const sameWorktree = (m) => {
    const mWs = resolveMemberWorkspace(roster, m, workspace);
    const tWs = targetInfo.targetWorkspace || workspace;
    if (mWs?.worktreeId && tWs?.worktreeId) return mWs.worktreeId === tWs.worktreeId;
    return true;
  };

  if (cleanRole) {
    const canonicalRole = canonicalSeatRole(cleanRole, pack, roster, {
      homeDir,
      workspaceRoot: workspace?.workspaceRoot || null
    });
    if (canonicalRole === "router") {
      throw new OrcaTeamError(
        "ERR_USE_ROUTER_TAKEOVER",
        'Use "router takeover --approval-ref <ref>" to reclaim or take over the on-duty router.'
      );
    }
    const roleMatches = eligible.filter((m) => {
      const mRole = canonicalSeatRole(m.role, pack, roster, {
        homeDir,
        workspaceRoot: workspace?.workspaceRoot || null
      });
      return mRole === canonicalRole && sameWorktree(m);
    });
    const sessionMatches = roleMatches.filter((m) =>
      classifyReclaimContinuity({
        member: m,
        targetInfo,
        memberWorkspace: resolveMemberWorkspace(roster, m, workspace)
      }).reason === "same_session_restart"
    );
    if (sessionMatches.length === 1) {
      return { target: sessionMatches[0], seat: roster.seats[sessionMatches[0].seat_id] };
    }
    const paneMatches = roleMatches.filter((m) =>
      classifyReclaimContinuity({
        member: m,
        targetInfo,
        memberWorkspace: resolveMemberWorkspace(roster, m, workspace)
      }).reason === "same_pane_restart"
    );
    if (paneMatches.length === 1) {
      return { target: paneMatches[0], seat: roster.seats[paneMatches[0].seat_id] };
    }
    if (roleMatches.length === 1) {
      return { target: roleMatches[0], seat: roster.seats[roleMatches[0].seat_id] };
    }
    if (roleMatches.length === 0) {
      throw new OrcaTeamError(
        "ERR_RECLAIM_TARGET_NOT_FOUND",
        `No reclaimable "${canonicalRole}" member found in this worktree.`,
        { role: canonicalRole, reclaimable_members: eligible.map((m) => summarizeReclaimableMember(roster, m)) }
      );
    }
    throw new OrcaTeamError(
      "ERR_RECLAIM_TARGET_AMBIGUOUS",
      `Multiple (${roleMatches.length}) reclaimable "${canonicalRole}" members matched; specify --member or --seat.`,
      { role: canonicalRole, candidates: roleMatches.map((m) => summarizeReclaimableMember(roster, m)) }
    );
  }

  if (!targetInfo.isSelfJoin) {
    throw new OrcaTeamError(
      "ERR_MISSING_ARG",
      "Reclaiming on behalf of another pane requires --member <member_id>, --seat <seat_id>, or --role <role>."
    );
  }

  const sameSession = [];
  const samePane = [];
  for (const m of eligible) {
    const c = classifyReclaimContinuity({
      member: m,
      targetInfo,
      memberWorkspace: resolveMemberWorkspace(roster, m, workspace)
    });
    if (!c.matched) continue;
    if (c.reason === "same_session_restart") sameSession.push(m);
    else if (c.reason === "same_pane_restart") samePane.push(m);
  }

  if (sameSession.length === 1) {
    return { target: sameSession[0], seat: roster.seats[sameSession[0].seat_id] };
  }
  if (sameSession.length > 1) {
    throw new OrcaTeamError(
      "ERR_RECLAIM_TARGET_AMBIGUOUS",
      `Multiple members matched the same session; specify --member or --seat.`,
      { candidates: sameSession.map((m) => summarizeReclaimableMember(roster, m)) }
    );
  }
  if (samePane.length === 1) {
    return { target: samePane[0], seat: roster.seats[samePane[0].seat_id] };
  }
  if (samePane.length > 1) {
    throw new OrcaTeamError(
      "ERR_RECLAIM_TARGET_AMBIGUOUS",
      `Multiple members matched this pane; specify --member or --seat.`,
      { candidates: samePane.map((m) => summarizeReclaimableMember(roster, m)) }
    );
  }

  throw new OrcaTeamError(
    "ERR_RECLAIM_TARGET_NOT_FOUND",
    "Could not auto-match this pane to an offline member by pane/session; pass --member <id>, --seat <id>, or --role <role> with --approval-ref.",
    { reclaimable_members: eligible.map((m) => summarizeReclaimableMember(roster, m)) }
  );
}

function prepareReviewCascadeUpdates(runtimeDir, member) {
  const updates = [];
  const reviewsDir = path.join(runtimeDir, "reviews");
  if (!fs.existsSync(reviewsDir)) return updates;
  for (const file of fs.readdirSync(reviewsDir).filter((name) => name.endsWith(".json"))) {
    const reviewPath = safeJoinUnder(runtimeDir, "reviews", file);
    const review = readJsonIfExists(reviewPath, null);
    if (!review || review.summarized) continue;
    let changed = false;
    for (const [cid, detail] of Object.entries(review.participant_details || {})) {
      if (!detail?.managed || detail.member_id !== member.member_id) continue;
      const prevAddresses = Array.isArray(detail.previous_addresses) ? [...detail.previous_addresses] : [];
      if (detail.address && detail.address !== member.address && !prevAddresses.includes(detail.address)) {
        prevAddresses.push(detail.address);
      }
      if (prevAddresses.length > 0) detail.previous_addresses = prevAddresses;
      detail.address = member.address;
      detail.surface = member.surface;
      detail.session_ref = member.session_ref;
      if (review.lead === cid) {
        review.lead_address = member.address;
        review.lead_session_ref = member.session_ref;
      }
      changed = true;
    }
    if (changed) updates.push({ reviewPath, review });
  }
  return updates;
}

function prepareTranslatorCascadeUpdate(runtimeDir, member) {
  const translatorsPath = path.join(runtimeDir, "translators.json");
  const store = readJsonIfExists(translatorsPath, null);
  if (!store || !store.bindings || typeof store.bindings !== "object") {
    return { changed: false, translatorsPath, store: null, count: 0 };
  }
  let count = 0;
  const nextBindings = {};
  for (const [key, binding] of Object.entries(store.bindings)) {
    if (!binding || !binding.active) {
      nextBindings[key] = binding;
      continue;
    }
    let nextKey = key;
    let touched = false;
    const copy = { ...binding };
    if (copy.speaker_member_id === member.member_id) {
      copy.speaker_address = member.address;
      copy.speaker_session_ref = member.session_ref;
      touched = true;
    }
    if (copy.translator_member_id === member.member_id) {
      copy.translator_address = member.address;
      copy.translator_session_ref = member.session_ref;
      nextKey = `${member.address}::${copy.round_id}`;
      touched = true;
    }
    if (touched) count++;
    nextBindings[nextKey] = copy;
  }
  if (count === 0) return { changed: false, translatorsPath, store: null, count: 0 };
  return {
    changed: true,
    translatorsPath,
    store: { ...store, bindings: nextBindings },
    count
  };
}

export async function reclaimMember({
  runtimeDir,
  orcaClient,
  workspace,
  callerWorkspace = null,
  caller,
  memberId = null,
  seatId = null,
  role = null,
  targetAddress = null,
  approvalRef = null,
  pack = null,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to reclaim a seat.");
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to reclaim a seat.");
  }
  if (!orcaClient) {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Orca host client is required to verify old instance absence before reclaiming.");
  }

  const preRoster = readRoster(runtimeDir);
  if (!preRoster) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
  }

  const cleanTargetAddr = targetAddress && String(targetAddress).trim() ? String(targetAddress).trim() : null;
  const callerIsActiveRouter = Boolean(
    preRoster.router && callerMatchesRecord(caller, preRoster.router, { allowUnpinnedSession: true })
  );
  if (callerIsActiveRouter && !cleanTargetAddr) {
    throw new OrcaTeamError(
      "ERR_MISSING_ARG",
      "The active on-duty router cannot self-reclaim a business seat; pass --address <term_...> for the live pane reclaiming the seat."
    );
  }
  if (memberId && preRoster.router?.member_id === memberId) {
    throw new OrcaTeamError(
      "ERR_USE_ROUTER_TAKEOVER",
      'Use "router takeover --approval-ref <ref>" to reclaim or take over the on-duty router.',
      { memberId }
    );
  }
  if (role && canonicalSeatRole(role, pack, preRoster, { homeDir, workspaceRoot: workspace?.workspaceRoot || null }) === "router") {
    throw new OrcaTeamError(
      "ERR_USE_ROUTER_TAKEOVER",
      'Use "router takeover --approval-ref <ref>" to reclaim or take over the on-duty router.'
    );
  }

  // 1. Verify the live target pane outside the lock.
  const targetInfo = await resolveJoinTargetLiveInstance({
    orcaClient,
    workspace,
    callerWorkspace,
    caller,
    roster: preRoster,
    targetAddress: cleanTargetAddr
  });
  assertNotHermesChat({ surface: targetInfo.surface, agent: targetInfo.agent });

  // 2. Resolve which offline member/seat is being reclaimed.
  const { target: preTarget, seat: preSeat } = resolveReclaimTargetMember({
    roster: preRoster,
    workspace,
    targetInfo,
    memberId,
    seatId,
    role,
    pack,
    homeDir
  });

  // 3. Idempotency: if this exact live instance is ALREADY bound and active on this seat, return cleanly.
  const alreadyBoundExact =
    preTarget.status === "active" &&
    preTarget.address === targetInfo.deliverable &&
    (!preTarget.incarnation_id || !targetInfo.incarnationId || preTarget.incarnation_id === targetInfo.incarnationId) &&
    (!preTarget.session_ref ||
      !targetInfo.sessionRef ||
      sessionRefsMatch(preTarget.session_ref, targetInfo.sessionRef, { allowUnpinnedSession: !preTarget.orca_session_id }));
  if (alreadyBoundExact) {
    return {
      reclaimed: false,
      already_bound: true,
      self_reclaimed: targetInfo.isSelfJoin,
      seat: preSeat,
      member: preTarget,
      note: "当前窗口已绑定在该席位上，无需重复认领。"
    };
  }

  // 4. Verify worktree and host boundaries match the original seat.
  const targetSeatWs = resolveMemberWorkspace(preRoster, preTarget, workspace);
  const newWs = targetInfo.targetWorkspace || workspace;
  if (targetSeatWs?.worktreeId && newWs?.worktreeId && targetSeatWs.worktreeId !== newWs.worktreeId) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Cannot reclaim seat "${preSeat.seat_id}" (worktree "${targetSeatWs.worktreeId}") from a pane in worktree "${newWs.worktreeId}".`,
      {
        seatId: preSeat.seat_id,
        memberId: preTarget.member_id,
        expectedWorktreeId: targetSeatWs.worktreeId,
        actualWorktreeId: newWs.worktreeId
      }
    );
  }
  const expectedHost = preTarget.host_id || targetSeatWs?.hostId || workspace?.hostId || null;
  if (expectedHost && targetInfo.hostId && targetInfo.hostId !== expectedHost) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Pane "${targetInfo.deliverable}" belongs to host "${targetInfo.hostId}", not "${expectedHost}".`,
      { seatId: preSeat.seat_id, expectedHostId: expectedHost, actualHostId: targetInfo.hostId }
    );
  }

  // 5. Authorize non-self controller before checking host absence.
  if (!targetInfo.isSelfJoin) {
    assertControlCaller(preRoster, caller, { targetSeat: preSeat, targetMember: preTarget, action: "reclaim" });
  }

  // 6. Verify old instance is truly dead/gone on host (prevents stealing live seats or bypassing /clear drift protection!).
  const snapshot = structuredClone(preTarget);
  const absence = await verifyMemberAbsent(orcaClient, snapshot, targetSeatWs, {
    ignoreTargetTerminal: targetInfo.surface === "terminal" ? targetInfo : null,
    presentErrorCode: "ERR_MEMBER_STILL_LIVE",
    presentErrorMessage: `Old instance of "${preTarget.member_id}" (${preTarget.address}) is still live on Orca host; refusing reclaim (for /clear or context full, use handoff instead).`
  });

  // 7. Check continuity vs explicit user approval requirement.
  const continuity = classifyReclaimContinuity({
    member: preTarget,
    targetInfo,
    memberWorkspace: targetSeatWs
  });
  const cleanApproval = approvalRef && String(approvalRef).trim() ? String(approvalRef).trim() : null;
  if (continuity.requiresApproval && !cleanApproval) {
    throw new OrcaTeamError(
      "ERR_MISSING_APPROVAL",
      `Reclaiming "${preTarget.member_id}" (${preTarget.role}) from a different pane requires explicit user confirmation (--approval-ref).`,
      {
        memberId: preTarget.member_id,
        seatId: preSeat.seat_id,
        oldAddress: preTarget.address,
        newAddress: targetInfo.deliverable
      }
    );
  }

  // 7. Revalidate and commit atomically under workspace lock.
  let committedSeat;
  let committedMember;
  let oldAddress;
  let unfinishedDispatches = [];
  let activeForwards = [];
  let reviewUpdates = [];
  let translatorUpdate = { changed: false, count: 0 };
  let logRes = null;
  let sessionLogPath = null;
  const reclaimReason = continuity.matched ? continuity.reason : "explicit_approval";

  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      if (!roster) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
      }
      const current = roster.members?.[preTarget.member_id] || null;
      const seat = validateReclaimableTarget(roster, current, { seatId: preSeat.seat_id });
      if (!isDeepStrictEqual(snapshot, current)) {
        throw new OrcaTeamError(
          "ERR_TARGET_INSTANCE_MISMATCH",
          `Member "${preTarget.member_id}" changed during reclaim verification; re-check status and retry.`,
          { memberId: preTarget.member_id }
        );
      }

      const ctrl = targetInfo.isSelfJoin
        ? buildControllerRecord(roster, caller)
        : assertControlCaller(roster, caller, { targetSeat: seat, targetMember: current, action: "reclaim" });

      // Prevent dual-identity with active on-duty router.
      if (
        roster.router &&
        (mailAddressMatchesRecord(targetInfo.deliverable, roster.router) ||
          (targetInfo.isSelfJoin && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })))
      ) {
        throw new OrcaTeamError(
          "ERR_ROUTER_CANNOT_JOIN_ROLE",
          `Session "${targetInfo.deliverable}" is the active on-duty router and cannot simultaneously reclaim role "${current.role}".`,
          { address: targetInfo.deliverable, role: current.role }
        );
      }

      // Prevent stealing a pane that is already another active business member.
      const targetSessionProbe = {
        surface: targetInfo.surface,
        address: targetInfo.mailSender || targetInfo.deliverable,
        deliverableAddress: targetInfo.deliverable,
        terminalHandle: targetInfo.terminalHandle,
        orcaSessionId: targetInfo.orcaSessionId,
        sessionRef: targetInfo.sessionRef
      };
      const existingOther = findActiveBusinessMemberForSession(roster, targetSessionProbe, {
        excludeMemberId: current.member_id
      });
      if (existingOther) {
        throw new OrcaTeamError(
          "ERR_ALREADY_IN_ROSTER",
          `Pane "${targetInfo.deliverable}" is already registered as "${existingOther.role}" (${existingOther.member_id}, status="${existingOther.status}"); detach or retire that role first.`,
          {
            memberId: existingOther.member_id,
            role: existingOther.role,
            seatId: existingOther.seat_id,
            status: existingOther.status
          }
        );
      }

      // Refuse reclaiming while an outbound mail delivery is still actively in-flight.
      const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
        seatId: current.seat_id || null,
        memberId: current.member_id,
        address: current.address
      });
      if (inFlightMail.length > 0) {
        throw new OrcaTeamError(
          "ERR_MEMBER_MAIL_IN_FLIGHT",
          `Member "${current.member_id}" has in-flight outbound mail delivery(s); run roster reconcile or wait for delivery to settle before reclaiming.`,
          { memberId: current.member_id, inFlightOps: inFlightMail.map((o) => o.op_id) }
        );
      }

      const now = new Date().toISOString();
      oldAddress = current.address;
      const reclaimedBy = {
        address: ctrl.address,
        member_id: ctrl.member_id || null,
        role: ctrl.role || null,
        session_ref: ctrl.session_ref || null
      };

      current.previous_endpoints = Array.isArray(current.previous_endpoints) ? current.previous_endpoints : [];
      current.previous_endpoints.push({
        surface: current.surface || "terminal",
        address: current.address || null,
        terminal_handle: current.terminal_handle || null,
        mail_sender_address: current.mail_sender_address || null,
        orca_session_id: normalizeBareSessionId(current.orca_session_id),
        pty_id: current.pty_id || null,
        incarnation_id: current.incarnation_id || null,
        pane_key: current.pane_key || null,
        tab_id: current.tab_id || null,
        leaf_id: current.leaf_id || null,
        session_ref: current.session_ref || null,
        replaced_at: now,
        reason: reclaimReason,
        approval_ref: cleanApproval,
        reclaimed_by: reclaimedBy
      });

      current.surface = targetInfo.surface;
      current.address = targetInfo.deliverable;
      current.terminal_handle = targetInfo.terminalHandle;
      current.mail_sender_address = targetInfo.mailSender;
      current.orca_session_id = normalizeBareSessionId(targetInfo.orcaSessionId);
      current.pty_id = targetInfo.ptyId;
      current.incarnation_id = targetInfo.incarnationId;
      current.pane_key = targetInfo.paneKey;
      current.tab_id = targetInfo.tabId;
      current.leaf_id = targetInfo.leafId;
      current.host_id = targetInfo.hostId || current.host_id || null;
      current.session_ref = targetInfo.sessionRef;
      if (targetInfo.agent) current.agent = targetInfo.agent;
      if (targetInfo.model) current.model = targetInfo.model;
      if (targetInfo.effort) current.effort = targetInfo.effort;
      current.status = "active";
      delete current.unverified_reason;
      current.reclaimed_at = now;
      current.reclaim_count = (current.reclaim_count || 0) + 1;
      current.last_reclaim_reason = reclaimReason;
      current.last_reclaim_absence_evidence = absence;
      if (cleanApproval) current.last_reclaim_approval_ref = cleanApproval;

      if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, targetInfo.deliverable)) {
        delete roster.unmanaged_labels[targetInfo.deliverable];
      }

      reviewUpdates = prepareReviewCascadeUpdates(runtimeDir, current);
      translatorUpdate = prepareTranslatorCascadeUpdate(runtimeDir, current);

      const opId = `op_reclaim_${crypto.randomUUID()}`;
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "member_reclaim",
        member_id: current.member_id,
        seat_id: seat.seat_id,
        old_address: oldAddress,
        new_address: current.address
      });

      logRes = saveRosterWithSessionLogs(
        { runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, current) },
        () => {
          for (const { reviewPath, review } of reviewUpdates) {
            atomicWriteJson(reviewPath, review);
          }
          if (translatorUpdate.changed && translatorUpdate.store) {
            atomicWriteJson(translatorUpdate.translatorsPath, translatorUpdate.store);
          }
          finishPendingOp(runtimeDir, opId);
        }
      );

      unfinishedDispatches = findUnfinishedDispatchesForMember(runtimeDir, current);
      activeForwards = (current.forwarded_tasks || []).filter((t) => t.status === "delivered" || t.status === "held");
      committedSeat = structuredClone(seat);
      committedMember = structuredClone(current);
      sessionLogPath = roster.rounds?.[current.round_id]?.session_log_path || null;
    } finally {
      lock.release();
    }
  }

  // 8. Best-effort tab title sync outside lock for non-joined terminal seats.
  let displaySynced = Boolean(committedMember.display_synced);
  if (
    committedMember.origin !== "joined" &&
    committedMember.surface === "terminal" &&
    committedMember.terminal_handle &&
    committedSeat?.display_name &&
    typeof orcaClient?.renameMember === "function"
  ) {
    try {
      const renameRes = await orcaClient.renameMember({
        surface: "terminal",
        handle: committedMember.terminal_handle,
        title: committedSeat.display_name
      });
      displaySynced = verifyRenameReceipt({
        surface: "terminal",
        handle: committedMember.terminal_handle,
        title: committedSeat.display_name,
        receipt: renameRes
      });
    } catch {
      displaySynced = false;
    }
  }

  return withSessionLogWarning(
    {
      reclaimed: true,
      self_reclaimed: targetInfo.isSelfJoin,
      reclaim_reason: reclaimReason,
      previous_address: oldAddress,
      seat: committedSeat,
      member: committedMember,
      display_synced: displaySynced,
      unfinished_dispatches: unfinishedDispatches,
      active_forwarded_task_ids: activeForwards.map((t) => t.forward_id),
      updated_review_rounds: reviewUpdates.map((r) => r.review.round_id),
      updated_translator_bindings: translatorUpdate.count,
      session_log_path: sessionLogPath,
      note:
        unfinishedDispatches.length > 0 || activeForwards.length > 0
          ? "已认领原席位身份并恢复为 active。注意：重启前未读的终端邮箱消息可能已失效，请核查 unfinished_dispatches / active_forwarded_task_ids 是否需要重发。"
          : "已认领原席位身份并恢复为 active。"
    },
    logRes
  );
}
