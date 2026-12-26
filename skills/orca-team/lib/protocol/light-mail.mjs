import { OrcaTeamError } from "../core/errors.mjs";

import { parseStructuredReply } from "./receipt.mjs";

export function assertNoReceiptHeaders(body) {
  const { fields } = parseStructuredReply(body, { strictDuplicates: false });
  if (fields.in_reply_to_packet && fields.phase) {
    throw new OrcaTeamError("ERR_LIGHT_MAIL_CONTROL", "Send structured receipts via mail reply.");
  }
}

export function validateLightMail({ subject, type = "status", body }) {
  if (type !== "status" && type !== "question") {
    throw new OrcaTeamError(
      "ERR_FORBIDDEN_MAIL_TYPE",
      `Lightweight mail supports status or question only (got "${type}"; mail quick-send 仅支持 --type question 或 --type status，正式派工请用 dispatch，结构化回执请用 mail reply).`
    );
  }
  if (typeof subject !== "string" || !subject.trim()) {
    throw new OrcaTeamError("ERR_EMPTY_SUBJECT", "Lightweight mail requires a nonempty subject.");
  }
  if (typeof body !== "string" || body.length === 0) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "Lightweight mail requires text or a body file.");
  }
  return { type, subject, body };
}
