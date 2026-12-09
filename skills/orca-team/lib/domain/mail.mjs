import crypto from "node:crypto";
import fs from "node:fs";
import { buildReplyMailArgs, parseMailReceipt, validateSendMailArgs } from "../orca/client.mjs";
import { mailAddressMatchesRecord } from "../orca/identity.mjs";
import { assertNonWriteMail, validateLightMail } from "../protocol/light-mail.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { getDeliveryPath, readPacketDelivery } from "../protocol/delivery.mjs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { normalizeWorkspacePath, pathCovers, safeJoinUnder, validateSafeId } from "../core/paths.mjs";
import { callerMatchesRecord, sessionRefsMatch } from "../orca/identity.mjs";
import { assertRuntimeConsistent, beginPendingOp, finishPendingOp, readPendingOps } from "../runtime/intents.mjs";
import { isRoleName } from "../packs/manifest.mjs";
import { loadPackForPreview, normalizePackRole } from "../packs/registry.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { getRosterPath } from "../runtime/roster-store.mjs";
import { assertFreshWorkerPolicyAllowed, authorizeClaimSend } from "./policy.mjs";

/**
 * Derives a stable, mailbox-spelling-independent deduplication key for a caller's member generation or secretary tenure.
 * Prevents the same terminal from bypassing idempotency/unknown-retry gates when switching between `term_...` and `orca_session_id:...`.
 */
export function deriveDeliveryCallerKey({ roster = null, callerInfo = null, fallbackCaller = null } = {}) {
  const effectiveCaller = callerInfo || (fallbackCaller ? { address: fallbackCaller } : null);
  if (roster && effectiveCaller) {
    if (roster.secretary && callerMatchesRecord(effectiveCaller, roster.secretary, { allowUnpinnedSession: true })) {
      return `tenure:${roster.secretary.tenure_id}`;
    }
    const mem = Object.values(roster.members || {}).find(
      (m) => m.status !== "retired" && callerMatchesRecord(effectiveCaller, m, { allowUnpinnedSession: true })
    );
    if (mem) {
      return `member:${mem.member_id}:g${mem.gen ?? 0}`;
    }
  }
  if (effectiveCaller?.terminalHandle) {
    return `term:${effectiveCaller.terminalHandle}`;
  }
  return `addr:${effectiveCaller?.address || fallbackCaller || "unknown"}`;
}

function isVerifiedOnDutySecretary(roster, caller) {
  if (!roster?.secretary || !caller) return false;
  return callerMatchesRecord(caller, roster.secretary, { allowUnpinnedSession: true });
}

export function verifyPacketBeforeSend({
  runtimeDir,
  workspaceRoot = null,
  roster,
  claimsDoc,
  caller,
  rawText,
  pack = null,
  overrideTo = null,
  liveDeliverableAddresses = null,
  requireSnapshot = true
} = {}) {
  const parsed = parsePacket(rawText);
  const h = parsed.header;

  if (roster && h.workspace_key && h.workspace_key !== roster.workspace_key) {
    throw new OrcaTeamError(
      "ERR_PACKET_WORKSPACE_MISMATCH",
      `Packet workspace_key "${h.workspace_key}" does not match current workspace "${roster.workspace_key}".`
    );
  }
  if (caller && h.from_address && h.from_address !== caller.address && h.from_address !== caller.terminalHandle) {
    throw new OrcaTeamError(
      "ERR_PACKET_SENDER_MISMATCH",
      `Packet from_address "${h.from_address}" does not match verified live caller "${caller.address}".`
    );
  }
  if (overrideTo && h.to_address && overrideTo !== h.to_address) {
    throw new OrcaTeamError(
      "ERR_PACKET_RECIPIENT_OVERRIDE",
      `Refusing to send packet "${h.packet_id}" to "${overrideTo}"; immutable packet is addressed to "${h.to_address}".`
    );
  }

  const snap = readImmutablePacketSnapshot(runtimeDir, h.packet_id);
  if (requireSnapshot && !snap) {
    throw new OrcaTeamError(
      "ERR_PACKET_SNAPSHOT_MISSING",
      `Packet "${h.packet_id}" has no immutable snapshot in runtime/packets/; build via packet build first.`,
      { packetId: h.packet_id }
    );
  }
  if (snap && snap.raw_packet.replace(/\r\n/g, "\n") !== rawText.replace(/\r\n/g, "\n")) {
    throw new OrcaTeamError(
      "ERR_PACKET_TAMPERED",
      `Packet file for "${h.packet_id}" differs from its immutable snapshot; refusing to send mutated packet.`,
      { packetId: h.packet_id }
    );
  }

  const targetAddr = overrideTo || h.to_address || null;
  if (!targetAddr) {
    throw new OrcaTeamError("ERR_MISSING_RECIPIENT", `Packet "${h.packet_id}" has no recipient address.`);
  }

  let handoffControlId = null;
  let resolvedTargetMember = null;

  // Special strictly-scoped control-mail allowance:
  // ONLY the on-duty secretary may send a write-free `kind: handoff` control packet to the frozen
  // `pending_handoff` old generation matching the active `handoff_id` while stage === "freezing".
  const resolveTargetMember = () => {
    if (!roster) return null;
    if (h.to_member) return roster.members?.[h.to_member] || null;
    const byAddr = Object.values(roster.members || {}).filter((m) => m.managed && m.address === targetAddr);
    if (byAddr.length === 0) return null;
    if (byAddr.length === 1) return byAddr[0];
    return (
      byAddr.find((m) => m.status === "active") ||
      byAddr.find((m) => m.status === "pending_handoff" || m.status === "closing") ||
      byAddr[0]
    );
  };

  const targetMember = resolveTargetMember();

  if (h.kind === "handoff") {
    if (h.write_claim_id || (Array.isArray(h.write_scope) && h.write_scope.length > 0)) {
      throw new OrcaTeamError("ERR_HANDOFF_PACKET_NO_WRITE", "handoff control packet must never carry write claims or scopes.");
    }
    if (!isVerifiedOnDutySecretary(roster, caller)) {
      throw new OrcaTeamError(
        "ERR_UNAUTHORIZED",
        "Only the on-duty secretary may send a handoff stop/snapshot control packet."
      );
    }
    if (!h.handoff_id) {
      throw new OrcaTeamError("ERR_MISSING_HANDOFF_ID", `Handoff control packet "${h.packet_id}" requires handoff_id.`);
    }
    const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(h.handoff_id, "handoff_id")}.state.json`);
    const ho = readJsonIfExists(hoPath, null);
    if (!ho || ho.stage !== "freezing") {
      throw new OrcaTeamError(
        "ERR_HANDOFF_CONTROL_MISMATCH",
        `Handoff "${h.handoff_id}" is missing or not in "freezing" stage (got "${ho?.stage || "missing"}").`
      );
    }
    if (ho.stop_packet_id && ho.stop_packet_id !== h.packet_id) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_STOP_PACKET_ALREADY_RESERVED",
        `Handoff "${h.handoff_id}" already reserved stop control packet "${ho.stop_packet_id}"; refusing to overwrite with "${h.packet_id}".`,
        { handoffId: h.handoff_id, existingStopPacketId: ho.stop_packet_id, requestedPacketId: h.packet_id }
      );
    }
    const oldMem = roster?.members?.[ho.old_member_id] || null;
    const seat = oldMem?.seat_id ? roster?.seats?.[oldMem.seat_id] : null;
    if (
      !oldMem ||
      oldMem.status !== "pending_handoff" ||
      seat?.handoff_id !== h.handoff_id ||
      seat?.current_member_id !== oldMem.member_id ||
      oldMem.address !== targetAddr ||
      ho.old_address !== targetAddr ||
      (h.to_member && h.to_member !== oldMem.member_id) ||
      (h.to_gen !== undefined && oldMem.gen !== h.to_gen)
    ) {
      throw new OrcaTeamError(
        "ERR_RECIPIENT_NOT_ACTIVE",
        `Handoff control packet "${h.packet_id}" does not match the frozen old generation for handoff "${h.handoff_id}".`
      );
    }
    handoffControlId = h.handoff_id;
    resolvedTargetMember = oldMem;
  } else if (roster && (h.to_member || targetMember)) {
    const mem = h.to_member ? roster.members?.[h.to_member] : targetMember;
    if (!mem || mem.status !== "active") {
      throw new OrcaTeamError(
        "ERR_RECIPIENT_NOT_ACTIVE",
        `Packet "${h.packet_id}" targets member "${h.to_member || mem?.member_id || targetAddr}" whose status is "${mem?.status || "missing"}" (must be "active").`
      );
    }
    const seat = mem.seat_id ? roster.seats?.[mem.seat_id] : null;
    if (seat && seat.current_member_id !== mem.member_id) {
      throw new OrcaTeamError(
        "ERR_STALE_GENERATION",
        `Packet "${h.packet_id}" targets "${mem.member_id}", which is no longer current member of seat "${seat.seat_id}".`
      );
    }
    if (h.to_gen !== undefined && mem.gen !== h.to_gen) {
      throw new OrcaTeamError(
        "ERR_STALE_GENERATION",
        `Packet "${h.packet_id}" targets gen ${h.to_gen}, but "${mem.member_id}" is gen ${mem.gen}.`
      );
    }
    if (mem.address && mem.address !== targetAddr) {
      throw new OrcaTeamError(
        "ERR_PACKET_RECIPIENT_MISMATCH",
        `Packet "${h.packet_id}" to_address "${targetAddr}" does not match member "${mem.member_id}" address "${mem.address}".`
      );
    }
    resolvedTargetMember = mem;
  } else if (liveDeliverableAddresses && !liveDeliverableAddresses.has(targetAddr)) {
    throw new OrcaTeamError(
      "ERR_RECIPIENT_NOT_DELIVERABLE",
      `Recipient address "${targetAddr}" is not a verified deliverable session in this workspace.`,
      { targetAddr }
    );
  }

  if (h.write_claim_id) {
    if (h.write_claim_id !== h.packet_id) {
      throw new OrcaTeamError(
        "ERR_CLAIM_PACKET_MISMATCH",
        `Packet "${h.packet_id}" cannot borrow write_claim_id "${h.write_claim_id}"; packet_id must match its own write_claim_id.`
      );
    }
    const claim = claimsDoc?.claims?.[h.write_claim_id];
    if (!claim || claim.status !== "active") {
      throw new OrcaTeamError(
        "ERR_CLAIM_NOT_ACTIVE",
        `Packet "${h.packet_id}" references write_claim_id "${h.write_claim_id}" which is missing or not active.`,
        { writeClaimId: h.write_claim_id, status: claim?.status || null }
      );
    }
    if (claim.recipient_address !== targetAddr) {
      throw new OrcaTeamError(
        "ERR_CLAIM_WRONG_RECIPIENT",
        `Write claim "${h.write_claim_id}" belongs to "${claim.recipient_address}", not "${targetAddr}".`
      );
    }
    // Verify task_id and seat_id declared in packet header match the registered write claim!
    if ((h.task_id || claim.task_id) && h.task_id !== claim.task_id) {
      throw new OrcaTeamError(
        "ERR_CLAIM_TASK_MISMATCH",
        `Packet "${h.packet_id}" task_id ("${h.task_id || "missing"}") does not match write claim task_id ("${claim.task_id || "missing"}").`
      );
    }
    if ((h.seat_id || claim.seat_id) && h.seat_id !== claim.seat_id) {
      throw new OrcaTeamError(
        "ERR_CLAIM_SEAT_MISMATCH",
        `Packet "${h.packet_id}" seat_id ("${h.seat_id || "missing"}") does not match write claim seat_id ("${claim.seat_id || "missing"}").`
      );
    }
    if (claim.recipient_managed) {
      if (resolvedTargetMember && claim.recipient_member_id !== resolvedTargetMember.member_id) {
        throw new OrcaTeamError(
          "ERR_STALE_GENERATION",
          `Write claim "${h.write_claim_id}" belongs to member "${claim.recipient_member_id}", not "${resolvedTargetMember.member_id}".`
        );
      }
      if (h.to_member && claim.recipient_member_id !== h.to_member) {
        throw new OrcaTeamError(
          "ERR_STALE_GENERATION",
          `Write claim "${h.write_claim_id}" belongs to member "${claim.recipient_member_id}", not "${h.to_member}".`
        );
      }
      if (h.to_gen !== undefined && claim.recipient_gen !== h.to_gen) {
        throw new OrcaTeamError(
          "ERR_STALE_GENERATION",
          `Write claim "${h.write_claim_id}" belongs to gen ${claim.recipient_gen}, not gen ${h.to_gen}.`
        );
      }
    }
    authorizeClaimSend({ pack, roster, pending: readPendingOps(runtimeDir), caller, claim });
    const scope = claim.paths || claim.path_segments.map(parts => parts.join("/") || ".");
    const root = workspaceRoot || roster?.workspace_root;
    for (const entry of h.write_scope || []) {
      const relative = root
        ? normalizeWorkspacePath(entry, { workspaceRoot: root })
        : path.posix.normalize(entry.replaceAll("\\", "/"));
      if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative) ||
          !scope.some(parent => pathCovers(parent, relative))) {
        throw new OrcaTeamError("ERR_WRITE_OUT_OF_SCOPE", `Packet "${h.packet_id}" requests "${entry}" outside its active claim.`,
          { packetId: h.packet_id, reqPath: entry, authorizedPaths: scope });
      }
    }
  } else if (Array.isArray(h.write_scope) && h.write_scope.length > 0) {
    throw new OrcaTeamError(
      "ERR_CLAIM_NOT_ACTIVE",
      `Packet "${h.packet_id}" declares write_scope without a matching active write_claim_id.`
    );
  }

  return {
    parsed,
    snapshot: snap,
    immutableRaw: snap ? snap.raw_packet : rawText,
    to: targetAddr,
    handoffControlId,
    targetMember: resolvedTargetMember
  };
}

export function beginLockedMailDelivery({
  runtimeDir,
  workspaceRoot = null,
  packetId,
  stage,
  caller,
  callerInfo = null,
  retryRequestId = null,
  replyTargetMsgId = null,
  bodySha256 = null,
  verifySend = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readJsonIfExists(path.join(runtimeDir, "roster.json"), null);

    let verified = null;
    if (verifySend) {
      const claimsDoc = readJsonIfExists(path.join(runtimeDir, "write-claims.json"), { schema_version: 1, claims: {} });
      verified = verifyPacketBeforeSend({
        runtimeDir,
        workspaceRoot: workspaceRoot || verifySend.workspaceRoot || roster?.workspace_root || null,
        roster,
        claimsDoc,
        caller: callerInfo || { address: caller },
        rawText: verifySend.rawText,
        pack: verifySend.pack ?? null,
        overrideTo: verifySend.overrideTo || null,
        liveDeliverableAddresses: verifySend.liveDeliverableAddresses || null,
        requireSnapshot: verifySend.requireSnapshot !== false
      });
    }

    const effectivePacketId = verified ? verified.parsed.header.packet_id : packetId;
    const effectiveStage = stage || verified?.parsed?.header?.phase || "dispatch";
    const callerKey = deriveDeliveryCallerKey({ roster, callerInfo, fallbackCaller: caller });
    const data = readPacketDelivery(runtimeDir, effectivePacketId);
    const key = `${effectiveStage}:${callerKey}`;
    const existing = data.stages[key];

    const isAmendedReply = Boolean(
      existing &&
      !verifySend &&
      (existing.status === "sent" || existing.status === "delivery_held") &&
      bodySha256 &&
      existing.body_sha256 &&
      existing.body_sha256 !== bodySha256
    );
    if (existing && (existing.status === "sent" || existing.status === "delivery_held") && existing.msg_id && !isAmendedReply) {
      return { alreadySent: true, delivery: existing, opId: null, verified, packetId: effectivePacketId, stage: effectiveStage, callerKey };
    }
    // Enforce fresh_worker_per_task inside lock on first formal dispatch delivery (catches step-by-step packet build + mail send too!).
    if (verified && verified.parsed.header.kind === "dispatch" && !existing) {
      const claimsDoc = readJsonIfExists(path.join(runtimeDir, "write-claims.json"), { schema_version: 1, claims: {} });
      const targetMember = verified.targetMember ||
        (verified.parsed.header.to_member ? roster?.members?.[verified.parsed.header.to_member] : null) ||
        Object.values(roster?.members || {}).find((m) => m.status === "active" && mailAddressMatchesRecord(verified.to, m)) ||
        null;
      assertFreshWorkerPolicyAllowed({
        runtimeDir,
        roster,
        claimsDoc,
        pack: verifySend?.pack ?? null,
        targetMember,
        taskId: verified.parsed.header.task_id || null,
        packetId: effectivePacketId,
        existingClaim: null,
        existingDelivery: null
      });
      // Advance target member's work_epoch inside the same lock so prior retirement receipts cannot apply after new dispatch starts!
      if (targetMember?.member_id && roster?.members?.[targetMember.member_id]) {
        roster.members[targetMember.member_id].work_epoch = (roster.members[targetMember.member_id].work_epoch || 0) + 1;
        atomicWriteJson(getRosterPath(runtimeDir), roster);
      }
    }
    if (existing && existing.status === "in_flight") {
      throw new OrcaTeamError(
        "ERR_MAIL_IN_FLIGHT",
        `Mail delivery for "${effectivePacketId}" stage "${effectiveStage}" by "${callerKey}" is already in-flight; refusing duplicate concurrent send.`,
        { packetId: effectivePacketId, stage: effectiveStage, callerKey, existing }
      );
    }
    if (existing && existing.status === "unknown") {
      if (!existing.retry_request_id) {
        throw new OrcaTeamError(
          "ERR_RETRY_ID_UNAVAILABLE",
          `Previous mail delivery for "${effectivePacketId}" stage "${effectiveStage}" ended with unknown outcome and has NO recorded original retry_request_id; inspect mailbox instead of replaying with a new ID.`,
          { packetId: effectivePacketId, stage: effectiveStage, callerKey }
        );
      }
      if (!retryRequestId || existing.retry_request_id !== retryRequestId) {
        throw new OrcaTeamError(
          "ERR_RETRY_ID_REQUIRED",
          `Previous mail delivery for "${effectivePacketId}" stage "${effectiveStage}" ended with unknown outcome; replay ONLY with original --retry-request "${existing.retry_request_id}".`,
          { packetId: effectivePacketId, stage: effectiveStage, callerKey, expectedRetryRequestId: existing.retry_request_id }
        );
      }
      if (existing.reply_target_msg_id && existing.reply_target_msg_id !== replyTargetMsgId) {
        throw new OrcaTeamError(
          "ERR_RETRY_PAYLOAD_MISMATCH",
          `Replay with --retry-request "${retryRequestId}" must target original --msg-id "${existing.reply_target_msg_id}" (got "${replyTargetMsgId || ""}").`,
          { packetId: effectivePacketId, stage: effectiveStage, expectedMsgId: existing.reply_target_msg_id, gotMsgId: replyTargetMsgId }
        );
      }
      if (existing.body_sha256 && existing.body_sha256 !== bodySha256) {
        throw new OrcaTeamError(
          "ERR_RETRY_PAYLOAD_MISMATCH",
          `Replay with --retry-request "${retryRequestId}" must use the exact original reply body (sha256 mismatch).`,
          { packetId: effectivePacketId, stage: effectiveStage, expectedSha256: existing.body_sha256, gotSha256: bodySha256 }
        );
      }
    }
    if (effectiveStage === "accepted" && data.stages[`completed:${callerKey}`]) {
      throw new OrcaTeamError(
        "ERR_STAGE_ALREADY_COMPLETED",
        `Packet "${effectivePacketId}" already has a recorded "completed" reply from "${callerKey}"; late "accepted" is ignored.`
      );
    }

    // Atomically reserve unique stop_packet_id inside lock BEFORE unlocking so no second handoff mail can race/overwrite it!
    if (verified?.handoffControlId) {
      const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(verified.handoffControlId, "handoff_id")}.state.json`);
      const ho = readJsonIfExists(hoPath, null);
      if (!ho || ho.stage !== "freezing") {
        throw new OrcaTeamError("ERR_HANDOFF_CONTROL_MISMATCH", `Handoff "${verified.handoffControlId}" is no longer in freezing stage.`);
      }
      if (ho.stop_packet_id && ho.stop_packet_id !== effectivePacketId) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_STOP_PACKET_ALREADY_RESERVED",
          `Handoff "${verified.handoffControlId}" already reserved stop control packet "${ho.stop_packet_id}".`
        );
      }
      ho.stop_packet_id = effectivePacketId;
      ho.stop_control_delivery_status = "in_flight";
      ho.updated_at = new Date().toISOString();
      atomicWriteJson(hoPath, ho);
    }

    const opId = `op_mail_${crypto.randomBytes(4).toString("hex")}`;
    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "mail_delivery",
      packet_id: effectivePacketId,
      packet_kind: verified?.parsed?.header?.kind || null,
      stage: effectiveStage,
      caller,
      caller_key: callerKey,
      target_address: verified?.to || null,
      target_member_id: verified?.targetMember?.member_id || verified?.parsed?.header?.to_member || null,
      target_seat_id: verified?.targetMember?.seat_id || verified?.parsed?.header?.seat_id || null,
      target_gen: verified?.targetMember?.gen ?? verified?.parsed?.header?.to_gen ?? null,
      handoff_control_id: verified?.handoffControlId || null,
      retry_request_id: retryRequestId || existing?.retry_request_id || null
    });
    const priorDeliveries = isAmendedReply
      ? [
          ...(Array.isArray(existing.previous_deliveries) ? existing.previous_deliveries : []),
          { msg_id: existing.msg_id, body_sha256: existing.body_sha256, status: existing.status, updated_at: existing.updated_at }
        ]
      : (Array.isArray(existing?.previous_deliveries) ? existing.previous_deliveries : undefined);
    data.stages[key] = {
      stage: effectiveStage,
      caller_key: callerKey,
      caller,
      caller_address: callerInfo?.address || caller,
      caller_terminal_handle: callerInfo?.terminalHandle || null,
      op_id: opId,
      msg_id: isAmendedReply ? null : (existing?.msg_id || null),
      retry_request_id: isAmendedReply ? (retryRequestId || null) : (retryRequestId || existing?.retry_request_id || null),
      reply_target_msg_id: replyTargetMsgId || existing?.reply_target_msg_id || null,
      body_sha256: bodySha256 || existing?.body_sha256 || null,
      ...(priorDeliveries ? { previous_deliveries: priorDeliveries } : {}),
      status: "in_flight",
      warnings: [],
      updated_at: new Date().toISOString()
    };
    atomicWriteJson(getDeliveryPath(runtimeDir, effectivePacketId), data);
    return { alreadySent: false, delivery: data.stages[key], opId, verified, packetId: effectivePacketId, stage: effectiveStage, callerKey };
  } finally {
    lock.release();
  }
}

export function finishLockedMailDelivery({
  runtimeDir,
  packetId,
  stage,
  caller,
  callerInfo = null,
  callerKey = null,
  opId,
  msgId = null,
  retryRequestId = null,
  status = "sent",
  warnings = [],
  meta = {},
  handoffControlId = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readJsonIfExists(path.join(runtimeDir, "roster.json"), null);
    const effectiveKey = callerKey || deriveDeliveryCallerKey({ roster, callerInfo, fallbackCaller: caller });
    const data = readPacketDelivery(runtimeDir, packetId);
    const key = `${stage}:${effectiveKey}`;
    if (!(stage === "accepted" && data.stages[`completed:${effectiveKey}`])) {
      const prevStage = data.stages[key];
      data.stages[key] = {
        stage,
        caller_key: effectiveKey,
        caller,
        caller_address: callerInfo?.address || caller,
        caller_terminal_handle: callerInfo?.terminalHandle || null,
        op_id: opId || null,
        msg_id: msgId,
        retry_request_id: retryRequestId || prevStage?.retry_request_id || null,
        reply_target_msg_id: prevStage?.reply_target_msg_id || null,
        body_sha256: prevStage?.body_sha256 || null,
        ...(Array.isArray(prevStage?.previous_deliveries) ? { previous_deliveries: prevStage.previous_deliveries } : {}),
        status,
        warnings,
        meta,
        updated_at: new Date().toISOString()
      };
      atomicWriteJson(getDeliveryPath(runtimeDir, packetId), data);
    }
    if (handoffControlId) {
      const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(handoffControlId, "handoff_id")}.state.json`);
      const ho = readJsonIfExists(hoPath, null);
      if (ho && ho.stop_packet_id === packetId) {
        ho.stop_control_delivery_status = status;
        if ((status === "sent" || status === "delivery_held") && msgId) {
          ho.stop_control_msg_id = msgId;
        }
        ho.updated_at = new Date().toISOString();
        atomicWriteJson(hoPath, ho);
      }
    }
    if (opId) finishPendingOp(runtimeDir, opId);
    return data.stages[key];
  } finally {
    lock.release();
  }
}

export async function fetchInboundMessageById({ orcaClient, callerAddress, callerTerminalHandle = null, msgId } = {}) {
  if (!msgId || !String(msgId).trim()) {
    throw new OrcaTeamError("ERR_MISSING_MSG_ID", "A concrete inbound message ID is required.");
  }
  const targetId = String(msgId).trim();
  const allowedRecipients = new Set([callerAddress, callerTerminalHandle].filter(Boolean));
  if (allowedRecipients.size === 0) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified caller mailbox address is required to inspect inbound messages.");
  }
  const normalize = (m) => ({
    id: m.id,
    type: m.type || "status",
    from: m.from_handle || m.from || null,
    to: m.to_handle || m.to || null,
    subject: m.subject || "",
    body: m.body || ""
  });
  const matchesCallerRecipient = (norm) => Boolean(norm.id === targetId && norm.to && allowedRecipients.has(norm.to));

  // 1. Prefer full inbox scoped STRICTLY to this verified caller's own mailbox address(es) / terminal handle.
  //    Per Orca v1.4.290 cli/specs/orchestration.js:129-132, `inbox --terminal` is a target filter (allowed even for injected sessions),
  //    whereas calling `inbox` without `--terminal` reads ALL mailboxes across the entire Orca host — NEVER do that!
  if (typeof orcaClient?.inbox === "function") {
    for (const addr of allowedRecipients) {
      try {
        const res = await orcaClient.inbox({ terminal: addr, limit: 100, full: true });
        const messages = res?.result?.messages || [];
        for (const raw of messages) {
          const norm = normalize(raw);
          if (matchesCallerRecipient(norm)) return norm;
        }
      } catch {
        // try next allowed address or fall through to check --all --full
      }
    }
  }

  // 2. Fallback to caller's own `orchestration check --all --full` (NEVER passes --terminal; strictly checks recipient match!)
  if (typeof orcaClient?.checkMail === "function") {
    try {
      const res = await orcaClient.checkMail({ all: true, full: true });
      const messages = res?.result?.messages || [];
      for (const raw of messages) {
        const norm = normalize(raw);
        if (matchesCallerRecipient(norm)) return norm;
      }
    } catch {
      // fall through
    }
  }

  throw new OrcaTeamError(
    "ERR_MESSAGE_NOT_FOUND",
    `Inbound message "${targetId}" addressed to caller mailbox "${callerAddress}" was not found.`,
    { msgId: targetId, callerAddress }
  );
}


function liveRecipients(view) {
  const entries = [];
  if (view.secretary && view.secretary.live_on_host !== false) {
    entries.push({ ...view.secretary, role: "secretary" });
  }
  for (const seat of view.seats || []) {
    const member = seat.current_member;
    if (member?.status !== "active" || member.live_on_host === false) continue;
    if (member.session_ref && member.live_session_ref &&
        !sessionRefsMatch(member.session_ref, member.live_session_ref, { allowUnpinnedSession: true })) continue;
    entries.push({ ...member, role: seat.role, seat_id: seat.seat_id });
  }
  return entries.concat((view.unmanaged || []).filter(member => member.deliverable));
}

export function resolveMailTarget(view, target, pack = null) {
  if (!target) throw new OrcaTeamError("ERR_MISSING_RECIPIENT", "Specify a member, seat, role, or mailbox.");
  const entries = liveRecipients(view);
  let matches = entries.filter(member => member.member_id === target || member.seat_id === target || mailAddressMatchesRecord(target, member));
  if (!matches.length && isRoleName(target)) {
    // Ordinary mail needs no routing file. Both packs treat merge and merger as the same role.
    const rolePack = pack ?? loadPackForPreview("default");
    const role = normalizePackRole(rolePack, target).role;
    matches = entries.filter(member => isRoleName(member.role) && normalizePackRole(rolePack, member.role).role === role);
  }
  if (matches.length !== 1) {
    throw new OrcaTeamError(matches.length ? "ERR_AMBIGUOUS_RECIPIENT" : "ERR_RECIPIENT_NOT_DELIVERABLE",
      `Recipient "${target}" matches ${matches.length} live members in this workspace.`,
      { target, addresses: matches.map(member => member.address) });
  }
  return matches[0];
}

function mailBodyPath(runtimeDir) {
  return safeJoinUnder(runtimeDir, ".send-tmp", `${crypto.randomUUID()}.txt`);
}

export function packetMailOptions({ runtimeDir, to, packetId, kind, subject, type, retryRequest }) {
  const options = validateSendMailArgs({ to, type: type ?? (kind === "handoff" ? "handoff" : "question"),
    subject: subject ?? `${kind}:${packetId}`, bodyFile: mailBodyPath(runtimeDir) });
  return { ...options, retryRequest, full: true };
}

async function sendPreparedMail(client, method, options, body) {
  const send = client[method].bind(client);
  const file = options.bodyFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    try {
      const response = await send(options);
      return { ...parseMailReceipt(response), raw: response.result };
    } finally {
      fs.rmSync(file, { force: true });
    }
  } catch (err) {
    // Once the prepared request reached the host call, failure is not proof of non-delivery.
    throw new OrcaTeamError(err.code || "ERR_MAIL_DELIVERY_FAILED", err.message, { ...err.details, delivery_status: "unknown" });
  }
}

// Both the sealed body and its native retry ID must survive an uncertain host outcome.
async function deliverReserved(ctx, gate, body, method, options, completionMeta = {}) {
  if (gate.alreadySent) {
    return { reused_existing: true, messageId: gate.delivery.msg_id, delivery: gate.delivery,
      deliveryHeld: gate.delivery.status === "delivery_held" };
  }
  const record = {
    runtimeDir: ctx.runtimeDir, packetId: gate.packetId, stage: gate.stage,
    caller: ctx.caller.address, callerInfo: ctx.caller, callerKey: gate.callerKey,
    opId: gate.opId, handoffControlId: gate.verified?.handoffControlId || null
  };
  const retryRequest = options.retryRequest;
  let receipt;
  try {
    receipt = await sendPreparedMail(ctx.orcaClient, method, options, body);
  } catch (err) {
    const details = err.details || {};
    finishLockedMailDelivery({ ...record, status: details.delivery_status === "unknown" ? "unknown" : "failed", msgId: null,
      retryRequestId: details.orchestrationRequestId || details.orcaData?.orchestrationRequestId ||
        details.orcaData?.retryRequestId || retryRequest || null,
      meta: { error: err.message, orcaCode: details.orcaCode || null }
    });
    throw err;
  }
  finishLockedMailDelivery({ ...record, msgId: receipt.messageId, retryRequestId: receipt.retryRequestId || retryRequest || null,
    status: receipt.deliveryHeld ? "delivery_held" : "sent", warnings: receipt.warnings, meta: completionMeta });
  return receipt;
}

export async function sendPacketMail({ ctx, liveRoster, pack = null, rawText, to = null, stage = null, retryRequest, subject, type }) {
  const { header } = parsePacket(rawText);
  const options = packetMailOptions({ runtimeDir: ctx.runtimeDir, to: to ?? header.to_address,
    packetId: header.packet_id, kind: header.kind, type, subject, retryRequest });
  const gate = beginLockedMailDelivery({
    runtimeDir: ctx.runtimeDir, workspaceRoot: ctx.workspace.workspaceRoot,
    caller: ctx.caller.address, callerInfo: ctx.caller, stage, retryRequestId: retryRequest,
    verifySend: { rawText, pack, overrideTo: to, requireSnapshot: true,
      liveDeliverableAddresses: new Set(liveRecipients(liveRoster).map(member => member.address)) }
  });
  return deliverReserved(ctx, gate, gate.verified.immutableRaw, "sendMail", options);
}

export async function replyPacketMail({ ctx, rawText, msgId, stage, retryRequest }) {
  const { header } = parsePacket(rawText);
  if (header.from_address && ![ctx.caller.address, ctx.caller.terminalHandle].includes(header.from_address)) {
    throw new OrcaTeamError("ERR_PACKET_SENDER_MISMATCH", "The reply sender is not the verified live caller.");
  }
  const original = await fetchInboundMessageById({ orcaClient: ctx.orcaClient, callerAddress: ctx.caller.address,
    callerTerminalHandle: ctx.caller.terminalHandle, msgId });
  if (header.in_reply_to_packet) {
    const { fields } = parseStructuredReply(original.body);
    const matched = fields.packet_id ? fields.packet_id === header.in_reply_to_packet :
      `${original.subject}\n${original.body}`.includes(header.in_reply_to_packet);
    if (!matched) throw new OrcaTeamError("ERR_REPLY_PACKET_MISMATCH", "The inbound message does not match the packet being answered.");
  }
  const options = { msgId: original.id, bodyFile: mailBodyPath(ctx.runtimeDir), retryRequest, full: true };
  buildReplyMailArgs(options);
  const effectiveStage = stage || header.phase || "completed";
  // Evaluate declared action skills on sealed target packet for completed replies (without blocking stop-writes/blocked replies!).
  const completionMeta = {};
  if (header.in_reply_to_packet && effectiveStage === "completed") {
    const targetSnap = readImmutablePacketSnapshot(ctx.runtimeDir, header.in_reply_to_packet);
    const skillEntries = targetSnap?.metadata?.skill_entries || [];
    const reqSkills = requiredSkillsForVerification(skillEntries);
    if (reqSkills.length > 0) {
      const replyFields = parseStructuredReply(rawText, { strictDuplicates: false }).fields;
      try {
        const verifiedEv = verifySkillEvidenceReceipt({
          skillEntries,
          receiptFields: replyFields,
          contextLabel: `Reply to packet "${header.in_reply_to_packet}"`
        });
        completionMeta.skill_evidence_verified = true;
        completionMeta.skill_evidence_attestation = verifiedEv.attestation;
        completionMeta.skill_evidence = verifiedEv.evidence;
      } catch (skErr) {
        completionMeta.skill_evidence_verified = false;
        completionMeta.skill_evidence_missing = skErr.details?.missingSkills || reqSkills.map((e) => e.skill);
      }
    }
  }
  const gate = beginLockedMailDelivery({ runtimeDir: ctx.runtimeDir, packetId: header.in_reply_to_packet || header.packet_id,
    caller: ctx.caller.address, callerInfo: ctx.caller, stage: effectiveStage,
    retryRequestId: retryRequest, replyTargetMsgId: original.id,
    bodySha256: crypto.createHash("sha256").update(rawText, "utf8").digest("hex") });
  return deliverReserved(ctx, gate, rawText, "replyMail", options, completionMeta);
}

export async function sendLightMail({ ctx, recipient, subject, body, type = "status", replyTo, retryRequest, verbatimUserTask = false }) {
  validateLightMail({ subject, type, body });
  if (!verbatimUserTask) assertNonWriteMail(body);
  const options = { to: recipient.address, subject, type, bodyFile: mailBodyPath(ctx.runtimeDir), retryRequest, full: true };
  if (replyTo) {
    const original = await fetchInboundMessageById({ orcaClient: ctx.orcaClient, callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle, msgId: replyTo });
    if (!mailAddressMatchesRecord(original.from, recipient)) {
      throw new OrcaTeamError("ERR_PACKET_RECIPIENT_MISMATCH", "The message being answered did not come from the selected recipient.");
    }
    options.msgId = original.id;
    buildReplyMailArgs(options);
  } else {
    validateSendMailArgs(options);
  }
  const { raw, ...receipt } = await sendPreparedMail(ctx.orcaClient, replyTo ? "replyMail" : "sendMail", options, body);
  return { ...receipt, to: recipient.address, write_claim_id: null };
}
