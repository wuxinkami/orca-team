export class OrcaTeamError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OrcaTeamError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        details: this.details
      }
    };
  }
}

export function isOrcaTeamError(err) {
  return err instanceof OrcaTeamError || (err && typeof err === "object" && typeof err.code === "string" && err.name === "OrcaTeamError");
}
