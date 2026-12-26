import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { OrcaTeamError } from "../core/errors.mjs";
import { endReadPhase } from "../core/read-phase.mjs";
import { limitHostReads } from "./host-lists.mjs";

import { normalizeSurface, validateLaunchPreferences } from "./capabilities.mjs";

// Official Orca v1.4.290 agent launch prompt outcomes (agent-launch-intent.ts)
export const LAUNCH_PROMPT_SUCCESS_OUTCOMES = new Set(["handed-to-terminal", "journaled"]);
export const LAUNCH_PROMPT_FAILURE_OUTCOMES = new Set(["not-delivered", "unconfirmed"]);

export const FORBIDDEN_PEER_MAIL_TYPES = new Set(["worker_done", "heartbeat"]);
export const ALLOWED_PEER_MAIL_TYPES = new Set([
  "status",
  "dispatch",
  "merge_ready",
  "escalation",
  "handoff",
  "decision_gate",
  "question"
]);

function defaultWhich(bin, env = process.env, existsSync = fs.existsSync) {
  const pathVar = env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of pathVar.split(sep).filter(Boolean)) {
    const candidate = path.join(dir, bin);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveOrcaCli({
  platform = process.platform,
  env = process.env,
  hostConfig = {},
  forMail = false,
  existsSync = fs.existsSync,
  which = defaultWhich
} = {}) {
  const assertWindowsMailSafe = (command, source) => {
    if (platform === "win32" && forMail && /\.cmd$/i.test(command)) {
      throw new OrcaTeamError(
        "ERR_UNSAFE_WIN_MAIL_CLI",
        `Windows mail commands must not use .cmd wrapper (${command}); use orca or orca.exe.`,
        { command, source }
      );
    }
    return { command, source };
  };

  if (env.ORCA_CLI_COMMAND && env.ORCA_CLI_COMMAND.trim()) {
    return assertWindowsMailSafe(env.ORCA_CLI_COMMAND.trim(), "ORCA_CLI_COMMAND");
  }

  if (env.ORCA_DEV_REPO_ROOT && env.ORCA_DEV_REPO_ROOT.trim()) {
    return assertWindowsMailSafe("orca-dev", "ORCA_DEV_REPO_ROOT");
  }

  const inManagedSession = Boolean(env.ORCA_TERMINAL_HANDLE || env.ORCA_AGENT_SESSION_ID);
  if (inManagedSession) {
    return assertWindowsMailSafe("orca", "managed_session");
  }

  if (hostConfig && typeof hostConfig.orca_cli_path === "string" && hostConfig.orca_cli_path.trim()) {
    const configured = hostConfig.orca_cli_path.trim();
    if (!existsSync(configured)) {
      throw new OrcaTeamError(
        "ERR_CLI_NOT_FOUND",
        `Configured host.json orca_cli_path does not exist: ${configured}`,
        { command: configured, source: "host.json" }
      );
    }
    return assertWindowsMailSafe(configured, "host.json");
  }

  if (platform === "linux") {
    const onPath = which("orca-ide", env, existsSync);
    if (onPath) {
      return { command: onPath, source: "linux_path_orca_ide" };
    }
    const defaultLinuxBin = "/opt/stably-orca/resources/bin/orca-ide";
    if (existsSync(defaultLinuxBin)) {
      return { command: defaultLinuxBin, source: "linux_default_orca_ide" };
    }
    throw new OrcaTeamError(
      "ERR_CLI_NOT_FOUND",
      "Could not find orca-ide outside an Orca terminal on Linux (never falling back to bare `orca`). Set ORCA_CLI_COMMAND or configure ~/.agents/orca-team/host.json.",
      { platform }
    );
  }

  const fallback = which("orca", env, existsSync) || "orca";
  return assertWindowsMailSafe(fallback, "platform_default");
}

export function buildLaunchArgs({
  agent,
  surface = null,
  model,
  effort,
  worktree,
  environment,
  prompt,
  retryLaunch
} = {}) {
  const preferences = validateLaunchPreferences({ agent, surface, model, effort });
  const args = ["agent", "launch", "--agent", agent];
  if (preferences.surface) args.push("--surface", preferences.surface);
  if (worktree) {
    args.push("--worktree", worktree);
  }
  if (environment) {
    args.push("--environment", environment);
  }
  if (preferences.model) {
    args.push("--model", preferences.model);
  }
  if (preferences.effort) {
    args.push("--effort", preferences.effort);
  }
  if (typeof prompt === "string" && prompt.length > 0) {
    args.push("--prompt", prompt);
  }
  if (retryLaunch) {
    args.push("--retry-launch", retryLaunch);
  }
  args.push("--json");
  return args;
}

export function buildRenameArgs({ surface = "terminal", handle, sessionId, title, paneOnly = false } = {}) {
  if (!title || !title.trim()) {
    throw new OrcaTeamError("ERR_EMPTY_TITLE", "Rename title must be non-empty.");
  }
  if (surface === "chat") {
    const rawId = (sessionId || handle || "").replace(/^orca_session_id:/, "");
    if (!rawId) {
      throw new OrcaTeamError("ERR_INVALID_SESSION_ID", "Chat rename requires a sessionId.");
    }
    return ["chat", "rename", "--session", rawId, "--name", title, "--json"];
  }
  if (!handle || !handle.startsWith("term_")) {
    throw new OrcaTeamError("ERR_NOT_TERMINAL_HANDLE", `Terminal rename requires a term_ handle (got "${handle}").`, { handle });
  }
  return [
    "terminal",
    paneOnly ? "set-pane-title" : "rename",
    "--terminal",
    handle,
    "--title",
    title,
    "--json"
  ];
}

export function verifyRenameReceipt({ surface = "terminal", handle, title, paneOnly = false, receipt } = {}) {
  if (!receipt || receipt.ok !== true || !receipt.result) return false;
  if (surface === "chat") {
    return receipt.result.applied === true && receipt.result.name === title;
  }
  if (paneOnly) {
    const pt = receipt.result.paneTitle;
    return Boolean(pt && pt.handle === handle && pt.title === title && pt.tabId && pt.leafId);
  }
  const ren = receipt.result.rename;
  return Boolean(ren && ren.handle === handle && ren.title === title && ren.tabId);
}

export function buildCloseTerminalArgs(handle) {
  if (!handle || typeof handle !== "string" || !handle.startsWith("term_")) {
    throw new OrcaTeamError(
      "ERR_NOT_TERMINAL_HANDLE",
      `Single-member close requires an exact term_ handle (no chat close exists; got "${handle}").`,
      { handle }
    );
  }
  return ["terminal", "close", "--terminal", handle, "--json"];
}

export function buildCloseWorktreeTerminalsArgs({ worktree, environment } = {}) {
  if (!worktree || typeof worktree !== "string" || !worktree.trim()) {
    throw new OrcaTeamError(
      "ERR_MISSING_WORKTREE",
      "Closing all worktree terminals requires an explicit --worktree selector."
    );
  }
  const args = ["terminal", "close", "--worktree", worktree.trim(), "--all"];
  if (environment) args.push("--environment", environment);
  args.push("--json");
  return args;
}

export function buildCreateTerminalArgs({
  worktree = null,
  environment = null,
  title = null,
  command = null,
  shell = null,
  focus = false,
  keepOpen = false
} = {}) {
  const args = ["terminal", "create"];
  if (worktree && String(worktree).trim()) {
    args.push("--worktree", String(worktree).trim());
  }
  if (environment && String(environment).trim()) {
    args.push("--environment", String(environment).trim());
  }
  if (title && String(title).trim()) {
    args.push("--title", String(title).trim());
  }
  if (command && String(command).trim()) {
    args.push("--command", String(command).trim());
  }
  if (shell && String(shell).trim()) {
    args.push("--shell", String(shell).trim());
  }
  if (focus) args.push("--focus");
  if (keepOpen) args.push("--keep-open");
  args.push("--json");
  return args;
}

export function validateSendMailArgs(options = {}) {
  const { to, from = null, type = "question", subject, bodyFile } = options;
  if (!to || typeof to !== "string" || !to.trim()) {
    throw new OrcaTeamError("ERR_MISSING_RECIPIENT", "orchestration send requires --to.");
  }
  let cleanFrom = null;
  if (from !== null && from !== undefined) {
    if (typeof from !== "string" || !from.trim() || from.trim().startsWith("-") || /\s/.test(from.trim())) {
      throw new OrcaTeamError("ERR_INVALID_SENDER", `Invalid --from sender handle: "${from}".`, { from });
    }
    cleanFrom = from.trim();
  }
  if (FORBIDDEN_PEER_MAIL_TYPES.has(type) || !ALLOWED_PEER_MAIL_TYPES.has(type)) {
    throw new OrcaTeamError(
      "ERR_FORBIDDEN_MAIL_TYPE",
      `Mail type "${type}" is forbidden or unsupported in peer orchestration send (支持的 --type 为 question, status, dispatch, handoff, escalation, decision_gate, merge_ready；轻邮件 mail quick-send 仅支持 question 或 status).`,
      { type }
    );
  }
  if (!subject || typeof subject !== "string" || !subject.trim()) {
    throw new OrcaTeamError("ERR_EMPTY_SUBJECT", "orchestration send requires a non-empty --subject.");
  }
  if (!bodyFile || typeof bodyFile !== "string" || !bodyFile.trim()) {
    throw new OrcaTeamError("ERR_MISSING_BODY_FILE", "orchestration send requires --body-file.");
  }
  return { ...options, to: to.trim(), ...(cleanFrom ? { from: cleanFrom } : {}), type, subject: subject.trim() };
}

export function buildSendMailArgs(options = {}) {
  const { to, from, type, subject, bodyFile, retryRequest, threadId, full = true } = validateSendMailArgs(options);
  const args = [
    "orchestration",
    "send",
    "--to",
    to
  ];
  if (from) {
    args.push("--from", from);
  }
  args.push(
    "--type",
    type,
    "--subject",
    subject,
    "--body-file",
    bodyFile
  );
  if (threadId) {
    args.push("--thread-id", threadId);
  }
  if (retryRequest) {
    args.push("--retry-request", retryRequest);
  }
  if (full) {
    args.push("--full");
  }
  args.push("--json");
  return args;
}

export function buildReplyMailArgs({ msgId, bodyFile, retryRequest, full = true } = {}) {
  if (!msgId || typeof msgId !== "string" || !msgId.trim()) {
    throw new OrcaTeamError("ERR_MISSING_MSG_ID", "orchestration reply requires --id <msg_id>.");
  }
  if (!bodyFile || typeof bodyFile !== "string" || !bodyFile.trim()) {
    throw new OrcaTeamError("ERR_MISSING_BODY_FILE", "orchestration reply requires --body-file.");
  }
  const args = ["orchestration", "reply", "--id", msgId.trim(), "--body-file", bodyFile];
  if (retryRequest) {
    args.push("--retry-request", retryRequest);
  }
  if (full) {
    args.push("--full");
  }
  args.push("--json");
  return args;
}

export function parseMailReceipt(response) {
  if (!response || response.ok !== true || !response.result) {
    throw new OrcaTeamError(
      "ERR_MAIL_DELIVERY_FAILED",
      response?.error?.message || "Orca mail command did not return ok:true.",
      {
        orcaCode: response?.error?.code || null,
        orchestrationRequestId: response?.error?.data?.orchestrationRequestId || null,
        response
      }
    );
  }
  const res = response.result;
  const messageId =
    res.message?.id ||
    res.messageId ||
    (Array.isArray(res.messageIds) && res.messageIds.length === 1 ? res.messageIds[0] : null) ||
    null;

  if (!messageId) {
    throw new OrcaTeamError(
      "ERR_MAIL_MISSING_MESSAGE_ID",
      "Peer mail receipt did not include a concrete messageId; refusing to record as sent.",
      { response }
    );
  }

  const warnings = Array.isArray(res.warnings)
    ? res.warnings.map((w) =>
        typeof w === "string"
          ? { code: null, message: w }
          : { code: w?.code || null, message: w?.message || JSON.stringify(w) }
      )
    : [];

  const deliveryHeld = warnings.some(
    (w) =>
      w.code === "recipient_delivery_held" ||
      /recipient_delivery_held|delivery.?held/i.test(w.message) ||
      /^Queued\./i.test(w.message.trim())
  );

  return {
    messageId,
    messageIds: Array.isArray(res.messageIds) ? res.messageIds : [messageId],
    warnings,
    deliveryHeld,
    woken: false,
    next: res.next || null,
    retryRequestId: res.retryRequestId || res.orchestrationRequestId || null
  };
}

export function buildWorktreeCreateArgs({
  repoId,
  name,
  branch,
  baseBranch,
  noParent = false,
  parentWorktree,
  retryRequest
} = {}) {
  if (!repoId || typeof repoId !== "string" || !repoId.trim()) {
    throw new OrcaTeamError("ERR_MISSING_REPO_ID", "worktree create requires a verified repoId.");
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    throw new OrcaTeamError("ERR_MISSING_WORKTREE_NAME", "worktree create requires --name <workspace-name>.");
  }
  if (noParent && parentWorktree) {
    throw new OrcaTeamError(
      "ERR_MUTUALLY_EXCLUSIVE_FLAGS",
      "worktree create cannot pass both --no-parent and --parent-worktree."
    );
  }
  if (!noParent && !parentWorktree) {
    throw new OrcaTeamError(
      "ERR_MISSING_PARENT_MODE",
      "worktree create must explicitly specify either --no-parent or --parent-worktree."
    );
  }

  const repoSelector = repoId.startsWith("id:") ? repoId : `id:${repoId}`;
  const args = ["worktree", "create", "--repo", repoSelector, "--name", name.trim()];
  if (branch) {
    args.push("--branch", branch.trim());
  }
  if (baseBranch) {
    args.push("--base-branch", baseBranch.trim());
  }
  if (noParent) {
    args.push("--no-parent");
  } else {
    args.push("--parent-worktree", parentWorktree);
  }
  args.push("--setup", "skip");
  if (retryRequest) {
    args.push("--retry-request", retryRequest);
  }
  args.push("--json");
  return args;
}

export function buildWorktreeRemoveArgs({
  worktree,
  force = false,
  deleteBranch = false
} = {}) {
  if (!worktree || typeof worktree !== "string" || !worktree.trim()) {
    throw new OrcaTeamError("ERR_MISSING_WORKTREE", "worktree rm requires an explicit --worktree selector.");
  }
  const args = ["worktree", "rm", "--worktree", worktree.trim()];
  if (force) args.push("--force");
  if (deleteBranch) args.push("--delete-branch");
  args.push("--json");
  return args;
}

export function verifyLaunchReceipt({
  requestedSurface = null,
  hasPrompt = false,
  expectedWorktreeId = null,
  receipt
} = {}) {
  if (!receipt || receipt.ok !== true || !receipt.result) {
    throw new OrcaTeamError("ERR_LAUNCH_FAILED", "Orca agent launch did not return ok:true.", { receipt });
  }
  const outcome = receipt.result.outcome || {};
  const requested = normalizeSurface(requestedSurface);
  const actualSurface = { structured: "chat", terminal: "terminal" };
  const surface = Object.hasOwn(actualSurface, outcome.kind) ? actualSurface[outcome.kind] : null;
  const actualHandle = outcome.handle || receipt.result.handle || null;
  const actualSessionId = outcome.sessionId || receipt.result.sessionId || null;
  const actualWorktreeId = receipt.result.worktreeId || null;
  const operationId = receipt.result.operationId || null;

  if (expectedWorktreeId && actualWorktreeId && actualWorktreeId !== expectedWorktreeId) {
    throw new OrcaTeamError(
      "ERR_LAUNCH_WORKSPACE_MISMATCH",
      `Launched member landed in worktreeId "${actualWorktreeId}" instead of "${expectedWorktreeId}".`,
      { expectedWorktreeId, actualWorktreeId, handle: actualHandle, sessionId: actualSessionId, operationId }
    );
  }

  if (!surface || (requested && requested !== surface)) {
    throw new OrcaTeamError(
      "ERR_LAUNCH_SURFACE_MISMATCH",
      `Requested "${requested || "auto"}", but Orca reported launch kind "${outcome.kind || "unknown"}".`,
      {
        requestedSurface,
        actualSurface: surface,
        actualKind: outcome.kind || null,
        receiptMode: receipt.result.receipt?.mode || null,
        detail: receipt.result.receipt?.detail || null,
        handle: actualHandle,
        sessionId: actualSessionId,
        worktreeId: actualWorktreeId,
        operationId
      }
    );
  }

  if (surface === "terminal" && (typeof actualHandle !== "string" || !actualHandle.startsWith("term_"))) {
    throw new OrcaTeamError("ERR_LAUNCH_MISSING_HANDLE", "Terminal launch receipt missing term_ handle.", { receipt });
  }
  if (surface === "chat" && !actualSessionId) {
    throw new OrcaTeamError("ERR_LAUNCH_MISSING_SESSION", "Chat launch receipt missing sessionId.", { receipt });
  }

  if (hasPrompt) {
    const promptOutcome = receipt.result.prompt?.outcome;
    if (!promptOutcome || !LAUNCH_PROMPT_SUCCESS_OUTCOMES.has(promptOutcome)) {
      throw new OrcaTeamError(
        "ERR_LAUNCH_PROMPT_FAILED",
        `Initial prompt delivery failed or unconfirmed (prompt.outcome="${promptOutcome || "missing"}"; expected handed-to-terminal or journaled).`,
        {
          promptOutcome: promptOutcome || null,
          actualSurface: surface,
          actualKind: outcome.kind,
          detail: receipt.result.prompt?.detail || null,
          handle: actualHandle,
          sessionId: actualSessionId,
          paneKey: outcome.paneKey || null,
          worktreeId: actualWorktreeId,
          operationId
        }
      );
    }
  }

  return {
    kind: outcome.kind,
    surface,
    handle: actualHandle,
    sessionId: actualSessionId,
    address: surface === "chat" ? `orca_session_id:${actualSessionId}` : actualHandle,
    paneKey: outcome.paneKey || receipt.result.paneKey || null,
    worktreeId: actualWorktreeId,
    operationId,
    promptOutcome: hasPrompt ? receipt.result.prompt?.outcome || null : null,
    receiptMode: receipt.result.receipt?.mode || null,
    detail: receipt.result.receipt?.detail || null
  };
}

export function verifyPositiveStopEvidence({
  handle,
  expectedPtyId = null,
  expectedIncarnationId = null,
  closeReceipt = null,
  independentLiveness = null
} = {}) {
  const close = closeReceipt?.result?.close || null;
  if (
    closeReceipt?.ok === true &&
    close &&
    close.handle === handle &&
    close.ptyKilled === true
  ) {
    return {
      confirmed: true,
      method: "close_pty_killed",
      handle,
      ptyKilled: true
    };
  }

  if (
    independentLiveness &&
    independentLiveness.verdict === "exited" &&
    expectedPtyId &&
    expectedIncarnationId &&
    independentLiveness.ptyId === expectedPtyId &&
    independentLiveness.incarnationId === expectedIncarnationId
  ) {
    return {
      confirmed: true,
      method: "independent_liveness_exited",
      handle,
      ptyId: expectedPtyId,
      incarnationId: expectedIncarnationId
    };
  }

  return {
    confirmed: false,
    reason: close?.ptyStopVerdict || (close?.ptyKilled === false ? "pty_killed_false_unverifiable" : "missing_positive_stop_evidence"),
    handle,
    ptyKilled: close?.ptyKilled ?? null
  };
}

function defaultRunner(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env || process.env,
        maxBuffer: 16 * 1024 * 1024,
        shell: false
      },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({
          exitCode,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: error ? error.message : null
        });
      }
    );
  });
}

export function createOrcaClient({ command, source = null, runner = defaultRunner, env = process.env, cwd } = {}) {
  if (!command) {
    throw new OrcaTeamError("ERR_CLI_NOT_FOUND", "Orca client requires a resolved command.");
  }

  async function execJson(args, options = {}) {
    if (!["status", "worktree ps", "terminal list", "terminal show", "agent list", "agent show"].includes(
      args[0] === "status" ? args[0] : args.slice(0, 2).join(" ")
    )) endReadPhase();
    const res = await runner(command, args, { env: options.env || env, cwd: options.cwd || cwd });
    let parsed = null;
    if (res.stdout && res.stdout.trim()) {
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        const lines = res.stdout.trim().split(/\r?\n/).reverse();
        for (const line of lines) {
          try {
            const candidate = JSON.parse(line);
            if (!candidate._keepalive && !candidate._heartbeat) {
              parsed = candidate;
              break;
            }
          } catch {
            // continue
          }
        }
      }
    }

    if (!parsed) {
      throw new OrcaTeamError(
        res.exitCode !== 0 ? "ERR_ORCA_CLI_FAILED" : "ERR_ORCA_INVALID_JSON",
        `Orca CLI failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim() || res.error || "non-JSON output"}`,
        { command, args, exitCode: res.exitCode, stderr: res.stderr, stdout: res.stdout }
      );
    }

    // Never silently treat non-zero exit or ok:false as success unless caller explicitly asks for raw error envelope!
    if ((res.exitCode !== 0 || parsed.ok === false) && !options.allowErrorEnvelope) {
      throw new OrcaTeamError(
        "ERR_ORCA_CLI_FAILED",
        parsed.error?.message || `Orca CLI exited with code ${res.exitCode}`,
        {
          command,
          args,
          exitCode: res.exitCode,
          orcaCode: parsed.error?.code || null,
          orcaData: parsed.error?.data || null,
          orchestrationRequestId: parsed.error?.data?.orchestrationRequestId || null,
          response: parsed
        }
      );
    }

    return parsed;
  }

  return limitHostReads({
    command,
    source,
    execJson,
    status: (opts = {}) => execJson(["status", "--json"], opts),
    agentInstalled: (opts = {}) => execJson(["agent", "installed", "--json"], opts),
    agentModels: (agentId, { worktree } = {}, opts = {}) => {
      const args = ["agent", "models", "--agent", String(agentId)];
      if (worktree) args.push("--worktree", worktree);
      args.push("--json");
      return execJson(args, opts);
    },
    tabCreate: ({ url, worktree, focus = true } = {}, opts = {}) => {
      const args = ["tab", "create", "--url", String(url)];
      if (worktree) args.push("--worktree", worktree);
      if (focus) args.push("--focus");
      args.push("--json");
      return execJson(args, opts);
    },
    skillsInstalled: (opts = {}) => execJson(["skills", "installed", "--json"], opts),
    worktreePs: (extraArgs = [], opts = {}) => execJson(["worktree", "ps", ...extraArgs, "--json"], opts),
    agentList: ({ worktree, environment } = {}, opts = {}) => {
      const args = ["agent", "list"];
      if (worktree) args.push("--worktree", worktree);
      if (environment) args.push("--environment", environment);
      args.push("--json");
      return execJson(args, opts);
    },
    agentShow: (id, opts = {}) => execJson(["agent", "show", "--id", id, "--json"], opts),
    terminalList: ({ worktree, environment, includeVisualLayouts = false, limit } = {}, opts = {}) => {
      const args = ["terminal", "list"];
      if (worktree) args.push("--worktree", worktree);
      if (environment) args.push("--environment", environment);
      if (includeVisualLayouts) args.push("--include-visual-layouts");
      if (limit) args.push("--limit", String(limit));
      args.push("--json");
      return execJson(args, opts);
    },
    terminalShow: (handle, opts = {}) => execJson(["terminal", "show", "--terminal", handle, "--json"], opts),
    launchAgent: (opts) => execJson(buildLaunchArgs(opts)),
    createTerminal: (opts) => execJson(buildCreateTerminalArgs(opts)),
    renameMember: (opts) => execJson(buildRenameArgs(opts)),
    closeTerminal: (handle) => execJson(buildCloseTerminalArgs(handle)),
    closeWorktreeTerminals: (opts) => execJson(buildCloseWorktreeTerminalsArgs(opts)),
    sendMail: (opts) => execJson(buildSendMailArgs(opts)),
    replyMail: (opts) => execJson(buildReplyMailArgs(opts)),
    inbox: ({ terminal, limit = 50, full = true } = {}, opts = {}) => {
      const args = ["orchestration", "inbox"];
      if (terminal) args.push("--terminal", terminal);
      if (limit) args.push("--limit", String(limit));
      if (full) args.push("--full");
      args.push("--json");
      return execJson(args, opts);
    },
    checkMail: ({ peek = false, all = false, wait = false, timeoutMs, types } = {}, opts = {}) => {
      const args = ["orchestration", "check"];
      if (peek) args.push("--peek");
      if (all) args.push("--all");
      if (wait) args.push("--wait");
      if (timeoutMs) args.push("--timeout-ms", String(timeoutMs));
      if (types) args.push("--types", types);
      args.push("--json");
      return execJson(args, opts);
    },
    createWorktree: (opts) => execJson(buildWorktreeCreateArgs(opts)),
    removeWorktree: (opts) => execJson(buildWorktreeRemoveArgs(opts))
  });
}
