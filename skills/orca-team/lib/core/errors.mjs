const DEFAULT_ERROR_HINTS = Object.freeze({
  ERR_NOT_ON_DUTY_ROUTER:
    "仅当前在岗 router 会话可执行该管理命令；PM 等业务成员无需调用 member sync-session，派工请用 dispatch，交接换代请用 handoff request。",
  ERR_FORBIDDEN_MAIL_TYPE:
    "mail quick-send 仅支持 --type question 或 --type status；正式派工用 dispatch，结构化回执用 mail reply，交接用 handoff request/submit。",
  ERR_REPLY_PACKET_MISMATCH:
    "回执 packet_id 必须是新建唯一单号，原派工单号填在 in_reply_to_packet，且 --msg-id 须指向该原派工邮件（可用 mail inbox 核对）。",
  ERR_REVIEW_NOT_LEAD:
    "副审只需执行 review record 并用 mail 发给主审后停写待命，review summarize 仅由主审执行。"
});

export class OrcaTeamError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OrcaTeamError";
    this.code = code;
    this.details = details;
    this.hint = typeof details?.hint === "string" ? details.hint : (DEFAULT_ERROR_HINTS[code] || null);
  }

  toJSON() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint ? { hint: this.hint } : {}),
        details: this.details
      }
    };
  }
}

export function isOrcaTeamError(err) {
  return err instanceof OrcaTeamError || (err && typeof err === "object" && typeof err.code === "string" && err.name === "OrcaTeamError");
}
