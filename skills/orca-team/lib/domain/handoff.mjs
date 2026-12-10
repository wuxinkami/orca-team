import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { parseMailReceipt, verifyLaunchReceipt, verifyPositiveStopEvidence, verifyRenameReceipt } from "../orca-cli.mjs";
import { callerMatchesRecord, computeSessionRef, isTerminalLive, mailAddressMatchesRecord, sessionRefsMatch } from "../workspace.mjs";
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
  validateSafeId,
  writeExclusiveFile
} from "../lock.mjs";
import {
  assertControlCaller,
  assertOnDutySecretary,
  composeLaunchPrompt,
  getRosterPath,
  hasInFlightMailForTarget,
  inspectTerminalInstance,
  readRoster,
  rowBelongsToWorkspace,
  verifyAndPinMemberLiveInstance
} from "../roster.mjs";
import { atomicTransferHandoffClaims, readWriteClaims } from "../write-claims.mjs";
import {
  formatPacket,
  parsePacket
} from "../protocol/packet.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { readPacketDelivery } from "../protocol/delivery.mjs";
import { getPackActionSkillSpec, loadPackForPreview, normalizePackRole } from "../packs/registry.mjs";
import { normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { resolveRecipientSkills, requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { composeMailEnvelope } from "../protocol/envelope.mjs";
import { assertKickoffApprovedForLaunch, getPackKickoffConfirmation, reloadDiskEffectiveIfApplicable } from "./kickoff.mjs";
import { ensureActiveRoundInRoster, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { resolveMemberWorkspace } from "./worktrees.mjs";

function isOldMemberRetired(ho) {
  if (!ho) return false;
  if (ho.old_origin === "joined") {
    return Boolean(ho.retirement_evidence?.kind === "joined_logical_retired" && ho.retirement_evidence?.stop_msg_id);
  }
  if (ho.old_surface === "chat") {
    return Boolean(ho.retirement_evidence?.kind === "chat_logical_retired" && ho.retirement_evidence?.stop_msg_id);
  }
  return Boolean(ho.exit_evidence?.confirmed);
}

const REQUIRED_SECTIONS = [
  { key: "completed", headingPattern: /^#{1,3}\s*.*(已完成|\bcompleted\b)/im },
  { key: "pending", headingPattern: /^#{1,3}\s*.*(未完成|\bpending\b|\bremaining\b)/im },
  { key: "modified_files", headingPattern: /^#{1,3}\s*.*(已改文件|未提交|modified files|uncommitted)/im },
  { key: "detached_writers", headingPattern: /^#{1,3}\s*.*(后台写者|detached writers|background writers)/im },
  { key: "risks", headingPattern: /^#{1,3}\s*.*(风险|阻塞|\brisks\b|\bblockers\b)/im },
  { key: "next_steps", headingPattern: /^#{1,3}\s*.*(下一步|验证命令|next steps|verification)/im }
];

function validateHandoffSections(body) {
  const normalized = String(body || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,3}\s+\S/.test(lines[i])) {
      headings.push({ lineIdx: i, text: lines[i] });
    }
  }
  const missing = [];
  for (const sec of REQUIRED_SECTIONS) {
    const idx = headings.findIndex((h) => sec.headingPattern.test(h.text));
    if (idx === -1) {
      missing.push(sec.key);
      continue;
    }
    const startLine = headings[idx].lineIdx + 1;
    const endLine = idx + 1 < headings.length ? headings[idx + 1].lineIdx : lines.length;
    const sectionBody = lines.slice(startLine, endLine).join("\n").trim();
    if (!sectionBody) {
      missing.push(`${sec.key}(empty)`);
    }
  }
  return missing;
}

function redactCredentials(text) {
  return String(text)
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(Bearer\s+[A-Za-z0-9._-]{16,})\b/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/(password|secret|api[_-]?key)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi, "$1=[REDACTED]");
}

function getHandoffStatePath(runtimeDir, handoffId) {
  const safeId = validateSafeId(handoffId, "handoff_id");
  return safeJoinUnder(runtimeDir, "handoffs", `${safeId}.state.json`);
}

function getHandoffSnapshotPath(runtimeDir, handoffId) {
  const safeId = validateSafeId(handoffId, "handoff_id");
  return safeJoinUnder(runtimeDir, "handoffs", `${safeId}.md`);
}

export function readHandoffState(runtimeDir, handoffId) {
  return readJsonIfExists(getHandoffStatePath(runtimeDir, handoffId), null);
}

function findHandoffByRequestId(runtimeDir, seatId, requestId) {
  if (!requestId) return null;
  const hoDir = path.join(runtimeDir, "handoffs");
  if (!fs.existsSync(hoDir)) return null;
  for (const name of fs.readdirSync(hoDir)) {
    if (!name.endsWith(".state.json")) continue;
    const doc = readJsonIfExists(path.join(hoDir, name), null);
    if (doc && doc.seat_id === seatId && doc.request_id === requestId) {
      return doc;
    }
  }
  return null;
}

export function prepareHandoff({
  runtimeDir,
  caller,
  seatId,
  reason = "context_near_limit",
  sourcePacketIds = [],
  requestId = null,
  stopPacketId = null,
  resumeActiveForRequest = false,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (stopPacketId) validateSafeId(stopPacketId, "stop_packet_id");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const seat = roster?.seats?.[seatId];
    if (!seat) {
      throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${seatId}" not found in roster.`, { seatId });
    }
    const preOldMember = roster.members?.[seat.current_member_id] || null;
    const sec = assertControlCaller(roster, caller, { targetSeat: seat, targetMember: preOldMember, action: "handoff" });
    if (requestId) {
      const priorByReq = findHandoffByRequestId(runtimeDir, seatId, requestId);
      if (priorByReq) {
        if (seat.handoff_id === priorByReq.handoff_id) {
          return { ...priorByReq, resumed_existing: true, already_completed: false };
        }
        // Historical/completed handoff with the same request_id: return its terminal state without freezing a later generation!
        return { ...priorByReq, resumed_existing: true, already_completed: true };
      }
    }
    if (seat.handoff_id) {
      if (!requestId && resumeActiveForRequest) {
        const existingHo = readHandoffState(runtimeDir, seat.handoff_id);
        if (existingHo && existingHo.old_member_id === seat.current_member_id && existingHo.stop_packet_id) {
          return { ...existingHo, resumed_existing: true, already_completed: false };
        }
      }
      throw new OrcaTeamError(
        "ERR_HANDOFF_IN_PROGRESS",
        `Seat "${seatId}" already has active handoff "${seat.handoff_id}".`,
        { seatId, handoffId: seat.handoff_id }
      );
    }

    const oldMember = roster.members?.[seat.current_member_id];
    if (!oldMember || !oldMember.managed) {
      throw new OrcaTeamError("ERR_UNMANAGED_MEMBER", `Seat "${seatId}" current member is missing or unmanaged.`);
    }
    if (oldMember.status !== "active") {
      throw new OrcaTeamError(
        "ERR_MEMBER_NOT_ACTIVE",
        `Seat "${seatId}" current member "${oldMember.member_id}" has status "${oldMember.status}" (must be "active" to start handoff).`,
        { seatId, memberId: oldMember.member_id, status: oldMember.status }
      );
    }
    if (oldMember.surface !== "terminal" && oldMember.surface !== "chat") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_SURFACE",
        `Handoff applies only to managed terminal or chat seats (got surface="${oldMember.surface}").`
      );
    }

    // Refuse freezing seat while any outbound mail delivery targeting this seat/member is still in-flight!
    const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
      seatId,
      memberId: oldMember.member_id,
      address: oldMember.address
    });
    if (inFlightMail.length > 0) {
      throw new OrcaTeamError(
        "ERR_SEAT_MAIL_IN_FLIGHT",
        `Seat "${seatId}" has ${inFlightMail.length} in-flight outbound mail delivery(s); wait for delivery to settle before freezing for handoff.`,
        { seatId, inFlightOps: inFlightMail.map((o) => o.op_id) }
      );
    }

    // Complete ALL pure read-only input validation (including --source-packet-id!) BEFORE calling beginPendingOp!
    // That way invalid arguments NEVER leave an orphaned pending op or freeze the workspace.
    const claimsDoc = readWriteClaims(runtimeDir);
    const activeClaimsForSeat = [];
    const activeSourcePacketIds = new Set();
    const requiredSkills = new Set();
    let inheritedOrchestration = null;

    for (const claim of Object.values(claimsDoc.claims || {})) {
      if (claim.seat_id === seatId && claim.status === "active" && claim.recipient_member_id === oldMember.member_id) {
        activeClaimsForSeat.push(claim);
        activeSourcePacketIds.add(claim.packet_id);
        const snap = readImmutablePacketSnapshot(runtimeDir, claim.packet_id);
        if (Array.isArray(snap?.effective_skills)) {
          for (const sk of snap.effective_skills) requiredSkills.add(sk);
        }
        if (!inheritedOrchestration && snap?.orchestration) {
          inheritedOrchestration = snap.orchestration;
        }
      }
    }

    const excludedKinds = new Set(["skill_check", "handoff", "handoff_verify", "receipt"]);
    for (const rawPid of sourcePacketIds || []) {
      const pid = validateSafeId(rawPid, "source_packet_id");
      if (activeSourcePacketIds.has(pid)) continue;
      const snap = readImmutablePacketSnapshot(runtimeDir, pid);
      if (!snap) {
        throw new OrcaTeamError("ERR_SOURCE_PACKET_NOT_FOUND", `Source packet "${pid}" snapshot not found.`, { packetId: pid });
      }
      const parsed = parsePacket(snap.raw_packet);
      const h = parsed.header;
      if (excludedKinds.has(h.kind)) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Packet "${pid}" has kind "${h.kind}" and cannot be inherited as an unfinished task packet.`
        );
      }
      if (h.to_member && h.to_member !== oldMember.member_id) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets member "${h.to_member}", not current generation "${oldMember.member_id}".`
        );
      }
      if (!h.to_member && h.to_address && h.to_address !== oldMember.address) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets "${h.to_address}", not current generation "${oldMember.address}".`
        );
      }
      if (h.to_gen !== undefined && h.to_gen !== oldMember.gen) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets gen ${h.to_gen}, not current gen ${oldMember.gen}.`
        );
      }
      const deliv = readPacketDelivery(runtimeDir, pid);
      const stages = Object.values(deliv.stages || {});
      const wasDelivered = stages.some((st) => (st.status === "sent" || st.status === "delivery_held") && st.msg_id);
      if (!wasDelivered) {
        throw new OrcaTeamError(
          "ERR_SOURCE_PACKET_NOT_DELIVERED",
          `Source packet "${pid}" is an unsent draft and cannot be inherited into handoff.`
        );
      }
      const alreadyCompleted = Boolean(
        deliv.stages?.[`completed:member:${oldMember.member_id}:g${oldMember.gen}`]?.msg_id ||
        deliv.stages?.[`completed:${oldMember.address}`]?.msg_id ||
        (oldMember.mail_sender_address && deliv.stages?.[`completed:${oldMember.mail_sender_address}`]?.msg_id) ||
        deliv.accepted_receipts?.completed
      );
      if (alreadyCompleted) {
        throw new OrcaTeamError(
          "ERR_SOURCE_PACKET_ALREADY_COMPLETED",
          `Source packet "${pid}" is already completed by "${oldMember.address}" and must not pollute handoff.`
        );
      }
      activeSourcePacketIds.add(pid);
      if (Array.isArray(snap.effective_skills)) {
        for (const sk of snap.effective_skills) requiredSkills.add(sk);
      }
      if (!inheritedOrchestration && snap.orchestration) {
        inheritedOrchestration = snap.orchestration;
      }
    }

    if (!inheritedOrchestration && roster.active_orchestration?.id) {
      inheritedOrchestration = {
        id: roster.active_orchestration.id,
        source: roster.active_orchestration.source || null,
        sha256: roster.active_orchestration.sha256 || null,
        snapshot_file: roster.active_orchestration.sha256 ? `orchestrations/${roster.active_orchestration.sha256}.md` : null
      };
    }

    // All validation passed! Now enter the 3-table atomic commit window guarded by beginPendingOp.
    const handoffId = `ho_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const opId = `op_ho_prep_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "handoff_prepare",
      handoff_id: handoffId,
      seat_id: seatId,
      tenure_id: sec.tenure_id
    });

    const lockedClaimIds = [];
    for (const claim of activeClaimsForSeat) {
      claim.status = "handoff_locked";
      claim.handoff_id = handoffId;
      lockedClaimIds.push(claim.packet_id);
    }

    seat.handoff_id = handoffId;
    oldMember.status = "pending_handoff";

    const handoffState = {
      schema_version: 1,
      handoff_id: handoffId,
      request_id: requestId || null,
      workspace_key: roster.workspace_key,
      seat_id: seatId,
      task_id: seat.task_id || null,
      handler: {
        member_id: sec.member_id || null,
        role: sec.role || "workspace_session",
        address: sec.address,
        terminal_handle: sec.terminal_handle || null,
        mail_sender_address: sec.mail_sender_address || sec.address,
        orca_session_id: sec.orca_session_id || null,
        session_ref: sec.session_ref || null,
        tenure_id: sec.tenure_id || null
      },
      old_member_id: oldMember.member_id,
      old_gen: oldMember.gen,
      old_surface: oldMember.surface || "terminal",
      old_origin: oldMember.origin || "spawned",
      old_address: oldMember.address,
      old_terminal_handle: oldMember.surface === "terminal" ? (oldMember.terminal_handle || oldMember.address) : null,
      old_mail_sender_address: oldMember.mail_sender_address || oldMember.address,
      old_orca_session_id: oldMember.orca_session_id || null,
      old_pty_id: oldMember.pty_id || null,
      old_incarnation_id: oldMember.incarnation_id || null,
      old_session_ref: oldMember.session_ref || null,
      reason,
      stage: "freezing",
      locked_claim_ids: lockedClaimIds,
      source_packet_ids: Array.from(activeSourcePacketIds),
      required_skills: Array.from(requiredSkills),
      inherited_orchestration: inheritedOrchestration,
      stop_packet_id: stopPacketId || null,
      stop_control_delivery_status: null,
      stop_control_msg_id: null,
      snapshot_path: null,
      snapshot_sha256: null,
      stop_msg_id: null,
      exit_evidence: null,
      retirement_evidence: null,
      new_member_id: null,
      new_gen: null,
      verify_packet_id: null,
      verify_msg_id: null,
      created_at: now,
      updated_at: now
    };

    atomicWriteJson(path.join(runtimeDir, "write-claims.json"), claimsDoc);
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), handoffState);
      finishPendingOp(runtimeDir, opId);
    });
    return withSessionLogWarning(handoffState, logRes);
  } finally {
    lock.release();
  }
}

export function saveHandoffSnapshot({
  runtimeDir,
  workspace = null,
  caller,
  handoffId,
  body = null,
  sourceMsgId = null,
  verifiedSourceMessage = null,
  liveOldInstance = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    if (!ho) {
      throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`, { handoffId });
    }

    const oldMem = roster?.members?.[ho.old_member_id] || null;
    const oldSurface = ho.old_surface || oldMem?.surface || "terminal";
    const oldRecord = {
      surface: oldSurface,
      address: ho.old_address,
      terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
      mail_sender_address: oldMem?.mail_sender_address || ho.old_mail_sender_address || ho.old_address,
      orca_session_id: oldMem?.orca_session_id || ho.old_orca_session_id || null,
      session_ref: oldMem?.session_ref || ho.old_session_ref || null
    };
    const isOldMember = Boolean(caller && callerMatchesRecord(caller, oldRecord));

    let effectiveBody = body;
    let effectiveMsgId = sourceMsgId;
    let rosterUpdated = false;
    let parsedSourceFields = null;

    if (isOldMember) {
      // Old-member direct save parses leading structured control headers too so skill_evidence & stop flags are verified identically!
      const parsedDirect = parseStructuredReply(typeof body === "string" ? body : "", { strictDuplicates: false });
      parsedSourceFields = parsedDirect.fields || {};
      if (Object.keys(parsedSourceFields).length > 0 && parsedDirect.body) {
        effectiveBody = parsedDirect.body;
      }
    } else {
      const seat = roster.seats?.[ho.seat_id] || null;
      const sec = assertControlCaller(roster, caller, {
        targetSeat: seat,
        targetMember: oldMem,
        handoffState: ho,
        hasVerifiedStopReceipt: Boolean(verifiedSourceMessage),
        action: "handoff"
      });
      // Relaying on behalf of sandboxed old member MUST present verified inbound mail from old member!
      if (!verifiedSourceMessage || typeof verifiedSourceMessage !== "object") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_MISSING_SOURCE_MAIL",
          "Secretary cannot save a handoff snapshot without a verified inbound message from the old member (no emergency fabrication)."
        );
      }
      if (oldSurface === "terminal" && liveOldInstance && oldMem) {
        const pinRes = verifyAndPinMemberLiveInstance({ member: oldMem, liveInst: liveOldInstance, workspace });
        if (pinRes.pinned) {
          ho.old_orca_session_id = oldMem.orca_session_id;
          ho.old_mail_sender_address = oldMem.mail_sender_address;
          ho.old_session_ref = oldMem.session_ref;
          oldRecord.orca_session_id = oldMem.orca_session_id;
          oldRecord.mail_sender_address = oldMem.mail_sender_address;
          oldRecord.session_ref = oldMem.session_ref;
          rosterUpdated = true;
        }
      }
      if (!mailAddressMatchesRecord(verifiedSourceMessage.from, oldRecord)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_WRONG_SENDER",
          `Handoff snapshot mail "${verifiedSourceMessage.id}" was sent by "${verifiedSourceMessage.from}", not old member "${ho.old_address}".`
        );
      }
      if (!mailAddressMatchesRecord(verifiedSourceMessage.to, sec)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_WRONG_RECIPIENT",
          `Handoff snapshot mail "${verifiedSourceMessage.id}" was addressed to "${verifiedSourceMessage.to || "missing"}", not on-duty secretary "${sec.address}".`
        );
      }
      if (sourceMsgId && verifiedSourceMessage.id !== sourceMsgId) {
        throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "sourceMsgId does not match verifiedSourceMessage.id.");
      }
      const parsedSource = parseStructuredReply(verifiedSourceMessage.body || "");
      parsedSourceFields = parsedSource.fields;
      if (parsedSource.fields.handoff_id !== ho.handoff_id) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_ID_MISMATCH",
          `Old member handoff snapshot mail "${verifiedSourceMessage.id}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${parsedSource.fields.handoff_id || "missing"}").`
        );
      }
      if (ho.stop_packet_id && parsedSource.fields.in_reply_to_packet && parsedSource.fields.in_reply_to_packet !== ho.stop_packet_id) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_PACKET_MISMATCH",
          `Old member handoff snapshot mail "${verifiedSourceMessage.id}" replies to "${parsedSource.fields.in_reply_to_packet}", not sent handoff control packet "${ho.stop_packet_id}".`
        );
      }
      effectiveMsgId = verifiedSourceMessage.id;
      effectiveBody = parsedSource.body || "";
    }

    // Generic action-skill evidence verification (decoupled from immediate stop-write):
    // Runs for BOTH secretary-relayed AND old-member-direct snapshot saves against the sealed stop packet's declared skill_entries.
    // A reserved stop_packet_id whose snapshot was not yet sealed MUST NOT be treated as "no skill requirements".
    if (ho.stop_packet_id && parsedSourceFields) {
      const stopSnap = readImmutablePacketSnapshot(runtimeDir, ho.stop_packet_id);
      if (!stopSnap) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_STOP_NOT_SENT",
          `Reserved stop control packet "${ho.stop_packet_id}" for handoff "${handoffId}" has not been sealed yet; finish sending the stop control packet before saving snapshot.`,
          { handoffId, stopPacketId: ho.stop_packet_id }
        );
      }
      const stopSkillEntries = stopSnap?.metadata?.skill_entries || [];
      if (stopSkillEntries.length > 0) {
        const stopConfirmed = parsedSourceFields.writes_frozen === "true" && parsedSourceFields.detached_writers_stopped === "true";
        if (stopConfirmed && !ho.writes_stopped_at) {
          const stoppedAt = new Date().toISOString();
          ho.writes_stopped_msg_id = effectiveMsgId || null;
          ho.writes_stopped_source = isOldMember ? "old_member_direct" : "old_member_mail";
          ho.writes_stopped_at = stoppedAt;
          ho.updated_at = stoppedAt;
          atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
        }
        verifySkillEvidenceReceipt({
          skillEntries: stopSkillEntries,
          receiptFields: parsedSourceFields,
          contextLabel: `Handoff snapshot reply "${effectiveMsgId || handoffId}"`
        });
      }
    }

    if (!effectiveBody || typeof effectiveBody !== "string" || !effectiveBody.trim()) {
      throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_INCOMPLETE", "Handoff snapshot body must be non-empty.");
    }

    const missing = validateHandoffSections(effectiveBody);
    if (missing.length > 0) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SNAPSHOT_INCOMPLETE",
        `Handoff snapshot is missing required Markdown section heading(s) or content: ${missing.join(", ")}.`,
        { missing }
      );
    }

    const sanitizedBody = redactCredentials(effectiveBody);
    const fullDoc = [
      "---",
      `handoff_id: ${ho.handoff_id}`,
      `workspace_key: ${ho.workspace_key}`,
      `seat_id: ${ho.seat_id}`,
      `task_id: ${ho.task_id || ""}`,
      `old_member_id: ${ho.old_member_id}`,
      `old_gen: ${ho.old_gen}`,
      `source_msg_id: ${effectiveMsgId || ""}`,
      `authored_by: ${isOldMember ? "old_member_direct" : "old_member_mail_relay"}`,
      `saved_at: ${new Date().toISOString()}`,
      "---",
      "",
      sanitizedBody.trim(),
      ""
    ].join("\n");

    const snapshotPath = getHandoffSnapshotPath(runtimeDir, handoffId);
    writeExclusiveFile(snapshotPath, fullDoc);
    const sha256 = crypto.createHash("sha256").update(fullDoc, "utf8").digest("hex");

    ho.snapshot_path = snapshotPath;
    ho.snapshot_sha256 = sha256;
    ho.snapshot_source_msg_id = effectiveMsgId || null;
    ho.updated_at = new Date().toISOString();
    let logRes;
    if (rosterUpdated) {
      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] });
    }
    atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
    return withSessionLogWarning(ho, logRes);
  } finally {
    lock.release();
  }
}

function verifyStopReceiptMessage({ ho, stopMsgId, verifiedStopMessage, secretaryRecord = null }) {
  if (!verifiedStopMessage || typeof verifiedStopMessage !== "object") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_STOP_RECEIPT",
      "Closing old member requires a verified inbound stop/detached-writers message from the old member."
    );
  }
  if (verifiedStopMessage.id !== stopMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "stopMsgId does not match verifiedStopMessage.id.");
  }
  const oldSurface = ho.old_surface || "terminal";
  const oldRecord = {
    surface: oldSurface,
    address: ho.old_address,
    terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
    mail_sender_address: ho.old_mail_sender_address || ho.old_address,
    orca_session_id: ho.old_orca_session_id || null
  };
  if (!mailAddressMatchesRecord(verifiedStopMessage.from, oldRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_SENDER",
      `Stop receipt "${stopMsgId}" came from "${verifiedStopMessage.from}", not old member "${ho.old_address}".`
    );
  }
  if (secretaryRecord && !mailAddressMatchesRecord(verifiedStopMessage.to, secretaryRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_RECIPIENT",
      `Stop receipt "${stopMsgId}" was addressed to "${verifiedStopMessage.to || "missing"}", not on-duty secretary "${secretaryRecord.address}".`
    );
  }
  // Require the unique handoff stop control packet to have been reserved AND delivered before accepting any stop receipt!
  if (!ho.stop_packet_id || (ho.stop_control_delivery_status !== "sent" && ho.stop_control_delivery_status !== "delivery_held")) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_NOT_SENT",
      `Handoff "${ho.handoff_id}" stop control packet has not been confirmed sent yet (stop_packet_id="${ho.stop_packet_id || "none"}", status="${ho.stop_control_delivery_status || "unsent"}"); send the kind: handoff control mail first.`
    );
  }

  // Strictly parse structured control header fields (NEVER match Markdown headings or free-text narrative!)
  const { fields } = parseStructuredReply(verifiedStopMessage.body || "");

  if (fields.handoff_id !== ho.handoff_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_ID_MISMATCH",
      `Stop receipt "${stopMsgId}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${fields.handoff_id || "missing"}").`
    );
  }
  if (fields.in_reply_to_packet !== ho.stop_packet_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_PACKET_MISMATCH",
      `Stop receipt "${stopMsgId}" must declare exact control field "in_reply_to_packet: ${ho.stop_packet_id}" matching the reserved handoff control packet (got "${fields.in_reply_to_packet || "missing"}").`
    );
  }
  if (fields.phase === "blocked" || fields.writes_frozen === "false" || fields.detached_writers_stopped === "false") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_OLD_STILL_WRITING",
      `Old member message "${stopMsgId}" reports blocked status, ongoing writes, or active background writers; refusing to close.`
    );
  }
  if (fields.phase !== "completed") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_CONTENT_INVALID",
      `Stop receipt "${stopMsgId}" must declare structured control field "phase: completed" (got "${fields.phase || "missing"}").`
    );
  }
  if (fields.writes_frozen !== "true" || fields.detached_writers_stopped !== "true") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_CONTENT_INVALID",
      `Stop receipt "${stopMsgId}" must explicitly declare BOTH structured control fields "writes_frozen: true" AND "detached_writers_stopped: true" (Markdown headings do not satisfy stop proof).`
    );
  }
}

export async function closeOldMember({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  handoffId,
  stopMsgId,
  verifiedStopMessage,
  independentLiveness = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!stopMsgId || !String(stopMsgId).trim()) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_STOP_RECEIPT",
      "Closing old member requires old member's stop/detached-writers confirmation message ID (--stop-msg-id)."
    );
  }

  // Inspect live terminal OUTSIDE lock first (for terminal old members only) so first-time host orcaSessionId can be pinned!
  const preHo = readHandoffState(runtimeDir, handoffId);
  const preOldSurface = preHo?.old_surface || "terminal";
  const preOldWs = resolveMemberWorkspace(readRoster(runtimeDir), readRoster(runtimeDir)?.members?.[preHo?.old_member_id], workspace);
  const preLiveInst = preHo && preOldSurface === "terminal"
    ? await inspectTerminalInstance(orcaClient, preHo.old_terminal_handle || preHo.old_address, preOldWs)
    : null;

  let ho;
  let pinLog;
  let prevStage;
  let opId;
  let secAddress;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      ho = readHandoffState(runtimeDir, handoffId);
      if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
      const preSeat = roster?.seats?.[ho.seat_id] || null;
      const preOldMem = roster?.members?.[ho.old_member_id] || null;
      const sec = assertControlCaller(roster, caller, {
        targetSeat: preSeat,
        targetMember: preOldMem,
        handoffState: ho,
        hasVerifiedStopReceipt: Boolean(stopMsgId && verifiedStopMessage),
        action: "handoff"
      });
      secAddress = sec.address;
      // Idempotent replay: if old member retirement was ALREADY confirmed, NEVER regress stage back to closing_old!
      if ((ho.stage === "closed_old" || ho.stage === "spawning_successor" || ho.stage === "verifying_new" || ho.stage === "completed") && isOldMemberRetired(ho)) {
        return ho;
      }
      if (ho.stage === "closing_old") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_CLOSE_IN_PROGRESS",
          `Handoff "${handoffId}" is already closing old member "${ho.old_address}"; refusing concurrent close-old.`,
          { handoffId, stage: ho.stage }
        );
      }
      if (ho.stage !== "freezing" && ho.stage !== "close_unconfirmed") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_INVALID_STAGE",
          `Cannot close old member for "${handoffId}" in stage "${ho.stage}".`,
          { handoffId, stage: ho.stage }
        );
      }
      if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_MISSING_SNAPSHOT",
          `Cannot close old member for "${handoffId}": immutable handoff snapshot is missing.`,
          { handoffId }
        );
      }
      if (ho.old_address === secAddress) {
        throw new OrcaTeamError("ERR_CANNOT_CLOSE_SECRETARY", "Secretary cannot close its own session via handoff close-old.");
      }

      const oldMem = roster.members?.[ho.old_member_id] || null;
      const oldSurface = ho.old_surface || oldMem?.surface || "terminal";
      const oldOrigin = ho.old_origin || oldMem?.origin || "spawned";
      ho.old_surface = oldSurface;
      ho.old_origin = oldOrigin;
      if (oldSurface === "terminal" && preLiveInst && oldMem) {
        const pinRes = verifyAndPinMemberLiveInstance({ member: oldMem, liveInst: preLiveInst, workspace });
        if (pinRes.pinned) {
          ho.old_orca_session_id = oldMem.orca_session_id;
          ho.old_mail_sender_address = oldMem.mail_sender_address;
          ho.old_session_ref = oldMem.session_ref;
          pinLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem.round_id] });
        }
      }

      verifyStopReceiptMessage({ ho, stopMsgId: stopMsgId.trim(), verifiedStopMessage, secretaryRecord: sec });

      if (oldSurface === "chat" || oldOrigin === "joined") {
        const now = new Date().toISOString();
        const isJoined = oldOrigin === "joined";
        const retirementKind = isJoined ? "joined_logical_retired" : "chat_logical_retired";
        ho.stage = "closed_old";
        ho.stop_msg_id = stopMsgId.trim();
        ho.exit_evidence = null;
        ho.retirement_evidence = {
          kind: retirementKind,
          stop_msg_id: stopMsgId.trim(),
          window_still_open: true,
          ...(oldSurface === "chat" ? { chat_window_still_open: true } : {}),
          confirmed_at: now
        };
        ho.updated_at = now;
        if (oldMem) {
          oldMem.status = "retired";
          oldMem.retired_at = now;
          oldMem.retirement_kind = retirementKind;
          oldMem.window_still_open = true;
          if (oldSurface === "chat") oldMem.chat_window_still_open = true;
          oldMem.stop_msg_id = stopMsgId.trim();
          oldMem.exit_evidence = null;
        }
        const closeLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] }, () => {
          atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
        });
        return withSessionLogWarning(ho, pinLog, closeLog);
      }

      prevStage = ho.stage;
      ho.stage = "closing_old";
      ho.stop_msg_id = stopMsgId.trim();
      ho.updated_at = new Date().toISOString();
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);

      opId = `op_ho_close_${crypto.randomBytes(4).toString("hex")}`;
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "handoff_close_old",
        handoff_id: handoffId,
        address: ho.old_address,
        tenure_id: sec.tenure_id
      });
    } catch (err) {
      if (pinLog?.session_log_error) err.details = withSessionLogWarning(err.details, pinLog);
      throw err;
    } finally {
      lock.release();
    }
  }

  const restoreStageOnPreCheckFailure = () => {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const liveHo = readHandoffState(runtimeDir, handoffId);
      if (liveHo && liveHo.stage === "closing_old") {
        liveHo.stage = prevStage;
        liveHo.updated_at = new Date().toISOString();
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      }
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
  };

  // Pre-close live terminal workspace, host, AND instance verification (never blindly close stale/wrong-workspace handle!)
  const oldWs = resolveMemberWorkspace(readRoster(runtimeDir), readRoster(runtimeDir)?.members?.[ho.old_member_id], workspace);
  const liveInst = await inspectTerminalInstance(orcaClient, ho.old_address, oldWs);
  if (!liveInst) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_HANDOFF_EXIT_UNCONFIRMED",
      `Old terminal "${ho.old_address}" not found live on host; terminal_not_found is never positive exit proof.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  if (oldWs && !rowBelongsToWorkspace(liveInst, oldWs)) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Old terminal "${ho.old_address}" does not belong to current workspace; refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  if (workspace?.hostId && liveInst.hostId && liveInst.hostId !== workspace.hostId) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Old terminal "${ho.old_address}" belongs to host "${liveInst.hostId}", not "${workspace.hostId}"; refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  if (ho.old_session_ref && liveInst.sessionRef && !sessionRefsMatch(ho.old_session_ref, liveInst.sessionRef)) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Handle "${ho.old_address}" session instance ("${liveInst.sessionRef}") no longer matches old member ("${ho.old_session_ref}"); refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }

  let closeReceipt;
  try {
    closeReceipt = await orcaClient.closeTerminal(ho.old_address);
  } catch (err) {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const liveHo = readHandoffState(runtimeDir, handoffId);
      if (liveHo && liveHo.stage === "closing_old") {
        liveHo.stage = "close_unconfirmed";
        liveHo.updated_at = new Date().toISOString();
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      }
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
    if (pinLog?.session_log_error) err.details = withSessionLogWarning(err.details, pinLog);
    throw err;
  }

  const evidence = verifyPositiveStopEvidence({
    handle: ho.old_address,
    expectedPtyId: ho.old_pty_id || liveInst.ptyId,
    expectedIncarnationId: ho.old_incarnation_id || liveInst.incarnationId,
    closeReceipt,
    independentLiveness
  });

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const liveHo = readHandoffState(runtimeDir, handoffId);
    const seat = roster?.seats?.[liveHo?.seat_id] || null;
    const oldMemPre = roster?.members?.[liveHo?.old_member_id] || null;
    assertControlCaller(roster, caller, {
      targetSeat: seat,
      targetMember: oldMemPre,
      handoffState: liveHo,
      hasVerifiedStopReceipt: Boolean(stopMsgId && verifiedStopMessage),
      action: "handoff"
    });
    liveHo.exit_evidence = evidence;
    liveHo.updated_at = new Date().toISOString();

    const oldMem = roster.members?.[liveHo.old_member_id];
    if (evidence.confirmed) {
      liveHo.stage = "closed_old";
      if (oldMem) {
        oldMem.status = "retired";
        oldMem.retired_at = new Date().toISOString();
        oldMem.exit_evidence = evidence;
      }
    } else {
      liveHo.stage = "close_unconfirmed";
    }
    const closeLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      finishPendingOp(runtimeDir, opId);
    });

    if (!evidence.confirmed) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_EXIT_UNCONFIRMED",
        `Old member "${liveHo.old_address}" exit could not be positively confirmed (${evidence.reason}); blocking write-claim handoff.`,
        withSessionLogWarning({ handoffId, evidence }, pinLog, closeLog)
      );
    }

    return withSessionLogWarning(liveHo, pinLog, closeLog);
  } finally {
    lock.release();
  }
}

function loadPackSafe(packId, { homeDir = null, workspaceRoot = null } = {}) {
  if (!packId) return null;
  try {
    return loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot });
  } catch {
    return null;
  }
}

function buildVerificationMail({ ho, roster, seat, member, handler = null, pack = null, homeDir = null, workspaceRoot = null, env = process.env }) {
  const inheritedSkills = ho.required_skills || [];
  const orch = ho.inherited_orchestration || roster.active_orchestration;
  const ws = workspaceRoot || roster.workspace_root || null;
  const verifyPack = pack || loadPackSafe(orch?.id, { homeDir, workspaceRoot: ws }) ||
    loadPackSafe(seat.pack_id, { homeDir, workspaceRoot: ws }) ||
    loadPackSafe(roster.active_orchestration?.id, { homeDir, workspaceRoot: ws });
  const actionSpec = verifyPack ? getPackActionSkillSpec(verifyPack, "handoff.verify") : null;
  const skillRes = resolveRecipientSkills({
    agent: member.agent,
    recipientRole: member.role,
    homeDir: homeDir || undefined,
    workspaceRoot: ws,
    env,
    roleDefaults: inheritedSkills,
    actionSpec,
    mode: "inherit"
  });
  const skills = skillRes.effective_skills;
  const body = [
    `请只读核对交接快照 ${ho.snapshot_path}。收到新的业务写单前不得修改项目。`,
    "请经原生邮件回复本信，控制头须从第一行开始，并据实填写待办事项与下一步：",
    `handoff_id: ${ho.handoff_id}`,
    `in_reply_to_packet: ${ho.verify_packet_id}`,
    "phase: completed",
    "handoff_verified: true",
    "pending_item: <快照中未完成的事项>",
    "next_step: <下一步操作与验证方法>"
  ];
  if (skills.length) {
    const evidence = skills.map(skill => ({ skill, source: "<实际读取的来源>", rule: "<本单相关规则>" }));
    body.push("skills_verified: true", `skill_evidence: ${JSON.stringify(evidence)}`,
      "缺少必需技能时请回 phase: blocked，不要确认交接。");
  }
  if (ho.inline_snapshot) body.push("", fs.readFileSync(ho.snapshot_path, "utf8"));
  const senderRec = handler || ho.handler || roster.secretary || { role: "workspace_session", member_id: null, address: null };
  const senderRole = senderRec.role === "secretary" || (!senderRec.role && roster.secretary) ? "secretary" : (senderRec.role || "workspace_session");
  const wrappedBody = composeMailEnvelope({
    sender: {
      role: senderRole,
      display_name: senderRole === "secretary" ? "当值秘书" : senderRole,
      member_id: senderRec.member_id || null,
      address: senderRec.address || null
    },
    recipient: {
      role: member.role,
      display_name: seat.display_name || member.role,
      member_id: member.member_id,
      gen: member.gen,
      address: member.address
    },
    workspaceRoot: ws,
    pack: verifyPack,
    taskId: seat.task_id || null,
    kind: "handoff_verify",
    skillEntries: skillRes.entries,
    freshWorkerPerTask: Boolean(
      getPackKickoffConfirmation(roster, verifyPack?.pack_id || seat.pack_id || roster.active_orchestration?.id || "default")?.fresh_worker_per_task
    ),
    replyToAddress: senderRec.address || null,
    body: body.join("\n")
  });
  return {
    body: formatPacket({
      kind: "handoff_verify", packet_id: ho.verify_packet_id, workspace_key: roster.workspace_key,
      task_id: seat.task_id || undefined, seat_id: seat.seat_id, handoff_id: ho.handoff_id,
      from_role: senderRole, from_member: senderRec.member_id || undefined, from_address: senderRec.address || undefined,
      to_role: member.role, to_member: member.member_id, to_gen: member.gen, to_address: member.address,
      orchestration_id: orch?.id, orchestration_source: orch?.source, orchestration_sha256: orch?.sha256,
      active_skills_mode: skills.length ? "replace" : "inherit", active_skills: skills, body: wrappedBody
    }),
    skill_entries: skillRes.entries
  };
}

async function deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions }) {
  const statePath = getHandoffStatePath(runtimeDir, handoffId);
  const opId = `op_ho_verify_${crypto.randomUUID()}`;
  let options;
  let member;
  const reservation = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    const seat = roster?.seats?.[ho?.seat_id] || null;
    assertControlCaller(roster, caller, { targetSeat: seat, handoffState: ho, action: "handoff" });
    member = roster.members[ho.new_member_id];
    if (ho.stage !== "verify_mail_ready" && !(ho.stage === "verify_mail_unknown" && ho.verify_retry_request_id)) {
      throw new OrcaTeamError("ERR_HANDOFF_VERIFY_DELIVERY_PENDING",
        "Do not relaunch the successor. If verification delivery is unknown and has no retry ID, use handoff complete with the successor's reply.",
        { handoffId, stage: ho.stage });
    }
    assertRuntimeConsistent(runtimeDir);
    options = { to: member.address, subject: `handoff_verify:${handoffId}`, type: "question",
      bodyFile: ho.verify_mail_path, retryRequest: ho.verify_retry_request_id || undefined };
    beginPendingOp(runtimeDir, { op_id: opId, kind: "handoff_verify_mail", handoff_id: handoffId,
      packet_id: ho.verify_packet_id, target_member_id: member.member_id, retry_request_id: options.retryRequest || null });
    ho.stage = "verify_mail_sending";
    ho.verify_mail_op_id = opId;
    atomicWriteJson(statePath, ho);
  } finally {
    reservation.release();
  }

  let receipt;
  try {
    receipt = parseMailReceipt(await orcaClient.sendMail(options));
  } catch (err) {
    const lock = await acquireLaunchLock(runtimeDir, lockOptions);
    try {
      const ho = readHandoffState(runtimeDir, handoffId);
      ho.stage = "verify_mail_unknown";
      delete ho.verify_mail_op_id;
      ho.verify_retry_request_id = err.details?.orchestrationRequestId || err.details?.orcaData?.orchestrationRequestId || options.retryRequest || null;
      atomicWriteJson(statePath, ho);
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
    throw err;
  }
  const lock = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const ho = readHandoffState(runtimeDir, handoffId);
    ho.stage = "verifying_new";
    delete ho.verify_mail_op_id;
    ho.verify_message_id = receipt.messageId;
    ho.verify_delivery_held = receipt.deliveryHeld;
    ho.updated_at = new Date().toISOString();
    atomicWriteJson(statePath, ho);
    finishPendingOp(runtimeDir, opId);
    return { handoff: ho, member, verify_packet_id: ho.verify_packet_id, verify_message_id: receipt.messageId };
  } finally {
    lock.release();
  }
}

export async function spawnSuccessor({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  handoffId,
  candidate,
  pack = null,
  effective = null,
  promptBuilder = null,
  inlineSnapshot = false,
  retryLaunch = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!candidate || !candidate.agent) {
    throw new OrcaTeamError("ERR_MISSING_CANDIDATE", "spawnSuccessor requires candidate configuration.");
  }

  if (candidate.enabled === false) {
    throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candidate.candidate_id}" is disabled.`);
  }
  const validatedSuccessorPrefs = validateLaunchPreferences({
    agent: candidate.agent,
    surface: candidate.surface,
    model: candidate.model || undefined,
    effort: candidate.effort || undefined
  });
  let requestedSurface = validatedSuccessorPrefs.surface;
  candidate = {
    ...candidate,
    model: validatedSuccessorPrefs.model,
    effort: validatedSuccessorPrefs.effort,
    surface: validatedSuccessorPrefs.surface
  };

  const previous = readHandoffState(runtimeDir, handoffId);
  if (["verify_mail_ready", "verify_mail_sending", "verify_mail_unknown"].includes(previous?.stage)) {
    return deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions });
  }

  let ho;
  let seat;
  let newMemberId;
  let newGen;
  let successorRole;
  let verifyPacketId;
  let launchPrompt;
  let launchParams;
  let logRes;
  let opId;
  {
    const lock = await acquireLaunchLock(runtimeDir, lockOptions);
    try {
      const pending = readPendingOps(runtimeDir);
      let recoveredOp = null;

      if (retryLaunch) {
        recoveredOp = Object.values(pending.ops || {}).find(
          (op) => op.kind === "handoff_spawn_successor" && op.handoff_id === handoffId && op.recovery_operation_id === retryLaunch
        ) || null;
        if (!recoveredOp) {
          throw new OrcaTeamError(
            "ERR_RETRY_OP_NOT_FOUND",
            `No pending unknown handoff_spawn_successor operation matches handoff "${handoffId}" and --retry-launch "${retryLaunch}".`,
            { handoffId, retryLaunch }
          );
        }
        assertRuntimeConsistent(runtimeDir, { ignorePendingOpIds: new Set([recoveredOp.op_id]) });
      } else {
        assertRuntimeConsistent(runtimeDir);
      }

      const roster = readRoster(runtimeDir);
      ho = readHandoffState(runtimeDir, handoffId);
      if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
      seat = roster?.seats?.[ho.seat_id];
      const sec = assertControlCaller(roster, caller, { targetSeat: seat, handoffState: ho, action: "handoff" });
      if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
        throw new OrcaTeamError("ERR_HANDOFF_MISSING_SNAPSHOT", "Handoff snapshot missing; cannot spawn successor.");
      }
      const digest = crypto.createHash("sha256").update(fs.readFileSync(ho.snapshot_path)).digest("hex");
      if (digest !== ho.snapshot_sha256) {
        throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_TAMPERED", "The handoff snapshot changed before the successor was launched.");
      }
      if (!ho.stop_msg_id || !isOldMemberRetired(ho)) {
        throw new OrcaTeamError("ERR_HANDOFF_EXIT_UNCONFIRMED", "Old member retirement is not positively confirmed; cannot spawn successor.");
      }

      const authoritativePackId = seat.pack_id || pack?.pack_id || roster.active_orchestration?.id || "default";
      const successorPack = (pack && pack.pack_id === authoritativePackId)
        ? pack
        : (loadPackSafe(authoritativePackId, { homeDir, workspaceRoot: workspace?.workspaceRoot || roster.workspace_root || null }) || pack || { pack_id: authoritativePackId, roles: {}, manifest: {} });
      successorRole = !seat.pack_id && successorPack?.manifest?.role_aliases ? normalizePackRole(successorPack, seat.role).role : seat.role;
      if (recoveredOp) {
        newMemberId = recoveredOp.new_member_id;
        newGen = recoveredOp.new_gen;
        verifyPacketId = recoveredOp.verify_packet_id;
        opId = recoveredOp.op_id;
      } else {
        if (ho.stage !== "closed_old") {
          throw new OrcaTeamError("ERR_HANDOFF_SUCCESSOR_ALREADY_SPAWNING",
            `Handoff "${handoffId}" is in stage "${ho.stage}". Do not launch another successor.`);
        }
        const lockEffective = reloadDiskEffectiveIfApplicable({
          effective,
          homeDir,
          workspaceRoot: workspace?.workspaceRoot || null,
          packId: successorPack.pack_id
        });
        assertKickoffApprovedForLaunch({
          roster,
          pack: successorPack,
          role: successorRole,
          candidate,
          requestedSurface,
          effective: lockEffective
        });
        newGen = seat.next_gen;
        newMemberId = `mem_${crypto.randomUUID()}`;
        verifyPacketId = `pkt_hv_${crypto.randomUUID()}`;
        opId = `op_ho_spawn_${crypto.randomBytes(4).toString("hex")}`;
      }

      const meta = { role: successorRole, seatId: seat.seat_id, memberId: newMemberId, gen: newGen,
        taskId: seat.task_id, displayName: seat.display_name, seatTier: seat.seat_role_tier,
        packId: seat.pack_id || successorPack.pack_id, isHandoff: true };
      launchPrompt = composeLaunchPrompt(meta, promptBuilder);
      if (recoveredOp && candidate.surface === undefined) requestedSurface = recoveredOp.launch_params.surface;
      launchParams = {
        agent: candidate.agent, surface: requestedSurface || null, model: candidate.model || null, effort: candidate.effort || null,
        worktree: workspace.address.worktree, environment: workspace.address.environment || null,
        prompt_sha256: crypto.createHash("sha256").update(launchPrompt, "utf8").digest("hex")
      };
      if (recoveredOp && JSON.stringify(recoveredOp.launch_params) !== JSON.stringify(launchParams)) {
        throw new OrcaTeamError("ERR_RETRY_PARAMS_MISMATCH", "Retry with the exact original successor launch parameters.");
      }
      if (!recoveredOp) {
        seat.next_gen = newGen + 1;
        ho.new_member_id = newMemberId;
        ho.new_gen = newGen;
        ho.verify_packet_id = verifyPacketId;
        ho.inline_snapshot = inlineSnapshot;
      }
      ho.stage = "spawning_successor";
      ho.updated_at = new Date().toISOString();
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "handoff_spawn_successor",
        handoff_id: handoffId,
        new_member_id: newMemberId,
        new_gen: newGen,
        verify_packet_id: verifyPacketId,
        launch_params: launchParams,
        recovery_operation_id: retryLaunch || recoveredOp?.recovery_operation_id || null,
        tenure_id: sec.tenure_id,
        status: retryLaunch ? "retrying_launch" : "launching"
      });
      atomicWriteJson(getRosterPath(runtimeDir), roster);
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
    } finally {
      lock.release();
    }
  }

  const succRosterSnap = readRoster(runtimeDir);
  const succSeatSnap = succRosterSnap?.seats?.[ho?.seat_id] || null;
  const succTargetWs = resolveMemberWorkspace(succRosterSnap, succSeatSnap, workspace);
  let verified;
  let promptFailed = false;
  let launchOperationId = null;
  try {
    const receipt = await orcaClient.launchAgent({
      agent: candidate.agent,
      surface: requestedSurface || undefined,
      model: candidate.model || undefined,
      effort: candidate.effort || undefined,
      worktree: succTargetWs.address.worktree,
      environment: succTargetWs.address.environment || undefined,
      prompt: launchPrompt,
      retryLaunch: retryLaunch || undefined
    });
    verified = verifyLaunchReceipt({
      requestedSurface,
      hasPrompt: true,
      expectedWorktreeId: succTargetWs.worktreeId || null,
      receipt
    });
    launchOperationId = verified.operationId || retryLaunch || null;
  } catch (err) {
    if (err.code === "ERR_LAUNCH_PROMPT_FAILED" && (err.details?.handle || err.details?.sessionId)) {
      promptFailed = true;
      launchOperationId = err.details.operationId || retryLaunch || null;
      const actualSurf = err.details.actualSurface || requestedSurface || (err.details.sessionId ? "chat" : "terminal");
      verified = {
        kind: actualSurf === "chat" ? "structured" : "terminal",
        surface: actualSurf,
        handle: err.details.handle || null,
        sessionId: err.details.sessionId || null,
        address: actualSurf === "chat" ? `orca_session_id:${err.details.sessionId}` : err.details.handle,
        paneKey: err.details.paneKey || null,
        operationId: launchOperationId
      };
    } else {
      const recoveryOpId = err.details?.orcaData?.operationId || err.details?.operationId || retryLaunch || null;
      const lock = await acquireLaunchLock(runtimeDir, lockOptions);
      try {
        const liveHo = readHandoffState(runtimeDir, handoffId);
        liveHo.stage = "spawn_failed_unverified";
        liveHo.operation_id = recoveryOpId;
        liveHo.last_error = { code: err.code || "ERR_LAUNCH_FAILED", message: err.message };
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
        if (recoveryOpId || err?.details?.orcaCode === "agent_session_operation_unknown") {
          beginPendingOp(runtimeDir, {
            op_id: opId,
            kind: "handoff_spawn_successor",
            handoff_id: handoffId,
            new_member_id: newMemberId,
            new_gen: newGen,
            verify_packet_id: verifyPacketId,
            launch_params: launchParams,
            recovery_operation_id: recoveryOpId,
            status: "unknown_launch_outcome"
          });
        } else {
          finishPendingOp(runtimeDir, opId);
        }
      } finally {
        lock.release();
      }
      throw err;
    }
  }

  const surface = verified.surface || "terminal";
  const termInfo = surface === "terminal" && verified.handle
    ? await inspectTerminalInstance(orcaClient, verified.handle, succTargetWs)
    : null;

  let displaySynced = false;
  try {
    const renameRes = await orcaClient.renameMember({
      surface,
      handle: verified.handle,
      sessionId: verified.sessionId,
      title: seat.display_name
    });
    displaySynced = verifyRenameReceipt({
      surface,
      handle: verified.handle,
      title: seat.display_name,
      receipt: renameRes
    });
  } catch {
    displaySynced = false;
  }

  const lock = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const liveHo = readHandoffState(runtimeDir, handoffId);
    const handlerCtrl = assertControlCaller(roster, caller, { targetSeat: roster?.seats?.[liveHo?.seat_id], handoffState: liveHo, action: "handoff" });

    const sessionRef =
      termInfo?.sessionRef ||
      computeSessionRef({
        surface,
        handle: verified.handle,
        paneKey: verified.paneKey || null,
        orcaSessionId: verified.sessionId || null
      });

    const newMember = {
      member_id: newMemberId,
      seat_id: seat.seat_id,
      managed: true,
      gen: newGen,
      role: successorRole,
      candidate_id: candidate.candidate_id || null,
      agent: candidate.agent,
      model: candidate.model || null,
      effort: candidate.effort || null,
      round_id: roster.members[liveHo.old_member_id]?.round_id || ensureActiveRoundInRoster(roster).round_id,
      pack_id: seat.pack_id || pack?.pack_id || roster.active_orchestration?.id || "default",
      worktree_id: succTargetWs.worktreeId || null,
      worktree_address: succTargetWs.address?.worktree || null,
      worktree_path: succTargetWs.workspaceRoot || null,
      worktree_branch: succTargetWs.branch || null,
      started_at: new Date().toISOString(),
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
      host_id: termInfo?.hostId || workspace?.hostId || null,
      work_epoch: 0,
      fresh_worker_per_task: Boolean(
        getPackKickoffConfirmation(roster, seat.pack_id || pack?.pack_id || roster.active_orchestration?.id || "default")?.fresh_worker_per_task ??
        roster.members?.[liveHo.old_member_id]?.fresh_worker_per_task ??
        false
      ),
      operation_id: launchOperationId,
      session_ref: sessionRef,
      status: promptFailed ? "unverified" : "pending_verification",
      prompt_delivered: !promptFailed,
      display_synced: displaySynced,
      retired_at: null
    };

    roster.members[newMemberId] = newMember;

    liveHo.stage = promptFailed ? "spawn_unverified" : "verify_mail_ready";
    if (!promptFailed) {
      const bodyFile = safeJoinUnder(runtimeDir, "handoffs", `${handoffId}.verify.txt`);
      const verifyBuilt = buildVerificationMail({
        ho: liveHo,
        roster,
        seat,
        member: newMember,
        handler: handlerCtrl,
        pack,
        homeDir,
        workspaceRoot: workspace?.workspaceRoot || roster.workspace_root || null
      });
      writeExclusiveFile(bodyFile, verifyBuilt.body);
      liveHo.verify_mail_path = bodyFile;
      liveHo.verify_skill_entries = verifyBuilt.skill_entries;
    }
    liveHo.new_member_address = newMember.address;
    liveHo.new_member_session_ref = sessionRef;
    liveHo.operation_id = launchOperationId;
    liveHo.updated_at = new Date().toISOString();

    logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [newMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      finishPendingOp(runtimeDir, opId);
    });

    if (promptFailed) {
      throw new OrcaTeamError(
        "ERR_LAUNCH_PROMPT_FAILED",
        `Successor terminal "${verified.address}" opened (operationId=${launchOperationId || "none"}) and was recorded as unverified, but the standby prompt was not delivered; inspect instead of relaunching.`,
        withSessionLogWarning({ handoff: liveHo, member: newMember }, logRes)
      );
    }

  } finally {
    lock.release();
  }
  try {
    const verifiedMail = await deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions });
    return withSessionLogWarning(verifiedMail, logRes);
  } catch (err) {
    if (logRes?.session_log_error) err.details = withSessionLogWarning(err.details, logRes);
    throw err;
  }
}

function parsePerSkillEvidence(rawValue) {
  if (!rawValue || typeof rawValue !== "string") return new Map();
  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    throw new OrcaTeamError(
      "ERR_HANDOFF_SKILL_UNVERIFIED",
      "skill_evidence control field must be valid JSON array or object mapping each required skill to { source, rule }."
    );
  }
  const map = new Map();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item.skill === "string" && item.skill.trim()) {
        map.set(item.skill.trim(), item);
      }
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [skill, val] of Object.entries(parsed)) {
      if (skill.trim() && val && typeof val === "object") {
        map.set(skill.trim(), { skill: skill.trim(), ...val });
      }
    }
  }
  return map;
}

function verifySuccessorMessage({ ho, newMember, verifyMsgId, verifiedVerifyMessage, secretaryRecord = null }) {
  if (!verifiedVerifyMessage || typeof verifiedVerifyMessage !== "object") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_VERIFY_RECEIPT",
      "handoff complete requires a verified inbound verification reply message from the successor."
    );
  }
  if (verifiedVerifyMessage.id !== verifyMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "verifyMsgId does not match verifiedVerifyMessage.id.");
  }
  if (!mailAddressMatchesRecord(verifiedVerifyMessage.from, newMember)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_SENDER",
      `Verification reply "${verifyMsgId}" came from "${verifiedVerifyMessage.from}", not successor "${newMember.address}".`
    );
  }
  if (secretaryRecord && !mailAddressMatchesRecord(verifiedVerifyMessage.to, secretaryRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_RECIPIENT",
      `Verification reply "${verifyMsgId}" was addressed to "${verifiedVerifyMessage.to || "missing"}", not on-duty secretary "${secretaryRecord.address}".`
    );
  }

  // Strictly parse structured control header fields (NEVER substring or heading keywords!)
  const { fields } = parseStructuredReply(verifiedVerifyMessage.body || "");

  if (fields.handoff_id !== ho.handoff_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_MISMATCH",
      `Verification reply "${verifyMsgId}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${fields.handoff_id || "missing"}").`
    );
  }
  if (ho.verify_packet_id && fields.in_reply_to_packet !== ho.verify_packet_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_MISMATCH",
      `Verification reply "${verifyMsgId}" must declare exact control field "in_reply_to_packet: ${ho.verify_packet_id}" (got "${fields.in_reply_to_packet || "missing"}").`
    );
  }
  if (fields.phase === "blocked" || fields.handoff_verified === "false" || fields.skills_verified === "false") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_SUCCESSOR_BLOCKED",
      `Successor reply "${verifyMsgId}" reports blocked status or unverified skill/handoff; keeping write claims frozen.`
    );
  }
  if (fields.phase !== "completed" || fields.handoff_verified !== "true") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare BOTH "phase: completed" AND "handoff_verified: true" (got phase="${fields.phase || "missing"}", handoff_verified="${fields.handoff_verified || "missing"}").`
    );
  }

  const pendingItem = (fields.pending_item || "").trim();
  const nextStep = (fields.next_step || "").trim();
  const placeholder = /^(none|n\/a|null|无|暂无|-)$/i;
  if (pendingItem.length < 3 || ((ho.locked_claim_ids?.length || 0) > 0 && placeholder.test(pendingItem))) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare a concrete non-empty structured "pending_item" field.`
    );
  }
  if (nextStep.length < 3 || placeholder.test(nextStep)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare a concrete non-empty structured "next_step" field.`
    );
  }

  const verifyActionRequired = requiredSkillsForVerification(ho.verify_skill_entries || []).map((e) => e.skill);
  const allRequiredSkills = Array.from(new Set([...(ho.required_skills || []), ...verifyActionRequired]));
  if (allRequiredSkills.length > 0) {
    if (fields.skills_verified !== "true") {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SKILL_UNVERIFIED",
        `Successor reply "${verifyMsgId}" must declare "skills_verified: true" for required skills [${allRequiredSkills.join(", ")}].`
      );
    }
    const evidenceMap = parsePerSkillEvidence(fields.skill_evidence);
    const missingOrInvalid = [];
    for (const sk of allRequiredSkills) {
      const entry = evidenceMap.get(sk);
      const badStatus = entry?.status === "missing" || entry?.status === "blocked";
      const srcOk = typeof entry?.source === "string" && entry.source.trim().length >= 3;
      const ruleOk = typeof entry?.rule === "string" && entry.rule.trim().length >= 4;
      if (!entry || badStatus || !srcOk || !ruleOk) {
        missingOrInvalid.push(sk);
      }
    }
    if (missingOrInvalid.length > 0) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SKILL_UNVERIFIED",
        `Successor verification reply "${verifyMsgId}" is missing valid per-skill { source, rule } evidence for: ${missingOrInvalid.join(", ")}.`,
        { missingOrInvalid }
      );
    }
  }
}

export function completeHandoff({
  runtimeDir,
  workspace = null,
  caller,
  handoffId,
  verifyMsgId,
  verifiedVerifyMessage,
  liveSuccessorInstance = null,
  verifiedSummary = null,
  newPacketIds = [],
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!verifyMsgId || !String(verifyMsgId).trim()) {
    throw new OrcaTeamError("ERR_HANDOFF_MISSING_VERIFY_RECEIPT", "handoff complete requires successor's verification --verify-msg-id.");
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
    const seat = roster?.seats?.[ho.seat_id];
    const sec = assertControlCaller(roster, caller, { targetSeat: seat, handoffState: ho, action: "handoff" });
    if (!seat || seat.handoff_id !== ho.handoff_id) {
      throw new OrcaTeamError("ERR_HANDOFF_SEAT_MISMATCH", `Seat "${ho.seat_id}" is not actively bound to handoff "${handoffId}".`);
    }
    if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
      throw new OrcaTeamError("ERR_HANDOFF_MISSING_SNAPSHOT", "Handoff snapshot missing.");
    }
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(ho.snapshot_path, "utf8"), "utf8").digest("hex");
    if (actualSha !== ho.snapshot_sha256) {
      throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_TAMPERED", "Handoff snapshot digest does not match recorded sha256.");
    }
    if (!ho.stop_msg_id || !isOldMemberRetired(ho)) {
      throw new OrcaTeamError("ERR_HANDOFF_EXIT_UNCONFIRMED", "Old member stop receipt and verified retirement evidence are required.");
    }
    // Older handoffs delivered the packet in the launch prompt. If a native
    // send lost its receipt, only the successor's reply to that packet can prove delivery.
    const deliveryUnknown = ho.stage === "verify_mail_unknown" && Boolean(ho.verify_packet_id);
    const deliveryConfirmed = ho.stage === "verifying_new" && (!ho.verify_mail_path || Boolean(ho.verify_message_id));
    if (!deliveryConfirmed && !deliveryUnknown) {
      throw new OrcaTeamError("ERR_HANDOFF_VERIFY_DELIVERY_PENDING", "Verification delivery is not confirmed or ready for reply-based recovery.");
    }
    const newMember = roster.members?.[ho.new_member_id];
    if (!newMember || newMember.status !== "pending_verification" || newMember.gen !== ho.new_gen) {
      throw new OrcaTeamError("ERR_HANDOFF_NO_PENDING_SUCCESSOR", "No pending_verification successor found for this handoff.");
    }

    // UNCONDITIONALLY require verified live host confirmation that this exact successor (terminal OR chat) is still live!
    // Never grant write claims based solely on an earlier verification email if the successor died, disappeared, or swapped sessions.
    if (newMember.surface === "chat") {
      const bareSuccId = (newMember.orca_session_id || newMember.address || "").replace(/^orca_session_id:/, "");
      const instBareId = (liveSuccessorInstance?.orcaSessionId || "").replace(/^orca_session_id:/, "");
      const expectedHost = newMember.host_id || workspace?.hostId || null;
      const actualHost = liveSuccessorInstance?.hostId || liveSuccessorInstance?.executionHostId || null;
      // When expectedHost is known, require positively verified matching actualHost (missing hostId is NOT a match!).
      const hostMatches = expectedHost ? Boolean(actualHost && actualHost === expectedHost) : true;
      const chatLive = Boolean(
        liveSuccessorInstance &&
        liveSuccessorInstance.surface === "chat" &&
        liveSuccessorInstance.live === true &&
        !liveSuccessorInstance.duplicateLocation &&
        bareSuccId &&
        instBareId === bareSuccId &&
        hostMatches &&
        (!workspace || rowBelongsToWorkspace(liveSuccessorInstance, workspace))
      );
      if (!chatLive) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SUCCESSOR_NOT_LIVE",
          `Cannot complete handoff "${handoffId}": successor chat session "${newMember.address}" is not confirmed live on the expected workspace/host; keeping write claims frozen.`,
          {
            handoffId,
            newMemberId: newMember.member_id,
            address: newMember.address,
            expectedHost,
            actualHost
          }
        );
      }
    } else {
      if (!liveSuccessorInstance || !isTerminalLive(liveSuccessorInstance)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SUCCESSOR_NOT_LIVE",
          `Cannot complete handoff "${handoffId}": successor terminal "${newMember.address}" is not confirmed live and connected on host; keeping write claims frozen.`,
          { handoffId, newMemberId: newMember.member_id, address: newMember.address }
        );
      }
      const pinRes = verifyAndPinMemberLiveInstance({ member: newMember, liveInst: liveSuccessorInstance, workspace });
      if (pinRes.pinned) {
        ho.new_member_session_ref = newMember.session_ref;
        ho.new_member_orca_session_id = newMember.orca_session_id;
      }
    }

    verifySuccessorMessage({
      ho,
      newMember,
      verifyMsgId: verifyMsgId.trim(),
      verifiedVerifyMessage,
      secretaryRecord: sec
    });

    const opId = `op_ho_complete_${crypto.randomBytes(4).toString("hex")}`;
    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "handoff_complete",
      handoff_id: handoffId,
      seat_id: ho.seat_id,
      new_member_id: newMember.member_id,
      tenure_id: sec.tenure_id
    });

    const transferred = atomicTransferHandoffClaims({
      runtimeDir,
      handoffId,
      seatId: ho.seat_id,
      newMember,
      newPacketIds
    });

    const now = new Date().toISOString();
    newMember.status = "active";
    roster.seats[ho.seat_id].current_member_id = newMember.member_id;
    roster.seats[ho.seat_id].handoff_id = null;

    ho.stage = "completed";
    ho.verify_msg_id = verifyMsgId.trim();
    if (deliveryUnknown) {
      ho.verify_delivery_evidence = {
        kind: "successor_reply", msg_id: ho.verify_msg_id, in_reply_to_packet: ho.verify_packet_id,
        from: verifiedVerifyMessage.from, to: verifiedVerifyMessage.to
      };
    }
    ho.verified_summary = (verifiedSummary || verifiedVerifyMessage.body || "").trim();
    ho.transferred_claims = transferred.map((t) => ({
      old_packet_id: t.old_packet_id,
      new_packet_id: t.new_claim.packet_id,
      paths: t.new_claim.paths
    }));
    ho.completed_at = now;
    ho.updated_at = now;

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [newMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
      finishPendingOp(runtimeDir, opId);
    });

    return withSessionLogWarning({
      handoff: ho,
      new_member: newMember,
      transferred_claims: transferred,
      requires_successor_write_dispatch: transferred.length > 0
    }, logRes);
  } finally {
    lock.release();
  }
}
