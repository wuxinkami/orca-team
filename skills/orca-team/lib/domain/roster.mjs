import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { OrcaTeamError } from "../errors.mjs";
import { verifyLaunchReceipt, verifyPositiveStopEvidence, verifyRenameReceipt } from "../orca-cli.mjs";
import { validateLaunchPreferences } from "../orca/capabilities.mjs";
import { computeSessionRef, deriveCanonicalPaneKey, inspectTerminalInstance, isTerminalLive, rowBelongsToWorkspace, sessionRefsMatch } from "../workspace.mjs";
import {
  acquireLaunchLock,
  acquireWorkspaceLock,
  assertRuntimeConsistent,
  atomicWriteJson,
  beginPendingOp,
  finishPendingOp,
  readJsonIfExists,
  readPendingOps,
  safeJoinUnder,
  validateSafeId
} from "../lock.mjs";
import { readPacketDelivery, reconcileEarlyReceipts } from "../protocol/delivery.mjs";
import { getClaimsPath, readWriteClaims } from "../runtime/claim-store.mjs";
import { normalizeWorkspacePath } from "../core/paths.mjs";
import { verifyAndPinMemberLiveInstance } from "./session-sync.mjs";
import { ensureActiveRoundInRoster, memberRoundIds, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";

import { assertOnDutySecretary, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
export { assertOnDutySecretary, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
export { inspectTerminalInstance, rowBelongsToWorkspace } from "../orca/identity.mjs";
export { syncMemberSessionFromHost, verifyAndPinMemberLiveInstance } from "./session-sync.mjs";

import { buildMinimalLaunchPrompt, loadBuiltinPack, normalizePackRole } from "../packs/registry.mjs";
import { isRoleName } from "../packs/manifest.mjs";
export { buildMinimalLaunchPrompt } from "../packs/registry.mjs";
import { assertSinglePmReservation, resolveLaunchSeatTier, resolvePolicyPack, selectedPackId } from "./policy.mjs";
export { delegatePmTask, revokePmDelegation } from "./policy.mjs";

const ROLE_LABELS = {
  secretary: "秘书",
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
      "Hermes Chat cannot execute Orca commands as itself in Orca v1.4.290 and cannot hold the on-duty secretary role."
    );
  }
}

/**
 * Checks whether any live in-flight normal mail delivery targets this seat/member/address.
 * Prevents `handoff prepare` or `member close` from interleaving with an active outbound dispatch.
 */
export function hasInFlightMailForTarget(runtimeDir, { seatId = null, memberId = null, address = null, excludeHandoffId = null } = {}) {
  const pending = readPendingOps(runtimeDir);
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

export function secretaryBind({ runtimeDir, workspace, caller, orchestration = null, packId = null,
  packSource = packId ? "round" : "config", title = null, homeDir = null, sessionDir = null, lockOptions = {} } = {}) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to bind secretary.");
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to bind secretary.");
  }
  assertNotHermesChat(caller);

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const existing = readRoster(runtimeDir);
    if (existing && existing.secretary) {
      throw new OrcaTeamError(
        "ERR_SECRETARY_ALREADY_BOUND",
        `Workspace "${workspace.key}" already has an active secretary tenure "${existing.secretary.tenure_id}". Use secretary transfer or takeover instead.`,
        { tenureId: existing.secretary.tenure_id, address: existing.secretary.address }
      );
    }

    const tenureId = makeId("ten");
    const memberId = makeId("mem_sec");
    const now = new Date().toISOString();

    const secSurface = caller.surface || "terminal";
    const secDeliverable = caller.deliverableAddress || (secSurface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
    const secMailSender = caller.mailSenderAddress || caller.address;

    const roster = {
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
      secretary: {
        tenure_id: tenureId,
        member_id: memberId,
        address: secDeliverable,
        terminal_handle: secSurface === "terminal" ? secDeliverable : null,
        mail_sender_address: secMailSender,
        orca_session_id: caller.orcaSessionId || null,
        surface: secSurface,
        agent: caller.agent || null,
        session_ref: caller.sessionRef || null,
        updated_at: now
      },
      seats: {},
      members: {
        [memberId]: {
          member_id: memberId,
          seat_id: null,
          managed: false,
          gen: null,
          role: "secretary",
          candidate_id: null,
          agent: caller.agent || null,
          model: null,
          surface: secSurface,
          address: secDeliverable,
          terminal_handle: secSurface === "terminal" ? secDeliverable : null,
          mail_sender_address: secMailSender,
          orca_session_id: caller.orcaSessionId || null,
          pty_id: caller.ptyId || null,
          incarnation_id: caller.incarnationId || null,
          pane_key: caller.paneKey || null,
          tab_id: caller.tabId || null,
          leaf_id: caller.leafId || null,
          session_ref: caller.sessionRef || null,
          status: "active",
          display_synced: true,
          retired_at: null
        }
      },
      unmanaged_labels: {},
      tenure_history: [
        { tenure_id: tenureId, member_id: memberId, address: secDeliverable, started_at: now, kind: "bind" }
      ]
    };

    if (packId && packId !== roster.active_orchestration.id) {
      roster.active_orchestration = { id: packId, source: "builtin", sha256: null };
    }
    ensureActiveRoundInRoster(roster, { packId, packSource, title, now });
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir });
    return withSessionLogWarning(roster, logRes);
  } finally {
    lock.release();
  }
}

export function secretaryTransfer({
  runtimeDir,
  caller,
  toSession,
  handoffId,
  approvalRef,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!handoffId || !String(handoffId).trim()) {
    throw new OrcaTeamError("ERR_MISSING_HANDOFF_ID", "secretary transfer requires a handoff_id.");
  }
  if (!approvalRef || !String(approvalRef).trim()) {
    throw new OrcaTeamError("ERR_MISSING_APPROVAL", "secretary transfer requires explicit user designation (--approval-ref).");
  }
  if (!toSession || !toSession.address) {
    throw new OrcaTeamError("ERR_INVALID_TARGET", "secretary transfer requires a verified same-workspace target session.");
  }
  assertNotHermesChat(toSession);

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const oldSec = assertOnDutySecretary(roster, caller);
    const round = ensureActiveRoundInRoster(roster);
    const now = new Date().toISOString();

    if (roster.members[oldSec.member_id]) {
      roster.members[oldSec.member_id].status = "retired";
      roster.members[oldSec.member_id].retired_at = now;
    }

    const newTenureId = makeId("ten");
    const newMemberId = makeId("mem_sec");
    const nextSurface = toSession.surface || "terminal";
    const nextDeliverable = toSession.deliverableAddress || toSession.terminalHandle || toSession.address;
    const nextMailSender = toSession.mailSenderAddress || toSession.address;
    roster.secretary = {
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
      role: "secretary",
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
      previous_tenure_id: oldSec.tenure_id,
      member_id: newMemberId,
      address: toSession.address,
      handoff_id: handoffId,
      approval_ref: approvalRef,
      started_at: now,
      kind: "transfer"
    });

    round.secretary_member_ids.push(newMemberId);
    roster.members[newMemberId].round_id = round.round_id;
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir,
      roundIds: memberRoundIds(roster, roster.members[oldSec.member_id]) });
    return withSessionLogWarning(roster, logRes);
  } finally {
    lock.release();
  }
}

export async function secretaryTakeover({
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
      "Unreachable-secretary takeover requires explicit user designation (--approval-ref); PM never auto-promotes."
    );
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "secretary takeover must be run by the user-designated live session.");
  }
  assertNotHermesChat(caller);

  const preRoster = readRoster(runtimeDir);
  if (!preRoster || !preRoster.secretary) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Cannot take over an unbound workspace; use secretary bind.");
  }
  const expectedOldTenureId = preRoster.secretary.tenure_id;

  // Verify old secretary is actually confirmed absent/disconnected (NEVER treat transient RPC failure as offline!)
  if (orcaClient) {
    const oldSec = preRoster.secretary;
    if (oldSec.surface === "terminal" && oldSec.address?.startsWith("term_")) {
      const liveOld = await inspectTerminalInstance(orcaClient, oldSec.address, workspace, { strictRpc: true });
      const stillSameLive =
        liveOld &&
        isTerminalLive(liveOld) &&
        (!oldSec.session_ref ||
          !liveOld.sessionRef ||
          sessionRefsMatch(oldSec.session_ref, liveOld.sessionRef, { allowUnpinnedSession: !oldSec.orca_session_id }));
      if (stillSameLive) {
        throw new OrcaTeamError(
          "ERR_OLD_SECRETARY_STILL_LIVE",
          `Current secretary "${oldSec.address}" is still live and connected; use orderly secretary transfer instead of takeover.`,
          { oldAddress: oldSec.address, oldTenureId: oldSec.tenure_id }
        );
      }
    } else if (oldSec.surface === "chat" && oldSec.address) {
      const bareId = oldSec.address.replace(/^orca_session_id:/, "");
      const agentRes = await orcaClient.agentList(
        workspace?.address?.worktree
          ? { worktree: workspace.address.worktree, environment: workspace.address.environment || undefined }
          : {}
      );
      if (!agentRes || agentRes.ok !== true) {
        throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Cannot verify Chat secretary liveness; refusing takeover.");
      }
      const stillLiveChat = (agentRes.result?.agents || []).some(
        (a) => (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === bareId && a.sleeping !== true
      );
      if (stillLiveChat) {
        throw new OrcaTeamError(
          "ERR_OLD_SECRETARY_STILL_LIVE",
          `Current Chat secretary "${oldSec.address}" is still active; use orderly secretary transfer instead of takeover.`
        );
      }
    }
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    if (!roster || !roster.secretary) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Cannot take over an unbound workspace; use secretary bind.");
    }
    if (roster.secretary.tenure_id !== expectedOldTenureId) {
      throw new OrcaTeamError(
        "ERR_TENURE_CHANGED",
        `Secretary tenure changed concurrently ("${expectedOldTenureId}" -> "${roster.secretary.tenure_id}"); re-verify before taking over.`
      );
    }
    if (workspace?.key && roster.workspace_key !== workspace.key) {
      throw new OrcaTeamError("ERR_CALLER_WRONG_WORKSPACE", "Takeover session does not belong to this workspace.");
    }

    const oldSec = roster.secretary;
    const round = ensureActiveRoundInRoster(roster);
    const now = new Date().toISOString();
    if (roster.members[oldSec.member_id]) {
      roster.members[oldSec.member_id].status = "retired";
      roster.members[oldSec.member_id].retired_at = now;
    }

    const newTenureId = makeId("ten");
    const newMemberId = makeId("mem_sec");
    const takeSurface = caller.surface || "terminal";
    const takeDeliverable = caller.deliverableAddress || (takeSurface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
    const takeMailSender = caller.mailSenderAddress || caller.address;
    roster.secretary = {
      tenure_id: newTenureId,
      member_id: newMemberId,
      address: takeDeliverable,
      terminal_handle: takeSurface === "terminal" ? takeDeliverable : null,
      mail_sender_address: takeMailSender,
      orca_session_id: caller.orcaSessionId || null,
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
      role: "secretary",
      candidate_id: null,
      agent: caller.agent || null,
      model: null,
      surface: takeSurface,
      address: takeDeliverable,
      terminal_handle: takeSurface === "terminal" ? takeDeliverable : null,
      mail_sender_address: takeMailSender,
      orca_session_id: caller.orcaSessionId || null,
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
      previous_tenure_id: oldSec.tenure_id,
      member_id: newMemberId,
      address: caller.address,
      approval_ref: approvalRef,
      started_at: now,
      kind: "takeover"
    });

    round.secretary_member_ids.push(newMemberId);
    roster.members[newMemberId].round_id = round.round_id;
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir,
      roundIds: memberRoundIds(roster, roster.members[oldSec.member_id]) });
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

function canonicalSeatRole(role, pack, roster) {
  const rolePack = pack?.manifest?.role_aliases ? pack : loadBuiltinPack(selectedPackId(pack, roster));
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
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    assertOnDutySecretary(roster, caller);
    roster.pm_assignments = roster.pm_assignments || {};

    if (unassign) {
      delete roster.pm_assignments[safeTask];
      if (roster.pm_delegations) delete roster.pm_delegations[safeTask];
      atomicWriteJson(getRosterPath(runtimeDir), roster);
      return { task_id: safeTask, assigned_pm: null };
    }

    if (!memberId) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "assignPmTask requires --member <pm_member_id> (or --unassign).");
    }
    const mem = roster.members?.[memberId];
    const pmSeat = roster.seats?.[mem?.seat_id];
    const policy = pmSeat && resolvePolicyPack(pack, pmSeat.pack_id || selectedPackId(pack, roster)).manifest.claim_policy;
    if (!pmSeat || mem.status !== "active" || mem.role !== policy.dev_phase_issuer_role) {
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
    if (roster.pm_delegations?.[safeTask]?.primary_seat_id !== pmSeat?.seat_id && roster.pm_delegations) {
      delete roster.pm_delegations[safeTask];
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

function normalizeDesignScopes(paths, workspace) {
  if (paths == null) return null;
  if (!Array.isArray(paths)) throw new OrcaTeamError("ERR_INVALID_PATH", "Design artifact paths must be a list.");
  return [...new Set(paths.map(entry => normalizeWorkspacePath(entry, workspace)))].sort();
}

export async function spawnMember({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  role,
  candidate,
  taskId = null,
  specPath = null,
  displayName = null,
  preAllocatedPacketId = null,
  retryLaunch = null,
  pack = null,
  promptBuilder = null,
  seatTier = null,
  autoTier = false,
  designArtifactPaths = null,
  orchestrationMeta = null,
  paneOnly = false,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  let canonicalRole;
  if (!candidate || !candidate.agent) {
    throw new OrcaTeamError("ERR_MISSING_CANDIDATE", "member spawn requires a resolved candidate with an official agent ID.");
  }
  if (candidate.enabled === false) {
    throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candidate.candidate_id}" is disabled.`);
  }
  let requestedSurface;
  try {
    requestedSurface = validateLaunchPreferences(candidate).surface;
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
      const roster = readRoster(runtimeDir);
      assertOnDutySecretary(roster, caller);
      packId = pack?.pack_id || recoveredOp?.pack_id || orchestrationMeta?.id || selectedPackId(pack, roster);
      const effectivePack = pack || loadBuiltinPack(packId);
      canonicalRole = canonicalSeatRole(role, effectivePack, roster);
      if (canonicalRole === "secretary") {
        throw new OrcaTeamError("ERR_CANNOT_SPAWN_SECOND_SECRETARY", "Use secretary transfer or takeover to replace the secretary.");
      }
      assertSinglePmReservation({ roster, pending, role: canonicalRole, pack: effectivePack, retryOpId: recoveredOp?.op_id });
      effectiveTaskId = recoveredOp?.task_id ?? taskId;
      effectiveTier = resolveLaunchSeatTier({ roster, pending, role: canonicalRole, taskId: effectiveTaskId, pack: effectivePack,
        seatTier: seatTier ?? recoveredOp?.seat_role_tier ?? null, autoTier: !recoveredOp && autoTier, retryOpId: recoveredOp?.op_id });
      assertRuntimeConsistent(runtimeDir, { ignorePendingOpIds: recoveredOp ? new Set([recoveredOp.op_id]) : null });
      const reservedPaths = normalizeDesignScopes(recoveredOp?.design_artifact_paths, workspace);
      designArtifactPaths = normalizeDesignScopes(designArtifactPaths, workspace) ?? reservedPaths;
      if (recoveredOp && JSON.stringify(designArtifactPaths) !== JSON.stringify(reservedPaths)) {
        throw new OrcaTeamError("ERR_RETRY_PARAMS_MISMATCH", "Retry the launch with its original design artifact paths.");
      }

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
      launchFingerprint = buildLaunchFingerprint({ role: canonicalRole, candidate, surface: requestedSurface, workspace, effectivePrompt });
      if (recoveredOp && JSON.stringify(recoveredOp.launch_params) !== JSON.stringify(launchFingerprint)) {
        throw new OrcaTeamError("ERR_RETRY_PARAMS_MISMATCH", "Retry the original launch with the same agent, model, workspace and prompt.", { retryLaunch });
      }
      if (!roster.active_round_id) {
        ensureActiveRoundInRoster(roster);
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
        design_artifact_paths: designArtifactPaths,
        display_name: finalDisplayName,
        task_id: effectiveTaskId || null,
        spec_path: effectiveSpecPath || null,
        pre_allocated_packet_id: effectivePrePacketId || null,
        gen: 1,
        tenure_id: roster.secretary.tenure_id,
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
      worktree: workspace.address.worktree,
      environment: workspace.address.environment || undefined,
      prompt: effectivePrompt || undefined,
      retryLaunch: retryLaunch || undefined
    });
    verified = verifyLaunchReceipt({
      requestedSurface,
      hasPrompt: Boolean(effectivePrompt),
      expectedWorktreeId: workspace.worktreeId || null,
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
            design_artifact_paths: designArtifactPaths,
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
    termInfo = await inspectTerminalInstance(orcaClient, verified.handle, workspace);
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
    assertOnDutySecretary(roster, caller);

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
      design_artifact_paths: designArtifactPaths,
      task_id: effectiveTaskId || null,
      spec_path: effectiveSpecPath || null,
      display_name: finalDisplayName,
      current_member_id: memberId,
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
      started_at: new Date().toISOString(),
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

export async function closeMember({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  memberId,
  independentLiveness = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  let target;
  let prevStatus;
  let opId;
  let secAddress;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      const sec = assertOnDutySecretary(roster, caller);
      secAddress = sec.address;
      if (memberId === sec.member_id) {
        throw new OrcaTeamError("ERR_CANNOT_CLOSE_SECRETARY", "Secretary cannot close its own session.");
      }
      target = roster.members?.[memberId];
      if (!target) {
        throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${memberId}" not found in roster.`, { memberId });
      }
      if (!target.managed) {
        throw new OrcaTeamError("ERR_UNMANAGED_MEMBER", `Member "${memberId}" is unmanaged; secretary cannot close it.`, { memberId });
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
      const seat = target.seat_id ? roster.seats?.[target.seat_id] : null;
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
      if (target.surface !== "terminal") {
        throw new OrcaTeamError(
          "ERR_NO_CHAT_CLOSE",
          `Member "${memberId}" runs on surface "${target.surface}"; Orca has no public chat close command.`,
          { memberId, surface: target.surface }
        );
      }
      if (target.address === secAddress) {
        throw new OrcaTeamError("ERR_CANNOT_CLOSE_SECRETARY", "Refusing to close the active secretary terminal handle.");
      }
      // Refuse closing a member that still holds active or handoff_locked write claims!
      const claimsDoc = readWriteClaims(runtimeDir);
      const heldClaims = Object.values(claimsDoc.claims || {}).filter(
        (c) => (c.status === "active" || c.status === "handoff_locked") && c.recipient_member_id === memberId
      );
      if (heldClaims.length > 0) {
        throw new OrcaTeamError(
          "ERR_MEMBER_HAS_ACTIVE_CLAIMS",
          `Member "${memberId}" still holds ${heldClaims.length} unfinished write claim(s) [${heldClaims.map((c) => c.packet_id).join(", ")}]; release or hand off before closing.`,
          { memberId, heldClaimIds: heldClaims.map((c) => c.packet_id) }
        );
      }
      // Refuse closing a member while an outbound mail delivery targeting this member/seat is in-flight!
      const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
        seatId: target.seat_id || null,
        memberId,
        address: target.address
      });
      if (inFlightMail.length > 0) {
        throw new OrcaTeamError(
          "ERR_MEMBER_MAIL_IN_FLIGHT",
          `Member "${memberId}" has ${inFlightMail.length} in-flight outbound mail delivery(s); wait for delivery to settle before closing.`,
          { memberId, inFlightOps: inFlightMail.map((o) => o.op_id) }
        );
      }
      // Reserve exclusive "closing" status INSIDE the lock BEFORE calling host so dispatch/claims/handoff/close are mutually exclusive!
      prevStatus = target.status;
      target.status = "closing";
      atomicWriteJson(getRosterPath(runtimeDir), roster);

      opId = makeId("op_close");
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "member_close",
        member_id: memberId,
        address: target.address,
        tenure_id: sec.tenure_id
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
  const liveInst = await inspectTerminalInstance(orcaClient, target.address, workspace);
  if (!liveInst) {
    rejectBeforeClose(
      "ERR_TARGET_INSTANCE_UNVERIFIED",
      `Terminal "${target.address}" was not found live on host before closing; cannot verify exit or close blindly.`,
      { memberId, handle: target.address }
    );
  }
  if (workspace && !rowBelongsToWorkspace(liveInst, workspace)) {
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
    assertOnDutySecretary(roster, caller);
    const liveTarget = roster.members[memberId];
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
    return withSessionLogWarning({ member: liveTarget, exit_evidence: evidence }, logRes);
  } finally {
    lock.release();
  }
}

export async function listRoster({
  runtimeDir,
  orcaClient = null,
  workspace = null,
  role = null,
  pack = null,
  taskId = null,
  specPath = null
} = {}) {
  const roster = readRoster(runtimeDir);
  const managedMembers = roster ? Object.values(roster.members || {}) : [];
  const managedAddresses = new Set(managedMembers.map((m) => m.address));
  const seats = roster ? Object.values(roster.seats || {}) : [];

  const unmanaged = [];
  const liveHostByAddress = new Map();
  if (orcaClient && workspace) {
    const listOpts = {
      worktree: workspace.address.worktree,
      environment: workspace.address.environment || undefined
    };
    const [termRes, agentRes] = await Promise.all([
      orcaClient.terminalList(listOpts),
      orcaClient.agentList(listOpts)
    ]);
    const terminals = termRes?.result?.terminals || [];
    const agents = agentRes?.result?.agents || [];

    // 1. Inspect all workspace terminals (both managed live-status enrichment AND unmanaged discovery)
    for (const t of terminals) {
      if (!rowBelongsToWorkspace(t, workspace)) continue;
      const tPaneKey = deriveCanonicalPaneKey(t);
      const corrAgent = agents.find((a) => {
        const aKind = a.kind || a.surface || null;
        if (aKind === "chat") return false;
        const aPaneKey = deriveCanonicalPaneKey(a);
        if (tPaneKey && aPaneKey && aPaneKey === tPaneKey) return true;
        if (t.tabId && t.leafId && a.tabId === t.tabId && a.leafId === t.leafId) return true;
        if (a.terminalHandle && a.terminalHandle === t.handle) return true;
        return false;
      });
      const liveOrcaSess = corrAgent?.orcaSessionId
        ? String(corrAgent.orcaSessionId).replace(/^orca_session_id:/, "").trim()
        : null;
      const sessionRef = computeSessionRef({
        surface: "terminal",
        handle: t.handle,
        ptyId: t.ptyId || null,
        incarnationId: t.incarnationId || null,
        paneKey: tPaneKey || deriveCanonicalPaneKey(corrAgent) || null,
        tabId: t.tabId || corrAgent?.tabId || null,
        leafId: t.leafId || corrAgent?.leafId || null,
        orcaSessionId: liveOrcaSess
      });
      const deliverable = isTerminalLive(t);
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
    const seenChatIds = new Map();
    for (const a of agents) {
      const rowKind = a.kind || a.surface;
      if (rowKind !== "chat") continue;
      if (!rowBelongsToWorkspace(a, workspace)) continue;
      if (!a.orcaSessionId) continue;
      const bare = a.orcaSessionId.replace(/^orca_session_id:/, "");
      seenChatIds.set(bare, (seenChatIds.get(bare) || 0) + 1);
    }

    for (const a of agents) {
      const rowKind = a.kind || a.surface;
      if (rowKind !== "chat") continue;
      if (!rowBelongsToWorkspace(a, workspace)) continue;
      if (!a.orcaSessionId) continue;
      const bare = a.orcaSessionId.replace(/^orca_session_id:/, "");
      const addr = `orca_session_id:${bare}`;
      const sessionRef = computeSessionRef({ surface: "chat", orcaSessionId: bare });
      const duplicateLocation = (seenChatIds.get(bare) || 0) > 1;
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

  const filterPack = role ? (pack?.manifest?.role_aliases ? pack : loadBuiltinPack(selectedPackId(pack, roster))) : null;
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

  return {
    workspace_key: roster?.workspace_key || workspace?.key || null,
    secretary: roster?.secretary
      ? {
          ...roster.secretary,
          ...(orcaClient && workspace
            ? {
                live_on_host: Boolean(liveHostByAddress.get(roster.secretary.address)?.live),
                live_session_ref: liveHostByAddress.get(roster.secretary.address)?.session_ref || null
              }
            : {})
        }
      : null,
    seats: filteredSeats.map((s) => ({ ...s, current_member: enrichMember(roster.members[s.current_member_id] || null) })),
    unmanaged: filteredUnmanaged,
    host_verified: Boolean(orcaClient && workspace),
    disambiguation:
      filteredSeats.length + filteredUnmanaged.length === 1
        ? "unique"
        : filteredSeats.length + filteredUnmanaged.length === 0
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
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    assertOnDutySecretary(roster, caller);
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
  const listOpts = {
    worktree: workspace.address.worktree,
    environment: workspace.address.environment || undefined
  };
  const [termRes, agentRes] = await Promise.all([
    orcaClient.terminalList(listOpts),
    orcaClient.agentList(listOpts)
  ]);
  const liveTerminals = (termRes?.result?.terminals || []).filter((t) => rowBelongsToWorkspace(t, workspace));
  const liveAgents = (agentRes?.result?.agents || []).filter((a) => rowBelongsToWorkspace(a, workspace));

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    assertOnDutySecretary(roster, caller);

    const report = {
      restored: [],
      marked_unverified: [],
      still_unverified: [],
      cleared_dead_ops: [],
      retained_ambiguous_ops: []
    };

    const knownAddresses = new Set(Object.values(roster.members || {}).map((m) => m.address).filter(Boolean));
    const unknownLiveTerminals = liveTerminals.filter((t) => t.agentIdentity && !knownAddresses.has(t.handle));
    const claimsDoc = readWriteClaims(runtimeDir);
    let claimsUpdated = false;
    const activeRound = ensureActiveRoundInRoster(roster);
    const dirtyRounds = new Set([activeRound.round_id]);

    for (const mem of Object.values(roster.members || {})) {
      const isTerminalSecretary = mem.member_id === roster.secretary.member_id && mem.surface === "terminal";
      if (mem.status === "retired" || (!mem.managed && !isTerminalSecretary)) continue;
      let sameInstance = false;
      let matchedTerm = null;
      if (mem.surface === "terminal") {
        const matches = liveTerminals.filter((t) => {
          if (mem.pty_id && mem.incarnation_id && t.ptyId && t.incarnationId) {
            return t.ptyId === mem.pty_id && t.incarnationId === mem.incarnation_id;
          }
          const tPaneKey = deriveCanonicalPaneKey(t);
          if (mem.pane_key && tPaneKey) {
            return t.handle === mem.address && tPaneKey === mem.pane_key;
          }
          return t.handle === mem.address;
        });

        if (matches.length === 1 && isTerminalLive(matches[0])) {
          matchedTerm = matches[0];
          const tPaneKey = deriveCanonicalPaneKey(matchedTerm);
          const corrAgent = liveAgents.find((a) => {
            const aKind = a.kind || a.surface || null;
            if (aKind === "chat") return false;
            const aPaneKey = deriveCanonicalPaneKey(a);
            if (tPaneKey && aPaneKey && aPaneKey === tPaneKey) return true;
            if (matchedTerm.tabId && matchedTerm.leafId && a.tabId === matchedTerm.tabId && a.leafId === matchedTerm.leafId) return true;
            if (a.terminalHandle && a.terminalHandle === matchedTerm.handle) return true;
            return false;
          });
          const liveInst = { ...matchedTerm, paneKey: tPaneKey, orcaSessionId: corrAgent?.orcaSessionId ?? null,
            hostId: matchedTerm.executionHostId || matchedTerm.hostId };
          liveInst.sessionRef = computeSessionRef(liveInst);
          try {
            const result = verifyAndPinMemberLiveInstance({ member: mem, liveInst, workspace, claimsDoc });
            if (result.pinned || result.claimsUpdated) for (const id of memberRoundIds(roster, mem)) dirtyRounds.add(id);
            if (result.claimsUpdated) claimsUpdated = true;
            if (isTerminalSecretary) {
              verifyAndPinMemberLiveInstance({ member: roster.secretary, liveInst, workspace });
            }
            sameInstance = true;
          } catch (err) {
            if (!["ERR_SESSION_IDENTITY_DRIFT", "ERR_TARGET_INSTANCE_MISMATCH", "ERR_TARGET_WRONG_HOST"].includes(err.code)) throw err;
          }
        }

        // The on-duty secretary is pinned here but is not a managed seat.
        if (isTerminalSecretary) continue;
      } else if (mem.surface === "chat") {
        const bareId = (mem.address || "").replace(/^orca_session_id:/, "");
        const matches = liveAgents.filter(
          (a) => (a.kind || a.surface) === "chat" && (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === bareId && a.sleeping !== true
        );
        sameInstance = matches.length === 1;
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
        if (checkAlive(op.pid) === "dead") {
          const isSpawnOp = op.kind === "member_spawn" || op.kind === "handoff_spawn_successor";
          const isCrossTableHandoff = op.kind === "handoff_prepare" || op.kind === "handoff_complete";
          if (op.recovery_operation_id || (isSpawnOp && unknownLiveTerminals.length > 0 && !roster.members?.[op.member_id || op.new_member_id])) {
            report.retained_ambiguous_ops.push({
              op_id: opId,
              kind: op.kind,
              recovery_operation_id: op.recovery_operation_id || null,
              unknown_live_handles: unknownLiveTerminals.map((t) => t.handle)
            });
          } else if (isCrossTableHandoff) {
            // Only clear dead cross-table handoff ops if roster, write-claims, and handoff state actually agree!
            const hoFile = op.handoff_id ? path.join(runtimeDir, "handoffs", `${op.handoff_id}.state.json`) : null;
            const hoState = hoFile && fs.existsSync(hoFile) ? readJsonIfExists(hoFile, null) : null;
            const seat = op.seat_id ? roster.seats?.[op.seat_id] : null;
            const hasOrphanLocked = Object.values(claimsDoc.claims || {}).some(
              (c) => c.status === "handoff_locked" && c.handoff_id === op.handoff_id && seat?.handoff_id !== op.handoff_id
            );
            const hasHalfComplete = Object.values(claimsDoc.claims || {}).some(
              (c) => c.status === "active" && c.supersedes_packet_id && c.seat_id === op.seat_id && seat?.handoff_id
            );
            if (!hoState || hasOrphanLocked || hasHalfComplete) {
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

    if (claimsUpdated) atomicWriteJson(getClaimsPath(runtimeDir), claimsDoc);
    for (const id of [...report.restored, ...report.marked_unverified]) dirtyRounds.add(roster.members[id].round_id);
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [...dirtyRounds] });
    return withSessionLogWarning(report, logRes);
  } finally {
    lock.release();
  }
}
