import crypto from "node:crypto";
import { OrcaTeamError } from "../core/errors.mjs";
import { validateSafeId } from "../core/paths.mjs";

export const PACKET_SCHEMA = "orca-team/packet/v1";
export const VALID_PACKET_KINDS = new Set([
  "dispatch",
  "skill_check",
  "review",
  "handoff",
  "handoff_verify",
  "translator_relay",
  "receipt"
]);
export const VALID_SKILL_MODES = new Set(["inherit", "append", "replace", "clear"]);
export const VALID_PHASES = new Set(["accepted", "blocked", "completed"]);

const LIST_KEYS = new Set(["active_skills", "write_scope"]);
const INT_KEYS = new Set(["to_gen"]);
const BOOL_KEYS = new Set(["require_ack"]);

const HEADER_ORDER = [
  "schema",
  "kind",
  "packet_id",
  "workspace_key",
  "task_id",
  "seat_id",
  "round_id",
  "from_role",
  "from_member",
  "from_address",
  "to_role",
  "to_member",
  "to_gen",
  "to_address",
  "orchestration_id",
  "orchestration_source",
  "orchestration_sha256",
  "active_skills_mode",
  "active_skills",
  "write_claim_id",
  "write_scope",
  "require_ack",
  "in_reply_to_packet",
  "handoff_id",
  "phase"
];

export function mintPacketId(prefix = "pkt") {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

export function resolveActiveSkills({ defaultSkills = [], mode = "inherit", skills = [] } = {}) {
  if (!VALID_SKILL_MODES.has(mode)) {
    throw new OrcaTeamError("ERR_INVALID_SKILL_MODE", `Invalid active_skills_mode "${mode}".`, { mode });
  }
  const cleanDefaults = (defaultSkills || []).map((s) => String(s).trim()).filter(Boolean);
  const cleanExtra = (skills || []).map((s) => String(s).trim()).filter(Boolean);

  if (mode === "inherit") return Array.from(new Set(cleanDefaults));
  if (mode === "append") return Array.from(new Set([...cleanDefaults, ...cleanExtra]));
  if (mode === "replace") return Array.from(new Set(cleanExtra));
  return [];
}

function serializeHeaderValue(key, val) {
  if (LIST_KEYS.has(key)) {
    const arr = Array.isArray(val) ? val : [];
    return JSON.stringify(arr);
  }
  if (BOOL_KEYS.has(key)) {
    return val ? "true" : "false";
  }
  if (typeof val === "object" && val !== null) {
    return JSON.stringify(val);
  }
  return String(val);
}

export function formatPacket(fields = {}) {
  const kind = fields.kind;
  if (!VALID_PACKET_KINDS.has(kind)) {
    throw new OrcaTeamError("ERR_INVALID_PACKET_KIND", `Invalid packet kind "${kind}".`, { kind });
  }
  validateSafeId(fields.packet_id, "packet_id");
  if (fields.active_skills_mode && !VALID_SKILL_MODES.has(fields.active_skills_mode)) {
    throw new OrcaTeamError("ERR_INVALID_SKILL_MODE", `Invalid active_skills_mode "${fields.active_skills_mode}".`);
  }
  if (fields.phase && !VALID_PHASES.has(fields.phase)) {
    throw new OrcaTeamError("ERR_INVALID_PHASE", `Invalid phase "${fields.phase}".`);
  }
  if (kind === "skill_check" && (fields.write_claim_id || (Array.isArray(fields.write_scope) && fields.write_scope.length > 0))) {
    throw new OrcaTeamError(
      "ERR_SKILL_CHECK_NO_WRITE",
      "skill_check packet must never carry write_claim_id or write_scope (enabling a skill does not grant write permission)."
    );
  }
  if (kind === "handoff" && (fields.write_claim_id || (Array.isArray(fields.write_scope) && fields.write_scope.length > 0))) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_PACKET_NO_WRITE",
      "handoff control packet must never carry write_claim_id or write_scope."
    );
  }

  const headerObj = { schema: PACKET_SCHEMA, ...fields };
  const body = typeof fields.body === "string" ? fields.body : "";
  delete headerObj.body;

  const lines = [];
  const emitted = new Set();

  for (const key of HEADER_ORDER) {
    if (headerObj[key] !== undefined && headerObj[key] !== null && headerObj[key] !== "") {
      const val = serializeHeaderValue(key, headerObj[key]);
      if (/[\r\n]/.test(val)) {
        throw new OrcaTeamError("ERR_PACKET_NEWLINE_IN_HEADER", `Header field "${key}" must not contain newlines.`);
      }
      lines.push(`${key}: ${val}`);
      emitted.add(key);
    }
  }
  for (const [key, rawVal] of Object.entries(headerObj)) {
    if (emitted.has(key) || rawVal === undefined || rawVal === null || rawVal === "") continue;
    const val = serializeHeaderValue(key, rawVal);
    if (/[\r\n]/.test(val)) {
      throw new OrcaTeamError("ERR_PACKET_NEWLINE_IN_HEADER", `Header field "${key}" must not contain newlines.`);
    }
    lines.push(`${key}: ${val}`);
  }

  return `${lines.join("\n")}\n\n${body}`;
}

function parseListValue(raw, key) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v));
    } catch {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  throw new OrcaTeamError("ERR_PACKET_INVALID_LIST", `Header "${key}" must be a list (e.g. ["a","b"] or [a, b]).`, { key, raw });
}

export function parsePacket(text) {
  if (typeof text !== "string") {
    throw new OrcaTeamError("ERR_PACKET_INVALID", "Packet text must be a string.");
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const sepIdx = normalized.indexOf("\n\n");
  const headerPart = sepIdx === -1 ? normalized : normalized.slice(0, sepIdx);
  const body = sepIdx === -1 ? "" : normalized.slice(sepIdx + 2);

  const header = {};
  const lines = headerPart.split("\n").filter((l) => l.length > 0);
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      throw new OrcaTeamError("ERR_PACKET_MALFORMED_HEADER", `Invalid K:V header line: "${line}"`, { line });
    }
    const key = line.slice(0, colonIdx).trim();
    const rawVal = line.slice(colonIdx + 1).trim();
    if (!/^[a-z][a-z0-9_]*$/.test(key)) {
      throw new OrcaTeamError("ERR_PACKET_INVALID_KEY", `Invalid header key "${key}".`, { key });
    }
    if (Object.prototype.hasOwnProperty.call(header, key)) {
      throw new OrcaTeamError("ERR_PACKET_DUPLICATE_KEY", `Duplicate control key "${key}" in packet header.`, { key });
    }

    if (LIST_KEYS.has(key)) {
      header[key] = parseListValue(rawVal, key);
    } else if (INT_KEYS.has(key)) {
      const n = Number(rawVal);
      if (!Number.isInteger(n) || n < 1) {
        throw new OrcaTeamError("ERR_PACKET_INVALID_INT", `Header "${key}" must be a positive integer (got "${rawVal}").`, { key, rawVal });
      }
      header[key] = n;
    } else if (BOOL_KEYS.has(key)) {
      if (rawVal !== "true" && rawVal !== "false") {
        throw new OrcaTeamError("ERR_PACKET_INVALID_BOOL", `Header "${key}" must be true or false (got "${rawVal}").`, { key, rawVal });
      }
      header[key] = rawVal === "true";
    } else {
      header[key] = rawVal;
    }
  }

  if (header.schema !== PACKET_SCHEMA) {
    throw new OrcaTeamError(
      "ERR_PACKET_INVALID_SCHEMA",
      `Expected packet schema "${PACKET_SCHEMA}", got "${header.schema || "missing"}".`,
      { schema: header.schema || null }
    );
  }
  if (header.packet_id) {
    validateSafeId(header.packet_id, "packet_id");
  }
  if (header.kind && !VALID_PACKET_KINDS.has(header.kind)) {
    throw new OrcaTeamError("ERR_INVALID_PACKET_KIND", `Invalid packet kind "${header.kind}".`, { kind: header.kind });
  }
  if (header.active_skills_mode && !VALID_SKILL_MODES.has(header.active_skills_mode)) {
    throw new OrcaTeamError("ERR_INVALID_SKILL_MODE", `Invalid active_skills_mode "${header.active_skills_mode}".`);
  }
  if (header.phase && !VALID_PHASES.has(header.phase)) {
    throw new OrcaTeamError("ERR_INVALID_PHASE", `Invalid phase "${header.phase}".`);
  }
  if (header.kind === "skill_check" && (header.write_claim_id || (header.write_scope && header.write_scope.length > 0))) {
    throw new OrcaTeamError("ERR_SKILL_CHECK_NO_WRITE", "skill_check packet cannot carry write_claim_id or write_scope.");
  }
  if (header.kind === "handoff" && (header.write_claim_id || (header.write_scope && header.write_scope.length > 0))) {
    throw new OrcaTeamError("ERR_HANDOFF_PACKET_NO_WRITE", "handoff control packet cannot carry write_claim_id or write_scope.");
  }

  return { header, body };
}
