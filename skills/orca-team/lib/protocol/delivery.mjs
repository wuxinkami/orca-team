import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, validateSafeId } from "../core/paths.mjs";

export function getDeliveryPath(runtimeDir, packetId) {
  const safeId = validateSafeId(packetId, "packet_id");
  return safeJoinUnder(runtimeDir, "deliveries", `${safeId}.json`);
}

export function readPacketDelivery(runtimeDir, packetId) {
  return readJsonIfExists(getDeliveryPath(runtimeDir, packetId), {
    schema_version: 1,
    packet_id: packetId,
    stages: {},
    early_receipts: [],
    accepted_receipts: {}
  });
}

export function recordPacketDelivery(runtimeDir, {
  packetId,
  stage,
  caller,
  msgId = null,
  retryRequestId = null,
  status = "sent",
  warnings = [],
  meta = {}
} = {}) {
  if (!packetId || !stage || !caller) {
    throw new OrcaTeamError("ERR_INVALID_DELIVERY_RECORD", "Delivery record requires packetId, stage, and caller.");
  }
  const data = readPacketDelivery(runtimeDir, packetId);
  const key = `${stage}:${caller}`;
  if (stage === "accepted" && data.stages[`completed:${caller}`]) {
    return data;
  }
  data.stages[key] = {
    stage,
    caller,
    msg_id: msgId,
    retry_request_id: retryRequestId,
    status,
    warnings,
    meta,
    updated_at: new Date().toISOString()
  };
  atomicWriteJson(getDeliveryPath(runtimeDir, packetId), data);
  return data;
}

export function stageEarlyReceipt(runtimeDir, {
  packetId,
  preAllocatedMemberId,
  senderAddress,
  senderSessionRef,
  phase,
  msgId,
  rawBody = ""
} = {}) {
  const data = readPacketDelivery(runtimeDir, packetId);
  data.early_receipts.push({
    pre_allocated_member_id: preAllocatedMemberId,
    sender_address: senderAddress,
    sender_session_ref: senderSessionRef || null,
    phase,
    msg_id: msgId,
    raw_body: rawBody,
    staged_at: new Date().toISOString()
  });
  atomicWriteJson(getDeliveryPath(runtimeDir, packetId), data);
  return data;
}

export function reconcileEarlyReceipts(runtimeDir, { packetId, memberId, verifiedAddress, verifiedSessionRef = null } = {}) {
  const data = readPacketDelivery(runtimeDir, packetId);
  const accepted = [];
  const remaining = [];

  for (const item of data.early_receipts || []) {
    const memberOk = item.pre_allocated_member_id === memberId;
    const addrOk = item.sender_address === verifiedAddress;
    const sessionOk = !verifiedSessionRef || !item.sender_session_ref || item.sender_session_ref === verifiedSessionRef;
    if (memberOk && addrOk && sessionOk) {
      accepted.push(item);
      if (!(item.phase === "accepted" && data.accepted_receipts.completed)) {
        data.accepted_receipts[item.phase] = {
          msg_id: item.msg_id,
          sender_address: verifiedAddress,
          sender_session_ref: verifiedSessionRef,
          accepted_at: new Date().toISOString()
        };
      }
    } else {
      remaining.push(item);
    }
  }

  data.early_receipts = remaining;
  atomicWriteJson(getDeliveryPath(runtimeDir, packetId), data);
  return { accepted, remaining };
}
