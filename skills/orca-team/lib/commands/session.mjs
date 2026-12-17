import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { bindMemberSession, listSessionBindings, reportAgentSession } from "../domain/session-binding.mjs";
import { resolveContext } from "./context.mjs";

function readStdinSyncSafe() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseStdinHook(format, raw) {
  if (!raw || !raw.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const fmt = String(format || "json").trim().toLowerCase();
  if (fmt === "claude") {
    if (process.env.CURSOR_VERSION || parsed.cursor_version || parsed.agent_id) return null;
    return {
      agent: "claude",
      providerSessionId: parsed.session_id || null,
      providerSessionPath: parsed.transcript_path || null,
      cwd: parsed.cwd || null,
      source: parsed.source ? `claude_${parsed.source}` : "claude_session_start"
    };
  }
  if (fmt === "codex") {
    if (process.env.CODEX_THREAD_ID && parsed.session_id && process.env.CODEX_THREAD_ID.trim() !== String(parsed.session_id).trim()) {
      return null;
    }
    return {
      agent: "codex",
      providerSessionId: parsed.session_id || null,
      providerSessionPath: parsed.transcript_path || null,
      cwd: parsed.cwd || null,
      source: parsed.source ? `codex_${parsed.source}` : "codex_session_start"
    };
  }
  if (fmt === "antigravity" || fmt === "agy") {
    return {
      agent: "antigravity",
      providerSessionId: parsed.conversationId || null,
      providerSessionPath: parsed.transcriptPath || null,
      cwd: parsed.cwd || (Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths[0] : null) || null,
      source: parsed.hookEventName ? `antigravity_${parsed.hookEventName}` : "antigravity_hook"
    };
  }
  if (fmt === "pi") {
    return {
      agent: "pi",
      providerSessionId: parsed.session_id || null,
      providerSessionPath: parsed.session_file || null,
      cwd: parsed.cwd || null,
      source: parsed.source ? `pi_${parsed.source}` : "pi_session_start"
    };
  }
  return {
    agent: parsed.agent || null,
    providerSessionId: parsed.provider_session_id || parsed.session_id || parsed.conversationId || null,
    providerSessionPath: parsed.provider_session_path || parsed.transcript_path || parsed.session_file || parsed.transcriptPath || null,
    orcaSessionId: parsed.orca_session_id || parsed.orcaSessionId || null,
    cwd: parsed.cwd || null,
    source: parsed.source || "stdin_json"
  };
}

export async function sessionCommand({ sub, flags, homeDir, context }) {
  if (sub === "report") {
    const fromStdin = Boolean(flags["from-stdin"]);
    const stdinData = fromStdin ? parseStdinHook(flags["stdin-format"] || flags.agent || "json", readStdinSyncSafe()) : null;
    const env = process.env;
    const result = await reportAgentSession({
      homeDir,
      agent: flags.agent || stdinData?.agent || null,
      providerSessionId: flags["provider-session-id"] || stdinData?.providerSessionId || null,
      providerSessionPath: flags["provider-session-path"] || stdinData?.providerSessionPath || null,
      orcaSessionId: flags["orca-session-id"] || stdinData?.orcaSessionId || env.ORCA_AGENT_SESSION_ID || null,
      terminalHandle: flags.terminal || env.ORCA_TERMINAL_HANDLE || null,
      paneKey: flags["pane-key"] || env.ORCA_PANE_KEY || env.ORCA_AGENT_PANE || null,
      tabId: flags["tab-id"] || env.ORCA_TAB_ID || null,
      worktreeId: flags["worktree-id"] || env.ORCA_WORKTREE_ID || null,
      cwd: flags.cwd || flags.workspace || stdinData?.cwd || process.cwd(),
      source: flags.source || stdinData?.source || "cli_report",
      orcaClient: context?.orcaClient || null,
      allowHostLookup: !Boolean(flags["no-host"])
    });
    return result;
  }

  if (sub === "list") {
    const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: false });
    return listSessionBindings({ runtimeDir: ctx.runtimeDir });
  }

  if (sub === "bind") {
    const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: true });
    return bindMemberSession({
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      memberId: flags.member || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      agent: flags.agent || null,
      providerSessionId: flags["provider-session-id"] || null,
      providerSessionPath: flags["provider-session-path"] || null,
      orcaSessionId: flags["orca-session-id"] || null,
      force: Boolean(flags.force),
      homeDir
    });
  }

  throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown session subcommand "${sub}".`);
}
