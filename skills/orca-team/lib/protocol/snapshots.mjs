import crypto from "node:crypto";
import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { readJsonIfExists, writeExclusiveFile } from "../core/lock-store.mjs";
import { safeJoinUnder, validateSafeId } from "../core/paths.mjs";

export function saveOrchestrationContentSnapshot(runtimeDir, content) {
  const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
  const snapPath = safeJoinUnder(runtimeDir, "orchestrations", `${sha256}.md`);
  if (!fs.existsSync(snapPath)) {
    try {
      writeExclusiveFile(snapPath, content);
    } catch (err) {
      if (err.code !== "ERR_ALREADY_EXISTS") throw err;
    }
  }
  return { sha256, path: snapPath };
}

export function saveImmutablePacketSnapshot(runtimeDir, record) {
  if (!record || !record.packet_id) {
    throw new OrcaTeamError("ERR_MISSING_PACKET_ID", "Immutable packet snapshot requires packet_id.");
  }
  const safeId = validateSafeId(record.packet_id, "packet_id");
  let orchestrationRef = null;
  let orchestrationPath = null;
  if (record.orchestration && typeof record.orchestration.content === "string") {
    const saved = saveOrchestrationContentSnapshot(runtimeDir, record.orchestration.content);
    orchestrationPath = saved.path;
    orchestrationRef = {
      id: record.orchestration.id || null,
      source: record.orchestration.source || null,
      sha256: saved.sha256,
      snapshot_file: `orchestrations/${saved.sha256}.md`
    };
  }

  const packetPath = safeJoinUnder(runtimeDir, "packets", `${safeId}.json`);
  const payload = {
    schema_version: 1,
    packet_id: safeId,
    kind: record.kind || null,
    raw_packet: record.raw_packet,
    effective_skills: Array.isArray(record.effective_skills) ? [...record.effective_skills] : [],
    orchestration: orchestrationRef,
    write_claim_id: record.write_claim_id || null,
    metadata: record.metadata || {},
    created_at: new Date().toISOString()
  };

  writeExclusiveFile(packetPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { packetPath, orchestrationPath, snapshot: payload };
}

export function readImmutablePacketSnapshot(runtimeDir, packetId) {
  const safeId = validateSafeId(packetId, "packet_id");
  const packetPath = safeJoinUnder(runtimeDir, "packets", `${safeId}.json`);
  return readJsonIfExists(packetPath, null);
}
