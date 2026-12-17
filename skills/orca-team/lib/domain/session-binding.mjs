import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, safeRealpath } from "../core/paths.mjs";
import { endReadPhase } from "../core/read-phase.mjs";
import { indexRows } from "../core/row-index.mjs";
import { getGlobalConfigDir, loadHostConfig } from "../config/routing.mjs";
import { createOrcaClient, resolveOrcaCli, verifyPositiveStopEvidence, verifyRenameReceipt } from "../orca/client.mjs";
import { fetchHostLists, isCompleteHostList, uniqueWorkspaces } from "../orca/host-lists.mjs";
import {
  callerMatchesRecord,
  computeSessionRef,
  deriveCanonicalPaneKey,
  indexTerminalAgents,
  inspectTerminalInstance,
  isTerminalLive,
  mailAddressMatchesRecord,
  rowBelongsToWorkspace,
  sessionRefsMatch
} from "../orca/identity.mjs";
import { getRuntimeDir } from "../orca/workspace.mjs";
import { assertRuntimeConsistent, beginPendingOp, finishPendingOp, readPendingOps } from "../runtime/intents.mjs";
import { assertControlCaller, readRoster } from "../runtime/roster-store.mjs";
import { normalizeBareSessionId } from "./reclaim-match.mjs";
import { memberRoundIds, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { getActiveManagedWorktrees, lookupHomeForWorktree, managedWorktreeToWorkspaceObject, resolveMemberWorkspace } from "./worktrees.mjs";

const AGENT_ALIASES = new Map([
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
  ["antigravity-cli", "antigravity"],
  ["antigravity_cli", "antigravity"],
  ["claude", "claude"],
  ["claude-code", "claude"],
  ["claude_code", "claude"],
  ["codex", "codex"],
  ["codex-cli", "codex"],
  ["openai-codex", "codex"],
  ["pi", "pi"],
  ["pi-coding-agent", "pi"],
  ["pi_coding_agent", "pi"],
  ["omp", "omp"],
  ["opencode", "opencode"]
]);

const INACTIVE_AGENT_STATES = new Set(["exited", "closed", "offline", "disconnected", "retired"]);

export function normalizeAgentId(agent) {
  if (typeof agent !== "string") return null;
  const clean = agent.trim().toLowerCase();
  if (!clean) return null;
  return AGENT_ALIASES.get(clean) || clean;
}

export function normalizeProviderSessionId(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (!clean || /[\r\n\0]/.test(clean) || /\s/.test(clean)) return null;
  return clean;
}

export function normalizeProviderSessionPath(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (!clean || /[\r\n\0]/.test(clean)) return null;
  return clean;
}

export function providerSessionKey(agent, providerSessionId) {
  const normAgent = normalizeAgentId(agent);
  const normId = normalizeProviderSessionId(providerSessionId);
  if (!normAgent || !normId) return null;
  return `${normAgent}:${normId}`;
}

export function shellQuotePosix(value) {
  const str = String(value ?? "");
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

export function shellQuotePowerShell(value) {
  const str = String(value ?? "");
  return `'${str.replace(/'/g, "''")}'`;
}

export function shellQuoteCmd(value) {
  const str = String(value ?? "");
  if (/[\r\n\0]/.test(str)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Command argument cannot contain control characters.");
  }
  return `"${str.replace(/"/g, '\\"')}"`;
}

export function endpointFingerprint(member) {
  if (!member || typeof member !== "object") return null;
  return JSON.stringify([
    member.surface || "terminal",
    member.address || null,
    member.terminal_handle || null,
    member.pty_id || null,
    member.incarnation_id || null,
    member.pane_key || null,
    normalizeBareSessionId(member.orca_session_id),
    normalizeProviderSessionId(member.provider_session_id),
    member.status || null
  ]);
}

const EARLY_OBSERVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EARLY_OBSERVATION_MAX_ENTRIES = 200;

function getEarlyObservationDir(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), "runtime", ".session-observations");
}

function getEarlyObservationPath(homeDir = os.homedir()) {
  return path.join(getEarlyObservationDir(homeDir), "observations.json");
}

/**
 * Persists a per-terminal early session observation when a CLI hook (e.g. Claude SessionStart
 * or Pi session_start) fires BEFORE the terminal has been registered in a team roster.
 * Later `router bind`, `member join`, `member open`, or `resolveContext` picks it up automatically.
 */
export function recordEarlySessionObservation({
  homeDir = os.homedir(),
  terminalHandle = null,
  paneKey = null,
  tabId = null,
  worktreeId = null,
  cwd = null,
  agent = null,
  providerSessionId = null,
  providerSessionPath = null,
  orcaSessionId = null,
  source = null,
  now = Date.now()
} = {}) {
  const cleanHandle = typeof terminalHandle === "string" && terminalHandle.trim().startsWith("term_")
    ? terminalHandle.trim()
    : null;
  const normAgent = normalizeAgentId(agent);
  const normProv = normalizeProviderSessionId(providerSessionId);
  const normPath = normalizeProviderSessionPath(providerSessionPath);
  const normOrca = normalizeBareSessionId(orcaSessionId);
  if (!cleanHandle || !normAgent || (!normProv && !normPath)) return false;

  const obsDir = getEarlyObservationDir(homeDir);
  const obsPath = getEarlyObservationPath(homeDir);
  let lock = null;
  try {
    fs.mkdirSync(obsDir, { recursive: true });
    lock = acquireWorkspaceLock(obsDir, { opId: "session_obs_write", timeoutMs: 1200 });
    const raw = readJsonIfExists(obsPath, { schema_version: 1, entries: {} });
    const entries = raw && typeof raw.entries === "object" && !Array.isArray(raw.entries) ? { ...raw.entries } : {};
    const cutoff = now - EARLY_OBSERVATION_TTL_MS;
    for (const [k, v] of Object.entries(entries)) {
      if (!v || typeof v !== "object" || (Number(v.observed_at_ms || 0) < cutoff)) {
        delete entries[k];
      }
    }
    entries[cleanHandle] = {
      terminal_handle: cleanHandle,
      pane_key: typeof paneKey === "string" && paneKey.trim() ? paneKey.trim() : null,
      tab_id: typeof tabId === "string" && tabId.trim() ? tabId.trim() : null,
      worktree_id: typeof worktreeId === "string" && worktreeId.trim() ? worktreeId.trim() : null,
      cwd: typeof cwd === "string" && cwd.trim() ? safeRealpath(cwd.trim()) : null,
      agent: normAgent,
      provider_session_id: normProv,
      provider_session_path: normPath,
      orca_session_id: normOrca,
      source: source || null,
      observed_at: new Date(now).toISOString(),
      observed_at_ms: now
    };
    const keys = Object.keys(entries);
    if (keys.length > EARLY_OBSERVATION_MAX_ENTRIES) {
      keys.sort((a, b) => Number(entries[b]?.observed_at_ms || 0) - Number(entries[a]?.observed_at_ms || 0));
      for (const staleKey of keys.slice(EARLY_OBSERVATION_MAX_ENTRIES)) {
        delete entries[staleKey];
      }
    }
    atomicWriteJson(obsPath, { schema_version: 1, entries });
    return true;
  } catch {
    return false;
  } finally {
    try { lock?.release(); } catch {}
  }
}

export function lookupEarlySessionObservation({
  homeDir = os.homedir(),
  terminalHandle = null,
  paneKey = null,
  agent = null,
  worktreeId = null,
  workspaceRoot = null,
  orcaSessionId = null,
  now = Date.now()
} = {}) {
  const cleanHandle = typeof terminalHandle === "string" && terminalHandle.trim().startsWith("term_")
    ? terminalHandle.trim()
    : null;
  if (!cleanHandle) return null;
  try {
    const raw = readJsonIfExists(getEarlyObservationPath(homeDir), null);
    const entry = raw?.entries?.[cleanHandle];
    if (!entry || typeof entry !== "object") return null;
    if (Number(entry.observed_at_ms || 0) < now - EARLY_OBSERVATION_TTL_MS) return null;

    const wantPane = typeof paneKey === "string" && paneKey.trim() ? paneKey.trim() : null;
    if (wantPane && entry.pane_key && wantPane !== entry.pane_key) return null;

    const wantAgent = normalizeAgentId(agent);
    const obsAgent = normalizeAgentId(entry.agent);
    if (wantAgent && obsAgent && wantAgent !== obsAgent) return null;

    const wantWt = typeof worktreeId === "string" && worktreeId.trim() ? worktreeId.trim() : null;
    if (wantWt && entry.worktree_id && wantWt !== entry.worktree_id) return null;

    if (!wantWt && workspaceRoot && entry.cwd) {
      const rootReal = safeRealpath(workspaceRoot);
      const cwdReal = safeRealpath(entry.cwd);
      const rel = path.relative(rootReal, cwdReal);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    }

    const wantOrca = normalizeBareSessionId(orcaSessionId);
    const obsOrca = normalizeBareSessionId(entry.orca_session_id);
    if (wantOrca && obsOrca && wantOrca !== obsOrca) return null;

    const provId = normalizeProviderSessionId(entry.provider_session_id);
    const provPath = normalizeProviderSessionPath(entry.provider_session_path);
    if (!provId && !provPath) return null;
    return {
      agent: obsAgent || wantAgent || null,
      providerSessionId: provId,
      providerSessionPath: provPath,
      orcaSessionId: obsOrca,
      observedAt: entry.observed_at || null,
      source: "early_hook_observation"
    };
  } catch {
    return null;
  }
}

export function consumeEarlySessionObservation({ homeDir = os.homedir(), terminalHandle = null } = {}) {
  const cleanHandle = typeof terminalHandle === "string" && terminalHandle.trim().startsWith("term_")
    ? terminalHandle.trim()
    : null;
  if (!cleanHandle) return false;
  const obsDir = getEarlyObservationDir(homeDir);
  const obsPath = getEarlyObservationPath(homeDir);
  if (!fs.existsSync(obsPath)) return false;
  let lock = null;
  try {
    lock = acquireWorkspaceLock(obsDir, { opId: "session_obs_consume", timeoutMs: 1000 });
    const raw = readJsonIfExists(obsPath, null);
    if (!raw?.entries || !Object.hasOwn(raw.entries, cleanHandle)) return false;
    delete raw.entries[cleanHandle];
    atomicWriteJson(obsPath, { schema_version: 1, entries: raw.entries });
    return true;
  } catch {
    return false;
  } finally {
    try { lock?.release(); } catch {}
  }
}

/**
 * Extracts native CLI provider session identity from the caller's process environment
 * (zero host RPC needed). Supports Antigravity (`ANTIGRAVITY_SOURCE_METADATA`),
 * Codex (`CODEX_THREAD_ID`), and explicit `ORCA_TEAM_PROVIDER_SESSION_*` overrides.
 */
export function extractCallerProviderSession(env = process.env, fallbackAgent = null) {
  if (!env || typeof env !== "object") return null;
  const preferredAgent = normalizeAgentId(fallbackAgent);
  const explicitId = normalizeProviderSessionId(env.ORCA_TEAM_PROVIDER_SESSION_ID);
  const explicitPath = normalizeProviderSessionPath(env.ORCA_TEAM_PROVIDER_SESSION_PATH);
  const explicitAgent = normalizeAgentId(env.ORCA_TEAM_PROVIDER_SESSION_AGENT || preferredAgent);
  if (explicitId && explicitAgent) {
    return {
      agent: explicitAgent,
      providerSessionId: explicitId,
      providerSessionPath: explicitPath,
      source: "env_explicit"
    };
  }

  const readAgy = () => {
    const agyMetaRaw = typeof env.ANTIGRAVITY_SOURCE_METADATA === "string" ? env.ANTIGRAVITY_SOURCE_METADATA.trim() : "";
    if (!agyMetaRaw) return null;
    try {
      const parsed = JSON.parse(agyMetaRaw);
      const convId = normalizeProviderSessionId(parsed?.rootConversationId || parsed?.conversationId);
      if (convId) {
        return {
          agent: "antigravity",
          providerSessionId: convId,
          providerSessionPath: explicitPath,
          source: "env_antigravity_metadata"
        };
      }
    } catch {
      // Malformed metadata must never break caller verification.
    }
    return null;
  };

  const readCodex = () => {
    const codexThreadId = normalizeProviderSessionId(env.CODEX_THREAD_ID);
    if (!codexThreadId) return null;
    return {
      agent: "codex",
      providerSessionId: codexThreadId,
      providerSessionPath: explicitPath,
      source: "env_codex_thread_id"
    };
  };

  if (preferredAgent === "antigravity") return readAgy();
  if (preferredAgent === "codex") return readCodex();
  if (preferredAgent) return null;

  return readAgy() || readCodex();
}

function resolveResumeShell(shell = null, platform = process.platform) {
  const clean = typeof shell === "string" ? shell.trim().toLowerCase() : "";
  if (clean === "powershell" || clean === "pwsh" || clean === "powershell.exe" || clean === "pwsh.exe") {
    return {
      family: "powershell",
      createTerminalShell: platform === "win32" ? (clean.startsWith("pwsh") ? "pwsh.exe" : "powershell.exe") : null
    };
  }
  if (clean === "cmd" || clean === "cmd.exe") {
    return {
      family: "cmd",
      createTerminalShell: platform === "win32" ? "cmd.exe" : null
    };
  }
  if (clean === "posix" || clean === "bash" || clean === "sh" || clean === "zsh" || clean === "fish" || clean === "wsl" || clean === "wsl.exe" || clean === "bash.exe" || clean === "git-bash") {
    return {
      family: "posix",
      createTerminalShell: platform === "win32" && ["wsl.exe", "bash.exe", "git-bash"].includes(clean) ? clean : null
    };
  }
  if (platform === "win32") {
    return { family: "powershell", createTerminalShell: "powershell.exe" };
  }
  return { family: "posix", createTerminalShell: null };
}

function quoteForShell(value, family) {
  if (family === "powershell") return shellQuotePowerShell(value);
  if (family === "cmd") return shellQuoteCmd(value);
  return shellQuotePosix(value);
}

/**
 * Builds the exact interactive resume command for a member's bound native CLI session.
 * When `forOrcaTerminal` is true, Codex preserves `ORCA_*` terminal identity env vars
 * inside its shell tool calls using syntax matching the target terminal shell (`posix`,
 * `powershell`, or `cmd`).
 */
export function buildResumeCommand({
  agent,
  providerSessionId,
  providerSessionPath = null,
  forOrcaTerminal = false,
  shell = null,
  platform = process.platform
} = {}) {
  const normAgent = normalizeAgentId(agent);
  const normId = normalizeProviderSessionId(providerSessionId);
  const normPath = normalizeProviderSessionPath(providerSessionPath);
  if (!normAgent || (!normId && !normPath)) return null;

  const resolvedShell = resolveResumeShell(shell, platform);
  const family = resolvedShell.family;
  const quote = (val) => quoteForShell(val, family);

  if (normAgent === "antigravity" && normId) {
    return {
      agent: normAgent,
      shell: family,
      create_terminal_shell: resolvedShell.createTerminalShell,
      executable: "agy",
      args: ["--resume", normId],
      shell_command: `agy --resume ${quote(normId)}`
    };
  }
  if (normAgent === "codex" && normId) {
    const baseShell = `codex resume ${quote(normId)}`;
    const envKeys = [
      "ORCA_TERMINAL_HANDLE",
      "ORCA_PANE_KEY",
      "ORCA_WORKTREE_ID",
      "ORCA_WORKSPACE_ID",
      "ORCA_USER_DATA_PATH"
    ];
    const envFlags = envKeys.map((key) => {
      if (family === "powershell") {
        return `-c "shell_environment_policy.set.${key}=$env:${key}"`;
      }
      if (family === "cmd") {
        return `-c "shell_environment_policy.set.${key}=%${key}%"`;
      }
      return `-c shell_environment_policy.set.${key}="$${key}"`;
    }).join(" ");
    const orcaEnvShell = `codex ${envFlags} resume ${quote(normId)}`;
    return {
      agent: normAgent,
      shell: family,
      create_terminal_shell: resolvedShell.createTerminalShell,
      executable: "codex",
      args: ["resume", normId],
      shell_command: forOrcaTerminal ? orcaEnvShell : baseShell
    };
  }
  if (normAgent === "claude" && normId) {
    return {
      agent: normAgent,
      shell: family,
      create_terminal_shell: resolvedShell.createTerminalShell,
      executable: "claude",
      args: ["--resume", normId],
      shell_command: `claude --resume ${quote(normId)}`
    };
  }
  if (normAgent === "pi") {
    const target = normPath || normId;
    return {
      agent: normAgent,
      shell: family,
      create_terminal_shell: resolvedShell.createTerminalShell,
      executable: "pi",
      args: ["--session", target],
      shell_command: `pi --session ${quote(target)}`
    };
  }
  if (normAgent === "omp") {
    const target = normPath || normId;
    return {
      agent: normAgent,
      shell: family,
      create_terminal_shell: resolvedShell.createTerminalShell,
      executable: "omp",
      args: ["--session", target],
      shell_command: `omp --session ${quote(target)}`
    };
  }
  return null;
}

export function prepareReviewCascadeUpdates(runtimeDir, member) {
  const updates = [];
  const reviewsDir = path.join(runtimeDir, "reviews");
  if (!fs.existsSync(reviewsDir)) return updates;
  for (const file of fs.readdirSync(reviewsDir).filter((name) => name.endsWith(".json"))) {
    const reviewPath = safeJoinUnder(runtimeDir, "reviews", file);
    const review = readJsonIfExists(reviewPath, null);
    if (!review || review.summarized) continue;
    let changed = false;
    for (const [cid, detail] of Object.entries(review.participant_details || {})) {
      if (!detail?.managed || detail.member_id !== member.member_id) continue;
      const prevAddresses = Array.isArray(detail.previous_addresses) ? [...detail.previous_addresses] : [];
      if (detail.address && detail.address !== member.address && !prevAddresses.includes(detail.address)) {
        prevAddresses.push(detail.address);
      }
      if (prevAddresses.length > 0) detail.previous_addresses = prevAddresses;
      detail.address = member.address;
      detail.surface = member.surface;
      detail.session_ref = member.session_ref;
      if (review.lead === cid) {
        review.lead_address = member.address;
        review.lead_session_ref = member.session_ref;
      }
      changed = true;
    }
    if (changed) updates.push({ reviewPath, review });
  }
  return updates;
}

export function prepareTranslatorCascadeUpdate(runtimeDir, member) {
  const translatorsPath = path.join(runtimeDir, "translators.json");
  const store = readJsonIfExists(translatorsPath, null);
  if (!store || !store.bindings || typeof store.bindings !== "object") {
    return { changed: false, translatorsPath, store: null, count: 0 };
  }
  let count = 0;
  const nextBindings = {};
  for (const [key, binding] of Object.entries(store.bindings)) {
    if (!binding || !binding.active) {
      nextBindings[key] = binding;
      continue;
    }
    let nextKey = key;
    let touched = false;
    const copy = { ...binding };
    if (copy.speaker_member_id === member.member_id) {
      copy.speaker_address = member.address;
      copy.speaker_session_ref = member.session_ref;
      touched = true;
    }
    if (copy.translator_member_id === member.member_id) {
      copy.translator_address = member.address;
      copy.translator_session_ref = member.session_ref;
      nextKey = `${member.address}::${copy.round_id}`;
      touched = true;
    }
    if (touched) count++;
    nextBindings[nextKey] = copy;
  }
  if (count === 0) return { changed: false, translatorsPath, store: null, count: 0 };
  return {
    changed: true,
    translatorsPath,
    store: { ...store, bindings: nextBindings },
    count
  };
}

function hasPendingMailForMember(runtimeDir, member) {
  const pending = readPendingOps(runtimeDir);
  for (const op of Object.values(pending.ops || {})) {
    if (op.kind !== "mail_delivery") continue;
    if (
      (member.seat_id && op.target_seat_id === member.seat_id) ||
      (member.member_id && op.target_member_id === member.member_id) ||
      (member.address && op.target_address === member.address)
    ) {
      return true;
    }
  }
  return false;
}

function isRouterMemberRecord(roster, member) {
  if (!roster?.router || !member) return false;
  if (roster.router.member_id && member.member_id === roster.router.member_id) return true;
  if (member.role === "router" && member.status !== "retired" && member.address === roster.router.address) return true;
  return false;
}

export function isSessionBindableMember(roster, member) {
  if (!roster || !member || typeof member !== "object") return false;
  if (member.status === "retired" || member.retired_at) return false;
  if (member.status === "closing" || member.status === "pending_handoff") return false;
  if (member.status === "unverified" && (member.unverified_reason === "close_unconfirmed" || member.prompt_delivered === false)) {
    return false;
  }
  if (member.status !== "active" && member.status !== "unverified") return false;

  if (isRouterMemberRecord(roster, member)) {
    if (roster.router_handoff_id) return false;
    return true;
  }

  if (!member.managed || !member.seat_id) return false;
  const seat = roster.seats?.[member.seat_id];
  if (!seat || seat.current_member_id !== member.member_id || seat.handoff_id) return false;
  return true;
}

function getBindableMemberEntries(roster) {
  const entries = [];
  const seen = new Set();
  for (const mem of Object.values(roster?.members || {})) {
    if (!isSessionBindableMember(roster, mem)) continue;
    seen.add(mem.member_id);
    const isRouter = isRouterMemberRecord(roster, mem);
    entries.push({
      member: mem,
      seat: isRouter ? null : (roster.seats?.[mem.seat_id] || null),
      isRouter
    });
  }
  if (roster?.router && !roster.router_handoff_id && (!roster.router.member_id || !seen.has(roster.router.member_id))) {
    const synthId = roster.router.member_id || `router:${roster.router.address}`;
    if (!seen.has(synthId)) {
      entries.push({
        member: {
          member_id: synthId,
          seat_id: null,
          role: "router",
          agent: roster.router.agent || null,
          surface: roster.router.surface || (roster.router.address?.startsWith("orca_session_id:") ? "chat" : "terminal"),
          address: roster.router.address,
          terminal_handle: roster.router.terminal_handle || (roster.router.address?.startsWith("term_") ? roster.router.address : null),
          mail_sender_address: roster.router.mail_sender_address || roster.router.address,
          orca_session_id: roster.router.orca_session_id || null,
          provider_session_id: roster.router.provider_session_id || null,
          provider_session_path: roster.router.provider_session_path || null,
          provider_session_agent: roster.router.provider_session_agent || roster.router.agent || null,
          pty_id: roster.router.pty_id || null,
          incarnation_id: roster.router.incarnation_id || null,
          pane_key: roster.router.pane_key || null,
          tab_id: roster.router.tab_id || null,
          leaf_id: roster.router.leaf_id || null,
          session_ref: roster.router.session_ref || null,
          status: "active"
        },
        seat: null,
        isRouter: true,
        routerOnly: true
      });
    }
  }
  return entries;
}

function memberMatchesProviderSession(member, agent, providerSessionId) {
  const targetId = normalizeProviderSessionId(providerSessionId);
  if (!targetId) return false;
  const recId = normalizeProviderSessionId(member?.provider_session_id);
  if (!recId || recId !== targetId) return false;
  const targetAgent = normalizeAgentId(agent);
  const recAgent = normalizeAgentId(member?.provider_session_agent || member?.agent);
  if (targetAgent && recAgent && targetAgent !== recAgent) return false;
  return true;
}

export function captureRosterFingerprints(roster) {
  const map = new Map();
  if (!roster || typeof roster !== "object") return map;
  for (const entry of getBindableMemberEntries(roster)) {
    if (entry.member?.member_id) {
      map.set(entry.member.member_id, endpointFingerprint(entry.member));
    }
  }
  return map;
}

function findContradictionForEntry(entry, roster, { normOrca, normAgent, normProv }) {
  const m = entry.member;
  const r = entry.isRouter ? roster.router : null;
  const recOrca = normalizeBareSessionId(m?.orca_session_id || r?.orca_session_id);
  const recProv = normalizeProviderSessionId(m?.provider_session_id || r?.provider_session_id);
  const recAgent = normalizeAgentId(
    m?.provider_session_agent || m?.agent || r?.provider_session_agent || r?.agent
  );
  if (normOrca && recOrca && normOrca !== recOrca) return "orca_session_mismatch";
  if (normProv && recProv && normProv !== recProv) return "provider_session_mismatch";
  if (normProv && normAgent && recAgent && normAgent !== recAgent) return "agent_mismatch";
  return null;
}

/**
 * Resolves a stable session identity (`orca_session_id` and/or `(agent, provider_session_id)`)
 * to its bound non-retired member or on-duty router in `roster`.
 * Retired members are reported as `{ status: "retired" }` so they never silently resurrect.
 * Contradictory positive identity pairs (e.g. matching `orca_session_id` with a different pinned
 * `provider_session_id`) are rejected as `{ status: "conflict" }`.
 */
export function findBindableMemberBySession(
  roster,
  { orcaSessionId = null, agent = null, providerSessionId = null, excludeMemberId = null } = {}
) {
  if (!roster || typeof roster !== "object") return { status: "none" };
  const normOrca = normalizeBareSessionId(orcaSessionId);
  const normProv = normalizeProviderSessionId(providerSessionId);
  const normAgent = normalizeAgentId(agent);
  if (!normOrca && !normProv) return { status: "none" };

  const entries = getBindableMemberEntries(roster).filter(
    (e) => !excludeMemberId || e.member.member_id !== excludeMemberId
  );

  const orcaMatches = normOrca
    ? entries.filter((e) => {
        const recOrca = normalizeBareSessionId(e.member.orca_session_id || (e.isRouter ? roster.router?.orca_session_id : null));
        return Boolean(recOrca && recOrca === normOrca);
      })
    : [];

  const provMatches = normProv
    ? entries.filter((e) => {
        const hitMem = memberMatchesProviderSession(e.member, normAgent, normProv);
        const hitRouter = e.isRouter && memberMatchesProviderSession(roster.router, normAgent, normProv);
        return hitMem || hitRouter;
      })
    : [];

  // Check retired ownership across ALL supplied identifiers BEFORE accepting an active match,
  // so a report combining an active Orca ID with a retired native ID (or vice versa) never steals retired identity!
  const retiredMembers = Object.values(roster.members || {}).filter(
    (m) => m && m.status === "retired" && (!excludeMemberId || m.member_id !== excludeMemberId)
  );
  const retiredByOrca = normOrca
    ? retiredMembers.find((m) => normalizeBareSessionId(m.orca_session_id) === normOrca) || null
    : null;
  const retiredByProv = normProv
    ? retiredMembers.find((m) => memberMatchesProviderSession(m, normAgent, normProv)) || null
    : null;

  // Cross-check if BOTH IDs matched different members -> ambiguous, never guess!
  if (orcaMatches.length === 1 && provMatches.length === 1 && orcaMatches[0].member.member_id !== provMatches[0].member.member_id) {
    return { status: "ambiguous", matches: [orcaMatches[0], provMatches[0]] };
  }

  if (orcaMatches.length === 1) {
    const contradiction = findContradictionForEntry(orcaMatches[0], roster, { normOrca, normAgent, normProv });
    if (contradiction) {
      return { status: "conflict", reason: contradiction, ...orcaMatches[0], matchBy: "orca_session_id" };
    }
    if (retiredByProv) {
      return { status: "conflict", reason: "retired_session_conflict", ...orcaMatches[0], retired_member: retiredByProv, matchBy: "orca_session_id" };
    }
    return { status: "unique", ...orcaMatches[0], matchBy: "orca_session_id" };
  }
  if (orcaMatches.length > 1) {
    return { status: "ambiguous", matches: orcaMatches };
  }
  if (provMatches.length === 1) {
    const contradiction = findContradictionForEntry(provMatches[0], roster, { normOrca, normAgent, normProv });
    if (contradiction) {
      return { status: "conflict", reason: contradiction, ...provMatches[0], matchBy: "provider_session_id" };
    }
    if (retiredByOrca) {
      return { status: "conflict", reason: "retired_session_conflict", ...provMatches[0], retired_member: retiredByOrca, matchBy: "provider_session_id" };
    }
    return { status: "unique", ...provMatches[0], matchBy: "provider_session_id" };
  }
  if (provMatches.length > 1) {
    return { status: "ambiguous", matches: provMatches };
  }

  const retired = retiredByOrca || retiredByProv;
  if (retired) {
    return { status: "retired", member: retired };
  }

  return { status: "none" };
}

function mirrorRouterFields(roster, member, now) {
  if (!roster?.router || !member) return;
  if (roster.router.member_id && roster.router.member_id !== member.member_id) return;
  roster.router.address = member.address;
  roster.router.terminal_handle = member.terminal_handle ?? (member.surface === "terminal" ? member.address : null);
  roster.router.mail_sender_address = member.mail_sender_address || member.address;
  roster.router.orca_session_id = normalizeBareSessionId(member.orca_session_id) || null;
  if (member.provider_session_id) roster.router.provider_session_id = member.provider_session_id;
  if (member.provider_session_path) roster.router.provider_session_path = member.provider_session_path;
  if (member.provider_session_agent) roster.router.provider_session_agent = member.provider_session_agent;
  if (member.surface) roster.router.surface = member.surface;
  if (member.agent) roster.router.agent = member.agent;
  if (member.pty_id !== undefined) roster.router.pty_id = member.pty_id;
  if (member.incarnation_id !== undefined) roster.router.incarnation_id = member.incarnation_id;
  if (member.pane_key !== undefined) roster.router.pane_key = member.pane_key;
  if (member.tab_id !== undefined) roster.router.tab_id = member.tab_id;
  if (member.leaf_id !== undefined) roster.router.leaf_id = member.leaf_id;
  roster.router.session_ref = member.session_ref || null;
  roster.router.updated_at = now;
}

/**
 * Pins newly observed `orca_session_id` and/or native `(agent, provider_session_id, provider_session_path)`
 * onto an existing member or router in memory without ever silently overwriting an already-pinned
 * DIFFERENT session (preserving `/clear` drift protection!).
 */
export function pinMemberSessionInMemory({
  roster,
  member,
  isRouter = false,
  orcaSessionId = null,
  agent = null,
  providerSessionId = null,
  providerSessionPath = null,
  ptyId = null,
  incarnationId = null,
  paneKey = null,
  tabId = null,
  leafId = null,
  now = new Date().toISOString()
} = {}) {
  if (!roster || !member) return { changed: false, conflict: false };
  const normOrca = normalizeBareSessionId(orcaSessionId);
  const normProv = normalizeProviderSessionId(providerSessionId);
  const normPath = normalizeProviderSessionPath(providerSessionPath);
  const normAgent = normalizeAgentId(agent || member.provider_session_agent || member.agent);

  const curOrca = normalizeBareSessionId(member.orca_session_id);
  const curProv = normalizeProviderSessionId(member.provider_session_id);
  const existingAgent = normalizeAgentId(member.provider_session_agent || member.agent);
  const incomingAgent = normalizeAgentId(agent);

  if (normOrca && curOrca && normOrca !== curOrca) {
    return { changed: false, conflict: true, reason: "orca_session_mismatch", existing: curOrca, incoming: normOrca };
  }
  if (normProv && existingAgent && incomingAgent && existingAgent !== incomingAgent) {
    return { changed: false, conflict: true, reason: "agent_mismatch", existing: existingAgent, incoming: incomingAgent };
  }
  if (normProv && curProv && normProv !== curProv) {
    return { changed: false, conflict: true, reason: "provider_session_mismatch", existing: curProv, incoming: normProv };
  }

  let changed = false;
  if (normOrca && !curOrca) {
    member.orca_session_id = normOrca;
    if (member.surface !== "chat") {
      member.mail_sender_address = `orca_session_id:${normOrca}`;
    }
    changed = true;
  }
  if (normProv && !curProv) {
    member.provider_session_id = normProv;
    if (normAgent) member.provider_session_agent = normAgent;
    changed = true;
  }
  if (normPath && member.provider_session_path !== normPath && (!curProv || curProv === normProv || !normProv)) {
    member.provider_session_path = normPath;
    changed = true;
  }
  if (!member.agent && normAgent) {
    member.agent = normAgent;
    changed = true;
  }

  // Upgrade partial hook-rebound endpoint telemetry when same handle is corroborated later.
  if (!member.pty_id && ptyId) {
    member.pty_id = ptyId;
    changed = true;
  }
  if (!member.incarnation_id && incarnationId) {
    member.incarnation_id = incarnationId;
    changed = true;
  }
  if (!member.pane_key && paneKey) {
    member.pane_key = paneKey;
    changed = true;
  }
  if (!member.tab_id && tabId) {
    member.tab_id = tabId;
    changed = true;
  }
  if (!member.leaf_id && leafId) {
    member.leaf_id = leafId;
    changed = true;
  }

  // Keep session_ref aligned with effective endpoint + pinned orca_session_id (repairs refs saved before Orca telemetry arrived).
  if (member.surface !== "chat") {
    const nextRef = computeSessionRef({
      surface: member.surface || "terminal",
      handle: member.terminal_handle || member.address,
      ptyId: member.pty_id || null,
      incarnationId: member.incarnation_id || null,
      paneKey: member.pane_key || null,
      tabId: member.tab_id || null,
      leafId: member.leaf_id || null,
      orcaSessionId: member.orca_session_id || null
    });
    const missingSessSuffix = Boolean(
      member.orca_session_id &&
      nextRef &&
      nextRef.includes("|sess:") &&
      (!member.session_ref || !member.session_ref.includes("|sess:"))
    );
    if (nextRef && nextRef !== member.session_ref && (changed || missingSessSuffix)) {
      member.session_ref = nextRef;
      changed = true;
    }
  }

  if (changed && isRouter) {
    mirrorRouterFields(roster, member, now);
  }

  return { changed, conflict: false };
}

function sameWorkspaceForRebind(memberWorkspace, targetEndpoint) {
  if (!memberWorkspace) return true;
  const row = {
    worktreeId: targetEndpoint.worktreeId || targetEndpoint.targetWorkspace?.worktreeId || null,
    worktreePath: targetEndpoint.worktreePath || targetEndpoint.targetWorkspace?.workspaceRoot || null
  };
  if (memberWorkspace.worktreeId && row.worktreeId) {
    return memberWorkspace.worktreeId === row.worktreeId;
  }
  if (memberWorkspace.workspaceRoot && row.worktreePath) {
    return safeRealpath(memberWorkspace.workspaceRoot) === safeRealpath(row.worktreePath);
  }
  return rowBelongsToWorkspace(row, memberWorkspace);
}

/**
 * Verifies against a live host snapshot `(terminals, agents)` that auto-rebinding `member`
 * from its old terminal handle to `targetEndpoint` is safe (same worktree/host, zero split-brain,
 * and old instance is either absent/dead/re-incarnated OR no longer running this session).
 */
export function canAutoRebindFromLiveHost({
  roster,
  member,
  isRouter = false,
  memberWorkspace = null,
  targetEndpoint,
  terminals = [],
  agents = []
} = {}) {
  if (!roster || !member || !targetEndpoint) {
    return { allowed: false, reason: "missing_inputs" };
  }
  if (!isSessionBindableMember(roster, member)) {
    return { allowed: false, reason: "member_not_bindable" };
  }
  if ((member.surface || "terminal") !== "terminal" || (targetEndpoint.surface || "terminal") !== "terminal") {
    return { allowed: false, reason: "non_terminal_surface" };
  }
  const newHandle = targetEndpoint.deliverable || targetEndpoint.terminalHandle || targetEndpoint.address || null;
  if (!newHandle || !newHandle.startsWith("term_")) {
    return { allowed: false, reason: "invalid_target_handle" };
  }
  if (newHandle === member.address) {
    return { allowed: false, reason: "same_handle" };
  }

  if (!sameWorkspaceForRebind(memberWorkspace, targetEndpoint)) {
    return { allowed: false, reason: "wrong_workspace" };
  }
  const expectedHost = member.host_id || memberWorkspace?.hostId || null;
  if (expectedHost && targetEndpoint.hostId && targetEndpoint.hostId !== expectedHost) {
    return { allowed: false, reason: "wrong_host" };
  }

  // Target must not already belong to another active member or active router!
  if (
    !isRouter &&
    roster.router &&
    (mailAddressMatchesRecord(newHandle, roster.router) ||
      (targetEndpoint.orcaSessionId && normalizeBareSessionId(roster.router.orca_session_id) === normalizeBareSessionId(targetEndpoint.orcaSessionId)))
  ) {
    return { allowed: false, reason: "target_is_router" };
  }
  for (const other of Object.values(roster.members || {})) {
    if (!other || other.status === "retired" || other.member_id === member.member_id) continue;
    if (other.address === newHandle || other.terminal_handle === newHandle) {
      return { allowed: false, reason: "target_already_in_roster", otherMemberId: other.member_id };
    }
  }

  const liveTerms = terminals.filter((t) => t?.handle && isTerminalLive(t));
  const targetTerm = liveTerms.find((t) => t.handle === newHandle) || null;
  if (!targetTerm) {
    return { allowed: false, reason: "target_not_live" };
  }

  const expectedOrca = normalizeBareSessionId(targetEndpoint.orcaSessionId || member.orca_session_id);
  const nonChatAgents = agents.filter((a) => a && (a.kind || a.surface) !== "chat");
  const linkedAgents = indexTerminalAgents(agents, { recorded: true });

  // Split-brain guard: if the same Orca session is simultaneously live in >1 pane, refuse!
  if (expectedOrca) {
    const activePlaces = nonChatAgents.filter((a) => {
      if (normalizeBareSessionId(a.orcaSessionId) !== expectedOrca) return false;
      if (a.sleeping === true || a.connected === false || INACTIVE_AGENT_STATES.has(a.state)) return false;
      const pane = deriveCanonicalPaneKey(a);
      if (a.terminalHandle) {
        return liveTerms.some((t) => t.handle === a.terminalHandle);
      }
      if (pane) {
        return liveTerms.some((t) => deriveCanonicalPaneKey(t) === pane || t.recordedPaneKey === pane);
      }
      return true;
    });
    const distinctPanes = new Set(activePlaces.map((a) => a.terminalHandle || deriveCanonicalPaneKey(a) || "unknown"));
    if (distinctPanes.size > 1) {
      return { allowed: false, reason: "session_duplicated_across_panes", paneCount: distinctPanes.size };
    }
  }

  // Check the old terminal handle:
  // Allowed if old terminal is closed/dead/re-incarnated, OR if user exited the CLI back to plain bash
  // (`!oldTerm.agentIdentity` with no live agent on that pane), OR if old pane moved to a different session.
  const oldTerm = liveTerms.find((t) => t.handle === member.address) || null;
  if (oldTerm) {
    const oldIncarnationChanged = Boolean(
      member.incarnation_id && oldTerm.incarnationId && oldTerm.incarnationId !== member.incarnation_id
    );
    if (!oldIncarnationChanged) {
      const oldLinked = linkedAgents(oldTerm).filter(
        (a) => a.sleeping !== true && a.connected !== false && !INACTIVE_AGENT_STATES.has(a.state)
      );
      const oldHasDifferentSession = Boolean(
        expectedOrca &&
        oldLinked.length === 1 &&
        normalizeBareSessionId(oldLinked[0].orcaSessionId) &&
        normalizeBareSessionId(oldLinked[0].orcaSessionId) !== expectedOrca
      );
      const oldDroppedToShell = !oldTerm.agentIdentity && oldLinked.length === 0;
      if (!oldDroppedToShell && !oldHasDifferentSession) {
        return { allowed: false, reason: "old_terminal_still_running_agent" };
      }
    }
  }

  return { allowed: true, reason: "verified_live_host" };
}

/**
 * Atomically commits an in-place same-session endpoint rebind for a business seat OR on-duty router
 * inside an already-held workspace lock, cascading review/translator references and updating session logs.
 */
export function applySameSessionRebindInLock({
  runtimeDir,
  roster,
  member,
  isRouter = false,
  targetEndpoint,
  expectedEndpointFingerprint = null,
  allowIdentityOverwrite = false,
  reason = "auto_rebind_session",
  actor = { address: "system:session-binding", role: "system" },
  now = new Date().toISOString(),
  homeDir = null,
  sessionDir = null
} = {}) {
  // Ensure router has a real entry inside roster.members if it was a legacy router-only record.
  let targetRecord = member;
  if (isRouter && roster.router?.member_id && roster.members?.[roster.router.member_id]) {
    targetRecord = roster.members[roster.router.member_id];
  } else if (isRouter && member.member_id && !roster.members?.[member.member_id]) {
    roster.members = roster.members || {};
    roster.members[member.member_id] = { ...member };
    targetRecord = roster.members[member.member_id];
    if (roster.router && !roster.router.member_id) roster.router.member_id = member.member_id;
  }

  if (expectedEndpointFingerprint && endpointFingerprint(targetRecord) !== expectedEndpointFingerprint) {
    throw new OrcaTeamError(
      "ERR_CONCURRENT_REBIND",
      `Member "${targetRecord.member_id}" changed concurrently before rebind could commit.`,
      { memberId: targetRecord.member_id }
    );
  }

  const oldAddress = targetRecord.address;
  const newHandle = targetEndpoint.deliverable || targetEndpoint.terminalHandle || targetEndpoint.address;
  const curOrca = normalizeBareSessionId(targetRecord.orca_session_id);
  const incomingOrca = normalizeBareSessionId(targetEndpoint.orcaSessionId);
  const curProv = normalizeProviderSessionId(targetRecord.provider_session_id);
  const incomingProv = normalizeProviderSessionId(targetEndpoint.providerSessionId);
  const curAgent = normalizeAgentId(targetRecord.provider_session_agent || targetRecord.agent);
  const incomingAgent = normalizeAgentId(targetEndpoint.agent);

  if (!allowIdentityOverwrite) {
    if (curOrca && incomingOrca && curOrca !== incomingOrca) {
      throw new OrcaTeamError(
        "ERR_SESSION_CONFLICT",
        `Refusing rebind of "${targetRecord.member_id}": incoming orca_session_id "${incomingOrca}" contradicts pinned "${curOrca}".`,
        { memberId: targetRecord.member_id, existing: curOrca, incoming: incomingOrca }
      );
    }
    if (curProv && incomingProv && curProv !== incomingProv) {
      throw new OrcaTeamError(
        "ERR_SESSION_CONFLICT",
        `Refusing rebind of "${targetRecord.member_id}": incoming provider_session_id "${incomingProv}" contradicts pinned "${curProv}".`,
        { memberId: targetRecord.member_id, existing: curProv, incoming: incomingProv }
      );
    }
    if (incomingProv && curAgent && incomingAgent && curAgent !== incomingAgent) {
      throw new OrcaTeamError(
        "ERR_SESSION_CONFLICT",
        `Refusing rebind of "${targetRecord.member_id}": incoming agent "${incomingAgent}" contradicts pinned "${curAgent}".`,
        { memberId: targetRecord.member_id, existing: curAgent, incoming: incomingAgent }
      );
    }
  }

  // Re-verify inside lock that the new handle is not already owned by a different active member or router.
  for (const other of getBindableMemberEntries(roster)) {
    if (other.member.member_id === targetRecord.member_id) continue;
    if (other.member.address === newHandle || other.member.terminal_handle === newHandle) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `Target handle "${newHandle}" is already owned by "${other.member.role}" (${other.member.member_id}).`,
        { handle: newHandle, ownerMemberId: other.member.member_id, ownerRole: other.member.role }
      );
    }
  }

  const nextOrca = incomingOrca || curOrca || null;
  const nextProv = incomingProv || curProv || null;
  const nextPath = normalizeProviderSessionPath(targetEndpoint.providerSessionPath) || normalizeProviderSessionPath(targetRecord.provider_session_path) || null;
  const nextAgent = incomingAgent || normalizeAgentId(targetRecord.agent) || null;
  const nextMailSender = nextOrca
    ? `orca_session_id:${nextOrca}`
    : (targetEndpoint.mailSender || newHandle);
  const nextPaneKey = targetEndpoint.paneKey || deriveCanonicalPaneKey({ tabId: targetEndpoint.tabId, leafId: targetEndpoint.leafId }) || null;
  // Always compute session_ref from the effective endpoint + effective orca_session_id so delayed telemetry never splits ref vs orca_session_id.
  const nextSessionRef =
    computeSessionRef({
      surface: targetEndpoint.surface || "terminal",
      handle: newHandle,
      ptyId: targetEndpoint.ptyId || null,
      incarnationId: targetEndpoint.incarnationId || null,
      paneKey: nextPaneKey,
      tabId: targetEndpoint.tabId || null,
      leafId: targetEndpoint.leafId || null,
      orcaSessionId: nextOrca
    }) || targetEndpoint.sessionRef || null;

  targetRecord.previous_endpoints = Array.isArray(targetRecord.previous_endpoints) ? targetRecord.previous_endpoints : [];
  targetRecord.previous_endpoints.push({
    surface: targetRecord.surface || "terminal",
    address: targetRecord.address || null,
    terminal_handle: targetRecord.terminal_handle || null,
    mail_sender_address: targetRecord.mail_sender_address || null,
    orca_session_id: normalizeBareSessionId(targetRecord.orca_session_id),
    provider_session_id: normalizeProviderSessionId(targetRecord.provider_session_id),
    pty_id: targetRecord.pty_id || null,
    incarnation_id: targetRecord.incarnation_id || null,
    pane_key: targetRecord.pane_key || null,
    tab_id: targetRecord.tab_id || null,
    leaf_id: targetRecord.leaf_id || null,
    session_ref: targetRecord.session_ref || null,
    replaced_at: now,
    reason,
    reclaimed_by: actor
  });

  targetRecord.surface = targetEndpoint.surface || "terminal";
  targetRecord.address = newHandle;
  targetRecord.terminal_handle = targetRecord.surface === "terminal" ? newHandle : null;
  targetRecord.mail_sender_address = nextMailSender;
  targetRecord.orca_session_id = nextOrca;
  if (nextProv) {
    targetRecord.provider_session_id = nextProv;
    if (nextAgent) targetRecord.provider_session_agent = nextAgent;
  }
  if (nextPath) targetRecord.provider_session_path = nextPath;
  targetRecord.pty_id = targetEndpoint.ptyId ?? null;
  targetRecord.incarnation_id = targetEndpoint.incarnationId ?? null;
  targetRecord.pane_key = nextPaneKey;
  targetRecord.tab_id = targetEndpoint.tabId ?? null;
  targetRecord.leaf_id = targetEndpoint.leafId ?? null;
  targetRecord.host_id = targetEndpoint.hostId || targetRecord.host_id || null;
  targetRecord.session_ref = nextSessionRef;
  if (nextAgent) targetRecord.agent = nextAgent;
  if (targetEndpoint.model) targetRecord.model = targetEndpoint.model;
  if (targetEndpoint.effort) targetRecord.effort = targetEndpoint.effort;
  targetRecord.status = "active";
  delete targetRecord.unverified_reason;
  targetRecord.reclaimed_at = now;
  targetRecord.reclaim_count = (targetRecord.reclaim_count || 0) + 1;
  targetRecord.last_reclaim_reason = reason;

  if (isRouter) {
    mirrorRouterFields(roster, targetRecord, now);
  }

  if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, newHandle)) {
    delete roster.unmanaged_labels[newHandle];
  }

  const reviewUpdates = isRouter ? [] : prepareReviewCascadeUpdates(runtimeDir, targetRecord);
  const translatorUpdate = isRouter ? { changed: false, count: 0 } : prepareTranslatorCascadeUpdate(runtimeDir, targetRecord);

  const opId = `op_auto_rebind_${crypto.randomUUID()}`;
  beginPendingOp(runtimeDir, {
    op_id: opId,
    kind: "member_reclaim",
    member_id: targetRecord.member_id,
    seat_id: targetRecord.seat_id || null,
    old_address: oldAddress,
    new_address: newHandle
  });

  const logRes = saveRosterWithSessionLogs(
    { runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, targetRecord) },
    () => {
      for (const { reviewPath, review } of reviewUpdates) {
        atomicWriteJson(reviewPath, review);
      }
      if (translatorUpdate.changed && translatorUpdate.store) {
        atomicWriteJson(translatorUpdate.translatorsPath, translatorUpdate.store);
      }
      finishPendingOp(runtimeDir, opId);
    }
  );

  const seat = !isRouter && targetRecord.seat_id ? roster.seats?.[targetRecord.seat_id] || null : null;
  return {
    rebound: true,
    is_router: isRouter,
    member_id: targetRecord.member_id,
    seat_id: seat?.seat_id || null,
    role: seat?.role || targetRecord.role,
    display_name: seat?.display_name || targetRecord.display_name || targetRecord.role,
    old_address: oldAddress,
    new_address: newHandle,
    orca_session_id: nextOrca,
    provider_session_id: nextProv,
    reason,
    member: structuredClone(targetRecord),
    seat: seat ? structuredClone(seat) : null,
    logRes
  };
}

async function bestEffortSyncTabTitle(orcaClient, rebindResult) {
  if (!orcaClient || typeof orcaClient.renameMember !== "function") return false;
  if (!rebindResult || !rebindResult.new_address?.startsWith("term_")) return false;
  if (rebindResult.member?.origin === "joined") return false;
  const title = rebindResult.is_router ? null : rebindResult.display_name;
  if (!title) return false;
  try {
    const res = await orcaClient.renameMember({
      surface: "terminal",
      handle: rebindResult.new_address,
      title
    });
    return verifyRenameReceipt({
      surface: "terminal",
      handle: rebindResult.new_address,
      title,
      receipt: res
    });
  } catch {
    return false;
  }
}

/**
 * Called from `resolveContext` after `verifyLiveCaller`:
 * 1) Automatically pins `orca_session_id` / native `provider_session_id` onto a matching active member/router;
 * 2) Automatically rebinds a resumed member or router when the verified caller runs in a NEW terminal
 *    whose `orcaSessionId` or `(agent, providerSessionId)` uniquely matches a non-retired identity!
 */
export async function autoBindOrRebindCaller({
  runtimeDir,
  workspace,
  callerWorkspace = null,
  caller,
  orcaClient = null,
  env = process.env,
  allowRebind = true,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!runtimeDir || !caller || !caller.address) return { action: "noop" };

  // Enrich caller with native provider session info from env (e.g. ANTIGRAVITY_SOURCE_METADATA, CODEX_THREAD_ID)
  // or early hook observation cache (for CLIs like Claude/Pi whose SessionStart fires before member registration).
  const effHomeDir = homeDir || os.homedir();
  const envProv = extractCallerProviderSession(env, caller.agent);
  if (envProv) {
    if (!caller.providerSessionId) caller.providerSessionId = envProv.providerSessionId;
    if (!caller.providerSessionPath && envProv.providerSessionPath) caller.providerSessionPath = envProv.providerSessionPath;
    if (!caller.providerSessionAgent) caller.providerSessionAgent = envProv.agent;
  }
  const callerHandleProbe = caller.terminalHandle || (caller.address?.startsWith("term_") ? caller.address : null);
  if (!caller.providerSessionId && callerHandleProbe) {
    const earlyObs = lookupEarlySessionObservation({
      homeDir: effHomeDir,
      terminalHandle: callerHandleProbe,
      paneKey: caller.paneKey || null,
      agent: caller.agent || null,
      worktreeId: caller.worktreeId || callerWorkspace?.worktreeId || workspace?.worktreeId || null,
      workspaceRoot: caller.worktreePath || callerWorkspace?.workspaceRoot || workspace?.workspaceRoot || null,
      orcaSessionId: caller.orcaSessionId || null
    });
    if (earlyObs) {
      if (earlyObs.providerSessionId) caller.providerSessionId = earlyObs.providerSessionId;
      if (!caller.providerSessionPath && earlyObs.providerSessionPath) caller.providerSessionPath = earlyObs.providerSessionPath;
      if (!caller.providerSessionAgent && earlyObs.agent) caller.providerSessionAgent = earlyObs.agent;
    }
  }

  const preRoster = readRoster(runtimeDir);
  if (!preRoster) return { action: "no_roster" };

  const callerOrca = normalizeBareSessionId(caller.orcaSessionId);
  const callerProv = normalizeProviderSessionId(caller.providerSessionId);
  const callerAgent = normalizeAgentId(caller.providerSessionAgent || caller.agent);
  const callerHandle = callerHandleProbe;

  // Fast path 1: caller already matches an active member or active router by handle/address -> check if pinning is needed.
  let directMatch = null;
  let directIsRouter = false;
  if (preRoster.router && callerMatchesRecord(caller, preRoster.router, { allowUnpinnedSession: true })) {
    directMatch = preRoster.members?.[preRoster.router.member_id] || preRoster.router;
    directIsRouter = true;
  } else {
    const mem = Object.values(preRoster.members || {}).find(
      (m) => m && m.status !== "retired" && callerMatchesRecord(caller, m, { allowUnpinnedSession: true })
    );
    if (mem) {
      directMatch = mem;
      directIsRouter = isRouterMemberRecord(preRoster, mem);
    } else if (callerHandle && (callerOrca || callerProv)) {
      // Handle partially rebound hook record (address matches, pty_id/incarnation_id missing, session matches!)
      const partial = Object.values(preRoster.members || {}).find((m) => {
        if (!m || m.status === "retired" || m.address !== callerHandle) return false;
        if (m.pty_id && m.incarnation_id) return false;
        const orcaOk = callerOrca && normalizeBareSessionId(m.orca_session_id) === callerOrca;
        const provOk = callerProv && memberMatchesProviderSession(m, callerAgent, callerProv);
        return Boolean(orcaOk || provOk);
      });
      if (partial) {
        directMatch = partial;
        directIsRouter = isRouterMemberRecord(preRoster, partial);
      }
    }
  }

  if (directMatch) {
    const curDirectOrca = normalizeBareSessionId(directMatch.orca_session_id);
    const needsOrcaPin = Boolean(callerOrca && !curDirectOrca);
    const needsProvPin = Boolean(callerProv && !normalizeProviderSessionId(directMatch.provider_session_id));
    const needsPathPin = Boolean(caller.providerSessionPath && directMatch.provider_session_path !== caller.providerSessionPath);
    const needsTelemetry = Boolean(
      caller.surface === "terminal" &&
      ((caller.ptyId && !directMatch.pty_id) || (caller.incarnationId && !directMatch.incarnation_id))
    );
    const needsSessionRefRepair = Boolean(
      caller.surface === "terminal" &&
      curDirectOrca &&
      (!directMatch.session_ref || !directMatch.session_ref.includes(`|sess:${curDirectOrca}`))
    );
    if (!needsOrcaPin && !needsProvPin && !needsPathPin && !needsTelemetry && !needsSessionRefRepair) {
      return { action: "already_bound", member_id: directMatch.member_id || null };
    }

    const matchedMemberId = directMatch.member_id || null;
    const matchedAddress = directMatch.address || null;
    const lock = acquireWorkspaceLock(runtimeDir, { opId: "auto_pin_caller", ...lockOptions });
    try {
      const roster = readRoster(runtimeDir);
      if (!roster) return { action: "no_roster" };
      let target = null;
      if (directIsRouter) {
        if (!roster.router) return { action: "changed_concurrently" };
        if (matchedMemberId && roster.router.member_id && roster.router.member_id !== matchedMemberId) {
          return { action: "changed_concurrently" };
        }
        if (matchedAddress && roster.router.address !== matchedAddress) {
          return { action: "changed_concurrently" };
        }
        target = matchedMemberId ? (roster.members?.[matchedMemberId] || roster.router) : roster.router;
      } else {
        target = roster.members?.[matchedMemberId] || null;
      }
      if (!target || target.status === "retired") return { action: "noop" };
      const stillMatchesEndpoint =
        callerMatchesRecord(caller, target, { allowUnpinnedSession: true }) ||
        (callerHandle && target.address === callerHandle && (!target.pty_id || !target.incarnation_id));
      if (!stillMatchesEndpoint) {
        return { action: "changed_concurrently" };
      }
      if (hasPendingLifecycleOpForMember(runtimeDir, target)) {
        return { action: "deferred_lifecycle_op", member_id: target.member_id || null };
      }

      // Check session ownership BEFORE first-pinning so another active/retired member's session can never be duplicated!
      const pinOrcaCheck = callerOrca && !normalizeBareSessionId(target.orca_session_id) ? callerOrca : null;
      const pinProvCheck = callerProv && !normalizeProviderSessionId(target.provider_session_id) ? callerProv : null;
      if (pinOrcaCheck || pinProvCheck) {
        const dup = findBindableMemberBySession(roster, {
          orcaSessionId: pinOrcaCheck,
          agent: callerAgent,
          providerSessionId: pinProvCheck,
          excludeMemberId: target.member_id
        });
        if (dup.status !== "none") {
          return { action: "session_conflict", reason: "session_already_owned", member_id: target.member_id || null };
        }
      }

      const pin = pinMemberSessionInMemory({
        roster,
        member: target,
        isRouter: directIsRouter,
        orcaSessionId: callerOrca,
        agent: callerAgent,
        providerSessionId: callerProv,
        providerSessionPath: caller.providerSessionPath || null,
        ptyId: caller.ptyId || null,
        incarnationId: caller.incarnationId || null,
        paneKey: caller.paneKey || null,
        tabId: caller.tabId || null,
        leafId: caller.leafId || null
      });
      if (pin.changed) {
        saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, target) });
        if (callerHandle && target.provider_session_id) {
          consumeEarlySessionObservation({ homeDir: effHomeDir, terminalHandle: callerHandle });
        }
        endReadPhase();
        return { action: "pinned", member_id: target.member_id || null, is_router: directIsRouter };
      }
      return { action: pin.conflict ? "conflict" : "noop" };
    } finally {
      lock.release();
    }
  }

  // Fast path 2: caller's terminal handle is NOT in roster, check if its stable session ID matches a bindable member/router!
  if (!allowRebind || caller.surface !== "terminal" || !callerHandle || (!callerOrca && !callerProv)) {
    return { action: "noop" };
  }

  const found = findBindableMemberBySession(preRoster, {
    orcaSessionId: callerOrca,
    agent: callerAgent,
    providerSessionId: callerProv
  });
  if (found.status !== "unique") {
    return { action: found.status };
  }
  const expectedFp = endpointFingerprint(found.member);

  const targetEndpoint = {
    surface: "terminal",
    deliverable: callerHandle,
    terminalHandle: callerHandle,
    mailSender: caller.mailSenderAddress || (callerOrca ? `orca_session_id:${callerOrca}` : callerHandle),
    orcaSessionId: callerOrca,
    providerSessionId: callerProv,
    providerSessionPath: caller.providerSessionPath || null,
    ptyId: caller.ptyId || null,
    incarnationId: caller.incarnationId || null,
    paneKey: caller.paneKey || null,
    tabId: caller.tabId || null,
    leafId: caller.leafId || null,
    hostId: caller.hostId || callerWorkspace?.hostId || workspace?.hostId || null,
    worktreeId: caller.worktreeId || callerWorkspace?.worktreeId || null,
    worktreePath: caller.worktreePath || callerWorkspace?.workspaceRoot || null,
    agent: callerAgent || caller.agent || null,
    model: caller.model || null,
    effort: caller.effort || null,
    sessionRef: caller.sessionRef || null,
    targetWorkspace: callerWorkspace || workspace
  };

  // Corroborate against live host lists (split-brain & old-terminal-still-running guard).
  // Fail closed: never auto-rebind without verified complete host listings.
  const memberWs = found.isRouter ? workspace : resolveMemberWorkspace(preRoster, found.member, workspace);
  if (!orcaClient) {
    return { action: "blocked", reason: "host_verification_unavailable", member_id: found.member.member_id };
  }
  const teamWorkspaces = uniqueWorkspaces([
    workspace,
    ...getActiveManagedWorktrees(preRoster).map((wt) => managedWorktreeToWorkspaceObject(wt, workspace))
  ]);
  const { terminals, agents } = await fetchHostLists({ orcaClient, workspaces: teamWorkspaces, fresh: true });
  const guard = canAutoRebindFromLiveHost({
    roster: preRoster,
    member: found.member,
    isRouter: found.isRouter,
    memberWorkspace: memberWs,
    targetEndpoint,
    terminals,
    agents
  });
  if (!guard.allowed) {
    return { action: "blocked", reason: guard.reason, member_id: found.member.member_id };
  }

  let rebindResult = null;
  const lock = acquireWorkspaceLock(runtimeDir, { opId: "auto_rebind_caller", ...lockOptions });
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const recheck = findBindableMemberBySession(roster, {
      orcaSessionId: callerOrca,
      agent: callerAgent,
      providerSessionId: callerProv
    });
    if (recheck.status !== "unique" || recheck.member.member_id !== found.member.member_id) {
      return { action: "changed_concurrently" };
    }
    if (recheck.member.address === callerHandle) {
      return { action: "already_bound", member_id: recheck.member.member_id };
    }
    if (endpointFingerprint(recheck.member) !== expectedFp) {
      return { action: "changed_concurrently" };
    }
    if (hasPendingMailForMember(runtimeDir, recheck.member)) {
      return { action: "blocked", reason: "mail_in_flight", member_id: recheck.member.member_id };
    }
    if (hasPendingLifecycleOpForMember(runtimeDir, recheck.member)) {
      return { action: "blocked", reason: "lifecycle_op_in_flight", member_id: recheck.member.member_id };
    }
    rebindResult = applySameSessionRebindInLock({
      runtimeDir,
      roster,
      member: recheck.member,
      isRouter: recheck.isRouter,
      targetEndpoint,
      expectedEndpointFingerprint: expectedFp,
      reason: recheck.matchBy === "provider_session_id" ? "auto_rebind_provider_session" : "auto_rebind_orca_session",
      actor: { address: callerHandle, member_id: recheck.member.member_id, role: recheck.member.role },
      homeDir,
      sessionDir
    });
    if (callerHandle && rebindResult?.provider_session_id) {
      consumeEarlySessionObservation({ homeDir: effHomeDir, terminalHandle: callerHandle });
    }
    endReadPhase();
  } finally {
    lock.release();
  }

  if (rebindResult && orcaClient) {
    rebindResult.display_synced = await bestEffortSyncTabTitle(orcaClient, rebindResult);
  }
  return { action: "rebound", ...rebindResult };
}

/**
 * Given live `(terminals, agents)` for a team (already fetched by `reconcileRoster`,
 * `runKeepaliveTick`, or on-demand before mail delivery):
 * 1) Auto-pins newly reported `orca_session_id` onto active members & active router;
 * 2) Auto-rebinds any active/unverified member or router whose pinned `orca_session_id`
 *    uniquely moved to a new live terminal in the same worktree & host.
 */
export async function autoSyncAndRebindTeamFromHost({
  runtimeDir,
  workspace = null,
  orcaClient = null,
  terminals = [],
  agents = [],
  hostComplete = true,
  expectedFingerprints = null,
  homeDir = null,
  sessionDir = null,
  allowRebind = true,
  allowRename = true,
  log = null,
  lockOptions = {}
} = {}) {
  const preRoster = readRoster(runtimeDir);
  if (!preRoster) return { pinned: [], rebound: [] };
  const effectiveAllowRebind = Boolean(allowRebind && hostComplete);
  const effHomeDir = homeDir || os.homedir();

  const liveTerms = terminals.filter((t) => t?.handle && isTerminalLive(t));
  const byHandle = indexRows(liveTerms, (t) => t.handle);
  const terminalAgents = indexTerminalAgents(agents, { recorded: true });
  const nonChatAgents = agents.filter((a) => a && (a.kind || a.surface) !== "chat");

  // Pre-compute live terminal snapshots with their linked Orca session ID.
  const liveEntries = [];
  const orcaSessionPaneCounts = new Map();
  for (const t of liveTerms) {
    const linked = terminalAgents(t).filter((a) => a.sleeping !== true && a.connected !== false && !INACTIVE_AGENT_STATES.has(a.state));
    if (linked.length > 1 || byHandle(t.handle).length > 1) continue;
    const corr = linked[0] || null;
    const bareSess = normalizeBareSessionId(corr?.orcaSessionId);
    if (bareSess) {
      orcaSessionPaneCounts.set(bareSess, (orcaSessionPaneCounts.get(bareSess) || 0) + 1);
    }
    const paneKey = deriveCanonicalPaneKey(t) || deriveCanonicalPaneKey(corr) || null;
    liveEntries.push({
      term: t,
      agentRow: corr,
      endpoint: {
        surface: "terminal",
        deliverable: t.handle,
        terminalHandle: t.handle,
        mailSender: bareSess ? `orca_session_id:${bareSess}` : t.handle,
        orcaSessionId: bareSess,
        ptyId: t.ptyId || null,
        incarnationId: t.incarnationId || null,
        paneKey,
        tabId: t.tabId || corr?.tabId || null,
        leafId: t.leafId || corr?.leafId || null,
        hostId: t.executionHostId || t.hostId || null,
        worktreeId: t.worktreeId || t.worktree || null,
        worktreePath: t.worktreePath || t.path || null,
        agent: normalizeAgentId(t.agentIdentity || corr?.agent) || null,
        model: corr?.model || null,
        effort: corr?.effort || null,
        sessionRef: computeSessionRef({
          surface: "terminal",
          handle: t.handle,
          ptyId: t.ptyId || null,
          incarnationId: t.incarnationId || null,
          paneKey,
          tabId: t.tabId || corr?.tabId || null,
          leafId: t.leafId || corr?.leafId || null,
          orcaSessionId: bareSess
        })
      }
    });
  }

  const liveByHandle = new Map(liveEntries.map((e) => [e.term.handle, e]));
  const liveByOrcaSess = indexRows(liveEntries.filter((e) => e.endpoint.orcaSessionId), (e) => e.endpoint.orcaSessionId);

  // Quick check before taking lock: is there anything to pin or rebind?
  const bindable = getBindableMemberEntries(preRoster);
  const preFingerprints = expectedFingerprints instanceof Map
    ? expectedFingerprints
    : captureRosterFingerprints(preRoster);
  let hasWork = false;
  for (const entry of bindable) {
    const m = entry.member;
    if ((m.surface || "terminal") !== "terminal") continue;
    const curLive = liveByHandle.get(m.address);
    const curOrca = normalizeBareSessionId(m.orca_session_id);
    if (curLive && !curOrca && curLive.endpoint.orcaSessionId) {
      hasWork = true;
      break;
    }
    if (curLive && !normalizeProviderSessionId(m.provider_session_id)) {
      const earlyObs = lookupEarlySessionObservation({
        homeDir: effHomeDir,
        terminalHandle: m.address,
        paneKey: curLive.endpoint.paneKey || m.pane_key || null,
        agent: curLive.endpoint.agent || m.agent || null,
        worktreeId: curLive.endpoint.worktreeId || m.worktree_id || workspace?.worktreeId || null,
        workspaceRoot: curLive.endpoint.worktreePath || workspace?.workspaceRoot || null,
        orcaSessionId: curLive.endpoint.orcaSessionId || curOrca || null
      });
      if (earlyObs) {
        hasWork = true;
        break;
      }
    }
    if (curLive && curOrca && (!m.session_ref || !m.session_ref.includes(`|sess:${curOrca}`))) {
      hasWork = true;
      break;
    }
    if (effectiveAllowRebind && curOrca && (orcaSessionPaneCounts.get(curOrca) || 0) === 1) {
      const candidates = liveByOrcaSess(curOrca);
      if (candidates.length === 1 && candidates[0].term.handle !== m.address) {
        hasWork = true;
        break;
      }
    }
  }
  if (!hasWork) return { pinned: [], rebound: [] };

  const pinned = [];
  const rebound = [];
  const dirtyRounds = new Set();

  let lock;
  try {
    lock = acquireWorkspaceLock(runtimeDir, { opId: "auto_sync_host", timeoutMs: 2000, ...lockOptions });
  } catch (err) {
    if (err.code === "ERR_LOCK_HELD" || err.code === "ERR_LOCK_TIMEOUT") {
      return { pinned: [], rebound: [], skipped_lock_busy: true };
    }
    throw err;
  }

  try {
    try {
      assertRuntimeConsistent(runtimeDir);
    } catch {
      return { pinned: [], rebound: [], skipped_inconsistent: true };
    }
    const roster = readRoster(runtimeDir);
    if (!roster) return { pinned: [], rebound: [] };

    const effectiveWs = workspace || {
      key: roster.workspace_key,
      worktreeId: roster.worktree_id || null,
      workspaceRoot: roster.workspace_root || null,
      hostId: null,
      address: roster.orca_address || {}
    };

    const now = new Date().toISOString();
    let rosterDirtyFromPins = false;
    const pinnedMemberIds = new Set();

    // Pass 1: Auto-pin newly observed `orca_session_id` / early hook provider_session_id for live exact-handle members & router.
    for (const entry of getBindableMemberEntries(roster)) {
      const m = entry.member;
      if ((m.surface || "terminal") !== "terminal") continue;
      // Never mutate a member while a resume/close/handoff lifecycle reservation is active!
      if (hasPendingLifecycleOpForMember(runtimeDir, m)) continue;
      const curLive = liveByHandle.get(m.address);
      if (!curLive) continue;
      if (m.pty_id && curLive.term.ptyId && m.pty_id !== curLive.term.ptyId) continue;
      if (m.incarnation_id && curLive.term.incarnationId && m.incarnation_id !== curLive.term.incarnationId) continue;

      let pinOrca = null;
      if (!normalizeBareSessionId(m.orca_session_id) && curLive.endpoint.orcaSessionId) {
        if ((orcaSessionPaneCounts.get(curLive.endpoint.orcaSessionId) || 0) === 1) {
          const conflict = findBindableMemberBySession(roster, {
            orcaSessionId: curLive.endpoint.orcaSessionId,
            excludeMemberId: m.member_id
          });
          if (conflict.status === "none") {
            pinOrca = curLive.endpoint.orcaSessionId;
          }
        }
      }

      let pinProv = null;
      let pinProvPath = null;
      let pinProvAgent = curLive.endpoint.agent;
      if (!normalizeProviderSessionId(m.provider_session_id)) {
        const earlyObs = lookupEarlySessionObservation({
          homeDir: effHomeDir,
          terminalHandle: m.address,
          paneKey: curLive.endpoint.paneKey || m.pane_key || null,
          agent: curLive.endpoint.agent || m.agent || null,
          worktreeId: curLive.endpoint.worktreeId || m.worktree_id || effectiveWs.worktreeId || null,
          workspaceRoot: curLive.endpoint.worktreePath || effectiveWs.workspaceRoot || null,
          orcaSessionId: pinOrca || curLive.endpoint.orcaSessionId || m.orca_session_id || null
        });
        if (earlyObs?.providerSessionId) {
          const dupProv = findBindableMemberBySession(roster, {
            agent: earlyObs.agent || curLive.endpoint.agent || m.agent,
            providerSessionId: earlyObs.providerSessionId,
            excludeMemberId: m.member_id
          });
          if (dupProv.status === "none") {
            pinProv = earlyObs.providerSessionId;
            pinProvPath = earlyObs.providerSessionPath || null;
            pinProvAgent = earlyObs.agent || pinProvAgent;
          }
        }
      }

      const curOrca = normalizeBareSessionId(m.orca_session_id);
      const needsRefRepair = Boolean(curOrca && (!m.session_ref || !m.session_ref.includes(`|sess:${curOrca}`)));
      if (!pinOrca && !pinProv && !needsRefRepair) continue;

      const targetRef = entry.routerOnly ? roster.router : m;
      const pinRes = pinMemberSessionInMemory({
        roster,
        member: targetRef,
        isRouter: entry.isRouter,
        orcaSessionId: pinOrca,
        agent: pinProvAgent,
        providerSessionId: pinProv,
        providerSessionPath: pinProvPath,
        ptyId: curLive.endpoint.ptyId,
        incarnationId: curLive.endpoint.incarnationId,
        paneKey: curLive.endpoint.paneKey,
        tabId: curLive.endpoint.tabId,
        leafId: curLive.endpoint.leafId,
        now
      });
      if (pinRes.changed) {
        rosterDirtyFromPins = true;
        pinnedMemberIds.add(m.member_id);
        for (const rid of memberRoundIds(roster, targetRef)) dirtyRounds.add(rid);
        if (pinProv) {
          consumeEarlySessionObservation({ homeDir: effHomeDir, terminalHandle: m.address });
        }
        pinned.push({
          member_id: m.member_id,
          role: m.role,
          address: m.address,
          orca_session_id: targetRef.orca_session_id || null,
          provider_session_id: targetRef.provider_session_id || null
        });
        log?.(`auto-pinned session for ${m.role}(${m.member_id}) on ${m.address}`);
      }
    }

    if (rosterDirtyFromPins) {
      saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [...dirtyRounds] });
      endReadPhase();
    }

    // Pass 2: Auto-rebind members & router whose pinned `orca_session_id` uniquely moved to a new live terminal.
    if (effectiveAllowRebind) {
      for (const entry of getBindableMemberEntries(roster)) {
        const m = entry.member;
        if ((m.surface || "terminal") !== "terminal") continue;
        // Guard against stale host snapshots overwriting a concurrent rebind that occurred after the snapshot was fetched.
        if (
          !pinnedMemberIds.has(m.member_id) &&
          preFingerprints.has(m.member_id) &&
          preFingerprints.get(m.member_id) !== endpointFingerprint(m)
        ) {
          continue;
        }
        const pinnedOrca = normalizeBareSessionId(m.orca_session_id);
        if (!pinnedOrca) continue;
        if ((orcaSessionPaneCounts.get(pinnedOrca) || 0) !== 1) continue;

        const candidates = liveByOrcaSess(pinnedOrca);
        if (candidates.length !== 1) continue;
        const target = candidates[0];
        if (target.term.handle === m.address) continue;
        if (hasPendingMailForMember(runtimeDir, m) || hasPendingLifecycleOpForMember(runtimeDir, m)) continue;

        const memberWs = entry.isRouter ? effectiveWs : resolveMemberWorkspace(roster, m, effectiveWs);
        const guard = canAutoRebindFromLiveHost({
          roster,
          member: m,
          isRouter: entry.isRouter,
          memberWorkspace: memberWs,
          targetEndpoint: target.endpoint,
          terminals: liveTerms,
          agents: nonChatAgents
        });
        if (!guard.allowed) continue;

        const res = applySameSessionRebindInLock({
          runtimeDir,
          roster,
          member: m,
          isRouter: entry.isRouter,
          targetEndpoint: target.endpoint,
          expectedEndpointFingerprint: endpointFingerprint(m),
          reason: "auto_rebind_host_sync",
          actor: { address: "system:host-sync", role: "system" },
          now,
          homeDir,
          sessionDir
        });
        endReadPhase();
        rebound.push(res);
        log?.(
          `auto-rebound ${res.role}(${res.member_id}) ${res.old_address} -> ${res.new_address} ` +
          `via orca_session_id=${pinnedOrca}`
        );
      }
    }
  } finally {
    lock.release();
  }

  if (allowRename && orcaClient && rebound.length > 0) {
    for (const r of rebound) {
      r.display_synced = await bestEffortSyncTabTitle(orcaClient, r);
    }
  }

  return { pinned, rebound };
}

function resolveTeamsForHookReport({ homeDir, worktreeId = null, cwd = null }) {
  const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
  const matches = [];
  const seenKeys = new Set();

  const tryAddTeam = (wsKey, matchKind) => {
    if (!wsKey || seenKeys.has(wsKey) || !/^ws_[a-f0-9]{16,64}$/.test(wsKey)) return;
    const teamDir = path.join(runtimeRoot, wsKey);
    const roster = readRoster(teamDir);
    if (!roster || typeof roster !== "object") return;
    seenKeys.add(wsKey);
    matches.push({ workspaceKey: wsKey, runtimeDir: teamDir, roster, matchKind });
  };

  // 1. Check federated child worktree link first (fast O(1) lookup).
  const normCwd = cwd ? safeRealpath(cwd) : null;
  const link = lookupHomeForWorktree(homeDir, {
    worktreeId: worktreeId || null,
    workspacePath: normCwd
  });
  if (link?.home_workspace_key) {
    tryAddTeam(link.home_workspace_key, "worktree_link");
  }

  // 2. Scan local runtime/ws_* rosters by exact worktree_id, managed_worktrees, or workspace_root.
  let entries = [];
  try {
    entries = fs.readdirSync(runtimeRoot, { withFileTypes: true });
  } catch {
    return matches;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^ws_[a-f0-9]{16,64}$/.test(entry.name) || seenKeys.has(entry.name)) continue;
    const teamDir = path.join(runtimeRoot, entry.name);
    let roster;
    try {
      roster = readRoster(teamDir);
    } catch {
      continue;
    }
    if (!roster || typeof roster !== "object") continue;

    if (worktreeId && roster.worktree_id === worktreeId) {
      seenKeys.add(entry.name);
      matches.push({ workspaceKey: entry.name, runtimeDir: teamDir, roster, matchKind: "home_worktree_id" });
      continue;
    }
    if (worktreeId && roster.managed_worktrees?.[worktreeId]?.status === "active") {
      seenKeys.add(entry.name);
      matches.push({ workspaceKey: entry.name, runtimeDir: teamDir, roster, matchKind: "managed_worktree_id" });
      continue;
    }
    if (normCwd && roster.workspace_root && safeRealpath(roster.workspace_root) === normCwd) {
      seenKeys.add(entry.name);
      matches.push({ workspaceKey: entry.name, runtimeDir: teamDir, roster, matchKind: "home_workspace_root" });
      continue;
    }
    if (normCwd) {
      const hitChild = Object.values(roster.managed_worktrees || {}).some(
        (mw) => mw && mw.status === "active" && mw.path && safeRealpath(mw.path) === normCwd
      );
      if (hitChild) {
        seenKeys.add(entry.name);
        matches.push({ workspaceKey: entry.name, runtimeDir: teamDir, roster, matchKind: "managed_worktree_path" });
      }
    }
  }

  return matches;
}

function buildWorkspaceFromRoster(roster) {
  return {
    key: roster.workspace_key || null,
    worktreeId: roster.worktree_id || null,
    workspaceRoot: roster.workspace_root || null,
    hostId: null,
    address: roster.orca_address || {}
  };
}

function createOptionalHookOrcaClient({ homeDir, env = process.env }) {
  try {
    const hostConfig = loadHostConfig({ homeDir });
    const resolved = resolveOrcaCli({ env, hostConfig });
    return createOrcaClient({ command: resolved.command, source: resolved.source, env });
  } catch {
    return null;
  }
}

/**
 * Fast hook ingestion entrypoint (`orca-team session report`):
 * - Runs in ~10-20ms with ZERO Orca CLI calls when pinning or confirming an already-bound terminal!
 * - When a resumed native session `(agent, providerSessionId)` appears in a NEW Orca terminal handle,
 *   corroborates against Orca host (when available), enforces split-brain/worktree safety guards,
 *   atomically rebinds the member or router to the new terminal handle, and restores tab title!
 */
export async function reportAgentSession({
  homeDir = os.homedir(),
  agent,
  providerSessionId,
  providerSessionPath = null,
  orcaSessionId = null,
  terminalHandle = null,
  paneKey = null,
  tabId = null,
  worktreeId = null,
  cwd = null,
  source = null,
  orcaClient = null,
  allowHostLookup = true,
  env = process.env,
  lockOptions = {}
} = {}) {
  const normAgent = normalizeAgentId(agent);
  const normProv = normalizeProviderSessionId(providerSessionId);
  const normPath = normalizeProviderSessionPath(providerSessionPath);
  const normOrca = normalizeBareSessionId(orcaSessionId);
  const cleanHandle = typeof terminalHandle === "string" && terminalHandle.trim() ? terminalHandle.trim() : null;
  const cleanPane = typeof paneKey === "string" && paneKey.trim() ? paneKey.trim() : null;
  const cleanTab = typeof tabId === "string" && tabId.trim() ? tabId.trim() : null;
  const cleanWt = typeof worktreeId === "string" && worktreeId.trim() ? worktreeId.trim() : null;
  const cleanCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;

  if (!normAgent || (!normProv && !normOrca)) {
    return { action: "ignored", reason: "missing_session_identity" };
  }
  if (!cleanHandle && !cleanPane) {
    return { action: "ignored", reason: "outside_orca_terminal" };
  }

  const teams = resolveTeamsForHookReport({ homeDir, worktreeId: cleanWt, cwd: cleanCwd });
  if (teams.length === 0) {
    const cached = recordEarlySessionObservation({
      homeDir,
      terminalHandle: cleanHandle,
      paneKey: cleanPane,
      tabId: cleanTab,
      worktreeId: cleanWt,
      cwd: cleanCwd,
      agent: normAgent,
      providerSessionId: normProv,
      providerSessionPath: normPath,
      orcaSessionId: normOrca,
      source
    });
    return { action: "no_team", cached, agent: normAgent, provider_session_id: normProv };
  }

  const results = [];
  for (const team of teams) {
    const { runtimeDir, workspaceKey, roster: preRoster } = team;

    // 1. Check if this terminalHandle / paneKey already matches an active member or router -> FAST PATH (no Orca CLI!)
    const preEntries = getBindableMemberEntries(preRoster);
    const handleMatch = preEntries.find((e) => {
      if (cleanHandle && (e.member.address === cleanHandle || e.member.terminal_handle === cleanHandle)) return true;
      if (!cleanHandle && cleanPane && e.member.pane_key === cleanPane) return true;
      return false;
    }) || null;

    if (handleMatch) {
      const m = handleMatch.member;
      const curProv = normalizeProviderSessionId(m.provider_session_id);
      const curOrca = normalizeBareSessionId(m.orca_session_id);
      const needsProv = Boolean(normProv && !curProv);
      const needsPath = Boolean(normPath && m.provider_session_path !== normPath && (!curProv || curProv === normProv));
      const needsOrca = Boolean(normOrca && !curOrca);

      // Detect same-terminal `/clear` or swapped native session -> never overwrite existing pin!
      if ((normProv && curProv && normProv !== curProv) || (normOrca && curOrca && normOrca !== curOrca)) {
        results.push({
          workspace_key: workspaceKey,
          action: "drift_detected",
          member_id: m.member_id,
          role: m.role,
          existing_provider_session_id: curProv,
          incoming_provider_session_id: normProv,
          source
        });
        continue;
      }

      if (!needsProv && !needsPath && !needsOrca) {
        results.push({
          workspace_key: workspaceKey,
          action: "already_bound",
          member_id: m.member_id,
          role: m.role,
          provider_session_id: curProv || normProv,
          orca_session_id: curOrca || normOrca
        });
        continue;
      }

      const lock = acquireWorkspaceLock(runtimeDir, { opId: "hook_pin_session", timeoutMs: 2500, ...lockOptions });
      try {
        const roster = readRoster(runtimeDir);
        const liveEntry = getBindableMemberEntries(roster).find((e) => e.member.member_id === m.member_id);
        if (!liveEntry) continue;
        if (hasPendingLifecycleOpForMember(runtimeDir, liveEntry.member)) {
          results.push({
            workspace_key: workspaceKey,
            action: "deferred_lifecycle_op",
            member_id: liveEntry.member.member_id
          });
          continue;
        }
        // Refuse pinning a session ID already held by another active or retired member.
        const dup = findBindableMemberBySession(roster, {
          orcaSessionId: normOrca,
          agent: normAgent,
          providerSessionId: normProv,
          excludeMemberId: liveEntry.member.member_id
        });
        if (dup.status !== "none") {
          results.push({
            workspace_key: workspaceKey,
            action: "conflict_already_claimed",
            member_id: liveEntry.member.member_id
          });
          continue;
        }
        const targetRef = liveEntry.routerOnly ? roster.router : liveEntry.member;
        const pin = pinMemberSessionInMemory({
          roster,
          member: targetRef,
          isRouter: liveEntry.isRouter,
          orcaSessionId: normOrca,
          agent: normAgent,
          providerSessionId: normProv,
          providerSessionPath: normPath
        });
        if (pin.changed) {
          saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: memberRoundIds(roster, targetRef) });
          results.push({
            workspace_key: workspaceKey,
            action: "pinned",
            member_id: targetRef.member_id || liveEntry.member.member_id,
            role: targetRef.role || "router",
            is_router: liveEntry.isRouter,
            provider_session_id: targetRef.provider_session_id || null,
            orca_session_id: targetRef.orca_session_id || null
          });
        } else {
          results.push({
            workspace_key: workspaceKey,
            action: pin.conflict ? "drift_detected" : "already_bound",
            member_id: liveEntry.member.member_id,
            role: liveEntry.member.role
          });
        }
      } finally {
        lock.release();
      }
      continue;
    }

    // 2. NEW terminal handle (e.g., user manually ran `agy --resume` / `codex resume` / `claude --resume` / `pi --session`)!
    if (!cleanHandle || !cleanHandle.startsWith("term_")) continue;
    const matched = findBindableMemberBySession(preRoster, {
      orcaSessionId: normOrca,
      agent: normAgent,
      providerSessionId: normProv
    });
    if (matched.status !== "unique") {
      if (matched.status === "retired" || matched.status === "ambiguous" || matched.status === "conflict") {
        results.push({ workspace_key: workspaceKey, action: matched.status, reason: matched.reason || null, agent: normAgent, provider_session_id: normProv });
      }
      continue;
    }

    const expectedFp = endpointFingerprint(matched.member);
    const baseWs = buildWorkspaceFromRoster(preRoster);
    const memberWs = matched.isRouter ? baseWs : resolveMemberWorkspace(preRoster, matched.member, baseWs);

    // Derive leafId from paneKey (`<tabId>:<leafId>`) if available.
    let parsedTabId = cleanTab;
    let parsedLeafId = null;
    if (cleanPane && cleanPane.includes(":")) {
      const idx = cleanPane.indexOf(":");
      parsedTabId = parsedTabId || cleanPane.slice(0, idx);
      parsedLeafId = cleanPane.slice(idx + 1) || null;
    }

    let targetEndpoint = {
      surface: "terminal",
      deliverable: cleanHandle,
      terminalHandle: cleanHandle,
      mailSender: normOrca ? `orca_session_id:${normOrca}` : cleanHandle,
      orcaSessionId: normOrca,
      providerSessionId: normProv,
      providerSessionPath: normPath,
      ptyId: null,
      incarnationId: null,
      paneKey: cleanPane,
      tabId: parsedTabId,
      leafId: parsedLeafId,
      hostId: memberWs?.hostId || null,
      worktreeId: cleanWt,
      worktreePath: cleanCwd,
      agent: normAgent,
      model: null,
      effort: null,
      sessionRef: null
    };

    // FAIL CLOSED: never commit a cross-terminal rebind without verified complete host listings
    // and live verification of the target terminal! Persist observation so native-only CLIs (Claude/Pi)
    // can retry once host verification recovers.
    const cacheDeferredObservation = () =>
      recordEarlySessionObservation({
        homeDir,
        terminalHandle: cleanHandle,
        paneKey: cleanPane,
        tabId: cleanTab,
        worktreeId: cleanWt,
        cwd: cleanCwd,
        agent: normAgent,
        providerSessionId: normProv,
        providerSessionPath: normPath,
        orcaSessionId: normOrca,
        source
      });
    const client = orcaClient ?? (allowHostLookup ? createOptionalHookOrcaClient({ homeDir, env }) : null);
    if (!client) {
      const cached = cacheDeferredObservation();
      results.push({
        workspace_key: workspaceKey,
        action: "rebind_deferred",
        reason: "host_verification_unavailable",
        cached,
        member_id: matched.member.member_id
      });
      continue;
    }

    try {
      const teamWorkspaces = uniqueWorkspaces([
        baseWs,
        ...getActiveManagedWorktrees(preRoster).map((wt) => managedWorktreeToWorkspaceObject(wt, baseWs))
      ]);
      const [{ terminals, agents }, inst] = await Promise.all([
        fetchHostLists({ orcaClient: client, workspaces: teamWorkspaces, fresh: true }),
        inspectTerminalInstance(client, cleanHandle, memberWs)
      ]);
      if (!inst || !isTerminalLive(inst)) {
        const cached = cacheDeferredObservation();
        results.push({
          workspace_key: workspaceKey,
          action: "rebind_deferred",
          reason: "target_terminal_not_live",
          cached,
          member_id: matched.member.member_id
        });
        continue;
      }
      const effOrca = normalizeBareSessionId(inst.orcaSessionId) || normOrca;
      targetEndpoint = {
        ...targetEndpoint,
        orcaSessionId: effOrca,
        mailSender: effOrca ? `orca_session_id:${effOrca}` : cleanHandle,
        ptyId: inst.ptyId || null,
        incarnationId: inst.incarnationId || null,
        paneKey: inst.paneKey || cleanPane,
        tabId: inst.tabId || parsedTabId,
        leafId: inst.leafId || parsedLeafId,
        hostId: inst.hostId || targetEndpoint.hostId,
        worktreeId: inst.worktreeId || cleanWt,
        worktreePath: inst.worktreePath || cleanCwd,
        agent: normalizeAgentId(inst.agentIdentity) || normAgent,
        model: inst.model || null,
        effort: inst.effort || null,
        sessionRef: inst.sessionRef || null
      };
      const guard = canAutoRebindFromLiveHost({
        roster: preRoster,
        member: matched.member,
        isRouter: matched.isRouter,
        memberWorkspace: memberWs,
        targetEndpoint,
        terminals,
        agents
      });
      if (!guard.allowed) {
        results.push({
          workspace_key: workspaceKey,
          action: "rebind_blocked",
          reason: guard.reason,
          member_id: matched.member.member_id
        });
        continue;
      }
    } catch (err) {
      const cached = cacheDeferredObservation();
      results.push({
        workspace_key: workspaceKey,
        action: "rebind_deferred",
        reason: "host_verification_failed",
        detail: err?.message || String(err),
        cached,
        member_id: matched.member.member_id
      });
      continue;
    }

    let rebindResult = null;
    const lock = acquireWorkspaceLock(runtimeDir, { opId: "hook_rebind_session", timeoutMs: 2500, ...lockOptions });
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      const recheck = findBindableMemberBySession(roster, {
        orcaSessionId: targetEndpoint.orcaSessionId,
        agent: normAgent,
        providerSessionId: normProv
      });
      if (recheck.status !== "unique" || recheck.member.member_id !== matched.member.member_id) {
        results.push({ workspace_key: workspaceKey, action: "changed_concurrently", member_id: matched.member.member_id });
        continue;
      }
      if (recheck.member.address === cleanHandle) {
        results.push({ workspace_key: workspaceKey, action: "already_bound", member_id: recheck.member.member_id, role: recheck.member.role });
        continue;
      }
      if (endpointFingerprint(recheck.member) !== expectedFp) {
        results.push({ workspace_key: workspaceKey, action: "changed_concurrently", member_id: recheck.member.member_id });
        continue;
      }
      if (hasPendingMailForMember(runtimeDir, recheck.member)) {
        results.push({ workspace_key: workspaceKey, action: "rebind_blocked", reason: "mail_in_flight", member_id: recheck.member.member_id });
        continue;
      }
      if (hasPendingLifecycleOpForMember(runtimeDir, recheck.member)) {
        results.push({ workspace_key: workspaceKey, action: "rebind_blocked", reason: "lifecycle_op_in_flight", member_id: recheck.member.member_id });
        continue;
      }
      rebindResult = applySameSessionRebindInLock({
        runtimeDir,
        roster,
        member: recheck.member,
        isRouter: recheck.isRouter,
        targetEndpoint,
        expectedEndpointFingerprint: expectedFp,
        reason: source ? `hook_${source}_auto_rebind` : "hook_auto_rebind",
        actor: { address: cleanHandle, role: recheck.member.role, source: source || "session_hook" },
        homeDir
      });
      consumeEarlySessionObservation({ homeDir, terminalHandle: cleanHandle });
    } finally {
      lock.release();
    }

    if (rebindResult) {
      if (client) {
        rebindResult.display_synced = await bestEffortSyncTabTitle(client, rebindResult);
      }
      results.push({
        workspace_key: workspaceKey,
        action: "rebound",
        member_id: rebindResult.member_id,
        seat_id: rebindResult.seat_id,
        role: rebindResult.role,
        is_router: rebindResult.is_router,
        old_address: rebindResult.old_address,
        new_address: rebindResult.new_address,
        provider_session_id: rebindResult.provider_session_id,
        orca_session_id: rebindResult.orca_session_id,
        display_synced: Boolean(rebindResult.display_synced)
      });
    }
  }

  if (results.length === 0) {
    const cached = recordEarlySessionObservation({
      homeDir,
      terminalHandle: cleanHandle,
      paneKey: cleanPane,
      tabId: cleanTab,
      worktreeId: cleanWt,
      cwd: cleanCwd,
      agent: normAgent,
      providerSessionId: normProv,
      providerSessionPath: normPath,
      orcaSessionId: normOrca,
      source
    });
    return { action: "unmatched", cached, agent: normAgent, provider_session_id: normProv, terminal_handle: cleanHandle };
  }
  return results.length === 1 ? results[0] : { action: "multi", results };
}

/**
 * Lists all active/unverified members & on-duty router with their bound Orca + native CLI
 * session IDs and ready-to-run resume commands (`orca-team session list`).
 */
export function listSessionBindings({ runtimeDir } = {}) {
  const roster = readRoster(runtimeDir);
  if (!roster) {
    return { workspace_key: null, bindings: [] };
  }
  const entries = getBindableMemberEntries(roster).map((e) => {
    const m = e.member;
    const seat = e.seat;
    const agent = normalizeAgentId(m.provider_session_agent || m.agent);
    const providerSessionId = normalizeProviderSessionId(m.provider_session_id);
    const providerSessionPath = normalizeProviderSessionPath(m.provider_session_path);
    const resume = buildResumeCommand({
      agent,
      providerSessionId,
      providerSessionPath,
      forOrcaTerminal: false
    });
    return {
      member_id: m.member_id,
      seat_id: seat?.seat_id || null,
      role: seat?.role || m.role,
      display_name: seat?.display_name || m.display_name || (e.isRouter ? "router" : m.role),
      is_router: e.isRouter,
      status: m.status || "active",
      task_id: seat?.task_id || m.task_id || null,
      agent,
      surface: m.surface || "terminal",
      address: m.address || null,
      worktree_id: m.worktree_id || seat?.worktree_id || roster.worktree_id || null,
      worktree_path: m.worktree_path || seat?.worktree_path || roster.workspace_root || null,
      orca_session_id: normalizeBareSessionId(m.orca_session_id),
      provider_session_id: providerSessionId,
      provider_session_path: providerSessionPath,
      resume_command: resume?.shell_command || null
    };
  });
  return {
    workspace_key: roster.workspace_key || null,
    bindings: entries
  };
}

/**
 * Explicit controller/self command to manually bind or backfill a native CLI session ID
 * onto an existing member or router (`orca-team session bind`).
 */
export function bindMemberSession({
  runtimeDir,
  caller,
  memberId = null,
  seatId = null,
  role = null,
  agent = null,
  providerSessionId = null,
  providerSessionPath = null,
  orcaSessionId = null,
  force = false,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  const normProv = normalizeProviderSessionId(providerSessionId);
  const normPath = normalizeProviderSessionPath(providerSessionPath);
  const normOrca = normalizeBareSessionId(orcaSessionId);
  if (!normProv && !normOrca && !normPath) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "session bind requires --provider-session-id, --provider-session-path, or --orca-session-id.");
  }

  const lock = acquireWorkspaceLock(runtimeDir, { opId: "session_bind", ...lockOptions });
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    if (!roster) throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");

    const entries = getBindableMemberEntries(roster);
    let picked = null;
    if (memberId) {
      picked = entries.find((e) => e.member.member_id === memberId) || null;
    } else if (seatId) {
      picked = entries.find((e) => e.seat?.seat_id === seatId) || null;
    } else if (role) {
      const cleanRole = String(role).trim().toLowerCase() === "secretary" ? "router" : String(role).trim().toLowerCase();
      const matches = entries.filter((e) => String(e.seat?.role || e.member.role || "").toLowerCase() === cleanRole);
      if (matches.length > 1) {
        throw new OrcaTeamError("ERR_MEMBER_AMBIGUOUS", `Multiple active "${cleanRole}" members found; specify --member or --seat.`);
      }
      picked = matches[0] || null;
    } else if (caller) {
      picked = entries.find((e) => callerMatchesRecord(caller, e.member, { allowUnpinnedSession: true })) || null;
    }

    if (!picked) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", "No matching active member or router found to bind session.");
    }

    // Authorization: self-bind is allowed; binding another member requires control authority.
    const isSelf = Boolean(caller && callerMatchesRecord(caller, picked.member, { allowUnpinnedSession: true }));
    if (!isSelf) {
      assertControlCaller(roster, caller, { targetSeat: picked.seat, targetMember: picked.member, action: "roster_manage" });
    }

    const normAgent = normalizeAgentId(agent || picked.member.provider_session_agent || picked.member.agent);
    const dup = findBindableMemberBySession(roster, {
      orcaSessionId: normOrca,
      agent: normAgent,
      providerSessionId: normProv,
      excludeMemberId: picked.member.member_id
    });
    if (dup.status !== "none") {
      throw new OrcaTeamError(
        "ERR_SESSION_ALREADY_BOUND",
        `This session ID is already claimed or conflicts with another member in the roster (${dup.status}).`,
        { status: dup.status, reason: dup.reason || null }
      );
    }

    const targetRef = picked.routerOnly ? roster.router : picked.member;
    if (force) {
      if (normProv) {
        targetRef.provider_session_id = normProv;
        if (normAgent) targetRef.provider_session_agent = normAgent;
      }
      if (normPath) targetRef.provider_session_path = normPath;
      if (normOrca) {
        targetRef.orca_session_id = normOrca;
        if (targetRef.surface !== "chat") {
          targetRef.mail_sender_address = `orca_session_id:${normOrca}`;
          targetRef.session_ref = computeSessionRef({
            surface: targetRef.surface || "terminal",
            handle: targetRef.terminal_handle || targetRef.address,
            ptyId: targetRef.pty_id || null,
            incarnationId: targetRef.incarnation_id || null,
            paneKey: targetRef.pane_key || null,
            tabId: targetRef.tab_id || null,
            leafId: targetRef.leaf_id || null,
            orcaSessionId: normOrca
          });
        }
      }
      if (picked.isRouter) mirrorRouterFields(roster, targetRef, new Date().toISOString());
    } else {
      const pin = pinMemberSessionInMemory({
        roster,
        member: targetRef,
        isRouter: picked.isRouter,
        orcaSessionId: normOrca,
        agent: normAgent,
        providerSessionId: normProv,
        providerSessionPath: normPath
      });
      if (pin.conflict) {
        throw new OrcaTeamError(
          "ERR_SESSION_IDENTITY_DRIFT",
          `Member "${targetRef.member_id}" is already bound to a different session (${pin.existing} != ${pin.incoming}); pass --force to override.`,
          pin
        );
      }
    }

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, targetRef) });
    const resume = buildResumeCommand({
      agent: targetRef.provider_session_agent || targetRef.agent,
      providerSessionId: targetRef.provider_session_id,
      providerSessionPath: targetRef.provider_session_path
    });
    return withSessionLogWarning(
      {
        bound: true,
        member_id: targetRef.member_id || picked.member.member_id,
        seat_id: picked.seat?.seat_id || null,
        role: picked.seat?.role || targetRef.role || "router",
        orca_session_id: normalizeBareSessionId(targetRef.orca_session_id),
        provider_session_id: normalizeProviderSessionId(targetRef.provider_session_id),
        provider_session_path: normalizeProviderSessionPath(targetRef.provider_session_path),
        resume_command: resume?.shell_command || null
      },
      logRes
    );
  } finally {
    lock.release();
  }
}

function hasPendingLifecycleOpForMember(runtimeDir, member) {
  const pending = readPendingOps(runtimeDir);
  return Object.values(pending.ops || {}).some((op) => {
    if (!op) return false;
    if (!["member_resume", "member_close", "member_handoff", "member_reclaim"].includes(op.kind)) return false;
    if (member.member_id && op.member_id === member.member_id) return true;
    if (member.seat_id && op.seat_id && op.seat_id === member.seat_id) return true;
    if (member.address && op.address && op.address === member.address) return true;
    return false;
  });
}

async function strictInspectOldTerminalForResume(orcaClient, handle, targetWs) {
  let showRes;
  try {
    showRes = await orcaClient.terminalShow(handle, { allowErrorEnvelope: true });
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Failed to inspect old terminal "${handle}" before resuming: ${err?.message || String(err)}`,
      { handle }
    );
  }
  if (!showRes || typeof showRes !== "object") {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", `Invalid terminal show response for "${handle}".`, { handle });
  }
  if (showRes.ok === false) {
    const code = String(showRes.error?.code || "").toLowerCase();
    if (code === "terminal_not_found" || code === "not_found") {
      return { present: false, live: false, terminal: null, linkedAgents: [] };
    }
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Cannot verify absence of old terminal "${handle}": ${showRes.error?.message || code || "unknown error"}`,
      { handle, orcaCode: showRes.error?.code || null }
    );
  }
  const term = showRes.result?.terminal || null;
  if (!term) {
    return { present: false, live: false, terminal: null, linkedAgents: [] };
  }
  if (!isTerminalLive(term)) {
    return { present: true, live: false, terminal: term, linkedAgents: [] };
  }

  let agentRes;
  try {
    agentRes = await orcaClient.agentList({
      worktree: targetWs?.address?.worktree,
      environment: targetWs?.address?.environment
    });
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Failed to inspect live agents on old terminal "${handle}" before closing: ${err?.message || String(err)}`,
      { handle }
    );
  }
  if (!isCompleteHostList(agentRes, "agents")) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Incomplete agent listing while verifying old terminal "${handle}" before closing.`,
      { handle }
    );
  }
  const agents = agentRes.result.agents;
  const matcher = indexTerminalAgents(agents, { recorded: true });
  const linkedAgents = matcher(term).filter(
    (a) => a.sleeping !== true && a.connected !== false && !INACTIVE_AGENT_STATES.has(a.state)
  );
  return { present: true, live: true, terminal: term, linkedAgents };
}

function assertOldTerminalIdentityBeforeClose({ member, targetWs, workspace, oldTerm, linkedAgents }) {
  if (targetWs && !rowBelongsToWorkspace(oldTerm, targetWs)) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Old terminal "${member.address}" does not belong to target workspace; refusing to close.`,
      { memberId: member.member_id, handle: member.address }
    );
  }
  const expectedHost = member.host_id || targetWs?.hostId || workspace?.hostId || null;
  const actualHost = oldTerm.executionHostId || oldTerm.hostId || null;
  if (expectedHost && actualHost && expectedHost !== actualHost) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Old terminal "${member.address}" belongs to host "${actualHost}", not "${expectedHost}"; refusing to close.`,
      { memberId: member.member_id, handle: member.address, expectedHost, actualHost }
    );
  }
  if (member.pty_id && oldTerm.ptyId && member.pty_id !== oldTerm.ptyId) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Old terminal "${member.address}" PTY ("${oldTerm.ptyId}") no longer matches member "${member.member_id}" ("${member.pty_id}"); refusing to close.`,
      { memberId: member.member_id, expectedPtyId: member.pty_id, actualPtyId: oldTerm.ptyId }
    );
  }
  if (member.incarnation_id && oldTerm.incarnationId && member.incarnation_id !== oldTerm.incarnationId) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Old terminal "${member.address}" incarnation ("${oldTerm.incarnationId}") no longer matches member "${member.member_id}" ("${member.incarnation_id}"); refusing to close.`,
      { memberId: member.member_id, expectedIncarnationId: member.incarnation_id, actualIncarnationId: oldTerm.incarnationId }
    );
  }
  if (linkedAgents.length > 1) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Old terminal "${member.address}" reports ambiguous live agents (${linkedAgents.length}); refusing to close.`,
      { memberId: member.member_id, handle: member.address }
    );
  }
  const corr = linkedAgents[0] || null;
  const liveOrca = normalizeBareSessionId(corr?.orcaSessionId);
  const pinnedOrca = normalizeBareSessionId(member.orca_session_id);
  if (pinnedOrca && liveOrca && pinnedOrca !== liveOrca) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Old terminal "${member.address}" runs a different Orca session ("${liveOrca}" != "${pinnedOrca}"); refusing to close.`,
      { memberId: member.member_id, expectedOrcaSessionId: pinnedOrca, actualOrcaSessionId: liveOrca }
    );
  }
  const paneKey = deriveCanonicalPaneKey(oldTerm) || deriveCanonicalPaneKey(corr) || null;
  const liveRef = computeSessionRef({
    surface: "terminal",
    handle: oldTerm.handle || member.address,
    ptyId: oldTerm.ptyId || null,
    incarnationId: oldTerm.incarnationId || null,
    paneKey,
    tabId: oldTerm.tabId || corr?.tabId || null,
    leafId: oldTerm.leafId || corr?.leafId || null,
    orcaSessionId: liveOrca
  });
  const sameVerifiedPtyNoConflictingAgent = Boolean(
    linkedAgents.length === 0 &&
    member.pty_id &&
    member.incarnation_id &&
    oldTerm.ptyId === member.pty_id &&
    oldTerm.incarnationId === member.incarnation_id
  );
  if (
    !sameVerifiedPtyNoConflictingAgent &&
    member.session_ref &&
    liveRef &&
    !sessionRefsMatch(member.session_ref, liveRef, { allowUnpinnedSession: !pinnedOrca })
  ) {
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Old terminal "${member.address}" session instance ("${liveRef}") no longer matches member "${member.member_id}" ("${member.session_ref}"); refusing to close.`,
      { memberId: member.member_id, expected: member.session_ref, actual: liveRef }
    );
  }
}

/**
 * Cleanly resumes a team member (or on-duty router) into a fresh Orca terminal with its bound
 * native CLI session ID (e.g. after switching Codex/Antigravity accounts due to quota exhaustion),
 * reserving the member under the workspace lock BEFORE any host side effects, verifying old
 * terminal identity before closing (unless `--keep-old`), and atomically rebinding in place!
 */
export async function resumeMemberSession({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  memberId = null,
  seatId = null,
  role = null,
  providerSessionId = null,
  providerSessionPath = null,
  shell = null,
  platform = process.platform,
  keepOld = false,
  focus = false,
  dryRun = false,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to resume a member.");
  }

  function pickResumeTarget(roster) {
    const entries = getBindableMemberEntries(roster);
    if (memberId) {
      return entries.find((e) => e.member.member_id === memberId) || null;
    }
    if (seatId) {
      return entries.find((e) => e.seat?.seat_id === seatId) || null;
    }
    if (role) {
      const cleanRole = String(role).trim().toLowerCase() === "secretary" ? "router" : String(role).trim().toLowerCase();
      const matches = entries.filter((e) => String(e.seat?.role || e.member.role || "").toLowerCase() === cleanRole);
      if (matches.length > 1) {
        throw new OrcaTeamError("ERR_MEMBER_AMBIGUOUS", `Multiple active "${cleanRole}" members found; specify --member or --seat.`);
      }
      return matches[0] || null;
    }
    throw new OrcaTeamError("ERR_MISSING_ARG", "member resume requires --member <id>, --seat <seat_id>, or --role <role>.");
  }

  function buildResumePlan(roster) {
    const picked = pickResumeTarget(roster);
    if (!picked) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", "No matching active or unverified member found to resume.");
    }
    const member = picked.member;
    const seat = picked.seat;
    if ((member.surface || "terminal") !== "terminal") {
      throw new OrcaTeamError("ERR_UNSUPPORTED_SURFACE", `Member "${member.member_id}" uses surface "${member.surface}"; member resume only applies to terminal sessions.`);
    }
    const normAgent = normalizeAgentId(member.provider_session_agent || member.agent);
    const curProvId = normalizeProviderSessionId(member.provider_session_id);
    const reqProvId = normalizeProviderSessionId(providerSessionId);
    if (curProvId && reqProvId && curProvId !== reqProvId) {
      throw new OrcaTeamError(
        "ERR_SESSION_CONFLICT",
        `Requested --provider-session-id "${reqProvId}" contradicts pinned "${curProvId}" on member "${member.member_id}".`,
        { memberId: member.member_id, existing: curProvId, requested: reqProvId }
      );
    }
    const effProvId = reqProvId || curProvId;
    const effProvPath = normalizeProviderSessionPath(providerSessionPath) || normalizeProviderSessionPath(member.provider_session_path);
    const resumeCmd = buildResumeCommand({
      agent: normAgent,
      providerSessionId: effProvId,
      providerSessionPath: effProvPath,
      forOrcaTerminal: true,
      shell,
      platform
    });
    if (!resumeCmd) {
      throw new OrcaTeamError(
        "ERR_MISSING_PROVIDER_SESSION",
        `Member "${member.member_id}" (${normAgent || "unknown"}) has no recorded native session ID yet. ` +
        `Install hooks via "setup hooks --apply" or pass --provider-session-id <id>.`,
        { member_id: member.member_id, agent: normAgent }
      );
    }
    const targetWs = picked.isRouter ? workspace : resolveMemberWorkspace(roster, member, workspace);
    const displayName = seat?.display_name || member.display_name || (picked.isRouter ? "router" : member.role);
    return { picked, member, seat, normAgent, effProvId, effProvPath, resumeCmd, targetWs, displayName };
  }

  if (dryRun) {
    const preRoster = readRoster(runtimeDir);
    if (!preRoster) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
    }
    const plan = buildResumePlan(preRoster);
    return {
      dry_run: true,
      member_id: plan.member.member_id,
      seat_id: plan.seat?.seat_id || null,
      role: plan.seat?.role || plan.member.role,
      is_router: plan.picked.isRouter,
      agent: plan.normAgent,
      shell: plan.resumeCmd.shell,
      provider_session_id: plan.effProvId,
      provider_session_path: plan.effProvPath,
      worktree: plan.targetWs?.address?.worktree || workspace.address.worktree,
      resume_command: plan.resumeCmd.shell_command
    };
  }

  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to execute member resume.");
  }
  if (!orcaClient || typeof orcaClient.createTerminal !== "function") {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Orca client with terminal create support is required to resume a member.");
  }

  // Phase 1: Acquire workspace lock, authorize as destructive lifecycle action, and reserve the member
  // BEFORE performing any host side effects (prevents concurrent double-resume split-brain!).
  let plan;
  let expectedFp;
  const opId = `op_resume_${crypto.randomUUID()}`;
  {
    const lock = acquireWorkspaceLock(runtimeDir, { opId, ...lockOptions });
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      if (!roster) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster is initialized for this workspace.");
      }
      plan = buildResumePlan(roster);
      const { member, seat } = plan;

      const isSelf = callerMatchesRecord(caller, member, { allowUnpinnedSession: true });
      if (!isSelf) {
        // Destructive lifecycle authorization (matches closeMember; rejects outsiders when no router is bound).
        assertControlCaller(roster, caller, { targetSeat: seat, targetMember: member, action: "member_resume" });
      }
      if (isSelf && !keepOld) {
        throw new OrcaTeamError(
          "ERR_CANNOT_SELF_CLOSE",
          "Cannot close your own live terminal while running member resume inside it; run from router/another terminal, or pass --keep-old."
        );
      }
      if (hasPendingMailForMember(runtimeDir, member)) {
        throw new OrcaTeamError("ERR_MEMBER_MAIL_IN_FLIGHT", `Member "${member.member_id}" has in-flight mail delivery; wait before resuming.`);
      }
      if (hasPendingLifecycleOpForMember(runtimeDir, member)) {
        throw new OrcaTeamError(
          "ERR_RESUME_IN_PROGRESS",
          `Another lifecycle or resume operation is already in progress for member "${member.member_id}".`,
          { memberId: member.member_id }
        );
      }

      expectedFp = endpointFingerprint(member);
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "member_resume",
        member_id: member.member_id,
        seat_id: seat?.seat_id || null,
        address: member.address || null,
        expected_fingerprint: expectedFp
      });
    } finally {
      lock.release();
    }
  }

  const { member, normAgent, effProvId, effProvPath, resumeCmd, targetWs, displayName } = plan;
  let closedOld = false;
  let launchAttempted = false;
  let launchOutcomeUncertain = false;
  let newHandle = null;
  let committed = false;

  try {
    // Phase 2: Strictly verify old terminal absence OR verify identity & confirm close before launching!
    if (!keepOld && member.address?.startsWith("term_")) {
      const inspected = await strictInspectOldTerminalForResume(orcaClient, member.address, targetWs);
      if (inspected.live && inspected.terminal) {
        assertOldTerminalIdentityBeforeClose({
          member,
          targetWs,
          workspace,
          oldTerm: inspected.terminal,
          linkedAgents: inspected.linkedAgents
        });
        const closeReceipt = await orcaClient.closeTerminal(member.address);
        const stopEv = verifyPositiveStopEvidence({
          handle: member.address,
          expectedPtyId: member.pty_id || inspected.terminal.ptyId,
          expectedIncarnationId: member.incarnation_id || inspected.terminal.incarnationId,
          closeReceipt
        });
        if (!stopEv.confirmed) {
          throw new OrcaTeamError(
            "ERR_STOP_UNCONFIRMED",
            `Refusing to start resumed session because closing old terminal "${member.address}" was not confirmed (${stopEv.reason}).`
          );
        }
        closedOld = true;
      }
    }

    // Phase 3: Launch replacement terminal with shell-matched resume command.
    launchAttempted = true;
    let created;
    try {
      created = await orcaClient.createTerminal({
        worktree: targetWs?.address?.worktree || workspace.address.worktree,
        environment: targetWs?.address?.environment || workspace.address.environment || null,
        title: displayName,
        command: resumeCmd.shell_command,
        shell: resumeCmd.create_terminal_shell || null,
        focus: Boolean(focus),
        keepOpen: true
      });
    } catch (createErr) {
      launchOutcomeUncertain = true;
      throw createErr;
    }
    newHandle = created?.result?.terminal?.handle || created?.result?.handle || null;
    if (!newHandle || !newHandle.startsWith("term_")) {
      launchOutcomeUncertain = true;
      throw new OrcaTeamError("ERR_RESUME_LAUNCH_FAILED", "Orca terminal create did not return a valid term_ handle.", { created });
    }

    const newInst = await inspectTerminalInstance(orcaClient, newHandle, targetWs);
    const newTermRow = created?.result?.terminal || {};
    const effOrca = normalizeBareSessionId(newInst?.orcaSessionId) || normalizeBareSessionId(member.orca_session_id) || null;
    const targetEndpoint = {
      surface: "terminal",
      deliverable: newHandle,
      terminalHandle: newHandle,
      mailSender: effOrca ? `orca_session_id:${effOrca}` : newHandle,
      orcaSessionId: effOrca,
      providerSessionId: effProvId,
      providerSessionPath: effProvPath,
      ptyId: newInst?.ptyId || newTermRow.ptyId || null,
      incarnationId: newInst?.incarnationId || newTermRow.incarnationId || null,
      paneKey: newInst?.paneKey || deriveCanonicalPaneKey(newTermRow) || null,
      tabId: newInst?.tabId || newTermRow.tabId || null,
      leafId: newInst?.leafId || newTermRow.leafId || null,
      hostId: newInst?.hostId || newTermRow.executionHostId || targetWs?.hostId || null,
      worktreeId: newInst?.worktreeId || targetWs?.worktreeId || null,
      worktreePath: newInst?.worktreePath || targetWs?.workspaceRoot || null,
      agent: normAgent,
      model: newInst?.model || member.model || null,
      effort: newInst?.effort || member.effort || null,
      sessionRef: newInst?.sessionRef || null
    };

    // Phase 4: Re-acquire lock, revalidate reservation + endpoint fingerprint + no concurrent mail, commit rebind, and release op!
    let rebindResult;
    const lock = acquireWorkspaceLock(runtimeDir, { opId, ...lockOptions });
    try {
      assertRuntimeConsistent(runtimeDir);
      const pending = readPendingOps(runtimeDir);
      if (!pending.ops?.[opId]) {
        throw new OrcaTeamError("ERR_CONCURRENT_REBIND", `Resume reservation "${opId}" was cleared concurrently.`);
      }
      const roster = readRoster(runtimeDir);
      const freshEntry = getBindableMemberEntries(roster).find((e) => e.member.member_id === member.member_id);
      if (!freshEntry) {
        throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${member.member_id}" is no longer bindable after resume launch.`);
      }
      if (hasPendingMailForMember(runtimeDir, freshEntry.member)) {
        throw new OrcaTeamError("ERR_MEMBER_MAIL_IN_FLIGHT", `Member "${member.member_id}" has in-flight mail delivery; cleaning up duplicate launch.`);
      }
      if (endpointFingerprint(freshEntry.member) !== expectedFp) {
        throw new OrcaTeamError(
          "ERR_CONCURRENT_REBIND",
          `Member "${member.member_id}" changed concurrently during resume; cleaning up duplicate launch.`
        );
      }
      rebindResult = applySameSessionRebindInLock({
        runtimeDir,
        roster,
        member: freshEntry.member,
        isRouter: freshEntry.isRouter,
        targetEndpoint,
        expectedEndpointFingerprint: expectedFp,
        reason: "member_resume_command",
        actor: { address: caller.address, role: caller.role || null },
        homeDir,
        sessionDir
      });
      finishPendingOp(runtimeDir, opId);
      committed = true;
      endReadPhase();
    } finally {
      lock.release();
    }

    return withSessionLogWarning(
      {
        resumed: true,
        closed_old_terminal: closedOld,
        member_id: rebindResult.member_id,
        seat_id: rebindResult.seat_id,
        role: rebindResult.role,
        is_router: rebindResult.is_router,
        previous_address: rebindResult.old_address,
        address: rebindResult.new_address,
        agent: normAgent,
        shell: resumeCmd.shell,
        provider_session_id: effProvId,
        provider_session_path: effProvPath,
        orca_session_id: rebindResult.orca_session_id,
        resume_command: resumeCmd.shell_command,
        member: rebindResult.member,
        seat: rebindResult.seat
      },
      rebindResult.logRes
    );
  } catch (err) {
    if (!committed && newHandle) {
      let cleanupConfirmed = false;
      if (typeof orcaClient.closeTerminal === "function") {
        try {
          const cleanupReceipt = await orcaClient.closeTerminal(newHandle);
          const stopCheck = verifyPositiveStopEvidence({ handle: newHandle, closeReceipt: cleanupReceipt });
          cleanupConfirmed = Boolean(stopCheck.confirmed);
        } catch {
          cleanupConfirmed = false;
        }
      }
      if (!cleanupConfirmed) {
        launchOutcomeUncertain = true;
      }
    }
    if (!committed) {
      let releaseLock = null;
      try {
        releaseLock = acquireWorkspaceLock(runtimeDir, { opId: `${opId}_cleanup`, timeoutMs: 2500, ...lockOptions });
        if (launchAttempted && launchOutcomeUncertain) {
          // RETAIN reservation when terminal creation outcome is unknown (lost reply or unconfirmed cleanup)
          // so retries cannot spawn a second concurrent process for the same native session!
          beginPendingOp(runtimeDir, {
            op_id: opId,
            kind: "member_resume",
            member_id: member.member_id,
            seat_id: plan.seat?.seat_id || null,
            address: member.address || null,
            new_handle: newHandle || null,
            expected_fingerprint: expectedFp,
            launch_outcome: "unknown",
            error: err?.message || String(err)
          });
          const roster = readRoster(runtimeDir);
          const targetMem = roster?.members?.[member.member_id] || null;
          if (targetMem && targetMem.status !== "retired") {
            targetMem.status = "unverified";
            targetMem.unverified_reason = "resume_launch_outcome_unknown";
            saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: memberRoundIds(roster, targetMem) });
          }
        } else {
          finishPendingOp(runtimeDir, opId);
        }
      } catch {
        // Preserve original error if cleanup lock cannot be acquired.
      } finally {
        try { releaseLock?.release(); } catch {}
      }
    }
    throw err;
  }
}
