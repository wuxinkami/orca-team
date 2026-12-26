import crypto from "node:crypto";
import fs from "node:fs";
import { buildReplyMailArgs, parseMailReceipt, validateSendMailArgs } from "../orca/client.mjs";
import { mailAddressMatchesRecord } from "../orca/identity.mjs";
import { ENVELOPE_BANNER } from "../protocol/envelope.mjs";
import { assertNoReceiptHeaders, validateLightMail } from "../protocol/light-mail.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { getDeliveryPath, readPacketDelivery } from "../protocol/delivery.mjs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, validateSafeId } from "../core/paths.mjs";
import { callerMatchesRecord, sessionRefsMatch } from "../orca/identity.mjs";
import { assertRuntimeConsistent, beginPendingOp, finishPendingOp, readPendingOps } from "../runtime/intents.mjs";
import { isRoleName } from "../packs/manifest.mjs";
import { loadPackForPreview, normalizePackRole } from "../packs/registry.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import { assertFreshWorkerPolicyAllowed, assertRouterRecipient } from "./policy.mjs";

/**
 * Derives a stable, mailbox-spelling-independent deduplication key for a caller's member generation or router tenure.
 * Prevents the same terminal from bypassing idempotency/unknown-retry gates when switching between `term_...` and `orca_session_id:...`.
 */
export function deriveDeliveryCallerKey({ roster = null, callerInfo = null, fallbackCaller = null } = {}) {
  const effectiveCaller = callerInfo || (fallbackCaller ? { address: fallbackCaller } : null);
  if (roster && effectiveCaller) {
    if (roster.router && callerMatchesRecord(effectiveCaller, roster.router, { allowUnpinnedSession: true })) {
      return `tenure:${roster.router.tenure_id}`;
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

function isVerifiedOnDutyRouter(roster, caller) {
  if (!roster?.router || !caller) return false;
  return callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true });
}

export function verifyPacketBeforeSend({
  runtimeDir,
  roster,
  caller,
  rawText,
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

  if (roster?.router && mailAddressMatchesRecord(targetAddr, roster.router)) {
    assertRouterRecipient(h.kind, "router");
  }
  let handoffControlId = null;
  let resolvedTargetMember = null;

  // Special strictly-scoped control-mail allowance:
  // ONLY the on-duty router may send a `kind: handoff` control packet to the frozen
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
    if (!h.handoff_id) {
      if (!isVerifiedOnDutyRouter(roster, caller)) {
        throw new OrcaTeamError(
          "ERR_UNAUTHORIZED",
          "Only the on-duty router or the authorized handoff handler may send a handoff stop/snapshot control packet."
        );
      }
      throw new OrcaTeamError("ERR_MISSING_HANDOFF_ID", `Handoff control packet "${h.packet_id}" requires handoff_id.`);
    }
    const hoPath = safeJoinUnder(runtimeDir, "handoffs", `${validateSafeId(h.handoff_id, "handoff_id")}.state.json`);
    const ho = readJsonIfExists(hoPath, null);
    const isAuthorizedHandoffSender =
      isVerifiedOnDutyRouter(roster, caller) ||
      Boolean(ho?.handler && callerMatchesRecord(caller, ho.handler, { allowUnpinnedSession: true }));
    if (!isAuthorizedHandoffSender) {
      throw new OrcaTeamError(
        "ERR_UNAUTHORIZED",
        "Only the on-duty router or the authorized handoff handler (e.g. active PM) may send a handoff stop/snapshot control packet."
      );
    }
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
    const isRouterTarget = ho.target_kind === "router";
    const seat = !isRouterTarget && oldMem?.seat_id ? roster?.seats?.[oldMem.seat_id] : null;
    const bindingMatches = isRouterTarget
      ? Boolean(roster?.router_handoff_id === h.handoff_id && roster?.router?.member_id === oldMem?.member_id)
      : Boolean(seat?.handoff_id === h.handoff_id && seat?.current_member_id === oldMem?.member_id);
    if (
      !oldMem ||
      oldMem.status !== "pending_handoff" ||
      !bindingMatches ||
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

  return {
    parsed,
    snapshot: snap,
    immutableRaw: snap ? snap.raw_packet : rawText,
    to: targetAddr,
    handoffControlId,
    targetMember: resolvedTargetMember
  };
}

function assertNoActiveLifecycleReservationForRecipient(runtimeDir, { memberId = null, seatId = null, address = null } = {}) {
  if (!runtimeDir) return;
  const pending = readPendingOps(runtimeDir);
  const blocking = Object.values(pending.ops || {}).find((op) => {
    if (!op || (op.kind !== "member_resume" && op.kind !== "member_close")) return false;
    if (memberId && op.member_id === memberId) return true;
    if (seatId && op.seat_id && op.seat_id === seatId) return true;
    if (address && op.address && op.address === address) return true;
    return false;
  });
  if (blocking) {
    throw new OrcaTeamError(
      "ERR_RECIPIENT_NOT_DELIVERABLE",
      `Recipient "${memberId || address}" has an active "${blocking.kind}" operation in progress (${blocking.op_id}); wait before sending mail.`,
      { op_id: blocking.op_id, kind: blocking.kind, memberId, seatId, address }
    );
  }
}

export function beginLockedMailDelivery({
  runtimeDir,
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
    const roster = readRoster(runtimeDir);

    let verified = null;
    if (verifySend) {
      verified = verifyPacketBeforeSend({
        runtimeDir,
        roster,
        caller: callerInfo || { address: caller },
        rawText: verifySend.rawText,
        overrideTo: verifySend.overrideTo || null,
        liveDeliverableAddresses: verifySend.liveDeliverableAddresses || null,
        requireSnapshot: verifySend.requireSnapshot !== false
      });
      assertNoActiveLifecycleReservationForRecipient(runtimeDir, {
        memberId: verified.targetMember?.member_id || verified.parsed?.header?.to_member || null,
        seatId: verified.targetMember?.seat_id || verified.parsed?.header?.seat_id || null,
        address: verified.to || verifySend.overrideTo || null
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
      const targetMember = verified.targetMember ||
        (verified.parsed.header.to_member ? roster?.members?.[verified.parsed.header.to_member] : null) ||
        Object.values(roster?.members || {}).find((m) => m.status === "active" && mailAddressMatchesRecord(verified.to, m)) ||
        null;
      assertFreshWorkerPolicyAllowed({
        runtimeDir,
        roster,
        pack: verifySend?.pack ?? null,
        targetMember,
        taskId: verified.parsed.header.task_id || null,
        packetId: effectivePacketId,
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
    const roster = readRoster(runtimeDir);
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

function extractMessageTimestamp(m) {
  return m?.created_at || m?.createdAt || m?.timestamp || m?.delivered_at || m?.deliveredAt || null;
}

export function summarizeInboundMessage(raw) {
  const rawBody = typeof raw?.body === "string" ? raw.body : "";
  let fields = {};
  if (rawBody) {
    try {
      fields = parseStructuredReply(rawBody, { strictDuplicates: false }).fields || {};
    } catch {
      fields = {};
    }
  }
  return {
    msg_id: String(raw.id),
    from: raw.from_handle || raw.from || null,
    timestamp: extractMessageTimestamp(raw),
    type: raw.type || "status",
    packet_id: fields.packet_id || null,
    in_reply_to_packet: fields.in_reply_to_packet || null,
    kind: fields.kind || (rawBody.startsWith(ENVELOPE_BANNER) ? "light" : null),
    phase: fields.phase || null,
    subject: raw.subject || ""
  };
}

export async function listCallerMailInbox({
  orcaClient,
  callerAddress,
  callerTerminalHandle = null,
  limit = 10,
  packetId = null,
  unreadOnly = false
} = {}) {
  const allowedRecipients = new Set([callerAddress, callerTerminalHandle].filter(Boolean));
  if (allowedRecipients.size === 0) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified caller mailbox address is required to inspect inbound messages.");
  }
  const parsedLimit = limit === undefined || limit === null || limit === "" ? 10 : Number(limit);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `--limit must be an integer between 1 and 200 (got "${limit}").`, { limit });
  }
  const targetPacket = typeof packetId === "string" && packetId.trim() ? packetId.trim() : null;

  let rawRows = null;
  if (typeof orcaClient?.checkMail === "function") {
    try {
      const res = await orcaClient.checkMail(unreadOnly ? { peek: true } : { all: true });
      if (Array.isArray(res?.result?.messages)) {
        rawRows = res.result.messages;
      }
    } catch (err) {
      if (typeof orcaClient?.inbox !== "function") throw err;
    }
  }
  if (rawRows === null && typeof orcaClient?.inbox === "function") {
    rawRows = [];
    const fetchLimit = Math.max(parsedLimit * 2, 100);
    for (const addr of allowedRecipients) {
      const res = await orcaClient.inbox({ terminal: addr, limit: fetchLimit, full: true });
      const msgs = Array.isArray(res?.result?.messages) ? res.result.messages : [];
      for (const m of msgs) {
        if (unreadOnly && m && m.read !== 0 && m.read !== false && m.read !== "0") continue;
        rawRows.push(m);
      }
    }
  }
  if (!Array.isArray(rawRows)) {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Unable to inspect caller mailbox on Orca host.");
  }

  const deduped = new Map();
  let seq = 0;
  for (const m of rawRows) {
    if (!m || typeof m !== "object" || m._keepalive || m._heartbeat) continue;
    if (typeof m.id !== "string" || !m.id.trim()) continue;
    const explicitTo = m.to_handle || m.to || null;
    if (explicitTo && !allowedRecipients.has(explicitTo)) continue;
    const id = m.id.trim();
    if (!deduped.has(id)) {
      deduped.set(id, { row: m, order: seq++ });
    }
  }

  const ordered = [...deduped.values()]
    .sort((a, b) => {
      const ta = extractMessageTimestamp(a.row) || "";
      const tb = extractMessageTimestamp(b.row) || "";
      if (ta && tb && ta !== tb) return ta.localeCompare(tb);
      const sa = Number(a.row.sequence);
      const sb = Number(b.row.sequence);
      if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sa - sb;
      return a.order - b.order;
    })
    .map((entry) => summarizeInboundMessage(entry.row));

  const matched = targetPacket
    ? ordered.filter((item) => item.packet_id === targetPacket || item.in_reply_to_packet === targetPacket)
    : ordered;
  const selected = matched.slice(-parsedLimit);

  return {
    mailbox: callerAddress || callerTerminalHandle,
    unread_only: Boolean(unreadOnly),
    limit: parsedLimit,
    ...(targetPacket ? { packet_id_filter: targetPacket } : {}),
    total_matching_count: matched.length,
    omitted_count: Math.max(0, matched.length - selected.length),
    messages: selected
  };
}

export async function showCallerMailMessage({
  orcaClient,
  callerAddress,
  callerTerminalHandle = null,
  msgId
} = {}) {
  const msg = await fetchInboundMessageById({
    orcaClient,
    callerAddress,
    callerTerminalHandle,
    msgId
  });
  let fields = {};
  if (msg.body) {
    try {
      fields = parseStructuredReply(msg.body, { strictDuplicates: false }).fields || {};
    } catch {
      fields = {};
    }
  }
  return {
    msg_id: msg.id,
    id: msg.id,
    from: msg.from,
    to: msg.to,
    timestamp: msg.timestamp || null,
    type: msg.type,
    packet_id: fields.packet_id || null,
    in_reply_to_packet: fields.in_reply_to_packet || null,
    kind: fields.kind || (msg.body.startsWith(ENVELOPE_BANNER) ? "light" : null),
    phase: fields.phase || null,
    subject: msg.subject,
    header: Object.keys(fields).length > 0 ? fields : null,
    body: msg.body
  };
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
    timestamp: extractMessageTimestamp(m),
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
        // try next allowed address or fall through to check --all
      }
    }
  }

  // 2. Fallback to caller's own `orchestration check --all` (NEVER passes --terminal; strictly checks recipient match!)
  if (typeof orcaClient?.checkMail === "function") {
    try {
      const res = await orcaClient.checkMail({ all: true });
      const messages = res?.result?.messages || [];
      for (const raw of messages) {
        if (!raw || raw._keepalive || raw._heartbeat) continue;
        const norm = normalize(raw);
        if (norm.id !== targetId) continue;
        if (norm.to && !allowedRecipients.has(norm.to)) continue;
        return { ...norm, to: norm.to || callerAddress || callerTerminalHandle };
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
  if (view.router && view.router.live_on_host !== false) {
    const routerRefOk =
      !view.router.session_ref ||
      !view.router.live_session_ref ||
      sessionRefsMatch(view.router.session_ref, view.router.live_session_ref, { allowUnpinnedSession: true });
    if (routerRefOk) {
      entries.push({ ...view.router, role: "router" });
    }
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
    runtimeDir: ctx.runtimeDir,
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
  const { fields } = parseStructuredReply(original.body);
  if (
    header.packet_id &&
    ((header.in_reply_to_packet && header.packet_id === header.in_reply_to_packet) ||
      (fields.packet_id && header.packet_id === fields.packet_id))
  ) {
    throw new OrcaTeamError(
      "ERR_REPLY_PACKET_MISMATCH",
      `Receipt packet_id "${header.packet_id}" reuses the original dispatch packet_id (回执 packet_id 必须是新建唯一单号，原派工单号填在 in_reply_to_packet).`,
      { packetId: header.packet_id, originalPacketId: fields.packet_id || header.in_reply_to_packet }
    );
  }
  if (header.in_reply_to_packet) {
    const matched = fields.packet_id ? fields.packet_id === header.in_reply_to_packet :
      `${original.subject}\n${original.body}`.includes(header.in_reply_to_packet);
    if (!matched) {
      throw new OrcaTeamError(
        "ERR_REPLY_PACKET_MISMATCH",
        `The inbound message (${fields.packet_id ? `packet_id="${fields.packet_id}"` : `msg_id="${original.id}"`}) does not match in_reply_to_packet="${header.in_reply_to_packet}" (回执 packet_id 必须是新建唯一单号，原派工单号填在 in_reply_to_packet，并用 mail inbox 核对原信 --msg-id).`,
        { msgId: original.id, originalPacketId: fields.packet_id || null, inReplyToPacket: header.in_reply_to_packet }
      );
    }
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
  if (!verbatimUserTask) assertNoReceiptHeaders(body);
  assertNoActiveLifecycleReservationForRecipient(ctx?.runtimeDir, {
    memberId: recipient?.member_id || null,
    seatId: recipient?.seat_id || null,
    address: recipient?.address || null
  });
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
  return { ...receipt, to: recipient.address };
}
