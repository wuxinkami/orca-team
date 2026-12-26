import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { OrcaTeamError } from "../errors.mjs";
import { verifyLaunchReceipt, verifyPositiveStopEvidence, verifyRenameReceipt } from "../orca-cli.mjs";
import { validateLaunchPreferences } from "../orca/capabilities.mjs";
import { callerMatchesRecord, computeSessionRef, deriveCanonicalPaneKey, inspectTerminalInstance, isTerminalLive, mailAddressMatchesRecord, rowBelongsToWorkspace, sessionRefsMatch, verifyMemberAbsences } from "../workspace.mjs";
import { indexRows } from "../core/row-index.mjs";
import { fetchHostLists, limitHostReads, uniqueWorkspaces } from "../orca/host-lists.mjs";
import {
  completeTerminalShow, indexTerminalAgents, indexWorkspaces, mergeTerminalProof, showTerminal, terminalInstance
} from "../orca/identity.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification } from "../protocol/skills.mjs";
import { assertKickoffApprovedForLaunch, getPackKickoffConfirmation, reloadDiskEffectiveIfApplicable } from "./kickoff.mjs";
import {
  acquireLaunchLock,
  acquireWorkspaceLock,
  assertRuntimeConsistent,
  atomicWriteJson,
  beginPendingOp,
  finishPendingOp,
  readJsonIfExists,
  readConsistentRuntime,
  readPendingOps,
  safeJoinUnder,
  validateSafeId
} from "../lock.mjs";
import { readPacketDelivery, reconcileEarlyReceipts } from "../protocol/delivery.mjs";
import { verifyAndPinMemberLiveInstance } from "./session-sync.mjs";
import { buildColdStartRoster, ensureActiveRoundInRoster, memberRoundIds, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { getActiveManagedWorktrees, managedWorktreeToWorkspaceObject, mintNextTaskId, resolveHomeCurrentBranch, resolveMemberWorkspace, upsertTaskPolicyInRoster } from "./worktrees.mjs";

import { assertControlCaller, assertOnDutyRouter, buildControllerRecord, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
export { assertControlCaller, assertOnDutyRouter, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
export { inspectTerminalInstance, rowBelongsToWorkspace } from "../orca/identity.mjs";
export { syncMemberSessionFromHost, verifyAndPinMemberLiveInstance } from "./session-sync.mjs";

import { buildMinimalLaunchPrompt, getRoleWorktreePlacement, listOtherPackExclusiveRoles, loadPackForPreview, normalizePackRole } from "../packs/registry.mjs";
import { isRoleName, isValidBranchName } from "../packs/manifest.mjs";
export { buildMinimalLaunchPrompt } from "../packs/registry.mjs";
import { assertSinglePmReservation, resolveLaunchSeatTier, resolvePolicyPack, selectedPackId } from "./policy.mjs";
import { findReclaimCandidates, memberKnownAddresses } from "./reclaim-match.mjs";
import {
  autoSyncAndRebindTeamFromHost,
  captureRosterFingerprints,
  endpointFingerprint,
  findBindableMemberBySession,
  lookupEarlySessionObservation,
  normalizeAgentId
} from "./session-binding.mjs";

function resolveInitialProviderSession({
  roster = null,
  homeDir = null,
  terminalHandle = null,
  paneKey = null,
  agent = null,
  worktreeId = null,
  workspaceRoot = null,
  orcaSessionId = null,
  explicitId = null,
  explicitPath = null,
  explicitAgent = null
} = {}) {
  const effHomeDir = homeDir || os.homedir();
  let provId = explicitId || null;
  let provPath = explicitPath || null;
  let provAgent = normalizeAgentId(explicitAgent || agent);
  let fromObservation = false;

  if (!provId && terminalHandle && terminalHandle.startsWith("term_")) {
    const obs = lookupEarlySessionObservation({
      homeDir: effHomeDir,
      terminalHandle,
      paneKey,
      agent: provAgent,
      worktreeId,
      workspaceRoot,
      orcaSessionId
    });
    if (obs) {
      provId = obs.providerSessionId || null;
      if (!provPath && obs.providerSessionPath) provPath = obs.providerSessionPath;
      if (!provAgent && obs.agent) provAgent = obs.agent;
      fromObservation = Boolean(provId || provPath);
    }
  }

  if (provId && roster) {
    const dup = findBindableMemberBySession(roster, {
      agent: provAgent,
      providerSessionId: provId
    });
    if (dup.status !== "none") {
      return { fields: {}, fromObservation: false };
    }
  }

  const fields = {
    ...(provId ? { provider_session_id: provId } : {}),
    ...(provPath ? { provider_session_path: provPath } : {}),
    ...(provId && provAgent ? { provider_session_agent: provAgent } : {})
  };
  return { fields, fromObservation };
}

const ROLE_LABELS = {
  router: "router",
  pm: "pm",
  frontend: "前端",
  backend: "后端",
  reviewer: "评审",
  merge: "merge",
  searcher: "搜索",
  designer: "设计",
  translator: "翻译"
};

export function assertNotHermesChat(session) {
  if (session && session.surface === "chat" && String(session.agent || "").toLowerCase() === "hermes") {
    throw new OrcaTeamError(
      "ERR_HERMES_CHAT_UNSUPPORTED",
      "Hermes Chat cannot execute Orca commands as itself in Orca v1.4.290 and cannot hold the on-duty router role."
    );
  }
}

/**
 * Checks whether any live in-flight normal mail delivery targets this seat/member/address.
 * Prevents `handoff prepare` or `member close` from interleaving with an active outbound dispatch.
 */
export function hasInFlightMailForTarget(runtimeDir, { seatId = null, memberId = null, address = null, excludeHandoffId = null } = {}) {
  return findInFlightMail(readPendingOps(runtimeDir), { seatId, memberId, address, excludeHandoffId });
}

function findInFlightMail(pending, { seatId, memberId, address, excludeHandoffId }) {
  const matches = [];
  for (const op of Object.values(pending.ops || {})) {
    if (op.kind !== "mail_delivery") continue;
    if (excludeHandoffId && op.handoff_control_id === excludeHandoffId) continue;
    const hitSeat = seatId && op.target_seat_id === seatId;
    const hitMember = memberId && op.target_member_id === memberId;
    const hitAddr = address && op.target_address === address;
    if (hitSeat || hitMember || hitAddr) {
      matches.push(op);
    }
  }
  return matches;
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

export function findActiveBusinessMemberForSession(roster, session, { excludeMemberId = null } = {}) {
  if (!roster || !session) return null;
  const addr = session.deliverableAddress || (session.surface === "terminal" ? (session.terminalHandle || session.address) : session.address) || null;
  const bareSess = session.orcaSessionId ? String(session.orcaSessionId).replace(/^orca_session_id:/, "").trim() : null;
  for (const mem of Object.values(roster.members || {})) {
    if (!mem || mem.role === "router" || mem.status === "retired") continue;
    if (excludeMemberId && mem.member_id === excludeMemberId) continue;
    if (callerMatchesRecord(session, mem, { allowUnpinnedSession: true })) return mem;
    if (addr && (mem.address === addr || (mem.terminal_handle && mem.terminal_handle === addr))) return mem;
    if (bareSess && mem.orca_session_id && mem.orca_session_id === bareSess && (!session.surface || mem.surface === session.surface)) {
      return mem;
    }
  }
  return null;
}

export function routerBind({ runtimeDir, workspace, caller, orchestration = null, packId = null,
  packSource = packId ? "round" : "config", title = null, homeDir = null, sessionDir = null, lockOptions = {} } = {}) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to bind router.");
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to bind router.");
  }
  assertNotHermesChat(caller);

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster: existing } = readConsistentRuntime(runtimeDir);
    if (existing && existing.router) {
      throw new OrcaTeamError(
        "ERR_ROUTER_ALREADY_BOUND",
        `Workspace "${workspace.key}" already has an active router tenure "${existing.router.tenure_id}". Use router transfer or takeover instead.`,
        { tenureId: existing.router.tenure_id, address: existing.router.address }
      );
    }
    const existingBusiness = findActiveBusinessMemberForSession(existing, caller);
    if (existingBusiness) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `Session "${caller.address}" is currently active as role "${existingBusiness.role}" (${existingBusiness.member_id}); run "member leave" first before binding as on-duty router.`,
        { memberId: existingBusiness.member_id, role: existingBusiness.role, seatId: existingBusiness.seat_id }
      );
    }

    const tenureId = makeId("ten");
    const memberId = makeId("mem_router");
    const now = new Date().toISOString();

    const routerSurface = caller.surface || "terminal";
    const routerDeliverable = caller.deliverableAddress || (routerSurface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
    const routerMailSender = caller.mailSenderAddress || caller.address;
    const routerProv = resolveInitialProviderSession({
      roster: existing,
      homeDir,
      terminalHandle: routerSurface === "terminal" ? routerDeliverable : null,
      paneKey: caller.paneKey || null,
      agent: caller.agent || null,
      worktreeId: workspace?.worktreeId || null,
      workspaceRoot: workspace?.workspaceRoot || null,
      orcaSessionId: caller.orcaSessionId || null,
      explicitId: caller.providerSessionId || null,
      explicitPath: caller.providerSessionPath || null,
      explicitAgent: caller.providerSessionAgent || null
    });

    const routerRecord = {
      tenure_id: tenureId,
      member_id: memberId,
      address: routerDeliverable,
      terminal_handle: routerSurface === "terminal" ? routerDeliverable : null,
      mail_sender_address: routerMailSender,
      orca_session_id: caller.orcaSessionId || null,
      ...routerProv.fields,
      surface: routerSurface,
      agent: caller.agent || null,
      session_ref: caller.sessionRef || null,
      updated_at: now
    };
    const routerMember = {
      member_id: memberId,
      seat_id: null,
      managed: false,
      gen: null,
      role: "router",
      candidate_id: null,
      agent: caller.agent || null,
      model: null,
      surface: routerSurface,
      address: routerDeliverable,
      terminal_handle: routerSurface === "terminal" ? routerDeliverable : null,
      mail_sender_address: routerMailSender,
      orca_session_id: caller.orcaSessionId || null,
      ...routerProv.fields,
      pty_id: caller.ptyId || null,
      incarnation_id: caller.incarnationId || null,
      pane_key: caller.paneKey || null,
      tab_id: caller.tabId || null,
      leaf_id: caller.leafId || null,
      session_ref: caller.sessionRef || null,
      status: "active",
      display_synced: true,
      retired_at: null
    };

    const isLateBind = Boolean(existing && !existing.router);
    let roster;
    if (isLateBind) {
      // Late router binding on a cold-started workspace (ADR 0006): preserve ALL existing
      // seats, members, rounds, and the active round's confirmed Session Schedule!
      roster = existing;
      roster.router = routerRecord;
      roster.members = roster.members || {};
      roster.members[memberId] = routerMember;
      roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
      roster.tenure_history.push({
        tenure_id: tenureId,
        member_id: memberId,
        address: routerDeliverable,
        started_at: now,
        kind: "late_bind"
      });
      ensureActiveRoundInRoster(roster, { packId, packSource, title, now });
    } else {
      roster = {
        schema_version: 1,
        workspace_key: workspace.key,
        workspace_root: workspace.workspaceRoot || null,
        worktree_id: workspace.worktreeId || null,
        orca_address: {
          environment: workspace.address.environment || null,
          worktree: workspace.address.worktree
        },
        active_orchestration: orchestration
          ? { id: orchestration.id, source: orchestration.source, sha256: orchestration.sha256 }
          : { id: "default", source: "unset", sha256: null },
        router: routerRecord,
        seats: {},
        members: {
          [memberId]: routerMember
        },
        unmanaged_labels: {},
        tenure_history: [
          { tenure_id: tenureId, member_id: memberId, address: routerDeliverable, started_at: now, kind: "bind" }
        ]
      };
      if (packId && packId !== roster.active_orchestration.id) {
        roster.active_orchestration = { id: packId, source: orchestration?.source || "global", sha256: orchestration?.sha256 || null };
      }
      ensureActiveRoundInRoster(roster, { packId, packSource, title, now });
    }
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir });
    const activeRound = roster.active_round_id ? roster.rounds?.[roster.active_round_id] || null : null;
    return withSessionLogWarning({ ...roster, late_bound: isLateBind, round: activeRound }, logRes);
  } finally {
    lock.release();
  }
}

export function routerTransfer({
  runtimeDir,
  caller,
  toSession,
  handoffId,
  approvalRef,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!handoffId || !String(handoffId).trim()) {
    throw new OrcaTeamError("ERR_MISSING_HANDOFF_ID", "router transfer requires a handoff_id.");
  }
  if (!approvalRef || !String(approvalRef).trim()) {
    throw new OrcaTeamError("ERR_MISSING_APPROVAL", "router transfer requires explicit user designation (--approval-ref).");
  }
  if (!toSession || !toSession.address) {
    throw new OrcaTeamError("ERR_INVALID_TARGET", "router transfer requires a verified same-workspace target session.");
  }
  assertNotHermesChat(toSession);

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    const oldRouter = assertOnDutyRouter(roster, caller);
    const targetBusiness = findActiveBusinessMemberForSession(roster, toSession);
    if (targetBusiness) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `Target session "${toSession.address}" is currently active as role "${targetBusiness.role}" (${targetBusiness.member_id}); retire or leave that role before transferring router tenure.`,
        { memberId: targetBusiness.member_id, role: targetBusiness.role, seatId: targetBusiness.seat_id }
      );
    }
    const round = ensureActiveRoundInRoster(roster);
    const now = new Date().toISOString();

    if (roster.members[oldRouter.member_id]) {
      roster.members[oldRouter.member_id].status = "retired";
      roster.members[oldRouter.member_id].retired_at = now;
    }

    const newTenureId = makeId("ten");
    const newMemberId = makeId("mem_router");
    const nextSurface = toSession.surface || "terminal";
    const nextDeliverable = toSession.deliverableAddress || toSession.terminalHandle || toSession.address;
    const nextMailSender = toSession.mailSenderAddress || toSession.address;
    roster.router = {
      tenure_id: newTenureId,
      member_id: newMemberId,
      address: nextDeliverable,
      terminal_handle: nextSurface === "terminal" ? nextDeliverable : null,
      mail_sender_address: nextMailSender,
      orca_session_id: toSession.orcaSessionId || null,
      surface: nextSurface,
      agent: toSession.agent || null,
      session_ref: toSession.sessionRef || null,
      updated_at: now
    };
    roster.members[newMemberId] = {
      member_id: newMemberId,
      seat_id: null,
      managed: false,
      gen: null,
      role: "router",
      candidate_id: null,
      agent: toSession.agent || null,
      model: null,
      surface: nextSurface,
      address: nextDeliverable,
      terminal_handle: nextSurface === "terminal" ? nextDeliverable : null,
      mail_sender_address: nextMailSender,
      orca_session_id: toSession.orcaSessionId || null,
      pty_id: toSession.ptyId || null,
      incarnation_id: toSession.incarnationId || null,
      pane_key: toSession.paneKey || null,
      tab_id: toSession.tabId || null,
      leaf_id: toSession.leafId || null,
      session_ref: toSession.sessionRef || null,
      status: "active",
      display_synced: true,
      retired_at: null
    };
    roster.tenure_history = roster.tenure_history || [];
    roster.tenure_history.push({
      tenure_id: newTenureId,
      previous_tenure_id: oldRouter.tenure_id,
      member_id: newMemberId,
      address: toSession.address,
      handoff_id: handoffId,
      approval_ref: approvalRef,
      started_at: now,
      kind: "transfer"
    });

    round.router_member_ids.push(newMemberId);
    roster.members[newMemberId].round_id = round.round_id;
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir,
      roundIds: memberRoundIds(roster, roster.members[oldRouter.member_id]) });
    return withSessionLogWarning(roster, logRes);
  } finally {
    lock.release();
  }
}

export async function routerTakeover({
  runtimeDir,
  orcaClient = null,
  workspace,
  caller,
  approvalRef,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!approvalRef || !String(approvalRef).trim()) {
    throw new OrcaTeamError(
      "ERR_MISSING_APPROVAL",
      "Unreachable-router takeover requires explicit user designation (--approval-ref); PM never auto-promotes."
    );
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "router takeover must be run by the user-designated live session.");
  }
  assertNotHermesChat(caller);

  const preRoster = readRoster(runtimeDir);
  if (!preRoster || !preRoster.router) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Cannot take over an unbound workspace; use router bind.");
  }
  const expectedOldTenureId = preRoster.router.tenure_id;

  // Verify old router is actually confirmed absent/disconnected (NEVER treat transient RPC failure as offline!)
  if (orcaClient) {
    const oldRouter = preRoster.router;
    if (oldRouter.surface === "terminal" && oldRouter.address?.startsWith("term_")) {
      const liveOld = await inspectTerminalInstance(orcaClient, oldRouter.address, workspace, { strictRpc: true });
      const stillSameLive =
        liveOld &&
        isTerminalLive(liveOld) &&
        (!oldRouter.session_ref ||
          !liveOld.sessionRef ||
          sessionRefsMatch(oldRouter.session_ref, liveOld.sessionRef, { allowUnpinnedSession: !oldRouter.orca_session_id }));
      if (stillSameLive) {
        throw new OrcaTeamError(
          "ERR_OLD_ROUTER_STILL_LIVE",
          `Current router "${oldRouter.address}" is still live and connected; use orderly router transfer instead of takeover.`,
          { oldAddress: oldRouter.address, oldTenureId: oldRouter.tenure_id }
        );
      }
    } else if (oldRouter.surface === "chat" && oldRouter.address) {
      const bareId = oldRouter.address.replace(/^orca_session_id:/, "");
      const { agents } = await fetchHostLists({ orcaClient, workspaces: [workspace], terminals: false, fresh: true });
      const stillLiveChat = agents.some(
        (a) => (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === bareId && a.sleeping !== true
      );
      if (stillLiveChat) {
        throw new OrcaTeamError(
          "ERR_OLD_ROUTER_STILL_LIVE",
          `Current Chat router "${oldRouter.address}" is still active; use orderly router transfer instead of takeover.`
        );
      }
    }
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    if (!roster || !roster.router) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Cannot take over an unbound workspace; use router bind.");
    }
    if (roster.router.tenure_id !== expectedOldTenureId) {
      throw new OrcaTeamError(
        "ERR_TENURE_CHANGED",
        `Router tenure changed concurrently ("${expectedOldTenureId}" -> "${roster.router.tenure_id}"); re-verify before taking over.`
      );
    }
    if (workspace?.key && roster.workspace_key !== workspace.key) {
      throw new OrcaTeamError("ERR_CALLER_WRONG_WORKSPACE", "Takeover session does not belong to this workspace.");
    }
    const callerBusiness = findActiveBusinessMemberForSession(roster, caller);
    if (callerBusiness) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `Session "${caller.address}" is currently active as role "${callerBusiness.role}" (${callerBusiness.member_id}); leave that role before taking over router tenure.`,
        { memberId: callerBusiness.member_id, role: callerBusiness.role, seatId: callerBusiness.seat_id }
      );
    }

    const oldRouter = roster.router;
    const round = ensureActiveRoundInRoster(roster);
    const now = new Date().toISOString();
    if (roster.members[oldRouter.member_id]) {
      roster.members[oldRouter.member_id].status = "retired";
      roster.members[oldRouter.member_id].retired_at = now;
    }

    const newTenureId = makeId("ten");
    const newMemberId = makeId("mem_router");
    const takeSurface = caller.surface || "terminal";
    const takeDeliverable = caller.deliverableAddress || (takeSurface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
    const takeMailSender = caller.mailSenderAddress || caller.address;
    const takeProv = resolveInitialProviderSession({
      roster,
      homeDir,
      terminalHandle: takeSurface === "terminal" ? takeDeliverable : null,
      paneKey: caller.paneKey || null,
      agent: caller.agent || null,
      worktreeId: workspace?.worktreeId || roster.worktree_id || null,
      workspaceRoot: workspace?.workspaceRoot || roster.workspace_root || null,
      orcaSessionId: caller.orcaSessionId || null,
      explicitId: caller.providerSessionId || null,
      explicitPath: caller.providerSessionPath || null,
      explicitAgent: caller.providerSessionAgent || null
    });
    roster.router = {
      tenure_id: newTenureId,
      member_id: newMemberId,
      address: takeDeliverable,
      terminal_handle: takeSurface === "terminal" ? takeDeliverable : null,
      mail_sender_address: takeMailSender,
      orca_session_id: caller.orcaSessionId || null,
      ...takeProv.fields,
      surface: takeSurface,
      agent: caller.agent || null,
      session_ref: caller.sessionRef || null,
      updated_at: now
    };
    roster.members[newMemberId] = {
      member_id: newMemberId,
      seat_id: null,
      managed: false,
      gen: null,
      role: "router",
      candidate_id: null,
      agent: caller.agent || null,
      model: null,
      surface: takeSurface,
      address: takeDeliverable,
      terminal_handle: takeSurface === "terminal" ? takeDeliverable : null,
      mail_sender_address: takeMailSender,
      orca_session_id: caller.orcaSessionId || null,
      ...takeProv.fields,
      pty_id: caller.ptyId || null,
      incarnation_id: caller.incarnationId || null,
      pane_key: caller.paneKey || null,
      tab_id: caller.tabId || null,
      leaf_id: caller.leafId || null,
      session_ref: caller.sessionRef || null,
      status: "active",
      display_synced: true,
      retired_at: null
    };
    roster.tenure_history = roster.tenure_history || [];
    roster.tenure_history.push({
      tenure_id: newTenureId,
      previous_tenure_id: oldRouter.tenure_id,
      member_id: newMemberId,
      address: caller.address,
      approval_ref: approvalRef,
      started_at: now,
      kind: "takeover"
    });

    round.router_member_ids.push(newMemberId);
    roster.members[newMemberId].round_id = round.round_id;
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir,
      roundIds: memberRoundIds(roster, roster.members[oldRouter.member_id]) });
    return withSessionLogWarning(roster, logRes);
  } finally {
    lock.release();
  }
}

function chooseDisplayName(roster, { role, taskId, requestedName }) {
  const existingNames = new Set(Object.values(roster.seats || {}).map((s) => s.display_name));
  let base;
  if (requestedName && requestedName.trim()) {
    base = requestedName.trim();
  } else {
    const label = ROLE_LABELS[role] || role;
    if (role === "pm" && !taskId && !existingNames.has("pm")) {
      return "pm";
    }
    const prefix = taskId ? `${label}-${taskId}` : label;
    let idx = 1;
    while (true) {
      const candidate = `${prefix}-${String(idx).padStart(2, "0")}`;
      if (!existingNames.has(candidate)) return candidate;
      idx++;
    }
  }

  if (!existingNames.has(base)) return base;
  let suffix = 2;
  while (existingNames.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function loadPackSafe(packId, { homeDir = null, workspaceRoot = null } = {}) {
  try {
    return loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot });
  } catch {
    return { pack_id: packId, manifest: { role_aliases: {} }, roles: {} };
  }
}

export function canonicalSeatRole(role, pack, roster, { homeDir = null, workspaceRoot = null } = {}) {
  const rolePack = pack?.manifest?.role_aliases ? pack : loadPackSafe(selectedPackId(pack, roster), { homeDir, workspaceRoot });
  return normalizePackRole(rolePack, String(role || "").trim().toLowerCase()).role;
}

export function composeLaunchPrompt(meta, promptBuilder) {
  return promptBuilder?.(meta) || buildMinimalLaunchPrompt(meta);
}

export function assignPmTask({
  runtimeDir,
  caller,
  taskId,
  memberId = null,
  unassign = false,
  pack = null,
  lockOptions = {}
} = {}) {
  const safeTask = validateSafeId(taskId, "task_id");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    assertControlCaller(roster, caller, { action: "roster_manage" });
    roster.pm_assignments = roster.pm_assignments || {};

    if (unassign) {
      delete roster.pm_assignments[safeTask];
      atomicWriteJson(getRosterPath(runtimeDir), roster);
      return { task_id: safeTask, assigned_pm: null };
    }

    if (!memberId) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "assignPmTask requires --member <pm_member_id> (or --unassign).");
    }
    const mem = roster.members?.[memberId];
    const pmSeat = roster.seats?.[mem?.seat_id];
    const pmRole = pmSeat && resolvePolicyPack(pack, pmSeat.pack_id || selectedPackId(pack, roster)).manifest.pm_role;
    if (!pmSeat || mem.status !== "active" || mem.role !== pmRole) {
      throw new OrcaTeamError(
        "ERR_INVALID_PM_MEMBER",
        `Member "${memberId}" is not an active PM in this workspace (role="${mem?.role || "missing"}", status="${mem?.status || "missing"}").`,
        { memberId }
      );
    }
    if (pmSeat.task_id && pmSeat.task_id !== safeTask) {
      throw new OrcaTeamError(
        "ERR_TASK_MISMATCH",
        `PM "${memberId}" is bound to task seat "${pmSeat.task_id}" and cannot also be assigned "${safeTask}".`,
        { memberId, seatTaskId: pmSeat.task_id, taskId: safeTask }
      );
    }
    roster.pm_assignments[safeTask] = pmSeat.seat_id;
    atomicWriteJson(getRosterPath(runtimeDir), roster);
    return { task_id: safeTask, assigned_pm: memberId };
  } finally {
    lock.release();
  }
}

const PRE_LAUNCH_REFUSAL_CODES = new Set([
  "ERR_UNKNOWN_AGENT",
  "ERR_INVALID_AGENT",
  "ERR_UNSUPPORTED_MODEL",
  "ERR_INVALID_MODEL",
  "ERR_UNSUPPORTED_MODEL_SURFACE",
  "ERR_INVALID_EFFORT",
  "ERR_UNSUPPORTED_EFFORT",
  "ERR_CONFLICTING_EFFORT",
  "ERR_INVALID_MODEL_FORMAT",
  "ERR_UNSUPPORTED_SURFACE",
  "ERR_INVALID_SURFACE",
  "ERR_MISSING_WORKTREE",
  "ERR_MISSING_HOST_CAPABILITY",
  "ERR_HOST_CAPABILITY_MISSING"
]);

function isDefinitePreLaunchRefusal(err, recoveryOpId) {
  const orcaCode = err?.details?.orcaCode || null;
  if (orcaCode === "agent_session_operation_unknown") return false;
  if (err?.details?.orcaData?.launchOutcome === "unknown") return false;
  if (orcaCode === "agent_not_available") return true;
  return !recoveryOpId && (PRE_LAUNCH_REFUSAL_CODES.has(err?.code) || orcaCode === "LINEAGE_PARENT_AMBIGUOUS");
}

function buildLaunchFingerprint({ role, candidate, surface, workspace, effectivePrompt }) {
  return {
    role,
    agent: candidate.agent,
    surface,
    model: candidate.model || null,
    effort: candidate.effort || null,
    worktree: workspace.address.worktree,
    environment: workspace.address.environment || null,
    prompt_sha256: effectivePrompt ? crypto.createHash("sha256").update(effectivePrompt, "utf8").digest("hex") : null
  };
}

export async function spawnMember({
  runtimeDir,
  orcaClient,
  workspace,
  targetWorkspace = null,
  caller,
  role,
  candidate,
  taskId = null,
  specPath = null,
  displayName = null,
  preAllocatedPacketId = null,
  retryLaunch = null,
  pack = null,
  effective = null,
  promptBuilder = null,
  seatTier = null,
  autoTier = false,
  orchestrationMeta = null,
  paneOnly = false,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const launchWorkspace = targetWorkspace || workspace;
  let canonicalRole;
  if (!candidate || !candidate.agent) {
    throw new OrcaTeamError("ERR_MISSING_CANDIDATE", "member spawn requires a resolved candidate with an official agent ID.");
  }
  if (candidate.enabled === false) {
    throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candidate.candidate_id}" is disabled.`);
  }
  let requestedSurface;
  try {
    const validatedPrefs = validateLaunchPreferences(candidate);
    requestedSurface = validatedPrefs.surface;
    candidate = {
      ...candidate,
      model: validatedPrefs.model,
      effort: validatedPrefs.effort,
      surface: validatedPrefs.surface
    };
  } catch (err) {
    err.details = { ...err.details, launch_status: "failed" };
    throw err;
  }
  let effectivePrompt;
  let launchFingerprint;
  let packId;
  let effectiveTier;
  let roundId;
  let initialRoundLog;

  let seatId;
  let memberId;
  let finalDisplayName;
  let effectiveTaskId = taskId;
  let effectiveSpecPath = specPath;
  let effectivePrePacketId = preAllocatedPacketId;
  let opId;
  let openerRecord = null;
  let resolvedEffective = effective || null;
  {
    const lock = await acquireLaunchLock(runtimeDir, lockOptions);
    try {
      const pending = readPendingOps(runtimeDir);
      let recoveredOp = null;

      if (retryLaunch) {
        recoveredOp = Object.values(pending.ops || {}).find(
          (op) => op.kind === "member_spawn" && op.recovery_operation_id === retryLaunch
        ) || null;
        if (!recoveredOp) {
          throw new OrcaTeamError(
            "ERR_RETRY_OP_NOT_FOUND",
            `No pending unknown member_spawn operation matches --retry-launch "${retryLaunch}".`,
            { retryLaunch }
          );
        }
      }
      let roster = readRoster(runtimeDir);
      let coldStarted = false;
      packId = pack?.pack_id || recoveredOp?.pack_id || orchestrationMeta?.id || selectedPackId(pack, roster);
      const effectivePack = pack || loadPackSafe(packId, { homeDir, workspaceRoot: workspace?.workspaceRoot || null });
      if (!roster) {
        assertNotHermesChat(caller);
        roster = buildColdStartRoster({ workspace, caller, pack: effectivePack, packId: effectivePack.pack_id });
        coldStarted = true;
      }
      const ctrl = assertControlCaller(roster, caller, { allowSoftOpen: true, action: "open" });
      openerRecord = {
        address: ctrl.address,
        member_id: ctrl.member_id || null,
        role: ctrl.role || null,
        session_ref: ctrl.session_ref || null
      };
      canonicalRole = canonicalSeatRole(role, effectivePack, roster, { homeDir, workspaceRoot: workspace?.workspaceRoot || null });
      if (canonicalRole === "router") {
        throw new OrcaTeamError("ERR_CANNOT_SPAWN_SECOND_ROUTER", "Use router transfer or takeover to replace the router.");
      }
      if (!recoveredOp) {
        const lockEffective = reloadDiskEffectiveIfApplicable({
          effective,
          homeDir,
          workspaceRoot: workspace?.workspaceRoot || null,
          packId: effectivePack.pack_id,
          runtimeDir
        });
        resolvedEffective = lockEffective;
        assertKickoffApprovedForLaunch({
          roster,
          pack: effectivePack,
          role: canonicalRole,
          candidate,
          requestedSurface,
          effective: lockEffective
        });
      }
      effectiveTaskId = recoveredOp?.task_id ?? taskId;
      const requestedTier = seatTier ?? recoveredOp?.seat_role_tier ?? null;
      assertSinglePmReservation({
        roster, pending, role: canonicalRole, pack: effectivePack,
        taskId: effectiveTaskId, seatTier: requestedTier, retryOpId: recoveredOp?.op_id
      });
      effectiveTier = resolveLaunchSeatTier({ roster, pending, role: canonicalRole, taskId: effectiveTaskId, pack: effectivePack,
        seatTier: requestedTier, autoTier: !recoveredOp && autoTier, retryOpId: recoveredOp?.op_id });
      assertRuntimeConsistent(runtimeDir, { ignorePendingOpIds: recoveredOp ? new Set([recoveredOp.op_id]) : null });

      if (recoveredOp) {
        opId = recoveredOp.op_id;
        seatId = recoveredOp.seat_id;
        memberId = recoveredOp.member_id;
        finalDisplayName = recoveredOp.display_name;
        effectiveSpecPath = recoveredOp.spec_path ?? specPath;
        effectivePrePacketId = recoveredOp.pre_allocated_packet_id ?? preAllocatedPacketId;
      } else {
        seatId = makeId(`seat_${canonicalRole}`);
        memberId = makeId("mem");
        finalDisplayName = chooseDisplayName(roster, { role: canonicalRole, taskId, requestedName: displayName });
        opId = makeId("op_spawn");
      }

      effectivePrompt = composeLaunchPrompt({
        role: canonicalRole, packId, seatId, memberId, gen: 1, taskId: effectiveTaskId,
        displayName: finalDisplayName, seatTier: effectiveTier, isHandoff: false
      }, promptBuilder);
      if (recoveredOp && candidate.surface === undefined) requestedSurface = recoveredOp.launch_params.surface;
      launchFingerprint = buildLaunchFingerprint({ role: canonicalRole, candidate, surface: requestedSurface, workspace: launchWorkspace, effectivePrompt });
      if (recoveredOp && JSON.stringify(recoveredOp.launch_params) !== JSON.stringify(launchFingerprint)) {
        throw new OrcaTeamError("ERR_RETRY_PARAMS_MISMATCH", "Retry the original launch with the same agent, model, workspace and prompt.", { retryLaunch });
      }
      if (coldStarted || !roster.active_round_id) {
        ensureActiveRoundInRoster(roster, { packId });
        initialRoundLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir });
      }
      roundId = recoveredOp?.round_id || roster.active_round_id;
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "member_spawn",
        seat_id: seatId,
        member_id: memberId,
        role: canonicalRole,
        pack_id: packId,
        round_id: roundId,
        seat_role_tier: effectiveTier,
        display_name: finalDisplayName,
        task_id: effectiveTaskId || null,
        spec_path: effectiveSpecPath || null,
        pre_allocated_packet_id: effectivePrePacketId || null,
        gen: 1,
        tenure_id: roster.router?.tenure_id || null,
        opened_by: openerRecord,
        launch_params: launchFingerprint,
        recovery_operation_id: retryLaunch || recoveredOp?.recovery_operation_id || null,
        status: retryLaunch ? "retrying_launch" : "launching"
      });
    } finally {
      lock.release();
    }
  }

  let receipt;
  let verified;
  let promptFailed = false;
  let launchOperationId = null;
  try {
    receipt = await orcaClient.launchAgent({
      agent: candidate.agent,
      surface: requestedSurface,
      model: candidate.model || undefined,
      effort: candidate.effort || undefined,
      worktree: launchWorkspace.address.worktree,
      environment: launchWorkspace.address.environment || undefined,
      prompt: effectivePrompt || undefined,
      retryLaunch: retryLaunch || undefined
    });
    verified = verifyLaunchReceipt({
      requestedSurface,
      hasPrompt: Boolean(effectivePrompt),
      expectedWorktreeId: launchWorkspace.worktreeId || null,
      receipt
    });
    launchOperationId = verified.operationId || retryLaunch || null;
  } catch (err) {
    if (err.code === "ERR_LAUNCH_PROMPT_FAILED" && (err.details?.handle || err.details?.sessionId)) {
      promptFailed = true;
      launchOperationId = err.details.operationId || retryLaunch || null;
      const surface = err.details.actualSurface || requestedSurface || (err.details.sessionId ? "chat" : "terminal");
      verified = {
        surface,
        kind: surface === "chat" ? "structured" : "terminal",
        handle: err.details.handle || null,
        sessionId: err.details.sessionId || null,
        address: surface === "chat" ? `orca_session_id:${err.details.sessionId}` : err.details.handle,
        paneKey: err.details.paneKey || null,
        worktreeId: err.details.worktreeId || null,
        operationId: launchOperationId
      };
    } else {
      const recoveryOpId = err.details?.orcaData?.operationId || err.details?.operationId || retryLaunch || null;
      const definiteRefusal = isDefinitePreLaunchRefusal(err, recoveryOpId);
      const lock = await acquireLaunchLock(runtimeDir, lockOptions);
      try {
        if (definiteRefusal) {
          finishPendingOp(runtimeDir, opId);
        } else {
          // Unknown launch outcome -> retain exact launch intent + operationId for dedicated --retry-launch recovery!
          beginPendingOp(runtimeDir, {
            op_id: opId,
            kind: "member_spawn",
            seat_id: seatId,
            member_id: memberId,
            role: canonicalRole,
            pack_id: packId,
            round_id: roundId,
            seat_role_tier: effectiveTier,
            display_name: finalDisplayName,
            task_id: effectiveTaskId || null,
            spec_path: effectiveSpecPath || null,
            pre_allocated_packet_id: effectivePrePacketId || null,
            gen: 1,
            launch_params: launchFingerprint,
            recovery_operation_id: recoveryOpId,
            status: "unknown_launch_outcome"
          });
        }
      } finally {
        lock.release();
      }
      err.details = withSessionLogWarning({ ...err.details, launch_status: definiteRefusal ? "failed" : "unknown" }, initialRoundLog);
      if (recoveryOpId) err.details.operationId = recoveryOpId;
      throw err;
    }
  }

  // Enrich launched Terminal via real terminal show/list/agent list so sessionRef matches verifyLiveCaller 100%!
  let termInfo = null;
  const surface = verified.surface;
  if (surface === "terminal" && verified.handle) {
    termInfo = await inspectTerminalInstance(orcaClient, verified.handle, launchWorkspace);
  }

  // Rename OUTSIDE lock and strictly verify handle + title match!
  let displaySynced = false;
  try {
    const renameRes = await orcaClient.renameMember({
      surface,
      handle: verified.handle,
      sessionId: verified.sessionId,
      title: finalDisplayName,
      paneOnly
    });
    displaySynced = verifyRenameReceipt({
      surface,
      handle: verified.handle,
      title: finalDisplayName,
      paneOnly,
      receipt: renameRes
    });
  } catch {
    displaySynced = false;
  }

  const lock = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    assertControlCaller(roster, caller, { allowSoftOpen: true, action: "open" });

    const sessionRef =
      termInfo?.sessionRef ||
      computeSessionRef({
        surface,
        handle: verified.handle,
        paneKey: verified.paneKey || null,
        orcaSessionId: verified.sessionId || null
      });

    const seat = {
      seat_id: seatId,
      role: canonicalRole,
      pack_id: packId,
      seat_role_tier: effectiveTier,
      task_id: effectiveTaskId || null,
      spec_path: effectiveSpecPath || null,
      display_name: finalDisplayName,
      worktree_id: launchWorkspace.worktreeId || null,
      worktree_address: launchWorkspace.address?.worktree || null,
      worktree_path: launchWorkspace.workspaceRoot || null,
      worktree_branch: launchWorkspace.branch || null,
      current_member_id: memberId,
      opened_by: openerRecord,
      next_gen: 2,
      handoff_id: null
    };
    const member = {
      member_id: memberId,
      seat_id: seatId,
      managed: true,
      gen: 1,
      role: canonicalRole,
      candidate_id: candidate.candidate_id || null,
      agent: candidate.agent,
      model: candidate.model || null,
      effort: candidate.effort || null,
      pack_id: packId,
      round_id: roundId,
      worktree_id: launchWorkspace.worktreeId || null,
      worktree_address: launchWorkspace.address?.worktree || null,
      worktree_path: launchWorkspace.workspaceRoot || null,
      worktree_branch: launchWorkspace.branch || null,
      started_at: new Date().toISOString(),
      opened_by: openerRecord,
      requested_surface: requestedSurface || "auto",
      surface,
      address: verified.address,
      terminal_handle: surface === "terminal" ? verified.handle : null,
      mail_sender_address:
        surface === "terminal" && termInfo?.orcaSessionId
          ? `orca_session_id:${termInfo.orcaSessionId}`
          : verified.address,
      pty_id: termInfo?.ptyId || null,
      incarnation_id: termInfo?.incarnationId || null,
      pane_key: termInfo?.paneKey || verified.paneKey || null,
      tab_id: termInfo?.tabId || null,
      leaf_id: termInfo?.leafId || null,
      orca_session_id: termInfo?.orcaSessionId || verified.sessionId || null,
      ...resolveInitialProviderSession({
        roster,
        homeDir,
        terminalHandle: surface === "terminal" ? verified.handle : null,
        paneKey: termInfo?.paneKey || verified.paneKey || null,
        agent: candidate.agent || termInfo?.agentIdentity || null,
        worktreeId: launchWorkspace.worktreeId || null,
        workspaceRoot: launchWorkspace.workspaceRoot || null,
        orcaSessionId: termInfo?.orcaSessionId || verified.sessionId || null
      }).fields,
      host_id: termInfo?.hostId || workspace?.hostId || null,
      work_epoch: 0,
      fresh_worker_per_task: Boolean(
        resolvedEffective?.fresh_worker_per_task ??
        getPackKickoffConfirmation(roster, packId)?.fresh_worker_per_task ??
        false
      ),
      operation_id: launchOperationId,
      session_ref: sessionRef,
      status: promptFailed ? "unverified" : "active",
      prompt_delivered: !promptFailed,
      display_synced: displaySynced,
      retired_at: null
    };

    roster.seats[seatId] = seat;
    roster.members[memberId] = member;
    const logResult = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [roundId] }, () => {
      finishPendingOp(runtimeDir, opId);
      if (effectivePrePacketId) {
        reconcileEarlyReceipts(runtimeDir, {
          packetId: effectivePrePacketId,
          memberId,
          verifiedAddress: member.address,
          verifiedSessionRef: sessionRef
        });
      }
    });

    if (promptFailed) {
      throw new OrcaTeamError(
        "ERR_LAUNCH_PROMPT_FAILED",
        `Terminal/session "${verified.address}" was created and registered as unverified (operationId=${launchOperationId || "none"}), but initial prompt failed; inspect before relaunching.`,
        withSessionLogWarning({ seat, member, operationId: launchOperationId, launch_status: "unverified" }, initialRoundLog, logResult)
      );
    }

    return withSessionLogWarning({ seat, member, display_synced: displaySynced, round_id: roundId,
      session_log_path: roster.rounds[roundId].session_log_path }, initialRoundLog, logResult);
  } finally {
    lock.release();
  }
}

function dedupeTeamWorkspaces(workspace, roster) {
  return uniqueWorkspaces([
    workspace,
    ...getActiveManagedWorktrees(roster).map(wt => managedWorktreeToWorkspaceObject(wt, workspace))
  ]);
}

export async function resolveJoinTargetLiveInstance({ orcaClient, workspace, callerWorkspace = null, caller, roster, targetAddress = null }) {
  const trimmedTarget = targetAddress && String(targetAddress).trim() ? String(targetAddress).trim() : null;
  const isSelfJoin =
    !trimmedTarget ||
    trimmedTarget === caller.address ||
    trimmedTarget === caller.deliverableAddress ||
    (caller.terminalHandle && trimmedTarget === caller.terminalHandle);

  const teamWorkspaces = dedupeTeamWorkspaces(workspace, roster);
  const matchTeamWorkspace = indexWorkspaces(teamWorkspaces);

  if (isSelfJoin) {
    assertNotHermesChat(caller);
    const surface = caller.surface || (caller.address.startsWith("orca_session_id:") ? "chat" : "terminal");
    const deliverable =
      caller.deliverableAddress ||
      (surface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
    const terminalHandle = surface === "terminal" ? (caller.terminalHandle || deliverable) : null;
    const orcaSessionId = caller.orcaSessionId
      ? String(caller.orcaSessionId).replace(/^orca_session_id:/, "").trim()
      : (surface === "chat" && deliverable.startsWith("orca_session_id:")
          ? deliverable.slice("orca_session_id:".length).trim()
          : null);
    const mailSender =
      caller.mailSenderAddress ||
      (surface === "terminal" && orcaSessionId ? `orca_session_id:${orcaSessionId}` : deliverable);
    const sessionRef =
      caller.sessionRef ||
      computeSessionRef({
        surface,
        handle: terminalHandle || deliverable,
        ptyId: caller.ptyId || null,
        incarnationId: caller.incarnationId || null,
        paneKey: caller.paneKey || null,
        tabId: caller.tabId || null,
        leafId: caller.leafId || null,
        orcaSessionId
      });
    const probeRow = {
      worktreeId: caller.worktreeId || callerWorkspace?.worktreeId || null,
      worktreePath: caller.worktreePath || callerWorkspace?.workspaceRoot || null
    };
    const matchedWs = matchTeamWorkspace(probeRow) || callerWorkspace || workspace;
    return {
      isSelfJoin: true,
      surface,
      deliverable,
      terminalHandle,
      mailSender,
      orcaSessionId,
      providerSessionId: caller.providerSessionId || null,
      providerSessionPath: caller.providerSessionPath || null,
      providerSessionAgent: caller.providerSessionAgent || null,
      ptyId: caller.ptyId || null,
      incarnationId: caller.incarnationId || null,
      paneKey: caller.paneKey || null,
      tabId: caller.tabId || null,
      leafId: caller.leafId || null,
      hostId: caller.hostId || matchedWs?.hostId || workspace?.hostId || null,
      agent: caller.agent || null,
      model: caller.model || null,
      effort: caller.effort || null,
      sessionRef,
      targetWorkspace: matchedWs
    };
  }

  if (!orcaClient) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Cannot verify target session "${trimmedTarget}" without an Orca host client.`,
      { address: trimmedTarget }
    );
  }

  if (trimmedTarget.startsWith("orca_session_id:")) {
    const bareId = trimmedTarget.slice("orca_session_id:".length).trim();
    if (!bareId) {
      throw new OrcaTeamError("ERR_INVALID_TARGET", `Invalid chat session address "${trimmedTarget}".`, { address: trimmedTarget });
    }
    const { agents } = await fetchHostLists({ orcaClient, workspaces: teamWorkspaces, terminals: false });
    const matches = [];
    for (const row of agents) {
      if ((row.kind || row.surface) !== "chat") continue;
      if ((row.orcaSessionId || "").replace(/^orca_session_id:/, "").trim() !== bareId) continue;
      const matchedWs = matchTeamWorkspace(row);
      if (matchedWs) matches.push({ row, matchedWs });
    }
    if (matches.length === 0) {
      throw new OrcaTeamError(
        "ERR_UNMANAGED_NOT_FOUND",
        `Live chat session "${trimmedTarget}" was not found in this workspace or its active managed worktrees.`,
        { address: trimmedTarget }
      );
    }
    if (matches.length > 1) {
      throw new OrcaTeamError(
        "ERR_CALLER_AMBIGUOUS",
        `Chat session "${trimmedTarget}" appears in multiple locations; refusing to guess.`,
        { address: trimmedTarget }
      );
    }
    const { row, matchedWs } = matches[0];
    const rowHost = row.executionHostId || row.hostId || null;
    if (workspace?.hostId && rowHost && rowHost !== workspace.hostId) {
      throw new OrcaTeamError(
        "ERR_TARGET_WRONG_HOST",
        `Chat session "${trimmedTarget}" belongs to host "${rowHost}", not "${workspace.hostId}".`,
        { address: trimmedTarget, actualHostId: rowHost, expectedHostId: workspace.hostId }
      );
    }
    if (row.sleeping === true) {
      throw new OrcaTeamError(
        "ERR_TARGET_NOT_LIVE",
        `Chat session "${trimmedTarget}" is sleeping and cannot join a role.`,
        { address: trimmedTarget }
      );
    }
    const agent = row.agent || row.agentIdentity || null;
    assertNotHermesChat({ surface: "chat", agent });
    const deliverable = `orca_session_id:${bareId}`;
    return {
      isSelfJoin: false,
      surface: "chat",
      deliverable,
      terminalHandle: null,
      mailSender: deliverable,
      orcaSessionId: bareId,
      ptyId: null,
      incarnationId: null,
      paneKey: deriveCanonicalPaneKey(row) || null,
      tabId: row.tabId || null,
      leafId: row.leafId || null,
      hostId: rowHost || matchedWs?.hostId || workspace?.hostId || null,
      agent,
      model: row.model || null,
      effort: row.effort || null,
      sessionRef: computeSessionRef({ surface: "chat", orcaSessionId: bareId }),
      targetWorkspace: matchedWs
    };
  }

  const shown = await showTerminal(limitHostReads(orcaClient), trimmedTarget);
  const terminals = completeTerminalShow(shown, trimmedTarget) ? []
    : (await fetchHostLists({ orcaClient, workspaces: teamWorkspaces, agents: false })).terminals;
  const merged = mergeTerminalProof(trimmedTarget, shown, terminals);
  if (!merged) {
    throw new OrcaTeamError(
      "ERR_UNMANAGED_NOT_FOUND",
      `Terminal "${trimmedTarget}" was not found live on host.`,
      { address: trimmedTarget }
    );
  }
  const matchedWs = matchTeamWorkspace(merged);
  if (!matchedWs) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Terminal "${trimmedTarget}" does not belong to this workspace or its active managed worktrees.`,
      { address: trimmedTarget }
    );
  }
  const { agents } = await fetchHostLists({ orcaClient, workspaces: [matchedWs], terminals: false });
  const liveInst = terminalInstance(trimmedTarget, merged, agents, matchedWs);
  if (workspace?.hostId && liveInst.hostId && liveInst.hostId !== workspace.hostId) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Terminal "${trimmedTarget}" belongs to host "${liveInst.hostId}", not "${workspace.hostId}".`,
      { address: trimmedTarget, actualHostId: liveInst.hostId, expectedHostId: workspace.hostId }
    );
  }
  if (!isTerminalLive(liveInst)) {
    throw new OrcaTeamError(
      "ERR_TARGET_NOT_LIVE",
      `Terminal "${trimmedTarget}" is disconnected, unwritable, or sleeping.`,
      { address: trimmedTarget }
    );
  }
  if (!liveInst.agentIdentity) {
    throw new OrcaTeamError(
      "ERR_UNMANAGED_NOT_AGENT",
      `Terminal "${trimmedTarget}" has no verified running agent identity; refusing to enroll a plain shell or dev server.`,
      { address: trimmedTarget }
    );
  }
  return {
    isSelfJoin: false,
    surface: "terminal",
    deliverable: liveInst.handle,
    terminalHandle: liveInst.handle,
    mailSender: liveInst.orcaSessionId ? `orca_session_id:${liveInst.orcaSessionId}` : liveInst.handle,
    orcaSessionId: liveInst.orcaSessionId || null,
    ptyId: liveInst.ptyId || null,
    incarnationId: liveInst.incarnationId || null,
    paneKey: liveInst.paneKey || null,
    tabId: liveInst.tabId || null,
    leafId: liveInst.leafId || null,
    hostId: liveInst.hostId || matchedWs?.hostId || workspace?.hostId || null,
    agent: liveInst.agentIdentity,
    model: liveInst.model || null,
    effort: liveInst.effort || null,
    sessionRef: liveInst.sessionRef || computeSessionRef({
      surface: "terminal",
      handle: liveInst.handle,
      ptyId: liveInst.ptyId || null,
      incarnationId: liveInst.incarnationId || null,
      paneKey: liveInst.paneKey || null,
      tabId: liveInst.tabId || null,
      leafId: liveInst.leafId || null,
      orcaSessionId: liveInst.orcaSessionId || null
    }),
    targetWorkspace: matchedWs
  };
}

export async function joinMember({
  runtimeDir,
  orcaClient = null,
  workspace,
  callerWorkspace = null,
  caller,
  role,
  targetAddress = null,
  candidateId = null,
  taskId = null,
  specPath = null,
  displayName = null,
  pack = null,
  packSource = "config",
  effective = null,
  seatTier = null,
  worktreeMode = null,
  baseBranch = null,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to join a role.");
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to join a role.");
  }
  if (!role || !String(role).trim()) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "member join requires --role <role>.");
  }
  if (seatTier && !["primary", "co", "lead", "member"].includes(seatTier)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Unknown --seat-tier "${seatTier}". Expected primary, co, lead, or member.`);
  }
  const normalizedWtMode = worktreeMode !== null && worktreeMode !== undefined && String(worktreeMode).trim() !== ""
    ? String(worktreeMode).trim().toLowerCase()
    : null;
  if (normalizedWtMode && !["local", "new"].includes(normalizedWtMode)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid --worktree-mode "${worktreeMode}". Expected local or new.`);
  }
  const normalizedBaseBranch = baseBranch !== null && baseBranch !== undefined && String(baseBranch).trim() !== ""
    ? String(baseBranch).trim()
    : null;
  if (normalizedBaseBranch && !isValidBranchName(normalizedBaseBranch)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid --base-branch "${normalizedBaseBranch}".`);
  }
  if (effective && effective.pack_configured === false) {
    throw new OrcaTeamError(
      "ERR_PACK_NOT_CONFIGURED",
      `Strategy "${pack?.pack_id || effective.active_pack || "default"}" is not configured under .agents/orca-team/orchestrations/. Built-in presets cannot run directly; run orca-team-setup first.`
    );
  }
  const preRoster = readRoster(runtimeDir);
  const prePackId = pack?.pack_id || selectedPackId(pack, preRoster);
  const effectivePack = pack || loadPackSafe(prePackId, { homeDir, workspaceRoot: workspace?.workspaceRoot || null });
  const canonicalRole = canonicalSeatRole(role, effectivePack, preRoster, { homeDir, workspaceRoot: workspace?.workspaceRoot || null });
  if (canonicalRole === "router") {
    throw new OrcaTeamError(
      "ERR_USE_ROUTER_BIND",
      'Use "router bind" to bind this pane as the on-duty router (supports tenure transfer/takeover).'
    );
  }
  if (effectivePack?.roles && !Object.hasOwn(effectivePack.roles, canonicalRole)) {
    const otherExclusive = listOtherPackExclusiveRoles(effectivePack, {
      homeDir: homeDir || undefined,
      workspaceRoot: workspace?.workspaceRoot || null
    });
    if (otherExclusive.has(canonicalRole)) {
      throw new OrcaTeamError(
        "ERR_ROLE_NOT_IN_PACK",
        `Role "${canonicalRole}" belongs to another pack. Use round start --pack <id> or --pack <id>.`,
        { role: canonicalRole, packId: effectivePack.pack_id }
      );
    }
    throw new OrcaTeamError(
      "ERR_UNKNOWN_ROLE",
      `Role "${canonicalRole}" is not defined in strategy "${effectivePack.pack_id}".`,
      { role: canonicalRole, packId: effectivePack.pack_id, availableRoles: Object.keys(effectivePack.roles).filter((r) => r !== "router") }
    );
  }
  const cleanCandidateId = candidateId !== null && candidateId !== undefined && String(candidateId).trim() !== ""
    ? String(candidateId).trim()
    : null;

  // Verify live target pane identity OUTSIDE lock (supports self-join and enrolling another live pane).
  const targetInfo = await resolveJoinTargetLiveInstance({
    orcaClient,
    workspace,
    callerWorkspace,
    caller,
    roster: preRoster,
    targetAddress
  });

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    let { roster } = readConsistentRuntime(runtimeDir);
    let coldStarted = false;
    const packId = effectivePack.pack_id;
    const now = new Date().toISOString();

    if (!roster) {
      assertNotHermesChat(caller);
      roster = buildColdStartRoster({
        workspace,
        caller,
        pack: effectivePack,
        packId,
        packSource,
        now
      });
      coldStarted = true;
    }

    const ctrl = targetInfo.isSelfJoin
      ? buildControllerRecord(roster, caller)
      : assertControlCaller(roster, caller, { allowSoftOpen: true, action: "open" });

    // 1. Prevent dual-identity with active on-duty router
    if (
      roster.router &&
      (mailAddressMatchesRecord(targetInfo.deliverable, roster.router) ||
        (targetInfo.isSelfJoin && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })))
    ) {
      throw new OrcaTeamError(
        "ERR_ROUTER_CANNOT_JOIN_ROLE",
        `Session "${targetInfo.deliverable}" is the active on-duty router and cannot simultaneously join role "${canonicalRole}".`,
        { address: targetInfo.deliverable, role: canonicalRole }
      );
    }

    // 2. Prevent duplicate active/non-retired business membership
    const targetSessionProbe = {
      surface: targetInfo.surface,
      address: targetInfo.mailSender || targetInfo.deliverable,
      deliverableAddress: targetInfo.deliverable,
      terminalHandle: targetInfo.terminalHandle,
      orcaSessionId: targetInfo.orcaSessionId,
      sessionRef: targetInfo.sessionRef
    };
    const existingActive = findActiveBusinessMemberForSession(roster, targetSessionProbe);
    if (existingActive) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `Session "${targetInfo.deliverable}" is already registered as "${existingActive.role}" (${existingActive.member_id}, status="${existingActive.status}"); run "member leave" first to switch roles.`,
        { memberId: existingActive.member_id, role: existingActive.role, seatId: existingActive.seat_id, status: existingActive.status }
      );
    }

    // 3. Reject retired spawned members attempting to resurrect the same revoked session instance
    const retiredSpawned = Object.values(roster.members || {}).find(
      (m) =>
        m &&
        m.status === "retired" &&
        m.origin !== "joined" &&
        m.role !== "router" &&
        m.session_ref &&
        targetInfo.sessionRef &&
        sessionRefsMatch(m.session_ref, targetInfo.sessionRef, { allowUnpinnedSession: false })
    );
    if (retiredSpawned) {
      throw new OrcaTeamError(
        "ERR_RETIRED_MEMBER_CANNOT_REJOIN",
        `Retired spawned member "${retiredSpawned.member_id}" cannot rejoin; open a fresh member instead.`,
        { memberId: retiredSpawned.member_id, role: retiredSpawned.role }
      );
    }

    const pending = readPendingOps(runtimeDir);
    const pmRole = effectivePack.manifest?.pm_role || null;
    const isDevLead = Boolean(pmRole && canonicalRole === pmRole);
    const leadMode = Boolean(
      effectivePack.roles?.[canonicalRole]?.multi_candidate_lead_mode ||
      effectivePack.roles?.[canonicalRole]?.primary_deputy_mode
    );
    const isGitHome = workspace.workspaceType === "worktree";
    const prePackConf = getPackKickoffConfirmation(roster, packId);

    const memberWs = targetInfo.targetWorkspace || workspace;
    const isOnHomeWorkspace =
      !memberWs?.worktreeId ||
      !workspace?.worktreeId ||
      memberWs.worktreeId === workspace.worktreeId;
    const rolePlacement = getRoleWorktreePlacement(effectivePack, canonicalRole);

    let resolvedTaskId = taskId !== null && taskId !== undefined && String(taskId).trim() !== ""
      ? String(taskId).trim()
      : null;
    if (resolvedTaskId === "auto") {
      resolvedTaskId = mintNextTaskId(roster);
    }
    if (!resolvedTaskId && !isOnHomeWorkspace && memberWs?.worktreeId) {
      resolvedTaskId = roster.managed_worktrees?.[memberWs.worktreeId]?.task_id || null;
    }
    if (resolvedTaskId) {
      validateSafeId(resolvedTaskId, "task_id");
    }

    // ADR 0009: Enforce Pure Home Workspace boundary for user-opened pane joins under "new" isolation mode.
    // On a Git Home Workspace, only "home"-placed roles (router via router bind, pm primary+deputy,
    // or custom roles explicitly setting worktree_placement: "home") may join when "new" isolation is active.
    if (isGitHome && isOnHomeWorkspace && rolePlacement === "task") {
      const existingTaskForJoin = resolvedTaskId ? roster.tasks?.[resolvedTaskId] : null;
      const effectiveJoinIsolation =
        normalizedWtMode === "new"
          ? "new"
          : existingTaskForJoin?.worktree_mode === "new"
            ? "new"
            : existingTaskForJoin?.worktree_mode === "local"
              ? "local"
              : prePackConf?.worktree_choice === "new"
                ? "new"
                : !prePackConf?.worktree_choice && effective?.task_worktree?.mode === "auto"
                  ? "new"
                  : "local";
      if (effectiveJoinIsolation === "new") {
        throw new OrcaTeamError(
          "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN",
          `Role "${canonicalRole}" cannot join on the Git Home Workspace under worktree isolation ("new") mode; open it into a child Managed Task Worktree or run member join from a pane opened inside that child worktree.`,
          {
            role: canonicalRole,
            packId,
            worktreePlacement: rolePlacement,
            worktreeChoice: prePackConf?.worktree_choice || effective?.task_worktree?.mode || null,
            taskId: resolvedTaskId
          }
        );
      }
    }

    let taskPolicyToRecord = null;
    if (isDevLead && seatTier !== "co") {
      const existingTask = resolvedTaskId ? roster.tasks?.[resolvedTaskId] : null;
      const existingPrimaryPmExists = Object.values(roster.seats || {}).some(
        (s) =>
          s.role === canonicalRole &&
          (!s.pack_id || s.pack_id === packId) &&
          s.seat_role_tier !== "co" &&
          (s.handoff_id || roster.members?.[s.current_member_id]?.status === "active")
      );
      if (isGitHome) {
        const confChoice = prePackConf?.worktree_choice || null;
        const explicitOrKnownMode =
          normalizedWtMode ||
          existingTask?.worktree_mode ||
          (confChoice === "new" ? "new" : confChoice === "local" ? "local" : null) ||
          (effective?.task_worktree?.mode === "auto" ? "new" : effective?.task_worktree?.mode === "off" ? "local" : null);
        const effectiveBase =
          normalizedBaseBranch ||
          existingTask?.base_branch ||
          prePackConf?.base_branch ||
          effective?.task_worktree?.base_branch ||
          resolveHomeCurrentBranch(workspace) ||
          null;
        if (normalizedWtMode === "new" && !effectiveBase) {
          throw new OrcaTeamError(
            "ERR_BASE_BRANCH_REQUIRED",
            'Joining as PM with --worktree-mode "new" requires --base-branch <branch> (e.g. dev).',
            { packId, role: canonicalRole }
          );
        }
        if (!resolvedTaskId && (normalizedWtMode === "new" || (effectivePack.manifest?.allow_multi_pm && existingPrimaryPmExists))) {
          resolvedTaskId = mintNextTaskId(roster);
        }
        if (resolvedTaskId && (normalizedWtMode || normalizedBaseBranch || existingTask || explicitOrKnownMode)) {
          taskPolicyToRecord = {
            worktree_mode: explicitOrKnownMode || "local",
            base_branch: (explicitOrKnownMode === "new" || normalizedBaseBranch) ? effectiveBase : (existingTask?.base_branch || null)
          };
        }
      } else if (!resolvedTaskId && effectivePack.manifest?.allow_multi_pm && existingPrimaryPmExists) {
        resolvedTaskId = mintNextTaskId(roster);
      }
    }

    assertSinglePmReservation({
      roster,
      pending,
      role: canonicalRole,
      pack: effectivePack,
      taskId: resolvedTaskId,
      seatTier
    });
    const effectiveTier = resolveLaunchSeatTier({
      roster,
      pending,
      role: canonicalRole,
      taskId: resolvedTaskId,
      pack: effectivePack,
      seatTier,
      autoTier: isDevLead || leadMode
    });

    const round = ensureActiveRoundInRoster(roster, { packId, packSource, now });
    const seatId = makeId(`seat_${canonicalRole}`);
    const memberId = makeId("mem");
    const finalDisplayName = chooseDisplayName(roster, {
      role: canonicalRole,
      taskId: resolvedTaskId,
      requestedName: displayName
    });
    const openerRecord = {
      address: ctrl.address,
      member_id: ctrl.member_id || null,
      role: ctrl.role || null,
      session_ref: ctrl.session_ref || null
    };

    const seat = {
      seat_id: seatId,
      role: canonicalRole,
      pack_id: packId,
      seat_role_tier: effectiveTier,
      task_id: resolvedTaskId || null,
      spec_path: specPath || null,
      display_name: finalDisplayName,
      worktree_id: memberWs.worktreeId || null,
      worktree_address: memberWs.address?.worktree || null,
      worktree_path: memberWs.workspaceRoot || null,
      worktree_branch: memberWs.branch || null,
      current_member_id: memberId,
      opened_by: openerRecord,
      next_gen: 2,
      handoff_id: null
    };
    const member = {
      member_id: memberId,
      seat_id: seatId,
      managed: true,
      origin: "joined",
      gen: 1,
      role: canonicalRole,
      candidate_id: cleanCandidateId,
      agent: targetInfo.agent,
      model: targetInfo.model,
      effort: targetInfo.effort,
      pack_id: packId,
      round_id: round.round_id,
      worktree_id: memberWs.worktreeId || null,
      worktree_address: memberWs.address?.worktree || null,
      worktree_path: memberWs.workspaceRoot || null,
      worktree_branch: memberWs.branch || null,
      started_at: now,
      joined_at: now,
      opened_by: openerRecord,
      joined_by: openerRecord,
      requested_surface: targetInfo.surface,
      surface: targetInfo.surface,
      address: targetInfo.deliverable,
      terminal_handle: targetInfo.terminalHandle,
      mail_sender_address: targetInfo.mailSender,
      pty_id: targetInfo.ptyId,
      incarnation_id: targetInfo.incarnationId,
      pane_key: targetInfo.paneKey,
      tab_id: targetInfo.tabId,
      leaf_id: targetInfo.leafId,
      orca_session_id: targetInfo.orcaSessionId,
      ...resolveInitialProviderSession({
        roster,
        homeDir,
        terminalHandle: targetInfo.surface === "terminal" ? targetInfo.terminalHandle : null,
        paneKey: targetInfo.paneKey || null,
        agent: targetInfo.agent || null,
        worktreeId: memberWs.worktreeId || null,
        workspaceRoot: memberWs.workspaceRoot || null,
        orcaSessionId: targetInfo.orcaSessionId || null,
        explicitId: targetInfo.providerSessionId || null,
        explicitPath: targetInfo.providerSessionPath || null,
        explicitAgent: targetInfo.providerSessionAgent || null
      }).fields,
      host_id: targetInfo.hostId,
      work_epoch: 0,
      fresh_worker_per_task: Boolean(prePackConf?.fresh_worker_per_task),
      operation_id: null,
      session_ref: targetInfo.sessionRef,
      status: "active",
      prompt_delivered: true,
      display_synced: true,
      retired_at: null
    };

    roster.seats = roster.seats || {};
    roster.members = roster.members || {};
    roster.seats[seatId] = seat;
    roster.members[memberId] = member;
    if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, targetInfo.deliverable)) {
      delete roster.unmanaged_labels[targetInfo.deliverable];
    }

    let recordedTaskPolicy = null;
    if (taskPolicyToRecord && resolvedTaskId && effectiveTier !== "co") {
      recordedTaskPolicy = upsertTaskPolicyInRoster(roster, {
        taskId: resolvedTaskId,
        packId,
        roundId: round.round_id,
        worktreeMode: taskPolicyToRecord.worktree_mode,
        baseBranch: taskPolicyToRecord.base_branch,
        pmSeatId: seatId
      });
    }

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [round.round_id] });
    return withSessionLogWarning({
      joined: true,
      self_joined: targetInfo.isSelfJoin,
      cold_started: coldStarted,
      seat,
      member,
      round_id: round.round_id,
      session_log_path: round.session_log_path || null,
      orchestration_path: effectivePack.orchestration_path || null,
      role_doc_path: effectivePack.roles?.[canonicalRole]?.path || null,
      ...(recordedTaskPolicy ? { task_policy: recordedTaskPolicy } : {}),
      note: "已将现有面板加入团队角色（保留原窗口，底座不会强行关闭该面板；退出角色请运行 member leave）。"
    }, logRes);
  } finally {
    lock.release();
  }
}

export function leaveMember({
  runtimeDir,
  caller,
  memberId = null,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to leave a role.");
  }
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
    }
    const target = Object.values(roster.members || {}).find(
      (m) =>
        m &&
        m.role !== "router" &&
        m.status !== "retired" &&
        callerMatchesRecord(caller, m, { allowUnpinnedSession: true })
    ) || null;
    if (!target) {
      throw new OrcaTeamError(
        "ERR_MEMBER_NOT_FOUND",
        `Current session "${caller.address}" is not an active member of any business role.`,
        { callerAddress: caller.address }
      );
    }
    if (memberId && memberId !== target.member_id) {
      throw new OrcaTeamError(
        "ERR_UNAUTHORIZED",
        `member leave can only detach your own joined role ("${target.member_id}"); to retire another member, use member close with a verified stop receipt.`,
        { requestedMemberId: memberId, callerMemberId: target.member_id }
      );
    }
    if (target.origin !== "joined") {
      throw new OrcaTeamError(
        "ERR_SPAWNED_MEMBER_USE_CLOSE",
        `Member "${target.member_id}" was spawned by orca-team rather than user-opened; use "member close" to retire it cleanly.`,
        { memberId: target.member_id, origin: target.origin || "spawned" }
      );
    }
    if (target.status === "closing") {
      throw new OrcaTeamError(
        "ERR_MEMBER_CLOSING_IN_PROGRESS",
        `Member "${target.member_id}" is currently closing.`,
        { memberId: target.member_id }
      );
    }
    const seat = target.seat_id ? roster.seats?.[target.seat_id] : null;
    if (target.status === "pending_handoff" || seat?.handoff_id) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_IN_PROGRESS",
        `Member "${target.member_id}" belongs to seat "${target.seat_id}" which is in active handoff "${seat?.handoff_id || "pending"}"; complete handoff instead of leaving.`,
        { memberId: target.member_id, seatId: target.seat_id, handoffId: seat?.handoff_id || null }
      );
    }

    const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
      seatId: target.seat_id || null,
      memberId: target.member_id,
      address: target.address
    });
    const uncertainPackets = findUncertainDeliveriesForMember(runtimeDir, target);
    const uncertainForwards = (target.forwarded_tasks || []).filter((t) => t.status === "in_flight" || t.status === "unknown");
    if (inFlightMail.length > 0 || uncertainPackets.length > 0 || uncertainForwards.length > 0) {
      throw new OrcaTeamError(
        "ERR_MEMBER_MAIL_IN_FLIGHT",
        `Member "${target.member_id}" has in-flight or uncertain outbound delivery(s); wait for delivery to settle before leaving.`,
        {
          memberId: target.member_id,
          inFlightOps: inFlightMail.map((o) => o.op_id),
          uncertainPacketIds: uncertainPackets,
          uncertainForwardIds: uncertainForwards.map((t) => t.forward_id)
        }
      );
    }

    const retiredAt = new Date().toISOString();
    target.status = "retired";
    target.retired_at = retiredAt;
    target.retirement_kind = "joined_left";
    target.window_still_open = true;
    target.exit_evidence = null;
    if (seat && seat.current_member_id === target.member_id) {
      seat.current_member_id = null;
    }

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [target.round_id] });
    return withSessionLogWarning({
      left: true,
      seat_id: target.seat_id,
      member: target,
      retirement_kind: "joined_left",
      window_still_open: true,
      session_log_path: roster.rounds?.[target.round_id]?.session_log_path || null,
      note: "已退出角色并保留当前面板，未关闭窗口；可随时重新 member join 加入其他角色。"
    }, logRes);
  } finally {
    lock.release();
  }
}

export function beginForwardedTask({
  runtimeDir,
  caller,
  memberId,
  subject = "用户任务",
  taskId = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    assertControlCaller(roster, caller, { allowSoftOpen: true, action: "open" });
    const member = roster.members?.[memberId];
    if (!member || member.status !== "active") {
      throw new OrcaTeamError(
        "ERR_RECIPIENT_NOT_ACTIVE",
        `Member "${memberId}" is not active and cannot accept a forwarded task.`,
        { memberId, status: member?.status || "missing" }
      );
    }
    const forwardId = makeId("fwd");
    const now = new Date().toISOString();
    member.work_epoch = (member.work_epoch || 0) + 1;
    member.forwarded_tasks = Array.isArray(member.forwarded_tasks) ? member.forwarded_tasks : [];
    member.forwarded_tasks.push({
      forward_id: forwardId,
      subject: String(subject || "用户任务"),
      task_id: taskId || null,
      status: "in_flight",
      msg_id: null,
      started_at: now,
      updated_at: now
    });
    atomicWriteJson(getRosterPath(runtimeDir), roster);
    return { forward_id: forwardId };
  } finally {
    lock.release();
  }
}

export function finishForwardedTask({
  runtimeDir,
  memberId,
  forwardId,
  status,
  msgId = null,
  errorCode = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const member = roster?.members?.[memberId];
    if (!member || !Array.isArray(member.forwarded_tasks)) return null;
    const entry = member.forwarded_tasks.find((t) => t.forward_id === forwardId);
    if (!entry) return null;
    entry.status = status;
    if (msgId) entry.msg_id = msgId;
    if (errorCode) entry.error_code = errorCode;
    entry.updated_at = new Date().toISOString();
    atomicWriteJson(getRosterPath(runtimeDir), roster);
    return entry;
  } finally {
    lock.release();
  }
}

function verifyChatStopMessage({ runtimeDir, roster, controller, target, stopMsgId, verifiedStopMessage, retireRequestId = null }) {
  if (!stopMsgId || !verifiedStopMessage) {
    throw new OrcaTeamError(
      "ERR_NO_CHAT_CLOSE",
      `Member "${target.member_id}" runs on surface "chat"; Orca has no public chat close command. Collect a short stop-write reply from this chat member and pass --stop-msg-id to logically retire it.`,
      { memberId: target.member_id, surface: target.surface, requiresStopMsgId: true }
    );
  }
  if (verifiedStopMessage.id && verifiedStopMessage.id !== stopMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "stopMsgId does not match verifiedStopMessage.id.");
  }
  if (!mailAddressMatchesRecord(verifiedStopMessage.from, target)) {
    throw new OrcaTeamError(
      "ERR_STOP_SENDER_MISMATCH",
      `Stop reply "${stopMsgId}" came from "${verifiedStopMessage.from}", not chat member "${target.address}".`,
      { memberId: target.member_id, stopMsgId, from: verifiedStopMessage.from, expected: target.address }
    );
  }
  if (!mailAddressMatchesRecord(verifiedStopMessage.to, controller)) {
    throw new OrcaTeamError(
      "ERR_STOP_RECIPIENT_MISMATCH",
      `Stop reply "${stopMsgId}" was addressed to "${verifiedStopMessage.to || "missing"}", not on-duty router "${controller.address}".`,
      { memberId: target.member_id, stopMsgId, to: verifiedStopMessage.to || null, expected: controller.address }
    );
  }
  if (roster.consumed_stop_msg_ids?.[stopMsgId]) {
    throw new OrcaTeamError(
      "ERR_STOP_RECEIPT_REPLAYED",
      `Stop reply "${stopMsgId}" was already consumed for an earlier retirement; collect a fresh stop-write confirmation for "${target.member_id}".`,
      { memberId: target.member_id, stopMsgId }
    );
  }
  const { fields } = parseStructuredReply(verifiedStopMessage.body || "", { strictDuplicates: true });
  if (fields.phase === "blocked" || fields.writes_frozen === "false" || fields.writes_stopped === "false" || fields.detached_writers_stopped === "false") {
    throw new OrcaTeamError(
      "ERR_STOP_CONFIRMATION_MISSING",
      `Stop reply "${stopMsgId}" reports blocked status, ongoing writes, or active detached writers; refusing to retire "${target.member_id}".`,
      { memberId: target.member_id, stopMsgId }
    );
  }
  const writesStopped = fields.writes_frozen === "true" || fields.writes_stopped === "true";
  const detachedStopped = fields.detached_writers_stopped === "true";
  if (!writesStopped || !detachedStopped) {
    throw new OrcaTeamError(
      "ERR_STOP_CONFIRMATION_MISSING",
      `Stop reply "${stopMsgId}" for chat member "${target.member_id}" must explicitly confirm BOTH writes_frozen: true (or writes_stopped: true) AND detached_writers_stopped: true.`,
      { memberId: target.member_id, stopMsgId }
    );
  }

  // Strictly bind retirement reply to THIS member, current generation, current work_epoch (or explicit retire_request_id),
  // OR a delivered formal stop/handoff control packet — never an unrelated historical dispatch packet or stale pre-work reply!
  const expectedEpoch = Number(target.work_epoch || 0);
  if (retireRequestId && fields.retire_request_id !== retireRequestId) {
    throw new OrcaTeamError(
      "ERR_STOP_BINDING_MISSING",
      `Stop reply "${stopMsgId}" must declare exact "retire_request_id: ${retireRequestId}" (got "${fields.retire_request_id || "missing"}").`,
      { memberId: target.member_id, stopMsgId, expectedRequestId: retireRequestId, gotRequestId: fields.retire_request_id || null }
    );
  }
  const boundMember = fields.retire_member || null;
  const boundGenRaw = fields.retire_gen ?? null;
  const boundEpochRaw = fields.retire_epoch ?? null;
  let boundByDeliveredStopPacket = false;
  if (fields.in_reply_to_packet) {
    const snap = readImmutablePacketSnapshot(runtimeDir, fields.in_reply_to_packet);
    if (snap) {
      try {
        const h = parsePacket(snap.raw_packet).header;
        const deliv = readPacketDelivery(runtimeDir, fields.in_reply_to_packet);
        const delivered = Object.values(deliv.stages || {}).some(
          (st) => st.stage === "dispatch" && (st.status === "sent" || st.status === "delivery_held") && st.msg_id
        );
        const isStopControl = h.kind === "handoff" || snap.metadata?.action_id === "retire";
        if (
          delivered &&
          isStopControl &&
          h.to_member === target.member_id &&
          (h.to_gen === undefined || Number(h.to_gen) === Number(target.gen))
        ) {
          boundByDeliveredStopPacket = true;
        }
      } catch {
        boundByDeliveredStopPacket = false;
      }
    }
  }
  const epochOk = expectedEpoch === 0
    ? (boundEpochRaw === null || Number(boundEpochRaw) === 0)
    : (boundEpochRaw !== null && Number(boundEpochRaw) === expectedEpoch);
  const boundByFields =
    boundMember === target.member_id &&
    (boundGenRaw === null || Number(boundGenRaw) === Number(target.gen)) &&
    epochOk;
  if (!boundByFields && !boundByDeliveredStopPacket) {
    throw new OrcaTeamError(
      "ERR_STOP_BINDING_MISSING",
      `Stop reply "${stopMsgId}" must bind this retirement request by declaring "retire_member: ${target.member_id}"` +
        (expectedEpoch > 0 ? ` and "retire_epoch: ${expectedEpoch}"` : "") +
        ` (with matching retire_gen), or replying to a delivered formal stop/handoff control packet targeting this member.`,
      {
        memberId: target.member_id,
        gen: target.gen,
        expectedEpoch,
        stopMsgId,
        gotMember: boundMember,
        gotGen: boundGenRaw,
        gotEpoch: boundEpochRaw
      }
    );
  }
  if (boundGenRaw !== null && Number(boundGenRaw) !== Number(target.gen)) {
    throw new OrcaTeamError(
      "ERR_STOP_BINDING_MISSING",
      `Stop reply "${stopMsgId}" declares retire_gen ${boundGenRaw}, not current generation ${target.gen} for "${target.member_id}".`,
      { memberId: target.member_id, gen: target.gen, stopMsgId, gotGen: boundGenRaw }
    );
  }
  return fields;
}

function resolveCloseTarget(roster, caller, memberId, hasVerifiedStopReceipt) {
  if (!roster) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
  }
  const target = roster.members?.[memberId];
  const seat = target?.seat_id ? roster.seats?.[target.seat_id] : null;
  const ctrl = assertControlCaller(roster, caller, {
    targetSeat: seat,
    targetMember: target,
    hasVerifiedStopReceipt,
    action: "close"
  });
  if ((roster.router && memberId === roster.router.member_id) || (ctrl.member_id && memberId === ctrl.member_id)) {
    throw new OrcaTeamError("ERR_CANNOT_CLOSE_ROUTER", "Controller cannot close its own or the active router session.");
  }
  if (!target) {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${memberId}" not found in roster.`, { memberId });
  }
  if (!target.managed) {
    throw new OrcaTeamError("ERR_UNMANAGED_MEMBER", `Member "${memberId}" is unmanaged; cannot close it.`, { memberId });
  }
  if (target.status === "retired") {
    throw new OrcaTeamError("ERR_MEMBER_ALREADY_RETIRED", `Member "${memberId}" is already retired.`);
  }
  if (target.status === "closing") {
    throw new OrcaTeamError(
      "ERR_MEMBER_CLOSING_IN_PROGRESS",
      `Member "${memberId}" is already closing; refusing concurrent close.`,
      { memberId }
    );
  }
  if (target.status === "pending_handoff" || (seat && seat.handoff_id)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_IN_PROGRESS",
      `Member "${memberId}" belongs to seat "${target.seat_id}" which is in active handoff "${seat?.handoff_id || "pending"}"; use handoff close-old instead of normal member close.`,
      { memberId, seatId: target.seat_id, handoffId: seat?.handoff_id || null }
    );
  }
  if (target.status !== "active" && target.status !== "unverified") {
    throw new OrcaTeamError(
      "ERR_MEMBER_NOT_CLOSABLE",
      `Member "${memberId}" has status "${target.status}" and cannot be closed via normal member close.`,
      { memberId, status: target.status }
    );
  }
  if (target.address === ctrl.address || (roster.router && target.address === roster.router.address)) {
    throw new OrcaTeamError("ERR_CANNOT_CLOSE_ROUTER", "Refusing to close the active controller/router session.");
  }
  return { target, seat, ctrl };
}

function checkCloseWork({ pending, packets, target, ctrl, standbyCheck, dead = false }) {
  const memberId = target.member_id;
  let discardedReadonlyPackets = [];
  let discardedForwardedIds = [];
  // Refuse closing a member while an outbound mail delivery, unknown formal mail, or uncertain forwarded task is unsettled!
  const inFlightMail = findInFlightMail(pending, {
    seatId: target.seat_id || null,
    memberId,
    address: target.address
  });
  const { uncertain: uncertainPackets, active: unfinishedDispatches } = packets;
  const uncertainForwards = (target.forwarded_tasks || []).filter((t) => t.status === "in_flight" || t.status === "unknown");
  if (inFlightMail.length > 0 || uncertainPackets.length > 0 || uncertainForwards.length > 0) {
    throw new OrcaTeamError(
      "ERR_MEMBER_MAIL_IN_FLIGHT",
      `Member "${memberId}" has in-flight or uncertain outbound delivery(s); never treat uncertain delivery as idle.`,
      {
        memberId,
        inFlightOps: inFlightMail.map((o) => o.op_id),
        uncertainPacketIds: uncertainPackets,
        uncertainForwardIds: uncertainForwards.map((t) => t.forward_id)
      }
    );
  }
  if (standbyCheck?.requireStandby) {
    const activeForwards = (target.forwarded_tasks || []).filter((t) => t.status === "delivered" || t.status === "held");
    if ((unfinishedDispatches.length > 0 || activeForwards.length > 0) && !standbyCheck.discardReadonly) {
      throw new OrcaTeamError(
        "ERR_MEMBER_ACTIVE_TASK",
        `Member "${memberId}" already received active task(s) or unfinished dispatch(es); complete, hand off, or pass --discard-readonly to explicitly cancel.`,
        {
          memberId,
          packetIds: unfinishedDispatches,
          forwardedTaskIds: activeForwards.map((t) => t.forward_id)
        }
      );
    }
    if (standbyCheck.discardReadonly && (unfinishedDispatches.length > 0 || activeForwards.length > 0)) {
      const cancelledAt = new Date().toISOString();
      for (const fwd of activeForwards) {
        fwd.status = dead ? "cancelled_by_retirement" : "cancelled_by_reset";
        fwd.cancelled_at = cancelledAt;
        fwd.cancelled_by = ctrl.member_id || ctrl.address;
        fwd.cancel_reason = standbyCheck.reason || "kickoff_reset";
      }
      discardedReadonlyPackets = unfinishedDispatches;
      discardedForwardedIds = activeForwards.map((t) => t.forward_id);
      target.discarded_tasks_audit = Array.isArray(target.discarded_tasks_audit) ? target.discarded_tasks_audit : [];
      target.discarded_tasks_audit.push({
        at: cancelledAt,
        by_member_id: ctrl.member_id || ctrl.address,
        reason: standbyCheck.reason || "kickoff_reset",
        discarded_readonly_packets: discardedReadonlyPackets,
        discarded_forwarded_task_ids: discardedForwardedIds
      });
    }
  }
  return { discardedReadonlyPackets, discardedForwardedIds };
}

// A --dead batch never closes a host window. Obtain independent fresh evidence
// outside the lock, then re-check every seat and generation under a single lock.
export async function closeDeadMembers({
  runtimeDir, orcaClient, workspace, caller, memberIds, standbyCheck, homeDir, sessionDir, lockOptions
}) {
  const single = memberIds.length === 1;
  const before = readRoster(runtimeDir);
  const entries = [];
  const results = new Map();
  const blocked = (id, error) => {
    if (single || !(error instanceof OrcaTeamError)) throw error;
    results.set(id, { member_id: id, outcome: "blocked", ...error.toJSON().error });
  };
  for (const id of memberIds) {
    try {
      const member = resolveCloseTarget(before, caller, id, false).target;
      if (!["terminal", "chat"].includes(member.surface)) {
        throw new OrcaTeamError("ERR_MEMBER_NOT_CLOSABLE", "--dead only applies to terminal and chat members.");
      }
      if (!workspace || workspace.key !== before.workspace_key) {
        throw new OrcaTeamError("ERR_TARGET_WRONG_WORKSPACE", "Cannot verify the member's workspace for --dead.");
      }
      entries.push({ member, workspace: resolveMemberWorkspace(before, member, workspace) });
    } catch (error) {
      blocked(id, error);
    }
  }
  const checks = entries.length ? await verifyMemberAbsences(orcaClient, entries) : new Map();
  const ready = entries.filter(({ member }) => {
    const { error } = checks.get(member);
    if (error) blocked(member.member_id, error);
    return !error;
  });
  const batchResult = () => ({ results: memberIds.map(id => results.get(id)) });
  if (!ready.length) return batchResult();
  const policy = { requireStandby: true, discardReadonly: standbyCheck?.discardReadonly,
    reason: standbyCheck?.reason || "window_already_closed" };
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster, pending } = readConsistentRuntime(runtimeDir);
    const packets = scanPackets(runtimeDir, ready.map(entry => entry.member));
    const retired = [];
    for (const { member, workspace: checkedWorkspace } of ready) {
      const id = member.member_id;
      try {
        const { target, seat, ctrl } = resolveCloseTarget(roster, caller, id, false);
        if (seat?.current_member_id !== id || !isDeepStrictEqual(member, target) ||
            !isDeepStrictEqual(checkedWorkspace, resolveMemberWorkspace(roster, target, workspace))) {
          throw new OrcaTeamError("ERR_TARGET_INSTANCE_MISMATCH", "Member changed during --dead verification. Reconcile and retry.");
        }
        const { discardedReadonlyPackets, discardedForwardedIds } = checkCloseWork({
          pending, packets: packets.get(member), target, ctrl, standbyCheck: policy, dead: true
        });
        target.status = "retired";
        target.retired_at = new Date().toISOString();
        target.retirement_kind = target.origin === "joined" ? "joined_window_already_closed" : "window_already_closed";
        target.retired_by = ctrl.member_id || ctrl.address;
        target.retirement_reason = policy.reason;
        target.absence_evidence = checks.get(member).evidence;
        target.exit_evidence = null;
        delete target.unverified_reason;
        seat.current_member_id = null;
        retired.push(target);
        results.set(id, {
          ...(single ? { member: target } : { member_id: id, outcome: target.status }),
          retirement_kind: target.retirement_kind,
          exit_evidence: null,
          discarded_readonly_packets: discardedReadonlyPackets,
          discarded_forwarded_task_ids: discardedForwardedIds
        });
      } catch (error) {
        blocked(id, error);
      }
    }
    if (retired.length) {
      const save = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: retired.map(t => t.round_id) });
      for (const { member_id: id } of retired) results.set(id, withSessionLogWarning(results.get(id), save));
    }
    return single ? results.get(memberIds[0]) : batchResult();
  } finally {
    lock.release();
  }
}

export async function closeMember({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  memberId,
  stopMsgId = null,
  verifiedStopMessage = null,
  retireRequestId = null,
  dead = false,
  standbyCheck = null,
  independentLiveness = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  let target;
  let prevStatus;
  let opId;
  if (dead) {
    if (stopMsgId || verifiedStopMessage || retireRequestId) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "--dead cannot be combined with a stop receipt or retirement request.");
    }
    return closeDeadMembers({ runtimeDir, orcaClient, workspace, caller, memberIds: [memberId],
      standbyCheck, homeDir, sessionDir, lockOptions });
  }
  let discardedReadonlyPackets = [];
  let discardedForwardedIds = [];
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const { roster, pending } = readConsistentRuntime(runtimeDir);
      const { target: current, seat, ctrl } = resolveCloseTarget(roster, caller, memberId, Boolean(stopMsgId && verifiedStopMessage));
      target = current;
      const packets = scanMemberPackets(runtimeDir, target, { unfinished: Boolean(standbyCheck?.requireStandby) });
      ({ discardedReadonlyPackets, discardedForwardedIds } = checkCloseWork({ pending, packets, target, ctrl, standbyCheck }));
      if (target.surface === "chat") {
        verifyChatStopMessage({ runtimeDir, roster, controller: ctrl, target, stopMsgId, verifiedStopMessage, retireRequestId });
        const retiredAt = new Date().toISOString();
        target.status = "retired";
        target.retired_at = retiredAt;
        target.retirement_kind = "chat_logical_retired";
        target.chat_window_still_open = true;
        target.stop_msg_id = stopMsgId;
        target.exit_evidence = null;
        roster.consumed_stop_msg_ids = roster.consumed_stop_msg_ids || {};
        roster.consumed_stop_msg_ids[stopMsgId] = {
          member_id: target.member_id,
          gen: target.gen,
          retired_at: retiredAt
        };
        if (seat && seat.current_member_id === memberId) {
          seat.current_member_id = null;
        }
        const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [target.round_id] });
        return withSessionLogWarning({
          member: target,
          retirement_kind: "chat_logical_retired",
          chat_window_still_open: true,
          exit_evidence: null,
          note: "已退役，聊天窗仍开（Orca 无 chat close 命令，可按需手动关闭窗口；名册已撤销团队身份且不可再派工）。"
        }, logRes);
      }
      if (target.surface !== "terminal") {
        throw new OrcaTeamError(
          "ERR_NO_CHAT_CLOSE",
          `Member "${memberId}" runs on unsupported surface "${target.surface}".`,
          { memberId, surface: target.surface }
        );
      }
      // Reserve exclusive "closing" status INSIDE the lock BEFORE calling host so dispatch/handoff/close are mutually exclusive!
      prevStatus = target.status;
      target.status = "closing";
      atomicWriteJson(getRosterPath(runtimeDir), roster);

      opId = makeId("op_close");
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "member_close",
        member_id: memberId,
        address: target.address,
        tenure_id: ctrl.tenure_id || null
      });
    } finally {
      lock.release();
    }
  }

  const rejectBeforeClose = (code, message, details) => {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    let logRes;
    try {
      const roster = readRoster(runtimeDir);
      if (roster?.members?.[memberId] && roster.members[memberId].status === "closing") {
        roster.members[memberId].status = prevStatus;
        logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [target.round_id] },
          () => finishPendingOp(runtimeDir, opId));
      } else {
        finishPendingOp(runtimeDir, opId);
      }
    } finally {
      lock.release();
    }
    throw new OrcaTeamError(code, message, withSessionLogWarning(details, logRes));
  };

  // Pre-close live instance identity verification (reject stale/mismatched/reused handles!)
  const targetWs = resolveMemberWorkspace(readRoster(runtimeDir), target, workspace);
  const liveInst = await inspectTerminalInstance(orcaClient, target.address, targetWs);
  if (!liveInst) {
    rejectBeforeClose(
      "ERR_TARGET_INSTANCE_UNVERIFIED",
      `Terminal "${target.address}" was not found live on host before closing; cannot verify exit or close blindly.`,
      { memberId, handle: target.address }
    );
  }
  if (targetWs && !rowBelongsToWorkspace(liveInst, targetWs)) {
    rejectBeforeClose(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Terminal "${target.address}" does not belong to current workspace; refusing to close.`
    );
  }
  if (workspace?.hostId && liveInst.hostId && liveInst.hostId !== workspace.hostId) {
    rejectBeforeClose(
      "ERR_TARGET_WRONG_HOST",
      `Terminal "${target.address}" belongs to host "${liveInst.hostId}", not "${workspace.hostId}"; refusing to close.`
    );
  }
  if (target.session_ref && liveInst.sessionRef && !sessionRefsMatch(target.session_ref, liveInst.sessionRef, { allowUnpinnedSession: !target.orca_session_id })) {
    rejectBeforeClose(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Terminal "${target.address}" session instance ("${liveInst.sessionRef}") no longer matches member "${memberId}" ("${target.session_ref}"); refusing to close.`,
      { memberId, expected: target.session_ref, actual: liveInst.sessionRef }
    );
  }

  let closeReceipt;
  try {
    closeReceipt = await orcaClient.closeTerminal(target.address);
  } catch (err) {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const roster = readRoster(runtimeDir);
      if (roster?.members?.[memberId] && roster.members[memberId].status === "closing") {
        // Close call outcome is unknown -> mark unverified (never blindly back to active!)
        roster.members[memberId].status = "unverified";
        roster.members[memberId].unverified_reason = "close_unconfirmed";
        const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [target.round_id] },
          () => finishPendingOp(runtimeDir, opId));
        if (logRes.session_log_error) err.details = withSessionLogWarning(err.details, logRes);
      } else finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
    throw err;
  }

  const evidence = verifyPositiveStopEvidence({
    handle: target.address,
    expectedPtyId: target.pty_id || liveInst.ptyId,
    expectedIncarnationId: target.incarnation_id || liveInst.incarnationId,
    closeReceipt,
    independentLiveness
  });

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const liveTarget = roster.members[memberId];
    const seat = liveTarget?.seat_id ? roster.seats?.[liveTarget.seat_id] : null;
    assertControlCaller(roster, caller, {
      targetSeat: seat,
      targetMember: liveTarget,
      hasVerifiedStopReceipt: Boolean(stopMsgId && verifiedStopMessage),
      action: "close"
    });
    if (evidence.confirmed) {
      liveTarget.status = "retired";
      liveTarget.retired_at = new Date().toISOString();
      liveTarget.exit_evidence = evidence;
      // Clear seat pointer atomically so retiring a member never triggers seat_points_to_retired_member freeze!
      if (liveTarget.seat_id && roster.seats?.[liveTarget.seat_id]?.current_member_id === memberId) {
        roster.seats[liveTarget.seat_id].current_member_id = null;
      }
    } else {
      liveTarget.status = "unverified";
      liveTarget.unverified_reason = "close_unconfirmed";
      liveTarget.exit_evidence = evidence;
    }
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [liveTarget.round_id] },
      () => finishPendingOp(runtimeDir, opId));
    if (!evidence.confirmed) {
      throw new OrcaTeamError(
        "ERR_STOP_UNCONFIRMED",
        `Terminal close for "${target.address}" did not provide positive stop evidence (${evidence.reason}).`,
        withSessionLogWarning({ memberId, evidence }, logRes)
      );
    }
    return withSessionLogWarning(
      {
        member: liveTarget,
        exit_evidence: evidence,
        ...(discardedReadonlyPackets.length ? { discarded_readonly_packets: discardedReadonlyPackets } : {}),
        ...(discardedForwardedIds.length ? { discarded_forwarded_task_ids: discardedForwardedIds } : {})
      },
      logRes
    );
  } finally {
    lock.release();
  }
}

async function teamLiveRows(orcaClient, workspace, roster) {
  const workspaces = dedupeTeamWorkspaces(workspace, roster);
  const lookup = indexWorkspaces(workspaces);
  const belongs = row => {
    const owner = lookup(row);
    const host = row.executionHostId || row.hostId;
    return owner && (!host || !owner.hostId || host === owner.hostId);
  };
  const { terminals, agents } = await fetchHostLists({ orcaClient, workspaces });
  return { terminals: terminals.filter(t => t.handle && belongs(t)), agents: agents.filter(belongs) };
}

function collectActivePendingSeatIds(runtimeDir) {
  const ids = new Set();
  if (!runtimeDir) return ids;
  try {
    const pending = readPendingOps(runtimeDir);
    for (const op of Object.values(pending?.ops || {})) {
      if (op?.seat_id) ids.add(op.seat_id);
      if (op?.target_seat_id) ids.add(op.target_seat_id);
    }
  } catch {
    // Best-effort read for read-only listing
  }
  try {
    const handoffsDir = path.join(runtimeDir, "handoffs");
    if (fs.existsSync(handoffsDir)) {
      for (const entry of fs.readdirSync(handoffsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".state.json")) continue;
        const rec = readJsonIfExists(path.join(handoffsDir, entry.name), null);
        if (rec && rec.stage !== "completed" && rec.seat_id) {
          ids.add(rec.seat_id);
        }
      }
    }
  } catch {
    // Best-effort read for read-only listing
  }
  return ids;
}

function isRetainedRosterSeat(seat, activePendingSeatIds) {
  if (!seat) return false;
  return Boolean(
    seat.current_member != null ||
    seat.current_member_id ||
    seat.handoff_id ||
    activePendingSeatIds.has(seat.seat_id)
  );
}

export async function listRoster({
  runtimeDir,
  orcaClient = null,
  workspace = null,
  role = null,
  pack = null,
  taskId = null,
  specPath = null,
  includeClosed = true
} = {}) {
  const roster = readRoster(runtimeDir);
  const managedMembers = roster ? Object.values(roster.members || {}) : [];
  const managedAddresses = new Set(
    managedMembers
      .filter((m) => !(m.origin === "joined" && m.status === "retired"))
      .map((m) => m.address)
  );
  const seats = roster ? Object.values(roster.seats || {}) : [];

  const unmanaged = [];
  const liveHostByAddress = new Map();
  let liveTerminalsSnapshot = [];
  let liveAgentsSnapshot = [];
  if (orcaClient && workspace) {
    const { terminals, agents } = await teamLiveRows(orcaClient, workspace, roster);
    const terminalAgents = indexTerminalAgents(agents, { recorded: true });
    const byHandle = indexRows(terminals, t => t.handle);
    liveTerminalsSnapshot = terminals;
    liveAgentsSnapshot = agents;

    // 1. Inspect all team terminals (Home Workspace + active Managed Task Worktrees)
    for (const t of terminals) {
      const tPaneKey = deriveCanonicalPaneKey(t);
      const tRecordedPaneKey = typeof t.recordedPaneKey === "string" && t.recordedPaneKey.trim() ? t.recordedPaneKey.trim() : null;
      const matches = terminalAgents(t);
      const corrAgent = matches.length === 1 ? matches[0] : null;
      const liveOrcaSess = corrAgent?.orcaSessionId
        ? String(corrAgent.orcaSessionId).replace(/^orca_session_id:/, "").trim()
        : null;
      const sessionRef = computeSessionRef({
        surface: "terminal",
        handle: t.handle,
        ptyId: t.ptyId || null,
        incarnationId: t.incarnationId || null,
        paneKey: tRecordedPaneKey || tPaneKey || deriveCanonicalPaneKey(corrAgent) || null,
        tabId: t.tabId || corrAgent?.tabId || null,
        leafId: t.leafId || corrAgent?.leafId || null,
        orcaSessionId: liveOrcaSess
      });
      const deliverable = isTerminalLive(t) && matches.length <= 1 && byHandle(t.handle).length === 1;
      liveHostByAddress.set(t.handle, {
        live: deliverable,
        session_ref: sessionRef,
        orca_session_id: liveOrcaSess,
        agent: t.agentIdentity || corrAgent?.agent || null
      });

      if (managedAddresses.has(t.handle)) continue;
      const agentId = t.agentIdentity || corrAgent?.agent || null;
      if (!agentId) continue; // exclude plain shells & dev servers

      const savedLabel = roster?.unmanaged_labels?.[t.handle] || null;
      const labelMatchesInstance = Boolean(savedLabel && savedLabel.session_ref === sessionRef);

      unmanaged.push({
        address: t.handle,
        display_name: t.title || t.handle,
        model: corrAgent?.model || null, effort: corrAgent?.effort || null,
        surface: "terminal",
        managed: false,
        agent: agentId,
        session_ref: sessionRef,
        orca_session_id: liveOrcaSess,
        deliverable,
        role: labelMatchesInstance ? savedLabel.role : null,
        task_id: labelMatchesInstance ? savedLabel.task_id : null,
        label_stale: Boolean(savedLabel && !labelMatchesInstance)
      });
    }

    // 2. Discover manually opened native Chat agents & track live Chat sessions
    const chats = agents.filter(a => (a.kind || a.surface) === "chat" && a.orcaSessionId);
    const chatsBySession = indexRows(chats, a => a.orcaSessionId.replace(/^orca_session_id:/, ""));
    for (const a of chats) {
      const bare = a.orcaSessionId.replace(/^orca_session_id:/, "");
      const addr = `orca_session_id:${bare}`;
      const sessionRef = computeSessionRef({ surface: "chat", orcaSessionId: bare });
      const duplicateLocation = chatsBySession(bare).length > 1;
      const deliverable =
        a.sleeping !== true &&
        !duplicateLocation &&
        String(a.agent || "").toLowerCase() !== "hermes";
      liveHostByAddress.set(addr, {
        live: deliverable,
        session_ref: sessionRef,
        orca_session_id: bare,
        agent: a.agent || a.agentIdentity || null
      });
      if (managedAddresses.has(addr)) continue;

      const savedLabel = roster?.unmanaged_labels?.[addr] || null;
      const labelMatchesInstance = Boolean(savedLabel && savedLabel.session_ref === sessionRef);

      unmanaged.push({
        address: addr,
        display_name: a.title || a.name || addr,
        model: a.model || null, effort: a.effort || null,
        surface: "chat",
        managed: false,
        agent: a.agent || a.agentIdentity || null,
        session_ref: sessionRef,
        orca_session_id: bare,
        deliverable,
        duplicate_location: duplicateLocation,
        role: labelMatchesInstance ? savedLabel.role : null,
        task_id: labelMatchesInstance ? savedLabel.task_id : null,
        label_stale: Boolean(savedLabel && !labelMatchesInstance)
      });
    }
  }

  const filterPack = role ? (pack?.manifest?.role_aliases ? pack : loadPackSafe(selectedPackId(pack, roster))) : null;
  const canonicalRole = role ? canonicalSeatRole(role, filterPack, roster) : null;
  function matchesRole(stored) {
    if (!canonicalRole) return true;
    const key = typeof stored === "string" ? stored.trim().toLowerCase() : "";
    return isRoleName(key) && normalizePackRole(filterPack, key).role === canonicalRole;
  }
  const filteredSeats = seats.filter((s) => {
    if (!matchesRole(s.role)) return false;
    if (taskId && s.task_id !== taskId) return false;
    if (specPath && s.spec_path !== specPath) return false;
    return true;
  });

  const filteredUnmanaged = unmanaged.filter((u) => {
    if (!matchesRole(u.role)) return false;
    if (taskId && u.task_id !== taskId) return false;
    return true;
  });

  const enrichMember = (mem) => {
    if (!mem) return null;
    if (!orcaClient || !workspace) return mem;
    const liveInfo = liveHostByAddress.get(mem.address) || null;
    return {
      ...mem,
      live_on_host: Boolean(liveInfo?.live),
      live_session_ref: liveInfo?.session_ref || null,
      live_orca_session_id: liveInfo?.orca_session_id || null
    };
  };

  const hostVerified = Boolean(orcaClient && workspace);
  const reclaimCandidates = hostVerified
    ? findReclaimCandidates({
        roster,
        workspace,
        liveTerminals: liveTerminalsSnapshot,
        liveAgents: liveAgentsSnapshot
      }).filter((cand) => {
        if (!matchesRole(cand.role)) return false;
        if (taskId && cand.task_id !== taskId) return false;
        return true;
      })
    : [];
  const routerLiveInfo = roster?.router && hostVerified ? (liveHostByAddress.get(roster.router.address) || null) : null;
  const routerStatus = !roster?.router
    ? "unbound"
    : (!hostVerified ? "unverifiable" : (routerLiveInfo?.live ? "active" : "offline"));

  const enrichedSeats = filteredSeats.map((s) => ({
    ...s,
    current_member: enrichMember(roster?.members?.[s.current_member_id] || null)
  }));
  const activePendingSeatIds = collectActivePendingSeatIds(runtimeDir);
  const activeOrPendingSeats = enrichedSeats.filter((s) => isRetainedRosterSeat(s, activePendingSeatIds));
  const totalSeatCount = enrichedSeats.length;
  const archivedSeatCount = totalSeatCount - activeOrPendingSeats.length;
  const visibleSeats = includeClosed ? enrichedSeats : activeOrPendingSeats;
  const omittedVacantSeatCount = includeClosed ? 0 : archivedSeatCount;

  return {
    workspace_key: roster?.workspace_key || workspace?.key || null,
    router_status: routerStatus,
    router_address: roster?.router?.address || null,
    router: roster?.router
      ? {
          ...roster.router,
          ...(hostVerified
            ? {
                live_on_host: Boolean(routerLiveInfo?.live),
                live_session_ref: routerLiveInfo?.session_ref || null
              }
            : {})
        }
      : null,
    total_seat_count: totalSeatCount,
    archived_seat_count: archivedSeatCount,
    omitted_vacant_seat_count: omittedVacantSeatCount,
    seats: visibleSeats,
    unmanaged: filteredUnmanaged,
    reclaim_candidates: reclaimCandidates,
    host_verified: hostVerified,
    disambiguation:
      visibleSeats.length + filteredUnmanaged.length === 1
        ? "unique"
        : visibleSeats.length + filteredUnmanaged.length === 0
          ? "none"
          : "ambiguous"
  };
}

export async function labelUnmanaged({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  address,
  role = null,
  pack = null,
  taskId = null,
  note = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const discovered = await listRoster({ runtimeDir, orcaClient, workspace });
  const target = discovered.unmanaged.find((u) => u.address === address);
  if (!target) {
    throw new OrcaTeamError(
      "ERR_UNMANAGED_NOT_FOUND",
      `Unmanaged workspace agent "${address}" was not found among live sessions in this workspace.`,
      { address }
    );
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const { roster } = readConsistentRuntime(runtimeDir);
    assertControlCaller(roster, caller, { action: "roster_manage" });
    roster.unmanaged_labels = roster.unmanaged_labels || {};
    const round = ensureActiveRoundInRoster(roster);
    roster.unmanaged_labels[address] = {
      address,
      round_id: round.round_id, pack_id: pack?.pack_id || round.pack_id,
      display_name: target.display_name, agent: target.agent, model: target.model, effort: target.effort,
      surface: target.surface, orca_session_id: target.orca_session_id,
      session_ref: target.session_ref,
      role: role ? canonicalSeatRole(role, pack, roster) : null,
      task_id: taskId || null,
      note: note || "用户手开会话（非托管）",
      labeled_at: new Date().toISOString()
    };
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir });
    return withSessionLogWarning(roster.unmanaged_labels[address], logRes);
  } finally {
    lock.release();
  }
}

export async function reconcileRoster({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  clearSafeDeadPendingOps = true,
  isPidAlive,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const preRoster = readRoster(runtimeDir);
  const preHostFingerprints = captureRosterFingerprints(preRoster);
  const { terminals: liveTerminals, agents: liveAgents } = await teamLiveRows(orcaClient, workspace, preRoster);
  const byHandle = indexRows(liveTerminals, t => t.handle);
  const byPty = indexRows(liveTerminals, t => t.ptyId);
  const terminalAgents = indexTerminalAgents(liveAgents);
  const chatsBySession = indexRows(liveAgents.filter(a => (a.kind || a.surface) === "chat"),
    a => a.orcaSessionId?.replace(/^orca_session_id:/, ""));

  let report;
  let logRes;
  let expectedSyncFingerprints = preHostFingerprints;
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    assertControlCaller(roster, caller, { action: "roster_manage" });
    if (!isDeepStrictEqual(dedupeTeamWorkspaces(workspace, preRoster), dedupeTeamWorkspaces(workspace, roster))) {
      throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Team worktrees changed during reconciliation. Retry with fresh listings.");
    }

    report = {
      restored: [],
      auto_rebound: [],
      marked_unverified: [],
      still_unverified: [],
      reclaim_candidates: [],
      cleared_dead_ops: [],
      retained_ambiguous_ops: []
    };

    const knownAddresses = new Set(Object.values(roster.members || {}).map((m) => m.address).filter(Boolean));
    const unknownLiveTerminals = liveTerminals.filter((t) => t.agentIdentity && !knownAddresses.has(t.handle));
    const activePendingOps = Object.values(readPendingOps(runtimeDir).ops || {});
    const isReservedByActiveResume = (mem) =>
      activePendingOps.some(
        (op) =>
          op &&
          op.kind === "member_resume" &&
          op.launch_outcome !== "unknown" &&
          ((mem.member_id && op.member_id === mem.member_id) ||
            (mem.seat_id && op.seat_id && op.seat_id === mem.seat_id) ||
            (mem.address && op.address && op.address === mem.address))
      );
    const activeRound = ensureActiveRoundInRoster(roster);
    const dirtyRounds = new Set([activeRound.round_id]);

    for (const mem of Object.values(roster.members || {})) {
      const isTerminalRouter = Boolean(roster.router && mem.member_id === roster.router.member_id && mem.surface === "terminal");
      if (mem.status === "retired" || (!mem.managed && !isTerminalRouter)) continue;
      // Honor active member_resume reservation: never mutate/pin the reserved endpoint mid-resume!
      if (isReservedByActiveResume(mem)) continue;
      let sameInstance = false;
      let matchedTerm = null;
      if (mem.surface === "terminal") {
        const possible = new Set([...byHandle(mem.address), ...byPty(mem.pty_id)]);
        const matches = [...possible].filter((t) => {
          if (mem.pty_id && mem.incarnation_id && t.ptyId && t.incarnationId) {
            return t.ptyId === mem.pty_id && t.incarnationId === mem.incarnation_id;
          }
          const tPaneKey = deriveCanonicalPaneKey(t);
          if (mem.pane_key && tPaneKey) {
            return t.handle === mem.address && tPaneKey === mem.pane_key;
          }
          return t.handle === mem.address;
        });

        const linked = matches.length === 1 ? terminalAgents(matches[0]) : [];
        if (matches.length === 1 && linked.length <= 1 && isTerminalLive(matches[0])) {
          matchedTerm = matches[0];
          const targetWorkspace = resolveMemberWorkspace(roster, mem, workspace);
          const tPaneKey = deriveCanonicalPaneKey(matchedTerm);
          const corrAgent = linked[0];
          const liveInst = { ...matchedTerm, paneKey: tPaneKey, orcaSessionId: corrAgent?.orcaSessionId ?? null,
            hostId: matchedTerm.executionHostId || matchedTerm.hostId };
          liveInst.sessionRef = computeSessionRef(liveInst);
          try {
            const result = verifyAndPinMemberLiveInstance({ member: mem, liveInst, workspace: targetWorkspace });
            if (result.pinned) for (const id of memberRoundIds(roster, mem)) dirtyRounds.add(id);
            if (isTerminalRouter) {
              verifyAndPinMemberLiveInstance({ member: roster.router, liveInst, workspace });
            }
            sameInstance = true;
          } catch (err) {
            if (!["ERR_SESSION_IDENTITY_DRIFT", "ERR_TARGET_INSTANCE_MISMATCH", "ERR_TARGET_WRONG_HOST", "ERR_TARGET_WRONG_WORKSPACE"].includes(err.code)) throw err;
          }
        }

        // The on-duty router is pinned here but is not a managed seat.
        if (isTerminalRouter) continue;
      } else if (mem.surface === "chat") {
        const bareId = (mem.address || "").replace(/^orca_session_id:/, "");
        const matches = chatsBySession(bareId);
        sameInstance = matches.length === 1 && matches[0].sleeping !== true &&
          rowBelongsToWorkspace(matches[0], resolveMemberWorkspace(roster, mem, workspace));
      } else {
        continue;
      }

      if (!sameInstance && mem.status === "active") {
        mem.status = "unverified";
        mem.unverified_reason = "host_unavailable";
        report.marked_unverified.push(mem.member_id);
      } else if (mem.status === "unverified") {
        // Seeing the process again proves liveness, not delivery of its standby prompt.
        if (sameInstance && mem.unverified_reason === "host_unavailable" && mem.prompt_delivered !== false) {
          mem.status = "active";
          delete mem.unverified_reason;
          if (matchedTerm) {
            mem.address = matchedTerm.handle;
            mem.terminal_handle = matchedTerm.handle;
          }
          report.restored.push(mem.member_id);
        } else {
          report.still_unverified.push(mem.member_id);
        }
      }
    }

    if (clearSafeDeadPendingOps) {
      const pending = readPendingOps(runtimeDir);
      const checkAlive = isPidAlive || ((pid) => {
        try { process.kill(pid, 0); return "alive"; } catch (e) { return e.code === "ESRCH" ? "dead" : "unverifiable"; }
      });
      for (const [opId, op] of Object.entries(pending.ops || {})) {
        if (op.hostname && op.hostname !== os.hostname()) continue;
        const canReconcileResumeUnknown = op.kind === "member_resume" && op.launch_outcome === "unknown";
        if (checkAlive(op.pid) === "dead" || canReconcileResumeUnknown) {
          const isSpawnOp = op.kind === "member_spawn" || op.kind === "handoff_spawn_successor";
          const newResumeHandleLive = Boolean(op.new_handle && byHandle(op.new_handle).some((t) => isTerminalLive(t)));
          const isUncertainResumeOp = op.kind === "member_resume" && (newResumeHandleLive || unknownLiveTerminals.length > 0);
          const isCrossTableHandoff = op.kind === "handoff_prepare" || op.kind === "handoff_complete" || op.kind === "handoff_finalize_stop";
          if (op.recovery_operation_id || isUncertainResumeOp || (isSpawnOp && unknownLiveTerminals.length > 0 && !roster.members?.[op.member_id || op.new_member_id])) {
            report.retained_ambiguous_ops.push({
              op_id: opId,
              kind: op.kind,
              recovery_operation_id: op.recovery_operation_id || null,
              unknown_live_handles: unknownLiveTerminals.map((t) => t.handle)
            });
          } else if (isCrossTableHandoff) {
            // Only clear dead cross-table handoff ops if roster and handoff state actually agree!
            const hoFile = op.handoff_id ? path.join(runtimeDir, "handoffs", `${op.handoff_id}.state.json`) : null;
            const hoState = hoFile && fs.existsSync(hoFile) ? readJsonIfExists(hoFile, null) : null;
            const isRouterHo = hoState?.target_kind === "router" || op.target_kind === "router";
            const seat = !isRouterHo && op.seat_id ? roster.seats?.[op.seat_id] : null;
            let consistent = false;
            if (hoState && isRouterHo) {
              if (hoState.stage === "completed") {
                consistent = !roster.router_handoff_id && roster.router?.member_id === hoState.new_member_id;
              } else if (hoState.stage === "retired_no_reopen") {
                consistent = !roster.router_handoff_id && roster.router === null;
              } else {
                consistent = roster.router_handoff_id === op.handoff_id;
              }
            } else if (hoState && seat) {
              if (hoState.stage === "completed") {
                consistent = !seat.handoff_id && seat.current_member_id === hoState.new_member_id;
              } else if (hoState.stage === "retired_no_reopen") {
                consistent = !seat.handoff_id && seat.current_member_id === null;
              } else {
                consistent = seat.handoff_id === op.handoff_id;
              }
            }
            if (!consistent) {
              report.retained_ambiguous_ops.push({
                op_id: opId,
                kind: op.kind,
                handoff_id: op.handoff_id || null,
                reason: "cross_table_state_still_inconsistent"
              });
            } else {
              finishPendingOp(runtimeDir, opId);
              report.cleared_dead_ops.push(opId);
            }
          } else if (op.kind === "handoff_verify_mail") {
            const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(op.handoff_id, "handoff_id")}.state.json`);
            const ho = readJsonIfExists(hoPath, null);
            if (ho?.stage === "verify_mail_sending" && ho.verify_mail_op_id === opId) {
              // The host may already have delivered the mail. Only its original request ID can be replayed.
              ho.stage = "verify_mail_unknown";
              ho.verify_retry_request_id ??= op.retry_request_id || null;
              delete ho.verify_mail_op_id;
              ho.updated_at = new Date().toISOString();
              atomicWriteJson(hoPath, ho);
            }
            finishPendingOp(runtimeDir, opId);
            report.cleared_dead_ops.push(opId);
          } else if (op.kind === "mail_delivery" && op.packet_id && op.stage && (op.caller_key || op.caller)) {
            // Crashed in-flight mail send -> transition delivery stage from in_flight to unknown (NEVER allow fresh resend!)
            const deliv = readPacketDelivery(runtimeDir, op.packet_id);
            const key = `${op.stage}:${op.caller_key || op.caller}`;
            if (deliv.stages?.[key]?.status === "in_flight") {
              deliv.stages[key].status = "unknown";
              deliv.stages[key].updated_at = new Date().toISOString();
              atomicWriteJson(safeJoinUnder(runtimeDir, "deliveries", `${validateSafeId(op.packet_id, "packet_id")}.json`), deliv);
            }
            if (op.handoff_control_id) {
              const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(op.handoff_control_id, "handoff_id")}.state.json`);
              const hoState = readJsonIfExists(hoPath, null);
              if (hoState && hoState.stop_packet_id === op.packet_id && hoState.stop_control_delivery_status === "in_flight") {
                hoState.stop_control_delivery_status = "unknown";
                hoState.updated_at = new Date().toISOString();
                atomicWriteJson(hoPath, hoState);
              }
            }
            finishPendingOp(runtimeDir, opId);
            report.cleared_dead_ops.push(opId);
          } else if (op.kind === "member_close" && op.member_id) {
            const mem = roster.members?.[op.member_id];
            if (mem && mem.status === "closing") {
              mem.status = "unverified";
              mem.unverified_reason = "close_unconfirmed";
              report.marked_unverified.push(mem.member_id);
            }
            finishPendingOp(runtimeDir, opId);
            report.cleared_dead_ops.push(opId);
          } else {
            finishPendingOp(runtimeDir, opId);
            report.cleared_dead_ops.push(opId);
          }
        }
      }
    }

    report.reclaim_candidates = findReclaimCandidates({
      roster,
      workspace,
      liveTerminals,
      liveAgents
    });

    for (const id of [...report.restored, ...report.marked_unverified]) dirtyRounds.add(roster.members[id].round_id);
    // Preserve pre-host-query fingerprints for members whose address changed concurrently,
    // while updating fingerprints for members whose status reconcile itself legitimately updated.
    expectedSyncFingerprints = new Map(preHostFingerprints);
    for (const [mid, mem] of Object.entries(roster.members || {})) {
      if (!mem) continue;
      const preMem = preRoster?.members?.[mid] || null;
      if (preMem && preMem.address === mem.address) {
        expectedSyncFingerprints.set(mid, endpointFingerprint(mem));
      }
    }
    logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [...dirtyRounds] });
  } finally {
    lock.release();
  }

  // Auto-rebind any active/unverified member or router whose pinned `orca_session_id`
  // uniquely moved to a new live terminal in the same worktree/host (reusing already-fetched host rows!).
  const syncRes = await autoSyncAndRebindTeamFromHost({
    runtimeDir,
    workspace,
    orcaClient,
    terminals: liveTerminals,
    agents: liveAgents,
    expectedFingerprints: expectedSyncFingerprints,
    homeDir,
    sessionDir,
    allowRebind: true,
    allowRename: true,
    lockOptions
  });
  if (syncRes.rebound.length > 0) {
    const reboundIds = new Set(syncRes.rebound.map((r) => r.member_id));
    report.auto_rebound = syncRes.rebound.map((r) => ({
      member_id: r.member_id,
      seat_id: r.seat_id,
      role: r.role,
      is_router: r.is_router,
      old_address: r.old_address,
      new_address: r.new_address,
      orca_session_id: r.orca_session_id,
      provider_session_id: r.provider_session_id,
      reason: r.reason
    }));
    report.marked_unverified = report.marked_unverified.filter((id) => !reboundIds.has(id));
    report.still_unverified = report.still_unverified.filter((id) => !reboundIds.has(id));
    report.reclaim_candidates = report.reclaim_candidates.filter((c) => !reboundIds.has(c.member_id));
    for (const r of syncRes.rebound) {
      if (!r.is_router && !report.restored.includes(r.member_id)) {
        report.restored.push(r.member_id);
      }
    }
  }
  return withSessionLogWarning(report, logRes, ...(syncRes.rebound.map((r) => r.logRes).filter(Boolean)));
}

function findUncertainDeliveriesForMember(runtimeDir, member) {
  return scanMemberPackets(runtimeDir, member, { unfinished: false }).uncertain;
}

export function hasCompletedDispatch(delivery, snapshot, member) {
  const stages = delivery.stages || {};
  const completion = stages[`completed:member:${member.member_id}:g${member.gen ?? 1}`]
    ?? stages[`completed:${member.address}`]
    ?? (member.mail_sender_address && stages[`completed:${member.mail_sender_address}`]);
  if (!completion?.msg_id && !delivery.accepted_receipts?.completed) return false;
  const required = requiredSkillsForVerification(snapshot?.metadata?.skill_entries || []);
  return required.length === 0 || completion?.meta?.skill_evidence_verified === true;
}

export function findUnfinishedDispatchesForMember(runtimeDir, member) {
  return scanMemberPackets(runtimeDir, member, { uncertain: false }).active;
}

function scanMemberPackets(runtimeDir, member, { uncertain = true, unfinished = true } = {}) {
  return scanPackets(runtimeDir, [member], { uncertain, unfinished }).get(member);
}

function scanPackets(runtimeDir, members, { uncertain = true, unfinished = true } = {}) {
  const packetsDir = path.join(runtimeDir, "packets");
  const results = new Map();
  const byId = new Map();
  const byAddress = new Map();
  for (const member of members) {
    results.set(member, { uncertain: [], active: [] });
    byId.set(member.member_id, member);
    for (const address of memberKnownAddresses(member)) {
      if (!byAddress.has(address)) byAddress.set(address, []);
      byAddress.get(address).push(member);
    }
  }
  if (!results.size || !fs.existsSync(packetsDir)) return results;
  for (const name of fs.readdirSync(packetsDir)) {
    if (!name.endsWith(".json")) continue;
    const pid = name.slice(0, -5);
    const snap = readImmutablePacketSnapshot(runtimeDir, pid);
    if (!snap) continue;
    let parsed;
    try {
      parsed = parsePacket(snap.raw_packet);
    } catch {
      continue;
    }
    const h = parsed.header;
    const targets = h.to_member ? [byId.get(h.to_member)].filter(Boolean) : byAddress.get(h.to_address);
    if (!targets?.length) continue;
    // An uncertain delivery blocks retirement across generations. Only a
    // confirmed dispatch to this generation can be explicitly discarded.
    const checkUncertain = uncertain && ["dispatch", "review", "handoff", "skill_check"].includes(h.kind);
    const checkActive = unfinished && ["dispatch", "review"].includes(h.kind);
    if (!checkUncertain && !checkActive) continue;
    const delivery = readPacketDelivery(runtimeDir, pid);
    const stages = Object.values(delivery.stages || {}).filter(st => st.stage === "dispatch");
    const unknown = checkUncertain && stages.some(st => st.status === "in_flight" || st.status === "unknown");
    const delivered = checkActive && stages.some(st => st.status === "sent" || st.status === "delivery_held");
    for (const member of targets) {
      const result = results.get(member);
      if (unknown) result.uncertain.push(pid);
      if (delivered && (h.to_gen === undefined || h.to_gen === member.gen) && !hasCompletedDispatch(delivery, snap, member)) {
        result.active.push(pid);
      }
    }
  }
  return results;
}

export async function resetWorkspaceRoster({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  seatIds = [],
  roundId = null,
  discardReadonly = false,
  reason = "kickoff_reset",
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  let targetRoundId;
  let candidateMembers = [];
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const { roster } = readConsistentRuntime(runtimeDir);
      const ctrl = assertControlCaller(roster, caller, { action: "roster_manage" });
      targetRoundId = roundId || roster.active_round_id || null;
      const seatFilter = seatIds.length > 0 ? new Set(seatIds) : null;

      for (const seat of Object.values(roster.seats || {})) {
        if (seatFilter && !seatFilter.has(seat.seat_id)) continue;
        const member = seat.current_member_id ? roster.members?.[seat.current_member_id] : null;
        if (!member || !member.managed) continue;
        if (member.origin === "joined") continue;
        if (roster.router && member.member_id === roster.router.member_id) continue;
        if (ctrl.member_id && member.member_id === ctrl.member_id) continue;
        if (targetRoundId && member.round_id && member.round_id !== targetRoundId) continue;
        if (!["active", "unverified", "pending_handoff"].includes(member.status)) continue;
        candidateMembers.push({ seat: structuredClone(seat), member: structuredClone(member) });
      }
    } finally {
      lock.release();
    }
  }

  const results = [];
  for (const { seat, member } of candidateMembers) {
    try {
      // Perform all standby/in-flight/forwarded-task checks AND close reservation atomically inside closeMember's lock!
      const closed = await closeMember({
        runtimeDir,
        orcaClient,
        workspace,
        caller,
        memberId: member.member_id,
        standbyCheck: {
          requireStandby: true,
          discardReadonly: Boolean(discardReadonly),
          reason
        },
        homeDir,
        sessionDir,
        lockOptions
      });
      results.push({
        seat_id: seat.seat_id,
        member_id: member.member_id,
        role: member.role,
        surface: member.surface,
        outcome: "retired",
        discarded_readonly_packets: closed.discarded_readonly_packets || [],
        discarded_forwarded_task_ids: closed.discarded_forwarded_task_ids || [],
        exit_evidence: closed.exit_evidence
      });
    } catch (err) {
      if (err.code === "ERR_HANDOFF_IN_PROGRESS") {
        results.push({
          seat_id: seat.seat_id,
          member_id: member.member_id,
          role: member.role,
          surface: member.surface,
          outcome: "blocked_by_handoff",
          detail: err.message
        });
      } else if (err.code === "ERR_MEMBER_MAIL_IN_FLIGHT") {
        results.push({
          seat_id: seat.seat_id,
          member_id: member.member_id,
          role: member.role,
          surface: member.surface,
          outcome: "blocked_by_in_flight_mail",
          in_flight_ops: err.details?.inFlightOps || [],
          uncertain_forward_ids: err.details?.uncertainForwardIds || [],
          detail: err.message
        });
      } else if (err.code === "ERR_MEMBER_ACTIVE_TASK") {
        results.push({
          seat_id: seat.seat_id,
          member_id: member.member_id,
          role: member.role,
          surface: member.surface,
          outcome: "blocked_by_active_task",
          packet_ids: err.details?.packetIds || [],
          forwarded_task_ids: err.details?.forwardedTaskIds || [],
          detail: err.message
        });
      } else if (err.code === "ERR_NO_CHAT_CLOSE") {
        results.push({
          seat_id: seat.seat_id,
          member_id: member.member_id,
          role: member.role,
          surface: "chat",
          outcome: "requires_stop_reply",
          detail: `Chat member "${member.member_id}" requires a bound stop-write reply and "member close --member ${member.member_id} --stop-msg-id <msg>" to logically retire.`
        });
      } else {
        results.push({
          seat_id: seat.seat_id,
          member_id: member.member_id,
          role: member.role,
          surface: member.surface,
          outcome: "close_failed",
          code: err.code || "ERR_CLOSE_FAILED",
          detail: err.message
        });
      }
    }
  }

  // Invalidate kickoff confirmations so opening NEW members requires a fresh confirmed table,
  // while preserving surviving active members' effective fresh_worker_per_task policies!
  let logRes = null;
  let invalidatedConfirmationId = null;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const roster = readRoster(runtimeDir);
      const ctrl = assertControlCaller(roster, caller, { action: "roster_manage" });
      invalidatedConfirmationId = roster.kickoff_confirmation?.confirmation_id || null;

      // Capture active_worker_policies for any pack that still has surviving non-retired managed members.
      const survivingPacks = new Set();
      for (const mem of Object.values(roster.members || {})) {
        if (!mem.managed || (roster.router && mem.member_id === roster.router.member_id) || mem.status === "retired") continue;
        const seat = mem.seat_id ? roster.seats?.[mem.seat_id] : null;
        const pid = seat?.pack_id || mem.pack_id || roster.active_orchestration?.id || "default";
        survivingPacks.add(pid);
      }
      const nextPolicies = {};
      for (const pid of survivingPacks) {
        const existingConf = roster.kickoff_confirmations?.[pid] ||
          (roster.kickoff_confirmation?.pack_id === pid ? roster.kickoff_confirmation : null);
        const existingPolicy = roster.active_worker_policies?.[pid];
        if (existingConf) {
          nextPolicies[pid] = {
            fresh_worker_per_task: Boolean(existingConf.fresh_worker_per_task),
            updated_at: existingConf.confirmed_at || new Date().toISOString()
          };
        } else if (existingPolicy) {
          nextPolicies[pid] = existingPolicy;
        }
      }
      roster.active_worker_policies = nextPolicies;

      roster.kickoff_confirmation = null;
      roster.kickoff_confirmations = {};
      if (targetRoundId && roster.rounds?.[targetRoundId]) {
        roster.rounds[targetRoundId].kickoff_confirmation = null;
      }
      roster.last_reset = {
        at: new Date().toISOString(),
        by: ctrl.member_id || ctrl.address,
        reason,
        round_id: targetRoundId,
        invalidated_confirmation_id: invalidatedConfirmationId
      };
      const dirtyRounds = targetRoundId ? [targetRoundId] : [];
      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: dirtyRounds });
    } finally {
      lock.release();
    }
  }

  return withSessionLogWarning({
    round_id: targetRoundId,
    reason,
    invalidated_confirmation_id: invalidatedConfirmationId,
    kickoff_confirmation_cleared: true,
    retired_count: results.filter((r) => r.outcome === "retired").length,
    blocked_count: results.filter((r) => r.outcome !== "retired").length,
    results
  }, logRes);
}
