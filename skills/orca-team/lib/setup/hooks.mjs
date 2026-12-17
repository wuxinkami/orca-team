import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteFile, atomicWriteJson } from "../core/lock-store.mjs";
import { getGlobalConfigDir } from "../config/routing.mjs";
import { shellQuotePosix } from "../domain/session-binding.mjs";

export const SUPPORTED_HOOK_TARGETS = Object.freeze(["claude", "codex", "antigravity", "pi"]);
export const SESSION_HOOK_MARKER = "orca-team-session-hook";

export function getSessionHookWrapperPath(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), "hooks", "session-hook.mjs");
}

function getHookConfigPaths(homeDir = os.homedir(), env = process.env) {
  const claudeDir = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(homeDir, ".claude");
  const codexDir = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir, ".codex");
  const piAgentDir = env.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : path.join(homeDir, ".pi", "agent");
  return {
    claude: path.join(claudeDir, "settings.json"),
    codex: path.join(codexDir, "hooks.json"),
    codexConfig: path.join(codexDir, "config.toml"),
    antigravity: path.join(homeDir, ".gemini", "config", "hooks.json"),
    pi: path.join(piAgentDir, "extensions", "orca-team-session.ts")
  };
}

function isManagedCommandEntry(cmd) {
  if (typeof cmd !== "string") return false;
  const normalized = cmd.replace(/\\/g, "/");
  return normalized.includes("orca-team/hooks/session-hook.mjs") || normalized.includes(SESSION_HOOK_MARKER);
}

const CODEX_DISABLED_HANDLER_STATUS = "orca-team-session-disabled";

function isEmptyCodexPlaceholderGroup(group) {
  return Boolean(
    group &&
    typeof group === "object" &&
    !Array.isArray(group) &&
    Array.isArray(group.hooks) &&
    group.hooks.length === 0 &&
    (group.matcher === undefined || group.matcher === null)
  );
}

function isInertCodexHandler(handler) {
  return Boolean(
    handler &&
    typeof handler === "object" &&
    handler.type === "command" &&
    handler.command === "exit 0" &&
    handler.statusMessage === CODEX_DISABLED_HANDLER_STATUS
  );
}

function makeInertCodexHandler() {
  return {
    type: "command",
    command: "exit 0",
    timeout: 1,
    statusMessage: CODEX_DISABLED_HANDLER_STATUS
  };
}

function quoteCommandArg(value, platform = process.platform) {
  if (platform === "win32") {
    return `"${String(value).replace(/"/g, '\\"')}"`;
  }
  return shellQuotePosix(value);
}

function buildHookShellCommand({ nodeExecPath, wrapperPath, format, platform = process.platform }) {
  return `${quoteCommandArg(nodeExecPath, platform)} ${quoteCommandArg(wrapperPath, platform)} ${format}`;
}

/**
 * Renders the ultra-fast local hook wrapper script placed at `~/.agents/orca-team/hooks/session-hook.mjs`.
 * - Zero overhead outside Orca terminals (exits immediately when ORCA_TERMINAL_HANDLE/ORCA_PANE_KEY absent).
 * - Imports `reportAgentSession` directly in-process (no nested CLI spawn).
 * - Always emits `{}\n` on stdout for Antigravity/Claude protojson/JSON contract and never throws.
 */
export function renderSessionHookWrapper({ skillRoot }) {
  const bindingModuleUrl = pathToFileURL(path.join(path.resolve(skillRoot), "lib", "domain", "session-binding.mjs")).href;
  return `#!/usr/bin/env node
// ${SESSION_HOOK_MARKER} (managed by orca-team setup hooks)
import os from "node:os";

const format = String(process.argv[2] || "").trim().toLowerCase();
const needsEmptyJson = format === "antigravity" || format === "claude";

function emitAndExit(code = 0) {
  if (needsEmptyJson) {
    try { process.stdout.write("{}\\n"); } catch {}
  }
  process.exit(code);
}

function readStdinBounded(timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      resolve(raw);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512 * 1024) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    try { process.stdin.resume(); } catch { finish(); }
  });
}

function parseHookPayload(fmt, payload) {
  if (!payload || typeof payload !== "object") return null;
  if (fmt === "claude") {
    if (process.env.CURSOR_VERSION || payload.cursor_version) return null;
    if (payload.agent_id) return null; // ignore subagent sessions
    const id = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (!id) return null;
    return {
      agent: "claude",
      providerSessionId: id,
      providerSessionPath: typeof payload.transcript_path === "string" ? payload.transcript_path.trim() || null : null,
      cwd: typeof payload.cwd === "string" ? payload.cwd.trim() || null : null,
      source: typeof payload.source === "string" && payload.source ? "claude_" + payload.source : "claude_session_start"
    };
  }
  if (fmt === "codex") {
    const id = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (!id) return null;
    if (process.env.CODEX_THREAD_ID && process.env.CODEX_THREAD_ID.trim() && process.env.CODEX_THREAD_ID.trim() !== id) {
      return null; // ignore subagent thread
    }
    return {
      agent: "codex",
      providerSessionId: id,
      providerSessionPath: typeof payload.transcript_path === "string" ? payload.transcript_path.trim() || null : null,
      cwd: typeof payload.cwd === "string" ? payload.cwd.trim() || null : null,
      source: typeof payload.source === "string" && payload.source ? "codex_" + payload.source : "codex_session_start"
    };
  }
  if (fmt === "antigravity") {
    const id = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
    const rootId = typeof payload.rootConversationId === "string" ? payload.rootConversationId.trim() : "";
    if (!id) return null;
    if (rootId && rootId !== id) return null; // ignore subagent conversation hooks
    const wsPath = Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string"
      ? payload.workspacePaths[0].trim()
      : null;
    return {
      agent: "antigravity",
      providerSessionId: id,
      providerSessionPath: typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() || null : null,
      cwd: (typeof payload.cwd === "string" && payload.cwd.trim()) ? payload.cwd.trim() : wsPath,
      source: typeof payload.hookEventName === "string" && payload.hookEventName ? "antigravity_" + payload.hookEventName : "antigravity_hook"
    };
  }
  if (fmt === "pi") {
    const id = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    const file = typeof payload.session_file === "string" ? payload.session_file.trim() : "";
    if (!id && !file) return null;
    return {
      agent: "pi",
      providerSessionId: id || null,
      providerSessionPath: file || null,
      cwd: typeof payload.cwd === "string" ? payload.cwd.trim() || null : null,
      source: typeof payload.source === "string" && payload.source ? "pi_" + payload.source : "pi_session_start"
    };
  }
  return null;
}

async function main() {
  const handle = (process.env.ORCA_TERMINAL_HANDLE || "").trim() || null;
  const paneKey = (process.env.ORCA_PANE_KEY || process.env.ORCA_AGENT_PANE || "").trim() || null;
  if (!handle && !paneKey) {
    return emitAndExit(0);
  }
  const raw = await readStdinBounded(1500);
  if (!raw || !raw.trim()) return emitAndExit(0);

  let payload;
  try {
    payload = JSON.parse(raw.trim());
  } catch {
    return emitAndExit(0);
  }
  const extracted = parseHookPayload(format, payload);
  if (!extracted) return emitAndExit(0);

  const mod = await import(${JSON.stringify(bindingModuleUrl)});
  const reportPromise = mod.reportAgentSession({
    homeDir: os.homedir(),
    agent: extracted.agent,
    providerSessionId: extracted.providerSessionId,
    providerSessionPath: extracted.providerSessionPath,
    orcaSessionId: (process.env.ORCA_AGENT_SESSION_ID || "").trim() || null,
    terminalHandle: handle,
    paneKey,
    tabId: (process.env.ORCA_TAB_ID || "").trim() || null,
    worktreeId: (process.env.ORCA_WORKTREE_ID || "").trim() || null,
    cwd: extracted.cwd || process.cwd(),
    source: extracted.source,
    allowHostLookup: process.env.ORCA_TEAM_HOOK_NO_HOST !== "1"
  });

  const reportResult = await Promise.race([
    reportPromise,
    new Promise((resolve) => setTimeout(() => resolve(null), 6500).unref?.())
  ]);
  if (format === "pi" && reportResult && typeof reportResult === "object") {
    const action = reportResult.action || null;
    const bound =
      action === "pinned" ||
      action === "rebound" ||
      action === "already_bound" ||
      (action === "multi" &&
        Array.isArray(reportResult.results) &&
        reportResult.results.some((r) => r?.action === "pinned" || r?.action === "rebound" || r?.action === "already_bound"));
    try { process.stdout.write(JSON.stringify({ bound, action }) + "\\n"); } catch {}
  }
}

main().catch(() => {}).finally(() => emitAndExit(0));
`;
}

/**
 * Renders the Pi extension file `~/.pi/agent/extensions/orca-team-session.ts`
 * that reports Pi's native session ID and transcript file to `orca-team` on `session_start` / `agent_start`.
 */
export function renderPiSessionExtension({ nodeExecPath, wrapperPath }) {
  return `// ${SESSION_HOOK_MARKER} (managed by orca-team setup hooks)
// @ts-nocheck
import { spawn } from "node:child_process";

const NODE_EXEC = ${JSON.stringify(nodeExecPath)};
const WRAPPER_PATH = ${JSON.stringify(wrapperPath)};

function inOrcaTerminal() {
  return Boolean((process.env.ORCA_TERMINAL_HANDLE || "").trim() || (process.env.ORCA_PANE_KEY || process.env.ORCA_AGENT_PANE || "").trim());
}

export default function (pi) {
  if (!inOrcaTerminal()) return;

  let rootTui = false;
  let confirmedKey = "";
  let inFlightKey = "";

  function report(ctx, source) {
    try {
      const sm = ctx?.sessionManager;
      const sessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : null;
      const sessionFile = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : null;
      if (!sessionId && !sessionFile) return;
      const key = \`\${sessionId || ""}|\${sessionFile || ""}\`;
      if (key === confirmedKey || key === inFlightKey) return;
      inFlightKey = key;

      const payload = JSON.stringify({
        session_id: sessionId || null,
        session_file: sessionFile || null,
        cwd: process.cwd(),
        source: source || "session_start"
      });
      const child = spawn(NODE_EXEC, [WRAPPER_PATH, "pi"], {
        stdio: ["pipe", "pipe", "ignore"],
        detached: true,
        env: process.env
      });
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        if (out.length < 4096) out += chunk;
      });
      child.on("close", () => {
        if (inFlightKey === key) inFlightKey = "";
        try {
          const parsed = JSON.parse(out.trim());
          if (parsed && parsed.bound === true) {
            confirmedKey = key;
          }
        } catch {}
      });
      child.on("error", () => {
        if (inFlightKey === key) inFlightKey = "";
      });
      try {
        child.stdin?.end(payload);
      } catch {}
      child.unref();
    } catch {
      inFlightKey = "";
      // Never disrupt Pi sessions.
    }
  }

  pi.on("session_start", (event, ctx) => {
    if (ctx?.mode !== "tui") return;
    rootTui = true;
    report(ctx, event?.reason || "session_start");
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!rootTui) return;
    report(ctx, "agent_start");
  });
}
`;
}

function readJsonObjectSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {}, parseError: null };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return { exists: true, data: {}, parseError: null };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: null, parseError: "Root JSON value is not an object." };
    }
    return { exists: true, data: parsed, parseError: null };
  } catch (err) {
    return { exists: true, data: null, parseError: err.message };
  }
}

function hasClaudeManagedHook(data) {
  const list = Array.isArray(data?.hooks?.SessionStart) ? data.hooks.SessionStart : [];
  return list.some((group) =>
    Array.isArray(group?.hooks) && group.hooks.some((h) => isManagedCommandEntry(h?.command))
  );
}

function hasCodexManagedHook(data) {
  const list = Array.isArray(data?.hooks?.SessionStart) ? data.hooks.SessionStart : [];
  return list.some((group) =>
    Array.isArray(group?.hooks) && group.hooks.some((h) => isManagedCommandEntry(h?.command))
  );
}

function hasAntigravityManagedHook(data) {
  const entry = data?.["orca-team"];
  if (!entry || typeof entry !== "object") return false;
  const checkArr = (arr) => Array.isArray(arr) && arr.some((h) => isManagedCommandEntry(h?.command));
  return checkArr(entry.SessionStart) && checkArr(entry.PreInvocation);
}

function checkCodexHooksFeatureEnabled(configTomlPath) {
  if (!fs.existsSync(configTomlPath)) return null;
  try {
    const text = fs.readFileSync(configTomlPath, "utf8");
    const featSection = text.match(/\[features\]([\s\S]*?)(\n\[|$)/);
    if (!featSection) return false;
    return /^\s*hooks\s*=\s*true\b/m.test(featSection[1]);
  } catch {
    return null;
  }
}

/**
 * Inspects installation status of `orca-team` session-binding hooks across Claude, Codex, Antigravity, and Pi.
 */
export function inspectSessionHooks({ homeDir = os.homedir(), env = process.env } = {}) {
  const wrapperPath = getSessionHookWrapperPath(homeDir);
  const wrapperPresent = fs.existsSync(wrapperPath);
  const paths = getHookConfigPaths(homeDir, env);

  const claude = readJsonObjectSafe(paths.claude);
  const codex = readJsonObjectSafe(paths.codex);
  const antigravity = readJsonObjectSafe(paths.antigravity);
  const piPresent = fs.existsSync(paths.pi) && fs.readFileSync(paths.pi, "utf8").includes(SESSION_HOOK_MARKER);
  const codexFeatureHooks = checkCodexHooksFeatureEnabled(paths.codexConfig);

  return {
    wrapper_path: wrapperPath,
    wrapper_present: wrapperPresent,
    targets: {
      claude: {
        config_path: paths.claude,
        installed: wrapperPresent && Boolean(claude.data && hasClaudeManagedHook(claude.data)),
        config_exists: claude.exists,
        ...(claude.parseError ? { parse_error: claude.parseError } : {})
      },
      codex: {
        config_path: paths.codex,
        installed: wrapperPresent && Boolean(codex.data && hasCodexManagedHook(codex.data)),
        config_exists: codex.exists,
        hooks_feature_enabled: codexFeatureHooks,
        ...(codex.parseError ? { parse_error: codex.parseError } : {})
      },
      antigravity: {
        config_path: paths.antigravity,
        installed: wrapperPresent && Boolean(antigravity.data && hasAntigravityManagedHook(antigravity.data)),
        config_exists: antigravity.exists,
        ...(antigravity.parseError ? { parse_error: antigravity.parseError } : {})
      },
      pi: {
        config_path: paths.pi,
        installed: wrapperPresent && piPresent,
        config_exists: fs.existsSync(paths.pi)
      }
    }
  };
}

/**
 * Idempotently installs or removes `orca-team` session-binding hooks for selected CLIs
 * without overwriting or shifting existing user hooks (`orca-status`, `herdr`, `agy-family`, etc.).
 */
export function setupSessionHooks({
  skillRoot,
  homeDir = os.homedir(),
  targets = [],
  apply = false,
  remove = false,
  nodeExecPath = process.execPath,
  env = process.env,
  platform = process.platform
} = {}) {
  if (!skillRoot || !String(skillRoot).trim()) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "setupSessionHooks requires skillRoot.");
  }

  const rawTargets = Array.isArray(targets) && targets.length > 0 ? targets : ["all"];
  const selected = new Set();
  for (const raw of rawTargets) {
    for (const piece of String(raw || "").split(",")) {
      const clean = piece.trim().toLowerCase();
      if (!clean) continue;
      if (clean === "all") {
        for (const t of SUPPORTED_HOOK_TARGETS) selected.add(t);
      } else if (clean === "agy") {
        selected.add("antigravity");
      } else if (SUPPORTED_HOOK_TARGETS.includes(clean)) {
        selected.add(clean);
      } else {
        throw new OrcaTeamError(
          "ERR_INVALID_TARGET",
          `Unsupported hook target "${clean}". Expected one of: ${SUPPORTED_HOOK_TARGETS.join(", ")}, all.`,
          { target: clean, supported: SUPPORTED_HOOK_TARGETS }
        );
      }
    }
  }
  const targetList = [...selected];
  const wrapperPath = getSessionHookWrapperPath(homeDir);
  const paths = getHookConfigPaths(homeDir, env);

  if (apply && !remove) {
    const wrapperSource = renderSessionHookWrapper({ skillRoot });
    atomicWriteFile(wrapperPath, wrapperSource);
    try {
      if (platform !== "win32") fs.chmodSync(wrapperPath, 0o755);
    } catch {
      // ignore chmod failures on restricted FS
    }
  }

  const results = [];

  for (const target of targetList) {
    if (target === "claude") {
      const read = readJsonObjectSafe(paths.claude);
      if (read.parseError) {
        results.push({ target, config_path: paths.claude, status: "parse_error", detail: read.parseError });
        continue;
      }
      const next = structuredClone(read.data || {});
      next.hooks = next.hooks && typeof next.hooks === "object" ? next.hooks : {};
      const existingList = Array.isArray(next.hooks.SessionStart) ? next.hooks.SessionStart : [];

      if (remove) {
        let changed = false;
        const filtered = [];
        for (const g of existingList) {
          if (!(Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedCommandEntry(h?.command)))) {
            filtered.push(g);
            continue;
          }
          changed = true;
          const remaining = g.hooks.filter((h) => !isManagedCommandEntry(h?.command));
          if (remaining.length > 0) {
            filtered.push({ ...g, hooks: remaining });
          }
        }
        if (changed && apply) {
          next.hooks.SessionStart = filtered;
          atomicWriteJson(paths.claude, next);
        }
        results.push({
          target,
          config_path: paths.claude,
          status: changed ? (apply ? "removed" : "planned_remove") : "not_installed"
        });
      } else {
        const cmd = buildHookShellCommand({ nodeExecPath, wrapperPath, format: "claude", platform });
        const desiredHandler = { type: "command", command: cmd, timeout: 10 };
        const desiredEntry = {
          matcher: "^(startup|resume|clear|compact|fork)$",
          hooks: [desiredHandler]
        };
        const existingIdx = existingList.findIndex(
          (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedCommandEntry(h?.command))
        );
        let mergedEntry = desiredEntry;
        if (existingIdx >= 0) {
          const existingGroup = existingList[existingIdx];
          let replaced = false;
          const mergedHooks = [];
          for (const h of existingGroup.hooks) {
            if (isManagedCommandEntry(h?.command)) {
              if (!replaced) {
                mergedHooks.push(desiredHandler);
                replaced = true;
              }
            } else {
              mergedHooks.push(h);
            }
          }
          mergedEntry = {
            ...existingGroup,
            matcher: existingGroup.matcher ?? desiredEntry.matcher,
            hooks: mergedHooks
          };
        }
        const alreadySame =
          existingIdx >= 0 && JSON.stringify(existingList[existingIdx]) === JSON.stringify(mergedEntry);
        if (!alreadySame) {
          const updatedList = [...existingList];
          if (existingIdx >= 0) updatedList[existingIdx] = mergedEntry;
          else updatedList.push(desiredEntry); // Append to preserve existing entries' order.
          next.hooks.SessionStart = updatedList;
          if (apply) atomicWriteJson(paths.claude, next);
        }
        results.push({
          target,
          config_path: paths.claude,
          status: alreadySame ? "already_installed" : (apply ? "installed" : "planned_install")
        });
      }
      continue;
    }

    if (target === "codex") {
      const read = readJsonObjectSafe(paths.codex);
      if (read.parseError) {
        results.push({ target, config_path: paths.codex, status: "parse_error", detail: read.parseError });
        continue;
      }
      const next = structuredClone(read.data || {});
      next.hooks = next.hooks && typeof next.hooks === "object" ? next.hooks : {};
      const existingList = Array.isArray(next.hooks.SessionStart) ? next.hooks.SessionStart : [];
      const hooksFeatureEnabled = checkCodexHooksFeatureEnabled(paths.codexConfig);

      if (remove) {
        let changed = false;
        const updatedList = existingList.map((g) => {
          if (!(Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedCommandEntry(h?.command)))) {
            return g;
          }
          changed = true;
          // Replace managed handlers with inert placeholders first, then pop only trailing inert handlers
          // so any subsequent user handler inside the SAME group keeps its exact handler_index!
          const nextHooks = g.hooks.map((h) => (isManagedCommandEntry(h?.command) ? makeInertCodexHandler() : h));
          while (nextHooks.length > 0 && isInertCodexHandler(nextHooks[nextHooks.length - 1])) {
            nextHooks.pop();
          }
          if (nextHooks.length > 0) {
            return { ...g, hooks: nextHooks };
          }
          // Preserve array indices for any hook groups appended after orca-team!
          return { hooks: [] };
        });
        // Popping only trailing inert placeholders preserves all earlier indices cleanly.
        while (updatedList.length > 0 && isEmptyCodexPlaceholderGroup(updatedList[updatedList.length - 1])) {
          updatedList.pop();
        }
        if (changed && apply) {
          next.hooks.SessionStart = updatedList;
          atomicWriteJson(paths.codex, next);
        }
        results.push({
          target,
          config_path: paths.codex,
          status: changed ? (apply ? "removed" : "planned_remove") : "not_installed",
          hooks_feature_enabled: hooksFeatureEnabled
        });
      } else {
        const cmd = buildHookShellCommand({ nodeExecPath, wrapperPath, format: "codex", platform });
        const desiredHandler = {
          type: "command",
          command: cmd,
          timeout: 10,
          statusMessage: "Syncing session identity with orca-team"
        };
        const desiredEntry = {
          matcher: "startup|resume|clear|fork",
          hooks: [desiredHandler]
        };
        const existingIdx = existingList.findIndex(
          (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedCommandEntry(h?.command) || isInertCodexHandler(h))
        );
        const placeholderIdx = existingIdx < 0
          ? existingList.findIndex((g) => isEmptyCodexPlaceholderGroup(g))
          : -1;
        let mergedEntry = desiredEntry;
        if (existingIdx >= 0) {
          const existingGroup = existingList[existingIdx];
          let replaced = false;
          const mergedHooks = [];
          for (const h of existingGroup.hooks) {
            if (isManagedCommandEntry(h?.command) || isInertCodexHandler(h)) {
              if (!replaced) {
                mergedHooks.push(desiredHandler);
                replaced = true;
              }
            } else {
              mergedHooks.push(h);
            }
          }
          mergedEntry = {
            ...existingGroup,
            matcher: existingGroup.matcher ?? desiredEntry.matcher,
            hooks: mergedHooks
          };
        }
        const alreadySame =
          existingIdx >= 0 && JSON.stringify(existingList[existingIdx]) === JSON.stringify(mergedEntry);
        if (!alreadySame) {
          const updatedList = [...existingList];
          // CRITICAL: Always merge in-place, reuse a prior empty slot, or APPEND at end so existing Codex hooks.state indices stay valid!
          if (existingIdx >= 0) updatedList[existingIdx] = mergedEntry;
          else if (placeholderIdx >= 0) updatedList[placeholderIdx] = desiredEntry;
          else updatedList.push(desiredEntry);
          next.hooks.SessionStart = updatedList;
          if (apply) atomicWriteJson(paths.codex, next);
        }
        results.push({
          target,
          config_path: paths.codex,
          status: alreadySame ? "already_installed" : (apply ? "installed" : "planned_install"),
          hooks_feature_enabled: hooksFeatureEnabled,
          ...(hooksFeatureEnabled === false
            ? { note: "Ensure [features] hooks = true is enabled in ~/.codex/config.toml." }
            : {})
        });
      }
      continue;
    }

    if (target === "antigravity") {
      const read = readJsonObjectSafe(paths.antigravity);
      if (read.parseError) {
        results.push({ target, config_path: paths.antigravity, status: "parse_error", detail: read.parseError });
        continue;
      }
      const next = structuredClone(read.data || {});

      if (remove) {
        const hadEntry = Object.hasOwn(next, "orca-team");
        if (hadEntry && apply) {
          delete next["orca-team"];
          atomicWriteJson(paths.antigravity, next);
        }
        results.push({
          target,
          config_path: paths.antigravity,
          status: hadEntry ? (apply ? "removed" : "planned_remove") : "not_installed"
        });
      } else {
        const cmd = buildHookShellCommand({ nodeExecPath, wrapperPath, format: "antigravity", platform });
        const desiredBlock = {
          SessionStart: [{ type: "command", command: cmd, timeout: 10 }],
          PreInvocation: [{ type: "command", command: cmd, timeout: 10 }]
        };
        const alreadySame = JSON.stringify(next["orca-team"]) === JSON.stringify(desiredBlock);
        if (!alreadySame) {
          next["orca-team"] = desiredBlock;
          if (apply) atomicWriteJson(paths.antigravity, next);
        }
        results.push({
          target,
          config_path: paths.antigravity,
          status: alreadySame ? "already_installed" : (apply ? "installed" : "planned_install")
        });
      }
      continue;
    }

    if (target === "pi") {
      const extPath = paths.pi;
      const exists = fs.existsSync(extPath);
      if (remove) {
        const isManaged = exists && fs.readFileSync(extPath, "utf8").includes(SESSION_HOOK_MARKER);
        if (isManaged && apply) {
          fs.rmSync(extPath, { force: true });
        }
        results.push({
          target,
          config_path: extPath,
          status: isManaged ? (apply ? "removed" : "planned_remove") : (exists ? "unmanaged_skipped" : "not_installed")
        });
      } else {
        const content = renderPiSessionExtension({ nodeExecPath, wrapperPath });
        const alreadySame = exists && fs.readFileSync(extPath, "utf8") === content;
        if (exists && !alreadySame && !fs.readFileSync(extPath, "utf8").includes(SESSION_HOOK_MARKER)) {
          results.push({
            target,
            config_path: extPath,
            status: "conflict_skipped",
            detail: "Existing non-orca-team file found at extension path; refusing to overwrite."
          });
          continue;
        }
        if (!alreadySame && apply) {
          atomicWriteFile(extPath, content);
        }
        results.push({
          target,
          config_path: extPath,
          status: alreadySame ? "already_installed" : (apply ? "installed" : "planned_install")
        });
      }
    }
  }

  return {
    applied: Boolean(apply),
    action: remove ? "remove" : "install",
    wrapper_path: wrapperPath,
    results
  };
}
