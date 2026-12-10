import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson } from "../core/lock-store.mjs";
import { isDesignArtifactPath, pathCovers, validateSafeId } from "../core/paths.mjs";
import { callerMatchesRecord } from "../orca/identity.mjs";
import { getPackWorkerRoles, loadPackForPreview, loadRunnablePack, normalizePackRole } from "../packs/registry.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification } from "../protocol/skills.mjs";
import { assertRuntimeConsistent, readPendingOps } from "../runtime/intents.mjs";
import { getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import { getPackKickoffConfirmation } from "./kickoff.mjs";

function reject(code, message, details) {
  throw new OrcaTeamError(code, message, details);
}

export function selectedPackId(pack, roster) {
  const round = roster?.rounds?.[roster.active_round_id];
  return pack?.pack_id ?? pack?.manifest?.pack_id ?? (round?.pack_source === "round" ? round.pack_id : null) ??
    roster?.active_pack ?? roster?.active_orchestration?.id ?? "default";
}

export function resolvePolicyPack(pack, packId, { homeDir = null, workspaceRoot = null } = {}) {
  const suppliedId = pack?.pack_id || pack?.manifest?.pack_id;
  if (pack?.manifest && (!suppliedId || suppliedId === packId)) {
    if (pack.manifest.claim_policy) return pack;
    try {
      const loaded = homeDir
        ? loadPackForPreview(packId, { homeDir, workspaceRoot })
        : loadPackForPreview(packId);
      return { ...loaded, manifest: { ...loaded.manifest, ...pack.manifest } };
    } catch {
      return {
        ...pack,
        manifest: {
          ...pack.manifest,
          claim_policy: {
            design_phase_issuer_role: null,
            design_phase_requires_lead: true,
            design_artifact_allowlist: [],
            dev_phase_issuer_role: null,
            allow_pm_delegation: false
          }
        }
      };
    }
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
  const devRole = manifest?.claim_policy?.dev_phase_issuer_role || null;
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
  if (hasPrimaryOrStandalone) reject("ERR_SINGLE_PM_ONLY", "The development issuer seat is already occupied or reserved.");
}

export function resolveLaunchSeatTier({ roster, pending, role, taskId, pack, seatTier = null, autoTier = false, retryOpId }) {
  const explicitLead = seatTier === "primary" || seatTier === "lead";
  if (!explicitLead && (seatTier !== null || !autoTier)) return seatTier;
  const packId = selectedPackId(pack, roster);
  const { manifest } = resolvePolicyPack(pack, packId);
  const devRole = manifest?.claim_policy?.dev_phase_issuer_role || null;
  const isDev = Boolean(devRole && role === devRole);
  const leadMode = manifest.roles?.[role]?.multi_candidate_lead_mode || manifest.roles?.[role]?.primary_deputy_mode;
  if (!explicitLead && !isDev && !leadMode) return seatTier;
  const assigned = isDev && manifest.allow_multi_pm && taskId ? assignmentSeat(roster, taskId) : null;
  const unscopedLead = role === manifest?.claim_policy?.design_phase_issuer_role && leadMode;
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
    reject("ERR_SESSION_SYNC_REQUIRED", `Ask the on-duty secretary to run member sync-session --member ${memberId} before continuing.`, { handle, memberId, live });
  }
}

function identify(roster, caller) {
  if (!roster || !caller?.address) reject("ERR_UNAUTHORIZED", "A verified caller and workspace roster are required.");
  const candidates = [roster.secretary, ...Object.values(roster.members || {}).filter(member =>
    member.status === "active" && member.role !== "secretary" && member.seat_id &&
    roster.seats?.[member.seat_id]?.current_member_id === member.member_id && !roster.seats[member.seat_id].handoff_id)];
  for (const record of candidates) {
    if (!record) continue;
    assertSessionIdentity(caller, record);
    if (callerMatchesRecord(caller, record)) {
      return record === roster.secretary ? { ...record, role: "secretary", seat_id: null } : record;
    }
  }
  reject("ERR_UNAUTHORIZED", "Caller is not the current member of an active seat.");
}

function assignmentSeat(roster, taskId) {
  const assigned = roster.pm_assignments?.[taskId];
  // v1 stored the member ID. Keep that seat's assignment across generations.
  return roster.seats?.[assigned]?.seat_id || roster.members?.[assigned]?.seat_id || null;
}

function pendingPrimaryPms(pending, devRole, packId) {
  return Object.values(pending?.ops ?? {}).filter(op =>
    op.kind === "member_spawn" && matchesRole(op, devRole, packId) && op.seat_role_tier === "primary");
}

function taskPmAuthority(roster, member, taskId, pending, pack) {
  if (!taskId) reject("ERR_TASK_REQUIRED", "Specify the task whose write claims this PM manages.");
  const seat = roster.seats[member.seat_id];
  if (seat.task_id && seat.task_id !== taskId) reject("ERR_TASK_MISMATCH", "This PM seat belongs to another task.");
  const { manifest } = pack;
  const packId = selectedPackId(pack, roster);
  const devRole = manifest.claim_policy.dev_phase_issuer_role;
  const appointedSeat = roster.seats[assignmentSeat(roster, taskId)];
  const assigned = appointedSeat && matchesRole(appointedSeat, devRole, packId) ? appointedSeat.seat_id : null;
  const delegation = manifest.claim_policy.allow_pm_delegation ? roster.pm_delegations?.[taskId] : null;
  const occupied = reservedSeats(roster, devRole, packId);
  if (!occupied.includes(seat)) occupied.push(seat);
  const eligible = occupied.concat(pendingPrimaryPms(pending, devRole, packId)).filter(s =>
    s.task_id === taskId || s.seat_id === assigned || delegation?.delegated_seat_ids?.includes(s.seat_id));
  if (!eligible.some(s => s.seat_id === seat.seat_id)) {
    reject("ERR_PM_NOT_ASSIGNED_TO_TASK", "The resident PM needs a task assignment before managing this task.");
  }
  const primaries = eligible.filter(s => s.seat_role_tier === "primary");
  const primary = assigned || (primaries.length === 1 ? primaries[0].seat_id : null) ||
    (eligible.length === 1 && seat.seat_role_tier == null ? seat.seat_id : null);
  const delegated = Boolean(primary && delegation?.primary_seat_id === primary &&
    delegation.delegated_seat_ids?.includes(seat.seat_id));
  if (seat.seat_id !== primary && !delegated) reject("ERR_CO_PM_READONLY", "This co-PM needs a delegation from the task's primary PM.");
  return { primary, delegated };
}

function designScopeAllowed(paths, pack, seat) {
  const allowlist = pack?.manifest?.claim_policy?.design_artifact_allowlist;
  return Array.isArray(paths) && paths.length > 0 && paths.every(p => isDesignArtifactPath(p, allowlist) &&
    (!seat.design_artifact_paths || seat.design_artifact_paths.some(scope => pathCovers(scope.replace(/\/$/, ""), p))));
}

function checkBusinessAuthority({ roster, pending, member, taskId, scopeKind, paths, pack, release = false }) {
  if (member.role === "secretary") reject("ERR_SECRETARY_NO_BUSINESS_CLAIM", "The secretary cannot issue or dispatch business write claims.");
  if (!["implementation", "design_artifacts"].includes(scopeKind)) reject("ERR_INVALID_CLAIM_SCOPE", "Unknown write claim scope kind.", { scopeKind });
  const { manifest } = pack;
  const policy = manifest.claim_policy || {
    design_phase_issuer_role: null,
    design_phase_requires_lead: true,
    design_artifact_allowlist: [],
    dev_phase_issuer_role: null,
    allow_pm_delegation: false
  };
  const packId = selectedPackId(pack, roster);
  const seat = roster.seats[member.seat_id];
  if (seat.pack_id && seat.pack_id !== packId) reject("ERR_UNAUTHORIZED", "This seat cannot borrow another pack's claim policy.");
  const devSeats = policy.dev_phase_issuer_role ? reservedSeats(roster, policy.dev_phase_issuer_role, packId) : [];
  if (policy.design_phase_issuer_role && member.role === policy.design_phase_issuer_role) {
    if (seat.task_id && taskId && seat.task_id !== taskId) reject("ERR_TASK_MISMATCH", "The issuing seat belongs to a different task.");
    // ADR 0007: Active/launching PMs never block grill from issuing design_artifacts write claims;
    // unlimited grill lines may run alongside PMs, governed by lead-within-group + design_artifact_allowlist + path overlap.
    const designers = reservedSeats(roster, member.role, packId).filter(s => (s.task_id ?? null) === (seat.task_id ?? null));
    const leads = designers.filter(s => s.seat_role_tier === "lead");
    const isLead = (designers.length === 1 && designers[0].seat_id === seat.seat_id && seat.seat_role_tier == null) ||
      (leads.length === 1 && leads[0].seat_id === seat.seat_id);
    if ((policy.design_phase_requires_lead && !isLead) ||
        scopeKind !== "design_artifacts" || !designScopeAllowed(paths, pack, seat)) {
      reject("ERR_DESIGN_SCOPE_VIOLATION", "This seat cannot manage these design paths.");
    }
    return;
  }
  if (!policy.dev_phase_issuer_role || member.role !== policy.dev_phase_issuer_role) {
    reject("ERR_UNAUTHORIZED", "This role cannot manage write claims.");
  }
  if (!release && policy.design_phase_issuer_role && scopeKind !== "implementation") {
    reject("ERR_DESIGN_SCOPE_VIOLATION", "The development issuer issues implementation claims.");
  }
  if (manifest.allow_multi_pm) return taskPmAuthority(roster, member, taskId, pending, pack);
  if (seat.seat_role_tier === "co") reject("ERR_CO_PM_READONLY", "Deputy PM in a PM Group cannot issue or release write claims without delegation.");
  if (devSeats.some(s => s.seat_id !== seat.seat_id && s.seat_role_tier !== "co")) reject("ERR_SINGLE_PM_ONLY", "This pack requires a single development issuer.");
}

export function authorizeClaimIssue({ pack, roster, pending, caller, taskId, paths, scopeKind, recipientTaskId = null }) {
  const member = identify(roster, caller);
  if (member.role === "secretary") reject("ERR_SECRETARY_NO_BUSINESS_CLAIM", "The secretary cannot issue business write claims.");
  if (recipientTaskId && recipientTaskId !== taskId) reject("ERR_TASK_MISMATCH", "Specify the task of the recipient's seat.");
  const packId = selectedPackId(pack || roster.seats[member.seat_id], roster);
  const seatPack = roster.seats[member.seat_id]?.pack_id;
  if (seatPack && seatPack !== packId) reject("ERR_UNAUTHORIZED", "This seat cannot issue claims for another pack.");
  const effective = resolvePolicyPack(pack, packId);
  const kind = scopeKind ?? (member.role === effective.manifest.claim_policy.design_phase_issuer_role ? "design_artifacts" : "implementation");
  const authority = checkBusinessAuthority({ roster, pending, member, taskId, paths, scopeKind: kind, pack: effective });
  return { ...member, claim_scope_kind: kind, pack_id: packId, primary_pm_seat_id: authority?.primary ?? null };
}

function mayReleaseLegacyClaim(roster, member, claim, issuer, pending, pack) {
  if (!claim.task_id || claim.status !== "active" || Object.hasOwn(claim, "issued_by_seat_id")) return false;
  const devRole = pack.manifest.claim_policy.dev_phase_issuer_role;
  const packId = selectedPackId(pack, roster);
  if (member.role !== devRole || issuer?.role !== devRole || member.seat_id !== issuer.seat_id) return false;
  const seat = roster.seats[member.seat_id];
  if ((seat.task_id && seat.task_id !== claim.task_id) || roster.pm_assignments?.[claim.task_id]) return false;
  // A named primary may be temporarily unverified. Its task still has a primary.
  return !Object.values(roster.seats).concat(pendingPrimaryPms(pending, devRole, packId)).some(pm =>
    matchesRole(pm, devRole, packId) && pm.task_id === claim.task_id && pm.seat_role_tier === "primary");
}

function authorizeExisting({ pack, roster, pending, caller, claim, packUnavailable = false }, release) {
  const member = identify(roster, caller);
  if (release && member.role === "secretary") return member;
  const issuer = roster.members?.[claim.issued_by_member_id];
  const issuerSeat = claim.issued_by_seat_id || issuer?.seat_id;
  const packId = claim.pack_id || roster.seats[issuerSeat]?.pack_id || selectedPackId(pack, roster);
  const seatPack = roster.seats[member.seat_id]?.pack_id;
  if (seatPack && seatPack !== packId) reject("ERR_UNAUTHORIZED", "This seat does not manage claims for the issuing pack.");
  const isOriginalIssuer = issuerSeat === member.seat_id || (!issuerSeat && claim.issued_by_member_id === member.member_id);

  let effective = null;
  if (!packUnavailable) {
    try {
      effective = resolvePolicyPack(pack, packId);
    } catch {
      effective = null;
    }
  }
  // Defensive teardown (ADR 0006): if the pack was deleted or the original issuer's role was removed
  // mid-round, the recorded original issuing seat may STILL release its own open claim with valid evidence
  // (never granting authority to issue new claims).
  if (!effective) {
    if (release && isOriginalIssuer) return member;
    reject("ERR_PACK_NOT_CONFIGURED", `Strategy pack "${packId}" is no longer available.`);
  }
  const { manifest } = effective;
  const policy = manifest.claim_policy || {
    design_phase_issuer_role: null,
    design_phase_requires_lead: true,
    design_artifact_allowlist: [],
    dev_phase_issuer_role: null,
    allow_pm_delegation: false
  };
  const roleRemovedOrDemoted =
    !Object.hasOwn(manifest.roles || {}, member.role) ||
    (member.role !== policy.dev_phase_issuer_role && member.role !== policy.design_phase_issuer_role);
  if (release && isOriginalIssuer && roleRemovedOrDemoted) {
    return member;
  }
  // v1 PMs could sign before their task named a primary. Retain that
  // issuing seat's release authority, not the right to send or issue work.
  if (release && manifest.allow_multi_pm && mayReleaseLegacyClaim(roster, member, claim, issuer, pending, effective)) return member;
  const issuerRole = claim.issuer_role || claim.issued_by_role || issuer?.role;
  const kind = claim.claim_scope_kind || "implementation";
  const authority = checkBusinessAuthority({ roster, pending, member, taskId: claim.task_id, paths: claim.paths, scopeKind: kind, pack: effective, release });
  if (isOriginalIssuer) return member;
  if (release && policy.design_phase_issuer_role && member.role === policy.dev_phase_issuer_role &&
      issuerRole === policy.design_phase_issuer_role && kind === "design_artifacts") return member;
  if (manifest.allow_multi_pm && policy.allow_pm_delegation && issuerRole === policy.dev_phase_issuer_role) {
    const { primary, delegated } = authority;
    if (delegated && issuerSeat === primary) return member;
    // Revocation stops the delegate. It must not strand claims the delegate
    // issued on behalf of this primary seat.
    if ((member.seat_id === primary || delegated) && claim.primary_pm_seat_id === primary) return member;
  }
  reject(release ? "ERR_UNAUTHORIZED" : "ERR_CLAIM_WRONG_ISSUER", "The caller does not manage the seat that issued this claim.");
}

export function authorizeClaimSend(args) {
  try {
    return authorizeExisting(args, false);
  } catch (err) {
    if (err.code === "ERR_UNAUTHORIZED") reject("ERR_CLAIM_WRONG_ISSUER", "This caller cannot dispatch the write claim.");
    throw err;
  }
}

export function authorizeClaimRelease(args) {
  return authorizeExisting(args, true);
}

export function authorizeReceiptRecording(args) {
  const { roster, caller, claim } = args;
  const member = identify(roster, caller);
  const originalSeat = claim.issued_by_seat_id || roster.members?.[claim.issued_by_member_id]?.seat_id;
  // An executor may finish after the design lead transfers control to the PM.
  // The original addressee may attest to that mail, but cannot release the claim.
  if (originalSeat && originalSeat === member.seat_id) return member;
  return authorizeClaimRelease(args);
}

export function delegatePmTask({ runtimeDir, caller, taskId, seatId, revoke = false, pack = null, lockOptions = {} }) {
  validateSafeId(taskId, "task_id");
  validateSafeId(seatId, "seat_id");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const member = identify(roster, caller);
    const packId = selectedPackId(pack || roster.seats[member.seat_id], roster);
    const seatPack = roster.seats[member.seat_id]?.pack_id;
    if (seatPack && seatPack !== packId) reject("ERR_UNAUTHORIZED", "This seat cannot delegate under another pack's policy.");
    const effective = resolvePolicyPack(pack, packId);
    const { manifest } = effective;
    if (!manifest.allow_multi_pm) reject("ERR_SINGLE_PM_ONLY", "The single-issuer pack does not allow delegation.");
    const policy = manifest.claim_policy;
    if (!policy.allow_pm_delegation) reject("ERR_CO_PM_READONLY", "This pack does not allow delegation.");
    if (member.role !== policy.dev_phase_issuer_role) reject("ERR_UNAUTHORIZED", "Only the task's primary issuer can delegate.");
    const { primary } = taskPmAuthority(roster, member, taskId, readPendingOps(runtimeDir), effective);
    if (member.seat_id !== primary) reject("ERR_CO_PM_READONLY", "A delegated PM cannot redelegate.");
    const target = roster.seats?.[seatId];
    if (seatId === primary || !target || !matchesRole(target, policy.dev_phase_issuer_role, packId) || (target.task_id && target.task_id !== taskId) ||
        (!revoke && (target.handoff_id || roster.members[target.current_member_id]?.status !== "active"))) {
      reject("ERR_INVALID_PM_MEMBER", "Choose another development issuer seat for this task.");
    }
    roster.pm_delegations ??= {};
    const previous = roster.pm_delegations[taskId];
    const delegated = new Set(previous?.primary_seat_id === primary ? previous.delegated_seat_ids : []);
    if (revoke) delegated.delete(seatId);
    else delegated.add(seatId);
    const result = { task_id: taskId, primary_seat_id: primary, delegated_seat_ids: [...delegated].sort(), updated_at: new Date().toISOString() };
    roster.pm_delegations[taskId] = result;
    atomicWriteJson(getRosterPath(runtimeDir), roster);
    return result;
  } finally {
    lock.release();
  }
}

export function revokePmDelegation(options) {
  return delegatePmTask({ ...options, revoke: true });
}

export function authorizeClaimCheck({ roster, caller, claim }) {
  const packetId = claim.packet_id;
  const mem = claim.recipient_managed && roster ? roster.members?.[claim.recipient_member_id] : null;
  const sameHandle =
    caller &&
    (caller.terminalHandle || caller.address) === (claim.recipient_terminal_handle || claim.recipient_address);

  if (claim.recipient_managed) {
    assertSessionIdentity(caller, mem);
    assertSessionIdentity(caller, claim);
  }

  if (!caller || !callerMatchesRecord(caller, claim)) {
    throw new OrcaTeamError(
      sameHandle ? "ERR_CLAIM_SESSION_MISMATCH" : "ERR_CLAIM_WRONG_RECIPIENT",
      sameHandle
        ? `Caller session instance ("${caller?.sessionRef || "unknown"}") does not match write claim recipient instance ("${claim.recipient_session_ref || "unknown"}").`
        : `Caller "${caller?.address || "unknown"}" does not match write claim recipient "${claim.recipient_address}".`,
      { packetId }
    );
  }
  if (claim.recipient_managed && roster) {
    const seat = mem?.seat_id ? roster.seats?.[mem.seat_id] : null;
    if (
      !mem ||
      mem.status !== "active" ||
      mem.gen !== claim.recipient_gen ||
      (seat && (seat.current_member_id !== mem.member_id || seat.handoff_id))
    ) {
      throw new OrcaTeamError(
        "ERR_STALE_GENERATION",
        `Recipient member "${claim.recipient_member_id}" is no longer the current active generation or seat is in handoff.`,
        { packetId }
      );
    }
    if (!callerMatchesRecord(caller, mem)) {
      throw new OrcaTeamError(
        "ERR_CLAIM_SESSION_MISMATCH",
        `Caller session instance ("${caller.sessionRef}") does not match pinned generation "${mem.member_id}" ("${mem.session_ref}").`,
        { packetId }
      );
    }
  }
}

export function findCompletedPriorTaskForWorker({ runtimeDir, claimsDoc = null, member, currentTaskId = null, currentPacketId = null } = {}) {
  if (!member?.member_id) return null;
  const claims = claimsDoc?.claims || {};
  for (const claim of Object.values(claims)) {
    if (claim.recipient_member_id !== member.member_id) continue;
    if (currentPacketId && claim.packet_id === currentPacketId) continue;
    // Only completed releases count as completed tasks; cancelled claims do NOT lock out the worker as "completed".
    if (claim.status === "released" && claim.release_evidence?.reason === "completed") {
      if (!currentTaskId || !claim.task_id || claim.task_id !== currentTaskId) {
        return claim.task_id || claim.packet_id;
      }
    }
  }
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
      const relatedClaim = claims[doc.packet_id];
      if (relatedClaim?.status === "released" && relatedClaim.release_evidence?.reason === "cancelled") {
        continue;
      }
      const snap = readImmutablePacketSnapshot(runtimeDir, doc.packet_id);
      const header = snap ? parsePacket(snap.raw_packet).header : null;
      if (header?.kind && header.kind !== "dispatch") continue;
      // If a read-only dispatch declared skills requiring verification, only count it completed when skill_evidence was verified!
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
 * Lock-internal enforcement for fresh_worker_per_task=true across BOTH claim acquisition AND formal dispatch delivery.
 * Evaluates policy strictly against the recipient seat's own pack, distinguishes same-task continuation and genuine retries,
 * and excludes cancelled releases from counting as completed tasks.
 */
export function assertFreshWorkerPolicyAllowed({
  runtimeDir,
  roster,
  claimsDoc = null,
  pack = null,
  targetMember = null,
  taskId = null,
  packetId = null,
  existingClaim = null,
  existingDelivery = null
} = {}) {
  if (!targetMember?.member_id) return;
  if (existingClaim || existingDelivery) return;
  const seat = targetMember.seat_id ? roster?.seats?.[targetMember.seat_id] : null;
  const targetPackId = seat?.pack_id || targetMember.pack_id || pack?.pack_id || selectedPackId(pack, roster);
  const packConf = getPackKickoffConfirmation(roster, targetPackId);
  // Separate "needs kickoff re-confirmation to spawn new windows" from "surviving active worker's already-effective reuse policy":
  // When packConf is present, it governs explicitly; when reset cleared packConf while this worker remained active,
  // honor the surviving worker's own recorded policy or pack's active_worker_policies!
  const effectiveFreshMode = packConf
    ? Boolean(packConf.fresh_worker_per_task)
    : Boolean(targetMember.fresh_worker_per_task || roster?.active_worker_policies?.[targetPackId]?.fresh_worker_per_task);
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
    claimsDoc,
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
