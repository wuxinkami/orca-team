import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { getPackWorkerRoles, loadPackForPreview, loadRunnablePack, normalizePackRole } from "../packs/registry.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification } from "../protocol/skills.mjs";
import { getRuntimeRoutingPath, readRoutingFile } from "../config/routing.mjs";
import { getPackKickoffConfirmation } from "./kickoff.mjs";

function reject(code, message, details) {
  throw new OrcaTeamError(code, message, details);
}

export function assertRouterRecipient(kind, role) {
  if (role === "router" && (kind === "dispatch" || kind === "review")) {
    reject("ERR_ROUTER_BUSINESS_TASK", "router 只管窗口和原样转发。业务派工或审查请交给对应成员，窗口请求用 mail quick-send。");
  }
}

export function selectedPackId(pack, roster) {
  const round = roster?.rounds?.[roster.active_round_id];
  return pack?.pack_id ?? pack?.manifest?.pack_id ?? (round?.pack_source === "round" ? round.pack_id : null) ??
    roster?.active_pack ?? roster?.active_orchestration?.id ?? "default";
}

export function resolvePolicyPack(pack, packId, { homeDir = null, workspaceRoot = null } = {}) {
  const suppliedId = pack?.pack_id || pack?.manifest?.pack_id;
  if (pack?.manifest && (!suppliedId || suppliedId === packId)) {
    if (pack.manifest.roles) return pack;
    const loaded = loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot });
    return { ...loaded, manifest: { ...loaded.manifest, ...pack.manifest } };
  }
  if (homeDir) {
    try {
      return loadRunnablePack(packId, { homeDir, workspaceRoot, requireRouting: false });
    } catch {
      // Fall through to preview pack for synthetic domain unit tests
    }
  }
  return loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot });
}

function matchesRole(record, role, packId) {
  return record.role === role && (!record.pack_id || record.pack_id === packId);
}

function seatIsReserved(roster, seat) {
  return seat.handoff_id || (seat.current_member_id && roster.members?.[seat.current_member_id]?.status !== "retired");
}

function reservedSeats(roster, role, packId) {
  return Object.values(roster.seats || {}).filter(seat => matchesRole(seat, role, packId) && seatIsReserved(roster, seat));
}

export function assertSinglePmReservation({ roster, pending, role, pack, taskId = null, seatTier = null, retryOpId }) {
  const packId = selectedPackId(pack, roster);
  const { manifest } = resolvePolicyPack(pack, packId);
  const devRole = manifest?.pm_role || null;
  if (!devRole || manifest.allow_multi_pm || role !== devRole) return;
  const occupied = reservedSeats(roster, role, packId);
  const launchingOps = Object.values(pending?.ops || {}).filter(op =>
    op.kind === "member_spawn" && matchesRole(op, role, packId) && op.op_id !== retryOpId);
  // ADR 0007: Primary + deputy ("co") PMs on the SAME task form ONE PM Group and are allowed even when allow_multi_pm=false.
  if (seatTier === "co") {
    const primaryExists = occupied.concat(launchingOps).some(rec => rec.seat_role_tier !== "co");
    if (!primaryExists) return;
    const conflictingTask = taskId && occupied.concat(launchingOps).some(rec => rec.task_id && rec.task_id !== taskId);
    if (!conflictingTask) return;
    reject("ERR_SINGLE_PM_ONLY", "Cannot open a deputy PM for a different task in single-PM mode.");
  }
  const hasPrimaryOrStandalone =
    occupied.some(seat => seat.seat_role_tier !== "co") ||
    launchingOps.some(op => op.seat_role_tier !== "co");
  if (hasPrimaryOrStandalone) reject("ERR_SINGLE_PM_ONLY", "The PM seat is already occupied or reserved.");
}

export function resolveLaunchSeatTier({ roster, pending, role, taskId, pack, seatTier = null, autoTier = false, retryOpId }) {
  const explicitLead = seatTier === "primary" || seatTier === "lead";
  if (!explicitLead && (seatTier !== null || !autoTier)) return seatTier;
  const packId = selectedPackId(pack, roster);
  const { manifest } = resolvePolicyPack(pack, packId);
  const devRole = manifest?.pm_role || null;
  const isDev = Boolean(devRole && role === devRole);
  const leadMode = manifest.roles?.[role]?.multi_candidate_lead_mode || manifest.roles?.[role]?.primary_deputy_mode;
  if (!explicitLead && !isDev && !leadMode) return seatTier;
  const assigned = isDev && manifest.allow_multi_pm && taskId ? assignmentSeat(roster, taskId) : null;
  const unscopedLead = role === manifest?.design_lead_role && leadMode;
  function holdsLead(record) {
    if (!matchesRole(record, role, packId)) return false;
    if (assigned && record.seat_id === assigned) return true;
    const sameScope = (record.task_id ?? null) === (taskId ?? null) || (unscopedLead && (!record.task_id || !taskId));
    return sameScope && (record.seat_role_tier === "primary" || record.seat_role_tier === "lead");
  }
  const reserved = Object.values(roster.seats || {}).some(seat => seatIsReserved(roster, seat) && holdsLead(seat)) ||
    Object.values(pending.ops || {}).some(op => op.kind === "member_spawn" && op.op_id !== retryOpId && holdsLead(op));
  if (explicitLead) {
    if (reserved) reject(isDev ? "ERR_DUPLICATE_PRIMARY" : "ERR_INVALID_LEAD",
      "Another seat already holds or is opening the lead role for this task.", { role, taskId });
    return seatTier;
  }
  if (isDev) return reserved ? "co" : "primary";
  return reserved ? "member" : "lead";
}

// Report a session change only for the matching terminal instance, not another
// generation which happens to use the same handle.
export function assertSessionIdentity(caller, record) {
  const handle = record?.terminal_handle || record?.recipient_terminal_handle || record?.address || record?.recipient_address;
  if (!handle?.startsWith("term_") || handle !== (caller?.terminalHandle || caller?.address)) return;
  const live = caller.orcaSessionId?.replace(/^orca_session_id:/, "");
  const pinned = record.orca_session_id || record.recipient_orca_session_id;
  const recordedRef = record.session_ref || record.recipient_session_ref;
  if (recordedRef && caller.sessionRef && recordedRef.split("|sess:")[0] !== caller.sessionRef.split("|sess:")[0]) return;
  if (pinned && pinned !== live) {
    reject("ERR_SESSION_IDENTITY_DRIFT", "The pinned Orca session changed on this terminal. This generation cannot continue.", { handle, pinned, live });
  }
  if (!pinned && live) {
    const memberId = record.member_id || record.recipient_member_id;
    reject("ERR_SESSION_SYNC_REQUIRED", `Ask the on-duty router to run member sync-session --member ${memberId} before continuing.`, { handle, memberId, live });
  }
}

function assignmentSeat(roster, taskId) {
  const assigned = roster.pm_assignments?.[taskId];
  // v1 stored the member ID. Keep that seat's assignment across generations.
  return roster.seats?.[assigned]?.seat_id || roster.members?.[assigned]?.seat_id || null;
}

export function findCompletedPriorTaskForWorker({ runtimeDir, member, currentTaskId = null, currentPacketId = null } = {}) {
  if (!member?.member_id) return null;
  const delivDir = path.join(runtimeDir, "deliveries");
  if (fs.existsSync(delivDir)) {
    const stageKey = `completed:member:${member.member_id}:g${member.gen ?? 1}`;
    for (const name of fs.readdirSync(delivDir)) {
      if (!name.endsWith(".json")) continue;
      let doc;
      try {
        doc = JSON.parse(fs.readFileSync(path.join(delivDir, name), "utf8"));
      } catch {
        continue;
      }
      if (currentPacketId && doc.packet_id === currentPacketId) continue;
      const completed = doc?.stages?.[stageKey];
      if (!completed || !completed.msg_id) continue;
      const snap = readImmutablePacketSnapshot(runtimeDir, doc.packet_id);
      const header = snap ? parsePacket(snap.raw_packet).header : null;
      if (header?.kind && header.kind !== "dispatch") continue;
      // If a dispatch declared skills requiring verification, only count it completed when skill_evidence was verified!
      const reqSkills = requiredSkillsForVerification(snap?.metadata?.skill_entries || []);
      if (reqSkills.length > 0 && completed.meta?.skill_evidence_verified !== true) continue;
      const priorTask = header?.task_id || doc.packet_id;
      if (!currentTaskId || priorTask !== currentTaskId) {
        return priorTask;
      }
    }
  }
  return null;
}

/**
 * Enforce fresh_worker_per_task on dispatch, except for retries and same-task continuations.
 */
export function assertFreshWorkerPolicyAllowed({
  runtimeDir,
  roster,
  pack = null,
  targetMember = null,
  taskId = null,
  packetId = null,
  existingDelivery = null
} = {}) {
  if (!targetMember?.member_id) return;
  if (existingDelivery) return;
  const seat = targetMember.seat_id ? roster?.seats?.[targetMember.seat_id] : null;
  const targetPackId = seat?.pack_id || targetMember.pack_id || pack?.pack_id || selectedPackId(pack, roster);
  const packConf = getPackKickoffConfirmation(roster, targetPackId);
  let runtimeFreshMode = undefined;
  if (runtimeDir && targetPackId) {
    try {
      const runtimeRouting = readRoutingFile(
        getRuntimeRoutingPath(runtimeDir, targetPackId),
        "runtime",
        null,
        { expectedPackId: targetPackId }
      );
      if (runtimeRouting?.data) {
        runtimeFreshMode = Boolean(runtimeRouting.data.fresh_worker_per_task);
      }
    } catch {
      runtimeFreshMode = undefined;
    }
  }
  // Prefer the team's on-disk runtime routing file when present; otherwise fall back to roster state
  // (preserving surviving active workers' policy after partial reset or in synthetic domain tests).
  const effectiveFreshMode = runtimeFreshMode !== undefined
    ? runtimeFreshMode
    : (packConf
        ? Boolean(packConf.fresh_worker_per_task)
        : Boolean(targetMember.fresh_worker_per_task || roster?.active_worker_policies?.[targetPackId]?.fresh_worker_per_task));
  if (!effectiveFreshMode) return;

  let targetPack = null;
  try {
    targetPack = resolvePolicyPack(pack, targetPackId);
  } catch {
    targetPack = pack;
  }
  const canonicalRole = targetPack?.manifest?.role_aliases
    ? normalizePackRole(targetPack, targetMember.role).role
    : targetMember.role;
  if (!canonicalRole || !getPackWorkerRoles(targetPack).has(canonicalRole)) return;

  const priorTask = findCompletedPriorTaskForWorker({
    runtimeDir,
    member: targetMember,
    currentTaskId: taskId,
    currentPacketId: packetId
  });
  if (priorTask) {
    throw new OrcaTeamError(
      "ERR_WORKER_REUSE_FORBIDDEN",
      `Worker "${targetMember.member_id}" (${canonicalRole}) already completed task "${priorTask}" under fresh_worker_per_task=true for pack "${targetPackId}"; close/retire this worker and open a fresh member for the next task.`,
      { memberId: targetMember.member_id, role: canonicalRole, packId: targetPackId, completedTask: priorTask, requestedTask: taskId }
    );
  }
}
