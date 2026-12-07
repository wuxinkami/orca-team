import { OrcaTeamError } from "../core/errors.mjs";
import { PACKET_SCHEMA } from "./packet.mjs";

/**
 * Parses ONLY the leading K:V control header block of an inbound reply message,
 * completely separated from Markdown headings and free-text narrative body.
 */
export function parseStructuredReply(text, { strictDuplicates = true } = {}) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trimStart();
  const lines = normalized.split("\n");
  const fields = {};
  let bodyStartIdx = 0;
  let sawHeaderLine = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      bodyStartIdx = i + 1;
      break;
    }
    if (/^#{1,6}\s/.test(line)) {
      bodyStartIdx = i;
      break;
    }
    const m = /^([a-z][a-z0-9_]*):\s*(.*)$/.exec(line);
    if (!m) {
      if (!sawHeaderLine) {
        return { fields: {}, body: normalized, isFormalPacket: false };
      }
      bodyStartIdx = i;
      break;
    }
    sawHeaderLine = true;
    const key = m[1];
    const val = m[2].trim();
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      if (strictDuplicates) {
        throw new OrcaTeamError("ERR_PACKET_DUPLICATE_KEY", `Duplicate control key "${key}" in reply header.`, { key });
      }
      // Keep both values so a final empty field cannot hide an earlier write declaration.
      fields[key] += "\n" + val;
    } else {
      fields[key] = val;
    }
    bodyStartIdx = i + 1;
  }

  return {
    fields,
    body: lines.slice(bodyStartIdx).join("\n"),
    isFormalPacket: fields.schema === PACKET_SCHEMA
  };
}
