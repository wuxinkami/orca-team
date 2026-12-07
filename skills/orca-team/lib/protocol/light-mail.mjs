import { OrcaTeamError } from "../core/errors.mjs";

import { parseStructuredReply } from "./receipt.mjs";

export function assertNonWriteMail(body) {
  const { fields } = parseStructuredReply(body, { strictDuplicates: false });
  if (fields.write_claim_id || (fields.write_scope && fields.write_scope !== "[]") || (fields.in_reply_to_packet && fields.phase)) {
    throw new OrcaTeamError("ERR_LIGHT_MAIL_CONTROL", "Use a verified packet or receipt for write coordination.");
  }
}

export function validateLightMail({ subject, type = "status", body }) {
  if (type !== "status" && type !== "question") {
    throw new OrcaTeamError("ERR_FORBIDDEN_MAIL_TYPE", "Lightweight mail supports status or question only.");
  }
  if (typeof subject !== "string" || !subject.trim()) {
    throw new OrcaTeamError("ERR_EMPTY_SUBJECT", "Lightweight mail requires a nonempty subject.");
  }
  if (typeof body !== "string" || body.length === 0) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "Lightweight mail requires text or a body file.");
  }
  return { type, subject, body };
}
