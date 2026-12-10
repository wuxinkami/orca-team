import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists, writeExclusiveFile } from "../core/lock-store.mjs";
import { normalizeWorkspacePath as normalizePath, pathCovers as covers, pathsOverlap, safeJoinUnder, safeRealpath, validateSafeId } from "../core/paths.mjs";
import { mailAddressMatchesRecord } from "../orca/identity.mjs";
import { mintPacketId } from "../protocol/packet.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { getClaimsPath, readWriteClaims } from "../runtime/claim-store.mjs";
import { assertRuntimeConsistent, readPendingOps } from "../runtime/intents.mjs";
import { getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import {
  assertFreshWorkerPolicyAllowed,
  authorizeClaimCheck,
  authorizeClaimIssue,
  authorizeClaimRelease,
  authorizeReceiptRecording,
  selectedPackId
} from "./policy.mjs";
export { readWriteClaims } from "../runtime/claim-store.mjs";
export { authorizeClaimIssue, authorizeClaimSend, authorizeClaimRelease, delegatePmTask, revokePmDelegation } from "./policy.mjs";

// v1 callers use arrays of path segments and the absolute resolved path.
export function normalizeWorkspacePath(workspaceRoot, rawPath) {
  const posix = normalizePath(rawPath, { workspaceRoot });
  return { posix, segments: posix === "." ? [] : posix.split("/"), resolved: path.resolve(safeRealpath(workspaceRoot), posix) };
}
export function pathsConflict(left, right) {
  return pathsOverlap(left.join("/") || ".", right.join("/") || ".");
}
export function pathCovers(scope, target) {
  return covers(scope.join("/") || ".", target.join("/") || ".");
}

function resolveRecipient(roster, to, unmanagedSessionRef = null) {
  const managed =
    roster.members?.[to] ||
    Object.values(roster.members || {}).find((m) => m.address === to && m.status === "active");

  if (managed) {
    if (managed.status !== "active") {
      throw new OrcaTeamError(
        "ERR_RECIPIENT_NOT_ACTIVE",
        `Recipient member "${managed.member_id}" has status "${managed.status}" and cannot accept a new write claim.`,
        { memberId: managed.member_id, status: managed.status }
      );
    }
    const seat = managed.seat_id ? roster.seats?.[managed.seat_id] : null;
    if (seat && seat.current_member_id !== managed.member_id) {
      throw new OrcaTeamError(
        "ERR_STALE_GENERATION",
        `Recipient "${managed.member_id}" is not the current member of seat "${seat.seat_id}".`,
        { memberId: managed.member_id, seatId: seat.seat_id }
      );
    }
    return {
      recipient_member_id: managed.member_id,
      recipient_gen: managed.gen ?? null,
      recipient_managed: Boolean(managed.managed),
      recipient_session_ref: managed.session_ref || null,
      recipient_address: managed.address,
      recipient_terminal_handle: managed.terminal_handle || (managed.surface === "terminal" ? managed.address : null),
      recipient_orca_session_id: managed.orca_session_id || null,
      recipient_mail_sender: managed.mail_sender_address || managed.address,
      seat_id: managed.seat_id || null,
      seat_task_id: seat?.task_id || null,
      recipient_worktree_id: managed.worktree_id || seat?.worktree_id || null,
      recipient_worktree_path: managed.worktree_path || seat?.worktree_path || null
    };
  }

  const label = roster.unmanaged_labels?.[to];
  if (label || unmanagedSessionRef) {
    const effSessionRef = unmanagedSessionRef || label?.session_ref || null;
    const isChatAddr = typeof to === "string" && to.startsWith("orca_session_id:");
    const extractedSessId = isChatAddr
      ? to.slice("orca_session_id:".length).trim()
      : (effSessionRef && effSessionRef.includes("|sess:") ? effSessionRef.split("|sess:")[1].trim() : null);
    return {
      recipient_member_id: null,
      recipient_gen: null,
      recipient_managed: false,
      recipient_session_ref: effSessionRef,
      recipient_address: to,
      recipient_terminal_handle: to.startsWith("term_") ? to : null,
      recipient_orca_session_id: extractedSessId || null,
      recipient_mail_sender: to,
      seat_id: null,
      seat_task_id: label?.task_id || null,
      recipient_worktree_id: label?.worktree_id || null,
      recipient_worktree_path: label?.worktree_path || null
    };
  }

  throw new OrcaTeamError("ERR_RECIPIENT_NOT_FOUND", `Recipient "${to}" not found in workspace roster.`, { to });
}

export function acquireWriteClaim({
  runtimeDir,
  workspaceRoot,
  caller,
  packetId,
  to,
  taskId = null,
  paths = [],
  unmanagedSessionRef = null,
  pack = null,
  scopeKind = null,
  lockOptions = {}
} = {}) {
  validateSafeId(packetId, "packet_id");
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new OrcaTeamError("ERR_EMPTY_WRITE_PATHS", "claim acquire requires at least one path.");
  }

  const normalizedPaths = paths.map((p) => normalizeWorkspacePath(workspaceRoot, p));
  const uniqueMap = new Map();
  for (const np of normalizedPaths) {
    uniqueMap.set(np.posix, np);
  }
  const canonicalEntries = Array.from(uniqueMap.values());
  const canonicalPosixList = canonicalEntries.map((e) => e.posix).sort();

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
    }
    const recipient = resolveRecipient(roster, to, unmanagedSessionRef);
    const homeWorktreeId = roster.worktree_id || roster.workspace_key;
    const effectiveWorktreeId = recipient.recipient_worktree_id || homeWorktreeId;
    const effectiveWorktreePath = recipient.recipient_worktree_path || workspaceRoot;
    const scopedNormalized = paths.map((p) => normalizeWorkspacePath(effectiveWorktreePath, p));
    const scopedUnique = new Map();
    for (const np of scopedNormalized) scopedUnique.set(np.posix, np);
    const scopedCanonicalEntries = Array.from(scopedUnique.values());
    const scopedCanonicalPosixList = scopedCanonicalEntries.map((e) => e.posix).sort();

    const issuer = authorizeClaimIssue({
      pack, roster, pending: readPendingOps(runtimeDir), caller, taskId, paths: scopedCanonicalPosixList, scopeKind,
      recipientTaskId: recipient.seat_task_id
    });
    const claimsDoc = readWriteClaims(runtimeDir);

    const existing = claimsDoc.claims[packetId];
    if (existing) {
      if (existing.status === "released" || existing.status === "superseded") {
        throw new OrcaTeamError(
          "ERR_PACKET_ALREADY_FINALIZED",
          `Packet "${packetId}" is already "${existing.status}" and cannot be resurrected.`,
          { packetId, status: existing.status }
        );
      }
      if (existing.status === "handoff_locked") {
        throw new OrcaTeamError(
          "ERR_CLAIM_HANDOFF_LOCKED",
          `Packet "${packetId}" is locked for handoff "${existing.handoff_id}".`,
          { packetId, handoffId: existing.handoff_id }
        );
      }
      const sameRecipient =
        existing.recipient_member_id === recipient.recipient_member_id &&
        existing.recipient_gen === recipient.recipient_gen &&
        existing.recipient_address === recipient.recipient_address;
      const samePaths = JSON.stringify([...existing.paths].sort()) === JSON.stringify(scopedCanonicalPosixList);
      const issuerSeat = existing.issued_by_seat_id || roster.members?.[existing.issued_by_member_id]?.seat_id;
      const existingWtId = existing.worktree_id || homeWorktreeId;
      if (sameRecipient && samePaths && issuerSeat === issuer.seat_id && existing.task_id === taskId &&
          existingWtId === effectiveWorktreeId &&
          (existing.claim_scope_kind || "implementation") === issuer.claim_scope_kind &&
          (existing.pack_id || issuer.pack_id) === issuer.pack_id) {
        return existing;
      }
      throw new OrcaTeamError(
        "ERR_PACKET_RETRY_MISMATCH",
        `Packet "${packetId}" already exists with a different recipient, generation, or path scope; mint a new packet_id.`,
        { packetId }
      );
    }

    // ADR 0007: Scope write-claim conflict detection per worktree_id so isolated Managed Task Worktrees
    // never cause false conflicts with each other, while members inside the same worktree remain strictly protected.
    for (const [otherId, other] of Object.entries(claimsDoc.claims)) {
      if (other.status !== "active" && other.status !== "handoff_locked") continue;
      const otherWtId = other.worktree_id || homeWorktreeId;
      if (otherWtId !== effectiveWorktreeId) continue;
      const otherSegsList = other.path_segments || other.paths.map((p) => (p === "." ? [] : p.split("/")));
      for (const reqEntry of scopedCanonicalEntries) {
        for (const otherSegs of otherSegsList) {
          if (pathsConflict(reqEntry.segments, otherSegs)) {
            throw new OrcaTeamError(
              "ERR_CLAIM_CONFLICT",
              `Path "${reqEntry.posix}" conflicts with active/locked write claim "${otherId}" held by "${other.recipient_member_id || other.recipient_address}".`,
              {
                requestedPath: reqEntry.posix,
                worktreeId: effectiveWorktreeId,
                conflictingPacketId: otherId,
                conflictingHolder: other.recipient_member_id || other.recipient_address,
                conflictingStatus: other.status
              }
            );
          }
        }
      }
    }

    const effectiveTaskId = taskId || recipient.seat_task_id || null;
    assertFreshWorkerPolicyAllowed({
      runtimeDir,
      roster,
      claimsDoc,
      pack,
      targetMember: recipient.recipient_member_id ? roster.members?.[recipient.recipient_member_id] : null,
      taskId: effectiveTaskId,
      packetId,
      existingClaim: null
    });
    const claim = {
      packet_id: packetId,
      task_id: effectiveTaskId,
      seat_id: recipient.seat_id,
      worktree_id: effectiveWorktreeId,
      worktree_path: effectiveWorktreePath,
      issued_by_member_id: issuer.member_id,
      issued_by_seat_id: issuer.seat_id,
      primary_pm_seat_id: issuer.primary_pm_seat_id,
      issued_by_role: issuer.role,
      issuer_role: issuer.role,
      pack_id: issuer.pack_id,
      claim_scope_kind: issuer.claim_scope_kind,
      recipient_member_id: recipient.recipient_member_id,
      recipient_gen: recipient.recipient_gen,
      recipient_managed: recipient.recipient_managed,
      recipient_session_ref: recipient.recipient_session_ref,
      recipient_address: recipient.recipient_address,
      recipient_terminal_handle: recipient.recipient_terminal_handle || null,
      recipient_orca_session_id: recipient.recipient_orca_session_id || null,
      recipient_mail_sender: recipient.recipient_mail_sender || recipient.recipient_address,
      paths: scopedCanonicalPosixList,
      path_segments: scopedCanonicalEntries.map((e) => e.segments),
      status: "active",
      handoff_id: null,
      release_evidence: null,
      superseded_by_packet_id: null,
      created_at: new Date().toISOString(),
      released_at: null
    };

    claimsDoc.workspace_key = roster.workspace_key;
    claimsDoc.claims[packetId] = claim;
    atomicWriteJson(getClaimsPath(runtimeDir), claimsDoc);
    // Advance the recipient member's work_epoch so any earlier retirement/stop receipt can never retire a member after new work starts!
    if (recipient.recipient_member_id && roster.members?.[recipient.recipient_member_id]) {
      const recMem = roster.members[recipient.recipient_member_id];
      recMem.work_epoch = (recMem.work_epoch || 0) + 1;
      atomicWriteJson(getRosterPath(runtimeDir), roster);
    }
    return claim;
  } finally {
    lock.release();
  }
}

export function checkWritePermission({ runtimeDir, workspaceRoot, caller, packetId, paths = [], lockOptions = {} } = {}) {
  // Strictly READ-ONLY check under workspace lock (ordinary members/PMs NEVER write roster.json or write-claims.json!).
  // Acquiring the lock ensures point-in-time consistency between roster.json, write-claims.json, and pending-ops.json
  // so a concurrent handoff freeze can never race with a pre-lock allow decision.
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const claimsDoc = readWriteClaims(runtimeDir);
    const claim = claimsDoc.claims[packetId];
    if (!claim) {
      throw new OrcaTeamError(
        "ERR_CLAIM_NOT_FOUND",
        `No write claim exists for packet "${packetId}"; do not edit files on mail alone.`,
        { packetId }
      );
    }
    if (claim.status !== "active") {
      throw new OrcaTeamError(
        "ERR_CLAIM_NOT_ACTIVE",
        `Write claim "${packetId}" has status "${claim.status}" (must be "active" to write).`,
        { packetId, status: claim.status }
      );
    }
    authorizeClaimCheck({ roster, caller, claim });

    const claimBaseRoot = claim.worktree_path || workspaceRoot;
    const scopeSegsList = claim.path_segments || claim.paths.map((p) => (p === "." ? [] : p.split("/")));
    for (const p of paths) {
      const norm = normalizeWorkspacePath(claimBaseRoot, p);
      const covered = scopeSegsList.some((scopeSegs) => pathCovers(scopeSegs, norm.segments));
      if (!covered) {
        throw new OrcaTeamError(
          "ERR_WRITE_OUT_OF_SCOPE",
          `Target path "${norm.posix}" is outside authorized write scope for packet "${packetId}"; stop related writes and consult PM.`,
          { packetId, targetPath: norm.posix, authorizedScope: claim.paths }
        );
      }
    }

    return { allowed: true, claim };
  } finally {
    lock.release();
  }
}

function verifyReleaseEvidenceMessage({ runtimeDir = null, claim, recipientMember = null, liveRecipientInstance = null, reason, evidenceMsgId, verifiedMessage, callerRecord = null }) {
  if (!verifiedMessage || typeof verifiedMessage !== "object") {
    throw new OrcaTeamError(
      "ERR_MISSING_RELEASE_EVIDENCE",
      "claim release requires a verified inbound message from the claim recipient (not an unverified ID string)."
    );
  }
  if (!evidenceMsgId || verifiedMessage.id !== evidenceMsgId) {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_MISMATCH",
      `Evidence message ID "${verifiedMessage.id}" does not match requested "${evidenceMsgId}".`
    );
  }
  let senderOk =
    mailAddressMatchesRecord(verifiedMessage.from, claim) ||
    (recipientMember && mailAddressMatchesRecord(verifiedMessage.from, recipientMember));
  if (!senderOk && liveRecipientInstance?.orcaSessionId) {
    // Allow read-only same-window corroboration when recipient's first host session ID was not yet pinned!
    const pinnedSess = claim.recipient_orca_session_id || recipientMember?.orca_session_id || null;
    const samePty =
      recipientMember?.pty_id && recipientMember?.incarnation_id
        ? liveRecipientInstance.ptyId === recipientMember.pty_id && liveRecipientInstance.incarnationId === recipientMember.incarnation_id
        : liveRecipientInstance.handle === (claim.recipient_terminal_handle || claim.recipient_address);
    if (!pinnedSess && samePty && verifiedMessage.from === `orca_session_id:${liveRecipientInstance.orcaSessionId}`) {
      senderOk = true;
    }
  }
  if (!senderOk) {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_WRONG_SENDER",
      `Evidence message "${evidenceMsgId}" was sent by "${verifiedMessage.from}", not claim recipient "${claim.recipient_address}".`,
      { expectedSender: claim.recipient_address, actualSender: verifiedMessage.from }
    );
  }
  if (callerRecord && !mailAddressMatchesRecord(verifiedMessage.to, callerRecord)) {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_WRONG_RECIPIENT",
      `Evidence message "${evidenceMsgId}" was addressed to "${verifiedMessage.to || "missing"}", not caller "${callerRecord.address}".`
    );
  }

  const { fields } = parseStructuredReply(verifiedMessage.body || "");

  // Strict structured control-field equality (never substring or free-text narrative matching!)
  if (fields.in_reply_to_packet !== claim.packet_id) {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_PACKET_MISMATCH",
      `Evidence message "${evidenceMsgId}" must declare exact control field "in_reply_to_packet: ${claim.packet_id}" (got "${fields.in_reply_to_packet || "missing"}").`
    );
  }

  const phase = fields.phase || null;
  if (phase === "blocked") {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_BLOCKED_OR_INCOMPLETE",
      `Evidence message "${evidenceMsgId}" reports phase "blocked"; refusing to release write claim.`
    );
  }
  if (phase !== "completed") {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_NOT_FINAL",
      `Evidence message "${evidenceMsgId}" must declare final control field "phase: completed" (got "${phase || "missing"}").`
    );
  }

  if (fields.writes_stopped === "false" || fields.writes_frozen === "false") {
    throw new OrcaTeamError(
      "ERR_EVIDENCE_BLOCKED_OR_INCOMPLETE",
      `Evidence message "${evidenceMsgId}" reports ongoing writes (writes_stopped=false); refusing to release write claim.`
    );
  }

  const writesStopped = fields.writes_stopped === "true" || fields.writes_frozen === "true";
  if (reason === "cancelled" && !writesStopped) {
    throw new OrcaTeamError("ERR_EVIDENCE_NO_STOP_CONFIRM", "Cancellation requires an explicit stop confirmation.");
  }

  let skillCheck = null;
  if (reason !== "cancelled") {
    const snap = runtimeDir ? readImmutablePacketSnapshot(runtimeDir, claim.packet_id) : null;
    const skillEntries = snap?.metadata?.skill_entries || [];
    if (requiredSkillsForVerification(skillEntries).length > 0) {
      skillCheck = verifySkillEvidenceReceipt({
        skillEntries,
        receiptFields: fields,
        contextLabel: `Completion receipt "${evidenceMsgId}" for packet "${claim.packet_id}"`
      });
    }
  }
  return {
    msg_id: evidenceMsgId, packet_id: claim.packet_id, phase, writes_stopped: writesStopped,
    from_member_id: claim.recipient_member_id, from_seat_id: claim.seat_id,
    from_gen: claim.recipient_gen, from_address: verifiedMessage.from, to_address: verifiedMessage.to,
    ...(skillCheck ? {
      skill_evidence_verified: true,
      skill_evidence_attestation: skillCheck.attestation,
      skill_evidence: skillCheck.evidence
    } : {}),
    verified_at: new Date().toISOString(), verified_by_member_id: callerRecord.member_id
  };
}

function claimEvidenceContext({ runtimeDir, caller, packetId, pack, packUnavailable = false }, authorize) {
  validateSafeId(packetId, "packet_id");
  assertRuntimeConsistent(runtimeDir);
  const roster = readRoster(runtimeDir);
  const claimsDoc = readWriteClaims(runtimeDir);
  const claim = claimsDoc.claims[packetId];
  if (!claim) throw new OrcaTeamError("ERR_CLAIM_NOT_FOUND", `Write claim "${packetId}" not found.`);
  if (claim.status === "handoff_locked") throw new OrcaTeamError("ERR_CLAIM_HANDOFF_LOCKED", "Complete the handoff instead of releasing a locked claim.");
  if (claim.status !== "active") throw new OrcaTeamError("ERR_CLAIM_NOT_ACTIVE", `Write claim "${packetId}" is ${claim.status}.`);
  const callerRecord = authorize({ pack, packUnavailable, roster, pending: readPendingOps(runtimeDir), caller, claim });
  return { claimsDoc, claim, callerRecord, recipientMember: roster.members?.[claim.recipient_member_id] };
}

function receiptPath(runtimeDir, packetId) {
  return safeJoinUnder(runtimeDir, "verified-receipts", `${packetId}.json`);
}

function verifiedReceipt({ runtimeDir, packetId, reason, evidenceMsgId, verifiedMessage, liveRecipientInstance }, context) {
  const receiptFile = receiptPath(runtimeDir, packetId);
  const saved = readJsonIfExists(receiptFile);
  const { claim } = context;
  if (saved) {
    const sameRecipient = saved.from_member_id === claim.recipient_member_id &&
      saved.from_seat_id === claim.seat_id && saved.from_gen === claim.recipient_gen &&
      (claim.recipient_managed || mailAddressMatchesRecord(saved.from_address, claim));
    if (saved.packet_id !== packetId || !sameRecipient || saved.phase !== "completed" ||
        typeof saved.writes_stopped !== "boolean" || !saved.msg_id || !saved.verified_by_member_id) {
      throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "Stored evidence does not identify this claim's executor.");
    }
  }
  if (verifiedMessage) {
    const receipt = verifyReleaseEvidenceMessage({ ...context, runtimeDir, reason, evidenceMsgId, verifiedMessage, liveRecipientInstance });
    if (!saved) {
      writeExclusiveFile(receiptFile, JSON.stringify(receipt, null, 2) + "\n");
      return receipt;
    }
    if (saved.msg_id !== evidenceMsgId && reason) return receipt; // Fresh inbox evidence; keep the stored record immutable.
    if (saved.msg_id === evidenceMsgId && (saved.from_address !== receipt.from_address || saved.writes_stopped !== receipt.writes_stopped)) {
      throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "The same message ID has different receipt fields.");
    }
  }
  if (saved && evidenceMsgId && saved.msg_id !== evidenceMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "This claim already has an immutable receipt for another message.");
  }
  if (!saved) throw new OrcaTeamError("ERR_MISSING_RELEASE_EVIDENCE", "No verified inbound message or immutable completion receipt is available.");
  if (reason === "cancelled" && !saved.writes_stopped) throw new OrcaTeamError("ERR_EVIDENCE_NO_STOP_CONFIRM", "The recorded completion does not explicitly confirm stopped writes.");
  if (reason === "completed") {
    const snap = readImmutablePacketSnapshot(runtimeDir, claim.packet_id);
    const mustVerify = requiredSkillsForVerification(snap?.metadata?.skill_entries || []);
    if (mustVerify.length > 0 && !saved.skill_evidence_verified) {
      const reqList = mustVerify.map((e) => e.skill);
      throw new OrcaTeamError(
        "ERR_MISSING_SKILL_EVIDENCE",
        `Stored receipt "${saved.msg_id}" for packet "${claim.packet_id}" lacks required skill_evidence for [${reqList.join(", ")}].`,
        { requiredSkills: reqList, missingSkills: reqList }
      );
    }
  }
  return saved;
}

export function recordVerifiedReceipt({ runtimeDir, caller, packetId, evidenceMsgId, verifiedMessage,
  liveRecipientInstance = null, pack = null, packUnavailable = false, lockOptions = {} } = {}) {
  if (!evidenceMsgId || !verifiedMessage) throw new OrcaTeamError("ERR_MISSING_RELEASE_EVIDENCE", "Record an actual message from the current inbox.");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const context = claimEvidenceContext({ runtimeDir, caller, packetId, pack, packUnavailable }, authorizeReceiptRecording);
    const receipt = verifiedReceipt({ runtimeDir, packetId, evidenceMsgId, verifiedMessage, liveRecipientInstance }, context);
    return { packet_id: packetId, receipt_path: receiptPath(runtimeDir, packetId), receipt };
  } finally {
    lock.release();
  }
}

export function releaseWriteClaim({ runtimeDir, caller, packetId, reason, evidenceMsgId = null,
  verifiedMessage = null, liveRecipientInstance = null, pack = null, packUnavailable = false, lockOptions = {} } = {}) {
  if (reason !== "completed" && reason !== "cancelled") throw new OrcaTeamError("ERR_INVALID_RELEASE_REASON", "Use completed or cancelled.");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const context = claimEvidenceContext({ runtimeDir, caller, packetId, pack, packUnavailable }, authorizeClaimRelease);
    const receipt = verifiedReceipt({ runtimeDir, packetId, reason, evidenceMsgId, verifiedMessage, liveRecipientInstance }, context);
    const { claimsDoc, claim, callerRecord } = context;
    claim.status = "released";
    claim.released_at = new Date().toISOString();
    claim.release_evidence = { reason, evidence_msg_id: receipt.msg_id, evidence_sender: receipt.from_address, released_by: callerRecord.member_id };
    atomicWriteJson(getClaimsPath(runtimeDir), claimsDoc);
    return claim;
  } finally {
    lock.release();
  }
}

export function atomicTransferHandoffClaims({
  runtimeDir,
  handoffId,
  seatId,
  newMember,
  newPacketIds = []
} = {}) {
  const claimsDoc = readWriteClaims(runtimeDir);
  const matchingOld = Object.values(claimsDoc.claims).filter(
    (c) => c.seat_id === seatId && c.status === "handoff_locked" && c.handoff_id === handoffId
  );

  if (matchingOld.length === 0) {
    return [];
  }

  if (newPacketIds.length > 0 && newPacketIds.length !== matchingOld.length) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_PACKET_COUNT_MISMATCH",
      `Handoff "${handoffId}" has ${matchingOld.length} locked claim(s), but ${newPacketIds.length} new packet ID(s) were supplied.`,
      { expected: matchingOld.length, provided: newPacketIds.length }
    );
  }

  const matchingIds = new Set(matchingOld.map((c) => c.packet_id));
  for (const oldClaim of matchingOld) {
    const oldSegsList = oldClaim.path_segments || oldClaim.paths.map((p) => (p === "." ? [] : p.split("/")));
    for (const [otherId, other] of Object.entries(claimsDoc.claims)) {
      if (matchingIds.has(otherId)) continue;
      if (other.status !== "active" && other.status !== "handoff_locked") continue;
      const otherSegsList = other.path_segments || other.paths.map((p) => (p === "." ? [] : p.split("/")));
      for (const a of oldSegsList) {
        for (const b of otherSegsList) {
          if (pathsConflict(a, b)) {
            throw new OrcaTeamError(
              "ERR_CLAIM_CONFLICT",
              `Cannot transfer locked claim "${oldClaim.packet_id}": conflicts with unrelated claim "${otherId}".`,
              { oldPacketId: oldClaim.packet_id, conflictingPacketId: otherId }
            );
          }
        }
      }
    }
  }

  const now = new Date().toISOString();
  const transferred = [];
  const roster = readRoster(runtimeDir);

  for (let i = 0; i < matchingOld.length; i++) {
    const oldClaim = matchingOld[i];
    const nextPacketId = newPacketIds[i] ? validateSafeId(newPacketIds[i], "new_packet_id") : mintPacketId("pkt_ho");
    if (claimsDoc.claims[nextPacketId]) {
      throw new OrcaTeamError(
        "ERR_PACKET_ALREADY_FINALIZED",
        `New packet_id "${nextPacketId}" already exists in write-claims.json.`,
        { nextPacketId }
      );
    }

    oldClaim.status = "superseded";
    oldClaim.superseded_by_packet_id = nextPacketId;
    oldClaim.released_at = now;

    const issuingMember = roster?.members?.[oldClaim.issued_by_member_id];
    const issuingSeatId = oldClaim.issued_by_seat_id || issuingMember?.seat_id || null;
    const newClaim = {
      packet_id: nextPacketId,
      task_id: oldClaim.task_id,
      seat_id: seatId,
      issued_by_member_id: oldClaim.issued_by_member_id,
      issued_by_role: oldClaim.issued_by_role,
      issued_by_seat_id: issuingSeatId,
      primary_pm_seat_id: oldClaim.primary_pm_seat_id || null,
      issuer_role: oldClaim.issuer_role || oldClaim.issued_by_role || issuingMember?.role,
      pack_id: oldClaim.pack_id || roster?.seats?.[issuingSeatId]?.pack_id || selectedPackId(null, roster),
      claim_scope_kind: oldClaim.claim_scope_kind || "implementation",
      recipient_member_id: newMember.member_id,
      recipient_gen: newMember.gen,
      recipient_managed: true,
      recipient_session_ref: newMember.session_ref || null,
      recipient_address: newMember.address,
      recipient_terminal_handle: newMember.terminal_handle || (newMember.surface === "terminal" ? newMember.address : null),
      recipient_orca_session_id: newMember.orca_session_id || null,
      recipient_mail_sender: newMember.mail_sender_address || newMember.address,
      paths: [...oldClaim.paths],
      path_segments: (oldClaim.path_segments || oldClaim.paths.map((p) => (p === "." ? [] : p.split("/")))).map((s) => [...s]),
      status: "active",
      handoff_id: null,
      supersedes_packet_id: oldClaim.packet_id,
      release_evidence: null,
      superseded_by_packet_id: null,
      created_at: now,
      released_at: null
    };

    claimsDoc.claims[nextPacketId] = newClaim;
    transferred.push({ old_packet_id: oldClaim.packet_id, new_claim: newClaim });
  }

  atomicWriteJson(getClaimsPath(runtimeDir), claimsDoc);
  return transferred;
}
