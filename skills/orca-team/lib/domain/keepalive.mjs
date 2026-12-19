import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, defaultIsPidAlive, readJsonIfExists } from "../core/lock-store.mjs";
import { endReadPhase } from "../core/read-phase.mjs";
import {
  DEFAULT_KEEPALIVE_UI_PORT,
  KEEPALIVE_SENDER_HANDLE,
  isKeepaliveActive,
  resolveAgentKeepalivePolicy,
  roleMatchesKeepalive
} from "../config/keepalive.mjs";
import { getGlobalConfigDir, loadHostConfig, resolveKeepaliveConfig } from "../config/routing.mjs";
import { createOrcaClient, parseMailReceipt, resolveOrcaCli } from "../orca/client.mjs";
import { isCompleteHostList } from "../orca/host-lists.mjs";
import { deriveCanonicalPaneKey, indexTerminalAgents, isTerminalLive } from "../orca/identity.mjs";
import { readRoster } from "../runtime/roster-store.mjs";
import { autoSyncAndRebindTeamFromHost, captureRosterFingerprints } from "./session-binding.mjs";
import {
  getKeepaliveOverridesPath,
  overrideKeyForMember,
  readKeepaliveOverrides,
  resolveMemberKeepaliveEffective
} from "./keepalive-overrides.mjs";

const MAX_LOG_BYTES = 512 * 1024;
const KEEP_LOG_TAIL_BYTES = 128 * 1024;
const PONG_GRACE_MS = 180_000;
export const INACTIVE_AGENT_STATES = new Set(["exited", "closed", "offline", "disconnected", "retired"]);
const SESSION_ENV_KEYS_TO_STRIP = [
  "ORCA_AGENT_SESSION_ID",
  "ORCA_TERMINAL_HANDLE",
  "ORCA_PANE_KEY",
  "ORCA_TAB_ID",
  "ORCA_WORKTREE_ID",
  "ORCA_AGENT_PANE",
  "ORCA_WORKSPACE_ID",
  "ORCA_CLI_HANDOFF"
];

export function getKeepaliveDir(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), "runtime", "keepalive");
}

export function getKeepaliveDaemonPath(homeDir = os.homedir()) {
  return path.join(getKeepaliveDir(homeDir), "daemon.json");
}

export function getKeepaliveStatePath(homeDir = os.homedir()) {
  return path.join(getKeepaliveDir(homeDir), "state.json");
}

export function getKeepaliveLogPath(homeDir = os.homedir()) {
  return path.join(getKeepaliveDir(homeDir), "daemon.log");
}

export function stripAgentSessionEnv(env = process.env) {
  const clean = { ...env };
  for (const key of SESSION_ENV_KEYS_TO_STRIP) {
    delete clean[key];
  }
  return clean;
}

export function resolveKeepaliveOrcaClient({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform
} = {}) {
  const cleanEnv = stripAgentSessionEnv(env);
  const hostConfig = loadHostConfig({ homeDir });
  const resolved = resolveOrcaCli({ platform, env: cleanEnv, hostConfig, forMail: true });
  return createOrcaClient({ command: resolved.command, source: resolved.source, env: cleanEnv });
}

export function appendKeepaliveLog(logPath, message) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
    const st = fs.statSync(logPath);
    if (st.size > MAX_LOG_BYTES) {
      const buf = fs.readFileSync(logPath);
      const tail = buf.subarray(Math.max(0, buf.length - KEEP_LOG_TAIL_BYTES));
      const firstNewline = tail.indexOf(0x0a);
      const trimmed = firstNewline >= 0 ? tail.subarray(firstNewline + 1) : tail;
      fs.writeFileSync(logPath, trimmed, { mode: 0o600 });
    }
  } catch {
    // Logging must never crash keepalive monitoring.
  }
}

export function readRecentKeepaliveLogs(homeDir = os.homedir(), limit = 40) {
  const logPath = getKeepaliveLogPath(homeDir);
  try {
    if (!fs.existsSync(logPath)) return [];
    const text = fs.readFileSync(logPath, "utf8");
    const lines = text.split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(200, limit)));
  } catch {
    return [];
  }
}

function bareSessionId(value) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/^orca_session_id:/, "").trim();
  return clean || null;
}

export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 1_000_000_000_000) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed > 1_000_000_000_000) {
      return parsed;
    }
  }
  return null;
}

export function maxTimestamp(...values) {
  let best = null;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      if (best === null || v > best) best = v;
    }
  }
  return best;
}

/**
 * Resolves the authoritative host activity timestamp for a matched live member.
 * Prefers Orca's structured agent lifecycle timestamp (`agentRow.updatedAt`) over raw PTY
 * output (`termRow.lastOutputAt`), because TUI redraws (tab focus, window resize, Claude
 * auto-update checks, status bar ticks) refresh `lastOutputAt` without making any LLM call
 * or refreshing prompt cache. Falls back to `termRow.lastOutputAt` only when no structured
 * agent timestamp is present.
 */
export function resolveHostActivity(match) {
  const agentUpdatedAt = parseTimestampMs(match?.agentRow?.updatedAt);
  if (agentUpdatedAt != null) {
    return { at: agentUpdatedAt, source: "agent" };
  }
  const termOutputAt = parseTimestampMs(match?.termRow?.lastOutputAt);
  if (termOutputAt != null) {
    return { at: termOutputAt, source: "terminal" };
  }
  return { at: null, source: null };
}

function mergeTrackedHostActivity(tracked, hostActivity) {
  if (!tracked || hostActivity?.at == null) {
    return tracked?.last_host_activity_at ?? null;
  }
  // When upgrading from legacy/terminal-sourced state to authoritative agent timestamps,
  // replace potentially PTY-redraw-poisoned timestamps instead of keeping max().
  if (hostActivity.source === "agent" && tracked.host_activity_source !== "agent") {
    tracked.last_host_activity_at = hostActivity.at;
    if (tracked.last_observed_working_at != null && tracked.last_observed_working_at > hostActivity.at) {
      tracked.last_observed_working_at = hostActivity.at;
    }
    tracked.host_activity_source = "agent";
    return tracked.last_host_activity_at;
  }
  tracked.last_host_activity_at = maxTimestamp(tracked.last_host_activity_at, hostActivity.at);
  tracked.host_activity_source = hostActivity.source;
  return tracked.last_host_activity_at;
}

export function resolveEffectiveLastActivityAt({ hostActivity = null, tracked = null } = {}) {
  const hasAuthoritativeAgent = hostActivity?.source === "agent" && hostActivity.at != null;
  const legacyNonAgentTracked = hasAuthoritativeAgent && tracked?.host_activity_source !== "agent";
  const trackedHostAt = legacyNonAgentTracked ? null : parseTimestampMs(tracked?.last_host_activity_at);
  const trackedWorkingAt = legacyNonAgentTracked ? null : parseTimestampMs(tracked?.last_observed_working_at);
  return (
    maxTimestamp(
      hostActivity?.at ?? null,
      trackedHostAt,
      trackedWorkingAt,
      parseTimestampMs(tracked?.last_ping_sent_at)
    ) ??
    parseTimestampMs(tracked?.first_seen_at) ??
    null
  );
}

function defaultState() {
  return {
    schema_version: 1,
    last_tick_at: null,
    last_error: null,
    members: {}
  };
}

export function readKeepaliveState(homeDir = os.homedir()) {
  const file = getKeepaliveStatePath(homeDir);
  try {
    const parsed = readJsonIfExists(file, null);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        schema_version: 1,
        last_tick_at: parsed.last_tick_at || null,
        last_error: parsed.last_error || null,
        members: parsed.members && typeof parsed.members === "object" && !Array.isArray(parsed.members)
          ? parsed.members
          : {}
      };
    }
  } catch {
    // Recover cleanly if state.json was truncated externally.
  }
  return defaultState();
}

function saveKeepaliveState(homeDir, state) {
  atomicWriteJson(getKeepaliveStatePath(homeDir), {
    schema_version: 1,
    last_tick_at: state.last_tick_at || null,
    last_error: state.last_error || null,
    members: state.members || {}
  });
}

export function cleanupKeepaliveStateForWorkspace({ homeDir = os.homedir(), workspaceKey } = {}) {
  if (!workspaceKey || typeof workspaceKey !== "string") return { removed_members: 0 };
  const file = getKeepaliveStatePath(homeDir);
  if (!fs.existsSync(file)) return { removed_members: 0 };
  const state = readKeepaliveState(homeDir);
  const prefix = `${workspaceKey}:`;
  let removed = 0;
  for (const [k, v] of Object.entries(state.members || {})) {
    if (k.startsWith(prefix) || v?.workspace_key === workspaceKey) {
      delete state.members[k];
      removed++;
    }
  }
  if (removed > 0) {
    saveKeepaliveState(homeDir, state);
  }
  return { removed_members: removed };
}

export function collectActiveRosterMembers(roster, { includeHandoff = false } = {}) {
  const collected = [];
  const seenIds = new Set();
  const seats = roster?.seats && typeof roster.seats === "object" ? roster.seats : {};

  for (const mem of Object.values(roster?.members || {})) {
    if (!mem || typeof mem !== "object") continue;
    if (mem.status !== "active" || mem.retired_at) continue;
    const seat = mem.seat_id ? seats[mem.seat_id] : null;
    if (seat && Object.hasOwn(seat, "current_member_id") && seat.current_member_id !== mem.member_id) continue;
    if (!includeHandoff && seat?.handoff_id) continue;
    const id = mem.member_id || `${mem.role || "member"}:${mem.address || ""}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    collected.push({ ...mem, _seat: seat || null });
  }

  // Fallback for legacy rosters where roster.router was not duplicated into roster.members.
  const router = roster?.router;
  if (router && typeof router === "object" && router.address) {
    const routerId = router.member_id || `router:${router.address}`;
    if (!seenIds.has(routerId)) {
      seenIds.add(routerId);
      collected.push({
        member_id: routerId,
        seat_id: null,
        role: "router",
        agent: router.agent || null,
        surface: router.surface || (router.address.startsWith("orca_session_id:") ? "chat" : "terminal"),
        address: router.address,
        terminal_handle: router.terminal_handle || (router.address.startsWith("term_") ? router.address : null),
        orca_session_id: router.orca_session_id || null,
        pane_key: router.pane_key || null,
        incarnation_id: router.incarnation_id || null,
        status: "active",
        retired_at: null,
        _seat: null
      });
    }
  }

  return collected;
}

/**
 * Discovers ALL team rosters under ~/.agents/orca-team/runtime/ws_* along with their
 * active members and per-team keepalive config (pure local disk read).
 */
export function discoverAllTeams({ homeDir = os.homedir(), includeHandoff = false } = {}) {
  const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
  const teams = [];
  const teamErrors = [];

  let entries = [];
  try {
    entries = fs.readdirSync(runtimeRoot, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") {
      return { teams, team_errors: teamErrors };
    }
    throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^ws_[a-f0-9]{16,64}$/.test(entry.name)) continue;
    const teamDir = path.join(runtimeRoot, entry.name);
    let roster;
    try {
      roster = readRoster(teamDir);
    } catch (err) {
      teamErrors.push({ workspace_key: entry.name, code: err.code || "ERR_ROSTER_READ", message: err.message });
      continue;
    }
    if (!roster || typeof roster !== "object") continue;

    let teamConfig;
    try {
      teamConfig = resolveKeepaliveConfig({ homeDir, workspaceRoot: roster.workspace_root || null });
    } catch (err) {
      teamErrors.push({ workspace_key: entry.name, code: err.code || "ERR_CONFIG_INVALID", message: err.message });
      continue;
    }

    const activeMembers = collectActiveRosterMembers(roster, { includeHandoff });
    const activeRound = roster.active_round_id ? roster.rounds?.[roster.active_round_id] : null;
    teams.push({
      workspace_key: entry.name,
      workspace_root: roster.workspace_root || null,
      worktree_id: roster.worktree_id || null,
      environment: roster.orca_address?.environment || null,
      active_pack: activeRound?.pack_id || roster.active_orchestration?.id || null,
      roster,
      config: teamConfig,
      active_members: activeMembers
    });
  }

  return { teams, team_errors: teamErrors };
}

/**
 * Scans ~/.agents/orca-team/runtime/ws_* rosters and returns monitored active members
 * combining config.json rules + dynamic runtime overrides.json (pure local filesystem scan).
 */
export function discoverMonitoredMembers({ homeDir = os.homedir(), overrides = null } = {}) {
  const ov = overrides ?? readKeepaliveOverrides(homeDir);
  const { teams, team_errors: teamErrors } = discoverAllTeams({ homeDir, includeHandoff: false });
  const candidates = [];
  const preSkipped = [];

  for (const team of teams) {
    for (const member of team.active_members) {
      const role = member.role === "secretary" ? "router" : member.role;
      const memberKey = `${team.workspace_key}:${member.member_id || member.address}`;
      const overrideKey = overrideKeyForMember(team.workspace_key, member);
      const wsOverride = ov.workspaces?.[team.workspace_key] || null;

      if (team.environment && team.environment !== "local") {
        if (roleMatchesKeepalive(team.config, role) || ov.members?.[overrideKey]?.enabled === true) {
          preSkipped.push({
            member_key: memberKey,
            override_key: overrideKey,
            workspace_key: team.workspace_key,
            member_id: member.member_id || null,
            role,
            agent: member.agent || null,
            address: member.address || null,
            reason: "remote_environment_unsupported"
          });
        }
        continue;
      }

      const preEff = resolveMemberKeepaliveEffective({
        teamConfig: team.config,
        overrides: ov,
        workspaceKey: team.workspace_key,
        member,
        effectiveAgent: member.agent || null
      });

      // If member's agent is still unknown in roster.json and neither workspace nor member explicitly disabled it,
      // allow host inspection when role matches or member override enabled it (so live host can reveal agent).
      const allowHostProbeForUnknownAgent =
        !member.agent &&
        wsOverride?.enabled !== false &&
        preEff.member_override?.enabled !== false &&
        (preEff.member_override?.enabled === true || (preEff.role_matches && isKeepaliveActive(team.config)));

      if (!preEff.rule_active && !allowHostProbeForUnknownAgent) {
        if (preEff.role_matches || preEff.member_override != null || wsOverride?.enabled === false) {
          preSkipped.push({
            member_key: memberKey,
            override_key: overrideKey,
            workspace_key: team.workspace_key,
            member_id: member.member_id || null,
            role,
            agent: preEff.agent_policy.agent,
            address: member.address || null,
            reason: preEff.policy_source
          });
        }
        continue;
      }

      candidates.push({
        member_key: memberKey,
        override_key: overrideKey,
        workspace_key: team.workspace_key,
        workspace_root: team.workspace_root,
        worktree_id: member.worktree_id || team.worktree_id || null,
        roster: team.roster,
        member,
        role,
        config: team.config
      });
    }
  }

  return { candidates, pre_skipped: preSkipped, team_errors: teamErrors, overrides: ov };
}

function hasRecoverableMonitoredUnverifiedMembers({ homeDir, overrides }) {
  const { teams } = discoverAllTeams({ homeDir, includeHandoff: false });
  for (const team of teams) {
    if (team.environment && team.environment !== "local") continue;
    const roster = team.roster;
    if (!roster || typeof roster !== "object") continue;
    const checkMember = (member, seat = null) => {
      if (!member || member.status !== "unverified" || member.retired_at) return false;
      if (member.unverified_reason === "close_unconfirmed" || member.prompt_delivered === false) return false;
      if ((member.surface || "terminal") !== "terminal") return false;
      if (!bareSessionId(member.orca_session_id)) return false;
      if (seat?.handoff_id) return false;
      const eff = resolveMemberKeepaliveEffective({
        teamConfig: team.config,
        overrides,
        workspaceKey: team.workspace_key,
        member: { ...member, _seat: seat }
      });
      return eff.effective_active === true;
    };
    for (const seat of Object.values(roster.seats || {})) {
      if (!seat?.current_member_id) continue;
      const mem = roster.members?.[seat.current_member_id];
      if (checkMember(mem, seat)) return true;
    }
    if (roster.router?.member_id) {
      const rMem = roster.members?.[roster.router.member_id];
      if (checkMember(rMem, null)) return true;
    }
  }
  return false;
}

export async function fetchLiveHostSnapshot(orcaClient) {
  let termRes = await orcaClient.terminalList({});
  let terminals = Array.isArray(termRes?.result?.terminals) ? termRes.result.terminals : [];
  if (termRes?.result?.truncated && Number.isSafeInteger(termRes.result.totalCount) && termRes.result.totalCount > terminals.length) {
    termRes = await orcaClient.terminalList({ limit: termRes.result.totalCount });
    terminals = Array.isArray(termRes?.result?.terminals) ? termRes.result.terminals : terminals;
  }
  const agentRes = await orcaClient.agentList({});
  const agents = Array.isArray(agentRes?.result?.agents) ? agentRes.result.agents : [];
  const complete = isCompleteHostList(termRes, "terminals") && isCompleteHostList(agentRes, "agents");
  return { terminals, agents, complete };
}

function isSyntheticPtyPaneKey(paneKey) {
  return typeof paneKey === "string" && paneKey.startsWith("pty:");
}

export function matchCandidateOnHost(member, terminals, agents) {
  const surface = member.surface || (member.address?.startsWith("orca_session_id:") ? "chat" : "terminal");

  if (surface === "chat") {
    const bareSess = bareSessionId(member.orca_session_id || member.address);
    if (!bareSess) return { live: false, reason: "missing_session_id", surface: "chat", targetAddress: member.address || null, effectiveAgent: member.agent || null, termRow: null, agentRow: null };
    const agentRow = agents.find((a) => (a?.kind || a?.surface) === "chat" && bareSessionId(a?.orcaSessionId) === bareSess) || null;
    if (!agentRow || agentRow.connected === false || INACTIVE_AGENT_STATES.has(agentRow.state)) {
      return { live: false, reason: "chat_not_live", surface: "chat", targetAddress: `orca_session_id:${bareSess}`, effectiveAgent: member.agent || agentRow?.agent || null, termRow: null, agentRow };
    }
    return {
      live: true,
      surface: "chat",
      targetAddress: `orca_session_id:${bareSess}`,
      effectiveAgent: member.agent || agentRow.agent || null,
      termRow: null,
      agentRow
    };
  }

  const handle = member.terminal_handle || (typeof member.address === "string" && member.address.startsWith("term_") ? member.address : null);
  if (!handle) return { live: false, reason: "missing_terminal_handle", surface: "terminal", targetAddress: member.address || null, effectiveAgent: member.agent || null, termRow: null, agentRow: null };
  const termRow = terminals.find((t) => t?.handle === handle) || null;
  if (!termRow || !isTerminalLive(termRow)) {
    return {
      live: false,
      reason: termRow?.sleeping ? "terminal_sleeping" : "terminal_not_live",
      surface: "terminal",
      targetAddress: handle,
      effectiveAgent: member.agent || termRow?.agentIdentity || null,
      termRow,
      agentRow: null
    };
  }
  if (member.incarnation_id && termRow.incarnationId && member.incarnation_id !== termRow.incarnationId) {
    return {
      live: false,
      reason: "incarnation_mismatch",
      surface: "terminal",
      targetAddress: handle,
      effectiveAgent: member.agent || termRow.agentIdentity || null,
      termRow,
      agentRow: null
    };
  }

  const nonChatAgents = agents.filter((a) => a && (a.kind || a.surface) !== "chat");
  const termPane = deriveCanonicalPaneKey(termRow);
  const termPaneSynthetic = isSyntheticPtyPaneKey(termPane);
  let agentRow = nonChatAgents.find((a) => a.terminalHandle === handle || a.terminalId === handle) || null;
  if (!agentRow && !termPaneSynthetic) {
    const matcher = indexTerminalAgents(agents, { targeted: false });
    const paneMatches = matcher(termRow);
    if (paneMatches.length === 1) {
      agentRow = paneMatches[0];
    }
  }
  const memberBareSess = bareSessionId(member.orca_session_id);
  if (!agentRow && memberBareSess) {
    const bySess = nonChatAgents.filter((a) => bareSessionId(a.orcaSessionId) === memberBareSess);
    if (bySess.length === 1) {
      const agentPane = deriveCanonicalPaneKey(bySess[0]);
      const sameWorktree = !termRow.worktreeId || !bySess[0].worktreeId || termRow.worktreeId === bySess[0].worktreeId;
      if (sameWorktree && (!termPane || termPaneSynthetic || !agentPane || termPane === agentPane)) {
        agentRow = bySess[0];
      }
    }
  }
  // Orphaned/background Orca tabs report synthetic `pty:<ptyId>` tabId/leafId while
  // `orca agent list` keeps the real paneKey. Recover via the member's recorded pane_key.
  const memberRecordedPane = typeof member.pane_key === "string" && member.pane_key.trim() ? member.pane_key.trim() : null;
  if (!agentRow && memberRecordedPane && !isSyntheticPtyPaneKey(memberRecordedPane) && (!termPane || termPaneSynthetic)) {
    const byRecordedPane = nonChatAgents.filter((a) => {
      if (deriveCanonicalPaneKey(a) !== memberRecordedPane) return false;
      return !termRow.worktreeId || !a.worktreeId || termRow.worktreeId === a.worktreeId;
    });
    if (byRecordedPane.length === 1) {
      agentRow = byRecordedPane[0];
    }
  }
  if (memberBareSess && agentRow?.orcaSessionId) {
    const liveBareSess = bareSessionId(agentRow.orcaSessionId);
    if (liveBareSess && liveBareSess !== memberBareSess) {
      return {
        live: false,
        reason: "session_mismatch",
        surface: "terminal",
        targetAddress: handle,
        effectiveAgent: member.agent || agentRow.agent || termRow.agentIdentity || null,
        termRow,
        agentRow
      };
    }
  }

  return {
    live: true,
    surface: "terminal",
    targetAddress: termRow.handle,
    effectiveAgent: member.agent || agentRow?.agent || termRow.agentIdentity || null,
    termRow,
    agentRow
  };
}

async function isPreviousPingStillUnread(orcaClient, targetAddress, messageId) {
  if (!messageId || typeof orcaClient?.inbox !== "function") return null;
  try {
    const res = await orcaClient.inbox({ terminal: targetAddress, limit: 10, full: false }, { allowErrorEnvelope: true });
    if (res?.ok !== true) return null;
    const messages = Array.isArray(res.result?.messages) ? res.result.messages : [];
    const found = messages.find((m) => (m?.id || m?.message?.id) === messageId);
    if (!found) return false;
    const rec = found.id ? found : found.message;
    const readVal = rec?.read;
    return readVal === 0 || readVal === false || readVal === "0";
  } catch {
    return null;
  }
}

async function sendKeepalivePing({ homeDir, orcaClient, targetAddress, subject, prompt }) {
  const tmpDir = path.join(getKeepaliveDir(homeDir), ".tmp");
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const bodyFile = path.join(tmpDir, `ping_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}.txt`);
  fs.writeFileSync(bodyFile, `${prompt}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    const rawReceipt = await orcaClient.sendMail({
      to: targetAddress,
      from: KEEPALIVE_SENDER_HANDLE,
      type: "question",
      subject,
      bodyFile,
      full: true
    });
    return parseMailReceipt(rawReceipt);
  } finally {
    try { fs.rmSync(bodyFile, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Executes one complete keepalive monitoring cycle across all local orca-team rosters.
 * Honors global pause, per-workspace overrides, and per-member/seat overrides.
 */
export async function runKeepaliveTick({
  homeDir = os.homedir(),
  orcaClient = null,
  now = Date.now(),
  state = null,
  dryRun = false,
  log = null
} = {}) {
  endReadPhase();
  const workingState = state ?? readKeepaliveState(homeDir);
  const logLine = log ?? ((msg) => appendKeepaliveLog(getKeepaliveLogPath(homeDir), msg));

  const globalConfig = resolveKeepaliveConfig({ homeDir });
  const overrides = readKeepaliveOverrides(homeDir);

  if (overrides.paused) {
    workingState.last_tick_at = new Date(now).toISOString();
    workingState.last_error = null;
    if (!dryRun) saveKeepaliveState(homeDir, workingState);
    return {
      tick_at: workingState.last_tick_at,
      dry_run: Boolean(dryRun),
      paused: true,
      host_queried: false,
      checked: 0,
      pinged: [],
      skipped: [{ reason: "globally_paused" }],
      errors: [],
      global_active: globalConfig.active
    };
  }

  const { candidates, pre_skipped: preSkipped, team_errors: teamErrors } = discoverMonitoredMembers({ homeDir, overrides });

  const pinged = [];
  const skipped = [...preSkipped];
  const errors = [...teamErrors];
  const liveMemberKeys = new Set();

  const hasRecoveryWork = !dryRun && candidates.length === 0 && hasRecoverableMonitoredUnverifiedMembers({ homeDir, overrides });

  if (candidates.length === 0 && !hasRecoveryWork) {
    workingState.members = {};
    workingState.last_tick_at = new Date(now).toISOString();
    workingState.last_error = errors.length ? errors[0].message : null;
    if (!dryRun) saveKeepaliveState(homeDir, workingState);
    return {
      tick_at: workingState.last_tick_at,
      dry_run: Boolean(dryRun),
      paused: false,
      host_queried: false,
      checked: 0,
      pinged,
      skipped,
      errors,
      global_active: globalConfig.active
    };
  }

  // Capture per-team roster fingerprints BEFORE querying the host so a stale snapshot can never overwrite a concurrent rebind.
  const preQueryTeams = !dryRun ? discoverAllTeams({ homeDir, includeHandoff: false }).teams : [];
  const preQueryFingerprintsByTeam = new Map(
    preQueryTeams.map((team) => [team.workspace_key, captureRosterFingerprints(team.roster)])
  );

  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  let terminals = [];
  let agents = [];
  let hostComplete = false;
  try {
    const snap = await fetchLiveHostSnapshot(client);
    terminals = snap.terminals;
    agents = snap.agents;
    hostComplete = snap.complete === true;
  } catch (err) {
    const errMsg = err?.message || String(err);
    workingState.last_tick_at = new Date(now).toISOString();
    workingState.last_error = errMsg;
    if (!dryRun) saveKeepaliveState(homeDir, workingState);
    logLine(`host query failed: ${errMsg}`);
    return {
      tick_at: workingState.last_tick_at,
      dry_run: Boolean(dryRun),
      paused: false,
      host_queried: true,
      checked: candidates.length,
      pinged: [],
      skipped,
      errors: [...errors, { code: err.code || "ERR_HOST_UNAVAILABLE", message: errMsg }],
      global_active: globalConfig.active
    };
  }

  // Piggyback automatic session pinning & same-session auto-rebind across all local teams
  // using the already-fetched (terminals, agents) snapshot (zero extra host list RPCs!).
  // Rebinding requires verified COMPLETE host coverage (never rebind on truncated listings!).
  const sessionSyncPinned = [];
  const sessionSyncRebound = [];
  if (!dryRun) {
    const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
    const { teams: allLocalTeams } = discoverAllTeams({ homeDir, includeHandoff: false });
    const refreshedRosters = new Map();
    for (const team of allLocalTeams) {
      if (team.environment && team.environment !== "local") continue;
      const teamDir = path.join(runtimeRoot, team.workspace_key);
      try {
        const sync = await autoSyncAndRebindTeamFromHost({
          runtimeDir: teamDir,
          workspace: {
            key: team.workspace_key,
            worktreeId: team.worktree_id || null,
            workspaceRoot: team.workspace_root || null,
            hostId: null,
            address: team.roster?.orca_address || {}
          },
          orcaClient: client,
          terminals,
          agents,
          hostComplete,
          expectedFingerprints: preQueryFingerprintsByTeam.get(team.workspace_key) || null,
          homeDir,
          allowRebind: hostComplete,
          allowRename: true,
          log: logLine
        });
        if (sync.pinned.length > 0 || sync.rebound.length > 0) {
          for (const p of sync.pinned) sessionSyncPinned.push({ workspace_key: team.workspace_key, ...p });
          for (const r of sync.rebound) {
            sessionSyncRebound.push({
              workspace_key: team.workspace_key,
              member_id: r.member_id,
              role: r.role,
              old_address: r.old_address,
              new_address: r.new_address,
              orca_session_id: r.orca_session_id
            });
          }
          const latest = readRoster(teamDir);
          if (latest) refreshedRosters.set(team.workspace_key, latest);
        }
      } catch {
        // Session auto-sync is best-effort and must never interrupt keepalive pings.
      }
    }
    if (refreshedRosters.size > 0) {
      for (const candidate of candidates) {
        const freshRoster = refreshedRosters.get(candidate.workspace_key);
        if (!freshRoster) continue;
        candidate.roster = freshRoster;
        const freshMember =
          (candidate.member.member_id && freshRoster.members?.[candidate.member.member_id]) ||
          (candidate.role === "router" && freshRoster.router ? { ...candidate.member, ...freshRoster.router } : null);
        if (freshMember) {
          candidate.member = { ...freshMember, _seat: candidate.member._seat || (freshMember.seat_id ? freshRoster.seats?.[freshMember.seat_id] || null : null) };
        }
      }
      if (hasRecoveryWork && sessionSyncRebound.length > 0) {
        const rediscovered = discoverMonitoredMembers({ homeDir, overrides });
        for (const c of rediscovered.candidates) {
          candidates.push(c);
        }
      }
    }
  }

  for (const candidate of candidates) {
    liveMemberKeys.add(candidate.member_key);
    const match = matchCandidateOnHost(candidate.member, terminals, agents);
    const baseMeta = {
      member_key: candidate.member_key,
      override_key: candidate.override_key,
      workspace_key: candidate.workspace_key,
      member_id: candidate.member.member_id || null,
      role: candidate.role,
      address: candidate.member.address || null
    };

    if (!match.live) {
      skipped.push({ ...baseMeta, agent: candidate.member.agent || null, reason: match.reason });
      continue;
    }

    const eff = resolveMemberKeepaliveEffective({
      teamConfig: candidate.config,
      overrides,
      workspaceKey: candidate.workspace_key,
      member: candidate.member,
      effectiveAgent: match.effectiveAgent
    });
    if (!eff.rule_active || eff.effective_minutes <= 0) {
      skipped.push({ ...baseMeta, agent: eff.agent_policy.agent, address: match.targetAddress, reason: eff.policy_source });
      continue;
    }

    let tracked = workingState.members[candidate.member_key];
    if (!tracked || tracked.address !== match.targetAddress) {
      tracked = {
        member_key: candidate.member_key,
        override_key: candidate.override_key,
        workspace_key: candidate.workspace_key,
        member_id: candidate.member.member_id || null,
        role: candidate.role,
        agent: eff.agent_policy.agent,
        surface: match.surface,
        address: match.targetAddress,
        first_seen_at: now,
        last_host_activity_at: null,
        host_activity_source: null,
        last_observed_working_at: null,
        last_ping_sent_at: null,
        last_ping_message_id: null,
        last_ping_delivery_held: false,
        last_ping_ack_at: null,
        last_ping_baseline_activity_at: null,
        consecutive_pings: 0,
        total_pings: 0,
        last_skip_reason: null,
        threshold_minutes: eff.effective_minutes,
        policy_source: eff.policy_source
      };
      workingState.members[candidate.member_key] = tracked;
    }

    tracked.role = candidate.role;
    tracked.override_key = candidate.override_key;
    tracked.agent = eff.agent_policy.agent;
    tracked.surface = match.surface;
    tracked.threshold_minutes = eff.effective_minutes;
    tracked.policy_source = eff.policy_source;

    const liveState = match.agentRow?.state || null;
    const hostActivity = resolveHostActivity(match);
    const hostActivityAt = hostActivity.at;

    if (liveState === "working") {
      mergeTrackedHostActivity(tracked, hostActivity);
      tracked.last_observed_working_at = hostActivity.source === "agent" ? hostActivityAt : now;
      tracked.consecutive_pings = 0;
      tracked.last_ping_delivery_held = false;
      tracked.last_ping_ack_at = null;
      tracked.last_skip_reason = "agent_working";
      skipped.push({ ...baseMeta, agent: eff.agent_policy.agent, address: match.targetAddress, reason: "agent_working" });
      continue;
    }
    if (liveState === "blocked" || liveState === "waiting") {
      mergeTrackedHostActivity(tracked, hostActivity);
      tracked.last_skip_reason = "agent_blocked_or_waiting";
      skipped.push({ ...baseMeta, agent: eff.agent_policy.agent, address: match.targetAddress, reason: "agent_blocked_or_waiting" });
      continue;
    }
    if (liveState && INACTIVE_AGENT_STATES.has(liveState)) {
      tracked.last_skip_reason = "agent_inactive";
      skipped.push({ ...baseMeta, agent: eff.agent_policy.agent, address: match.targetAddress, reason: "agent_inactive" });
      continue;
    }

    // Track pong acknowledgement vs subsequent real work to accurately reset consecutive_pings.
    if (tracked.last_ping_sent_at != null && hostActivityAt != null && hostActivityAt > tracked.last_ping_sent_at) {
      tracked.last_ping_delivery_held = false;
      if (tracked.last_ping_ack_at == null) {
        tracked.last_ping_ack_at = hostActivityAt;
        if (hostActivityAt > tracked.last_ping_sent_at + PONG_GRACE_MS) {
          tracked.consecutive_pings = 0;
          tracked.last_ping_message_id = null;
          tracked.last_ping_ack_at = null;
        }
      } else if (hostActivityAt > Math.max(tracked.last_ping_sent_at + PONG_GRACE_MS, tracked.last_ping_ack_at + 5_000)) {
        tracked.consecutive_pings = 0;
        tracked.last_ping_message_id = null;
        tracked.last_ping_ack_at = null;
      }
    }

    mergeTrackedHostActivity(tracked, hostActivity);

    const effectiveLastActivityAt = resolveEffectiveLastActivityAt({ hostActivity, tracked });
    const idleMs = Math.max(0, now - effectiveLastActivityAt);
    const thresholdMs = eff.effective_minutes * 60_000;
    const idleMinutes = Math.round((idleMs / 60_000) * 100) / 100;

    if (idleMs < thresholdMs) {
      tracked.last_skip_reason = "not_idle_enough";
      skipped.push({
        ...baseMeta,
        agent: eff.agent_policy.agent,
        address: match.targetAddress,
        reason: "not_idle_enough",
        idle_minutes: idleMinutes,
        threshold_minutes: eff.effective_minutes,
        remaining_minutes: Math.round(((thresholdMs - idleMs) / 60_000) * 100) / 100
      });
      continue;
    }

    if (candidate.config.max_consecutive_pings > 0 && tracked.consecutive_pings >= candidate.config.max_consecutive_pings) {
      tracked.last_skip_reason = "max_consecutive_pings_reached";
      skipped.push({
        ...baseMeta,
        agent: eff.agent_policy.agent,
        address: match.targetAddress,
        reason: "max_consecutive_pings_reached",
        consecutive_pings: tracked.consecutive_pings,
        max_consecutive_pings: candidate.config.max_consecutive_pings
      });
      continue;
    }

    if (tracked.last_ping_sent_at != null && (hostActivityAt == null || hostActivityAt <= tracked.last_ping_sent_at)) {
      const stillUnread = await isPreviousPingStillUnread(client, match.targetAddress, tracked.last_ping_message_id);
      if (stillUnread === true || (stillUnread === null && tracked.last_ping_delivery_held)) {
        const reason = tracked.last_ping_delivery_held ? "previous_ping_delivery_held" : "previous_ping_unread";
        tracked.last_skip_reason = reason;
        skipped.push({
          ...baseMeta,
          agent: eff.agent_policy.agent,
          address: match.targetAddress,
          reason,
          previous_message_id: tracked.last_ping_message_id
        });
        continue;
      }
      if (stillUnread === false) {
        tracked.last_ping_delivery_held = false;
      }
    }

    if (dryRun) {
      pinged.push({
        ...baseMeta,
        agent: eff.agent_policy.agent,
        surface: match.surface,
        address: match.targetAddress,
        idle_minutes: idleMinutes,
        threshold_minutes: eff.effective_minutes,
        dry_run: true
      });
      continue;
    }

    try {
      const receipt = await sendKeepalivePing({
        homeDir,
        orcaClient: client,
        targetAddress: match.targetAddress,
        subject: candidate.config.subject,
        prompt: candidate.config.prompt
      });
      tracked.last_ping_sent_at = now;
      tracked.last_ping_message_id = receipt.messageId;
      tracked.last_ping_delivery_held = Boolean(receipt.deliveryHeld);
      tracked.last_ping_ack_at = null;
      tracked.last_ping_baseline_activity_at = hostActivityAt;
      tracked.consecutive_pings = (tracked.consecutive_pings || 0) + 1;
      tracked.total_pings = (tracked.total_pings || 0) + 1;
      tracked.last_skip_reason = null;

      const event = {
        ...baseMeta,
        agent: eff.agent_policy.agent,
        surface: match.surface,
        address: match.targetAddress,
        idle_minutes: idleMinutes,
        threshold_minutes: eff.effective_minutes,
        message_id: receipt.messageId,
        delivery_held: Boolean(receipt.deliveryHeld),
        consecutive_pings: tracked.consecutive_pings
      };
      pinged.push(event);
      logLine(
        `pinged ${candidate.role}(${eff.agent_policy.agent || "unknown"}) ${match.targetAddress} ` +
        `idle=${idleMinutes}m/${eff.effective_minutes}m msg=${receipt.messageId} held=${Boolean(receipt.deliveryHeld)}`
      );
    } catch (err) {
      const errMsg = err?.message || String(err);
      tracked.last_skip_reason = "send_failed";
      errors.push({
        ...baseMeta,
        agent: eff.agent_policy.agent,
        address: match.targetAddress,
        code: err.code || "ERR_KEEPALIVE_SEND_FAILED",
        message: errMsg
      });
      logLine(`ping failed for ${candidate.role} ${match.targetAddress}: ${errMsg}`);
    }
  }

  for (const key of Object.keys(workingState.members)) {
    if (!liveMemberKeys.has(key)) {
      delete workingState.members[key];
    }
  }

  workingState.last_tick_at = new Date(now).toISOString();
  workingState.last_error = errors.length ? errors[0].message : null;
  if (!dryRun) saveKeepaliveState(homeDir, workingState);

  return {
    tick_at: workingState.last_tick_at,
    dry_run: Boolean(dryRun),
    paused: false,
    host_queried: true,
    checked: candidates.length,
    pinged,
    skipped,
    errors,
    global_active: globalConfig.active,
    session_sync: {
      pinned: sessionSyncPinned,
      rebound: sessionSyncRebound
    }
  };
}

/**
 * Triggers an immediate manual keepalive ping to one specific active member via native orchestration mail.
 */
export async function triggerKeepalivePingNow({
  homeDir = os.homedir(),
  orcaClient = null,
  workspaceKey,
  memberId,
  now = Date.now(),
  log = null
} = {}) {
  if (!workspaceKey || !memberId) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "workspaceKey and memberId are required.");
  }
  const { teams } = discoverAllTeams({ homeDir, includeHandoff: true });
  const team = teams.find((t) => t.workspace_key === workspaceKey);
  if (!team) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${workspaceKey}" was not found in runtime rosters.`);
  }
  const member = team.active_members.find((m) => m.member_id === memberId || m.address === memberId);
  if (!member) {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Active member "${memberId}" was not found in team "${workspaceKey}".`);
  }
  if (member._seat?.handoff_id) {
    throw new OrcaTeamError("ERR_HANDOFF_IN_PROGRESS", `Member "${memberId}" is currently in handoff (${member._seat.handoff_id}).`);
  }
  if (team.environment && team.environment !== "local") {
    throw new OrcaTeamError("ERR_REMOTE_UNSUPPORTED", `Remote environment "${team.environment}" is not supported for local keepalive ping.`);
  }

  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  const { terminals, agents } = await fetchLiveHostSnapshot(client);
  const match = matchCandidateOnHost(member, terminals, agents);
  if (!match.live) {
    throw new OrcaTeamError("ERR_MEMBER_NOT_LIVE", `Target member is not live on Orca host (${match.reason}).`, { reason: match.reason });
  }
  const liveState = match.agentRow?.state || null;
  if (liveState === "working") {
    throw new OrcaTeamError("ERR_MEMBER_BUSY", "目标成员当前正在工作中（working），无需且不应打断。");
  }
  if (liveState === "blocked" || liveState === "waiting") {
    throw new OrcaTeamError("ERR_MEMBER_BLOCKED", `目标成员当前处于 ${liveState} 状态（等待确认/输入），暂不发送保活。`);
  }

  const receipt = await sendKeepalivePing({
    homeDir,
    orcaClient: client,
    targetAddress: match.targetAddress,
    subject: team.config.subject,
    prompt: team.config.prompt
  });

  const memberKey = `${workspaceKey}:${member.member_id || member.address}`;
  const overrideKey = overrideKeyForMember(workspaceKey, member);
  const state = readKeepaliveState(homeDir);
  const hostActivity = resolveHostActivity(match);
  const hostActivityAt = hostActivity.at;
  const prev = state.members[memberKey] || {};
  const nextTracked = {
    ...prev,
    member_key: memberKey,
    override_key: overrideKey,
    workspace_key: workspaceKey,
    member_id: member.member_id || null,
    role: member.role === "secretary" ? "router" : member.role,
    agent: match.effectiveAgent,
    surface: match.surface,
    address: match.targetAddress,
    first_seen_at: prev.first_seen_at ?? now,
    last_host_activity_at: prev.last_host_activity_at ?? null,
    host_activity_source: prev.host_activity_source ?? null,
    last_ping_sent_at: now,
    last_ping_message_id: receipt.messageId,
    last_ping_delivery_held: Boolean(receipt.deliveryHeld),
    last_ping_ack_at: null,
    last_ping_baseline_activity_at: hostActivityAt,
    consecutive_pings: (prev.consecutive_pings || 0) + 1,
    total_pings: (prev.total_pings || 0) + 1,
    last_skip_reason: null
  };
  mergeTrackedHostActivity(nextTracked, hostActivity);
  state.members[memberKey] = nextTracked;
  saveKeepaliveState(homeDir, state);
  const logLine = log ?? ((msg) => appendKeepaliveLog(getKeepaliveLogPath(homeDir), msg));
  logLine(`manual ping ${member.role}(${match.effectiveAgent || "unknown"}) ${match.targetAddress} msg=${receipt.messageId} held=${Boolean(receipt.deliveryHeld)}`);

  return {
    workspace_key: workspaceKey,
    member_id: member.member_id || null,
    address: match.targetAddress,
    agent: match.effectiveAgent,
    message_id: receipt.messageId,
    delivery_held: Boolean(receipt.deliveryHeld),
    sent_at: new Date(now).toISOString()
  };
}

/**
 * Resolves a member/role target within a workspace to its canonical override key for CLI `keepalive set`.
 */
export function resolveMemberOverrideTarget({ homeDir = os.homedir(), workspaceKey, memberId = null, role = null } = {}) {
  const { teams } = discoverAllTeams({ homeDir, includeHandoff: true });
  const team = teams.find((t) => t.workspace_key === workspaceKey);
  if (!team) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${workspaceKey}" was not found.`);
  }
  let matches = team.active_members;
  if (memberId) {
    matches = matches.filter((m) => m.member_id === memberId || m.seat_id === memberId || m.address === memberId);
  }
  if (role) {
    const normRole = role.trim() === "secretary" ? "router" : role.trim();
    matches = matches.filter((m) => (m.role === "secretary" ? "router" : m.role) === normRole);
  }
  if (matches.length === 0) {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `No matching active member found in team "${workspaceKey}".`);
  }
  if (matches.length > 1) {
    throw new OrcaTeamError("ERR_MEMBER_AMBIGUOUS", `Multiple active members matched in team "${workspaceKey}"; specify --member <member_id>.`, {
      matches: matches.map((m) => ({ member_id: m.member_id, seat_id: m.seat_id, role: m.role, address: m.address }))
    });
  }
  const m = matches[0];
  return {
    workspace_key: workspaceKey,
    member: m,
    override_key: overrideKeyForMember(workspaceKey, m)
  };
}

function roleSortRank(role) {
  if (role === "router") return 0;
  if (role === "pm") return 1;
  if (role === "grill") return 2;
  return 3;
}

/**
 * Builds the authoritative real-time dashboard snapshot for all teams, all active members,
 * pinned active-keepalive members, live Orca host state, config, overrides, and recent logs.
 */
export async function buildKeepaliveDashboardSnapshot({
  homeDir = os.homedir(),
  orcaClient = null,
  now = Date.now(),
  includeHost = true,
  logLimit = 40
} = {}) {
  endReadPhase();
  const config = resolveKeepaliveConfig({ homeDir });
  const overrides = readKeepaliveOverrides(homeDir);
  const daemon = getKeepaliveDaemonStatus({ homeDir });
  const state = readKeepaliveState(homeDir);
  const { teams: discoveredTeams, team_errors: teamErrors } = discoverAllTeams({ homeDir, includeHandoff: true });

  let hostReachable = false;
  let hostError = null;
  let terminals = [];
  let agents = [];

  if (includeHost) {
    try {
      const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
      const snap = await fetchLiveHostSnapshot(client);
      terminals = snap.terminals;
      agents = snap.agents;
      hostReachable = true;
    } catch (err) {
      hostReachable = false;
      hostError = err?.message || String(err);
    }
  }

  const activeKeepaliveMembers = [];
  const teamsOut = [];
  let totalActiveMembers = 0;
  let totalLiveKeepalive = 0;
  let totalPings = 0;

  for (const team of discoveredTeams) {
    const membersOut = [];
    let teamWorkspaceName = team.workspace_root ? path.basename(team.workspace_root) : team.workspace_key;
    let teamRepoName = null;
    let teamBranch = null;

    for (const member of team.active_members) {
      const role = member.role === "secretary" ? "router" : member.role;
      const memberKey = `${team.workspace_key}:${member.member_id || member.address}`;
      const match = hostReachable
        ? matchCandidateOnHost(member, terminals, agents)
        : { live: false, reason: includeHost ? "host_unavailable" : "host_not_queried", surface: member.surface || "terminal", targetAddress: member.address || null, effectiveAgent: member.agent || null, termRow: null, agentRow: null };

      if (match.agentRow?.workspace) teamWorkspaceName = match.agentRow.workspace;
      if (match.agentRow?.repo) teamRepoName = match.agentRow.repo;
      if (match.termRow?.branch) teamBranch = String(match.termRow.branch).replace(/^refs\/heads\//, "");

      const eff = resolveMemberKeepaliveEffective({
        teamConfig: team.config,
        overrides,
        workspaceKey: team.workspace_key,
        member,
        effectiveAgent: match.effectiveAgent
      });
      const tracked = state.members?.[memberKey] || null;
      const hostActivity = hostReachable ? resolveHostActivity(match) : { at: null, source: null };
      const effectiveLastActivityAt = resolveEffectiveLastActivityAt({ hostActivity, tracked });
      const idleMs = effectiveLastActivityAt != null ? Math.max(0, now - effectiveLastActivityAt) : null;
      const idleMinutes = idleMs != null ? Math.round((idleMs / 60_000) * 100) / 100 : null;
      const remainingMinutes = eff.effective_minutes > 0 && idleMs != null
        ? Math.round((Math.max(0, eff.effective_minutes * 60_000 - idleMs) / 60_000) * 100) / 100
        : null;

      let liveStatus = "unknown";
      if (hostReachable) {
        if (!match.live) {
          liveStatus = match.reason === "terminal_sleeping" ? "sleeping"
            : (match.reason === "incarnation_mismatch" || match.reason === "session_mismatch") ? "mismatch"
            : "offline";
        } else {
          liveStatus = match.agentRow?.state || "done";
        }
      }

      const displayName = member._seat?.display_name || member.display_name || (role === "router" ? "router" : (member.seat_id || role));
      const inHandoff = Boolean(member._seat?.handoff_id);
      const item = {
        member_key: memberKey,
        override_key: eff.override_key,
        workspace_key: team.workspace_key,
        workspace_name: teamWorkspaceName,
        repo_name: teamRepoName,
        member_id: member.member_id || null,
        seat_id: member.seat_id || null,
        display_name: displayName,
        role,
        gen: member.gen ?? null,
        task_id: member.task_id || member._seat?.task_id || null,
        agent: eff.agent_policy.agent || match.effectiveAgent || null,
        model: member.model || match.agentRow?.model || null,
        surface: match.surface,
        address: match.targetAddress || member.address || null,
        live: hostReachable ? match.live : null,
        live_status: liveStatus,
        live_reason: match.live ? null : match.reason,
        in_handoff: inHandoff,
        rule_active: eff.rule_active && !inHandoff,
        effective_active: eff.effective_active && !inHandoff,
        effective_minutes: eff.effective_minutes,
        policy_source: inHandoff ? "handoff_in_progress" : eff.policy_source,
        role_matches: eff.role_matches,
        agent_policy: eff.agent_policy,
        member_override: eff.member_override,
        workspace_disabled: eff.workspace_override?.enabled === false,
        idle_minutes: idleMinutes,
        remaining_minutes: remainingMinutes,
        activity_source: hostActivity.source || tracked?.host_activity_source || null,
        last_activity_at: effectiveLastActivityAt ? new Date(effectiveLastActivityAt).toISOString() : null,
        last_ping_sent_at: tracked?.last_ping_sent_at ? new Date(tracked.last_ping_sent_at).toISOString() : null,
        last_ping_message_id: tracked?.last_ping_message_id || null,
        last_ping_delivery_held: Boolean(tracked?.last_ping_delivery_held),
        consecutive_pings: tracked?.consecutive_pings || 0,
        total_pings: tracked?.total_pings || 0,
        last_skip_reason: tracked?.last_skip_reason || null
      };

      totalActiveMembers++;
      totalPings += item.total_pings;
      membersOut.push(item);
      if (item.rule_active) {
        if (item.live === true) totalLiveKeepalive++;
        activeKeepaliveMembers.push(item);
      }
    }

    // Backfill resolved workspace_name/repo_name onto all members in the team
    for (const m of membersOut) {
      m.workspace_name = teamWorkspaceName;
      m.repo_name = teamRepoName;
    }

    membersOut.sort((a, b) =>
      roleSortRank(a.role) - roleSortRank(b.role) ||
      a.role.localeCompare(b.role) ||
      a.display_name.localeCompare(b.display_name)
    );

    const wsOv = overrides.workspaces?.[team.workspace_key] || null;
    teamsOut.push({
      workspace_key: team.workspace_key,
      workspace_name: teamWorkspaceName,
      repo_name: teamRepoName,
      workspace_root: team.workspace_root,
      branch: teamBranch,
      active_pack: team.active_pack,
      environment: team.environment || "local",
      workspace_override: wsOv,
      workspace_enabled: wsOv ? wsOv.enabled : true,
      keepalive_active_count: membersOut.filter((m) => m.rule_active).length,
      live_member_count: membersOut.filter((m) => m.live === true).length,
      total_member_count: membersOut.length,
      members: membersOut
    });
  }

  activeKeepaliveMembers.sort((a, b) => {
    const liveDiff = Number(b.live === true) - Number(a.live === true);
    if (liveDiff !== 0) return liveDiff;
    const remA = a.remaining_minutes ?? Infinity;
    const remB = b.remaining_minutes ?? Infinity;
    if (remA !== remB) return remA - remB;
    return a.workspace_name.localeCompare(b.workspace_name) || a.display_name.localeCompare(b.display_name);
  });

  teamsOut.sort((a, b) =>
    b.keepalive_active_count - a.keepalive_active_count ||
    b.live_member_count - a.live_member_count ||
    a.workspace_name.localeCompare(b.workspace_name)
  );

  return {
    generated_at: new Date(now).toISOString(),
    daemon: {
      ...daemon,
      last_tick_at: state.last_tick_at,
      last_error: state.last_error
    },
    config: {
      ...config,
      config_file: path.join(getGlobalConfigDir(homeDir), "config.json")
    },
    overrides: {
      ...overrides,
      file: getKeepaliveOverridesPath(homeDir)
    },
    host: {
      reachable: hostReachable,
      queried: Boolean(includeHost),
      error: hostError,
      checked_at: includeHost ? new Date(now).toISOString() : null
    },
    summary: {
      team_count: teamsOut.length,
      total_active_members: totalActiveMembers,
      keepalive_active_count: activeKeepaliveMembers.length,
      live_keepalive_count: totalLiveKeepalive,
      paused: Boolean(overrides.paused),
      total_pings: totalPings
    },
    active_keepalive_members: activeKeepaliveMembers,
    teams: teamsOut,
    team_errors: teamErrors,
    recent_logs: readRecentKeepaliveLogs(homeDir, logLimit)
  };
}

export function getKeepaliveDaemonStatus({
  homeDir = os.homedir(),
  isPidAlive = defaultIsPidAlive,
  hostname = os.hostname()
} = {}) {
  const daemonFile = getKeepaliveDaemonPath(homeDir);
  const meta = (() => {
    try {
      return readJsonIfExists(daemonFile, null);
    } catch {
      return null;
    }
  })();

  if (!meta || typeof meta !== "object") {
    return {
      running: false,
      stale: false,
      pid: null,
      hostname: null,
      started_at: null,
      poll_interval_seconds: null,
      ui_port: null,
      ui_url: null,
      daemon_file: daemonFile,
      state_file: getKeepaliveStatePath(homeDir),
      overrides_file: getKeepaliveOverridesPath(homeDir),
      log_file: getKeepaliveLogPath(homeDir)
    };
  }

  const sameHost = !meta.hostname || meta.hostname === hostname;
  const liveness = sameHost && Number.isSafeInteger(meta.pid) ? isPidAlive(meta.pid) : "unverifiable";
  const running = liveness === "alive";
  return {
    running,
    stale: sameHost && liveness === "dead",
    liveness,
    pid: meta.pid ?? null,
    hostname: meta.hostname || null,
    started_at: meta.started_at || null,
    poll_interval_seconds: meta.poll_interval_seconds ?? null,
    ui_port: running && Number.isInteger(meta.ui_port) ? meta.ui_port : null,
    ui_url: running && typeof meta.ui_url === "string" ? meta.ui_url : null,
    daemon_file: daemonFile,
    state_file: getKeepaliveStatePath(homeDir),
    overrides_file: getKeepaliveOverridesPath(homeDir),
    log_file: getKeepaliveLogPath(homeDir)
  };
}

export function getKeepaliveStatus({
  homeDir = os.homedir(),
  workspaceRoot = null,
  isPidAlive = defaultIsPidAlive,
  now = Date.now()
} = {}) {
  const config = resolveKeepaliveConfig({ homeDir, workspaceRoot });
  const overrides = readKeepaliveOverrides(homeDir);
  const daemon = getKeepaliveDaemonStatus({ homeDir, isPidAlive });
  const state = readKeepaliveState(homeDir);
  const members = Object.values(state.members || {}).map((m) => {
    const effectiveLast = maxTimestamp(m.last_host_activity_at, m.last_observed_working_at, m.last_ping_sent_at) ?? m.first_seen_at;
    const idleMinutes = effectiveLast != null ? Math.round((Math.max(0, now - effectiveLast) / 60_000) * 100) / 100 : null;
    return {
      ...m,
      idle_minutes: idleMinutes,
      last_host_activity_iso: m.last_host_activity_at ? new Date(m.last_host_activity_at).toISOString() : null,
      last_ping_sent_iso: m.last_ping_sent_at ? new Date(m.last_ping_sent_at).toISOString() : null
    };
  });

  return {
    config,
    overrides,
    daemon,
    last_tick_at: state.last_tick_at,
    last_error: state.last_error,
    tracked_members: members
  };
}

export async function runKeepaliveDaemonForeground({
  homeDir = os.homedir(),
  orcaClient = null,
  pollSecondsOverride = null,
  uiPortOverride = null,
  startUiServer = null,
  onReady = null,
  signal = null
} = {}) {
  const keepaliveDir = getKeepaliveDir(homeDir);
  const daemonFile = getKeepaliveDaemonPath(homeDir);
  const logFile = getKeepaliveLogPath(homeDir);

  let lock;
  try {
    lock = acquireWorkspaceLock(keepaliveDir, { opId: "keepalive_daemon" });
  } catch (err) {
    if (err.code === "ERR_LOCK_HELD") {
      const existing = getKeepaliveDaemonStatus({ homeDir });
      return {
        started: false,
        already_running: true,
        pid: existing.pid ?? err.details?.holder?.pid ?? null,
        ui_port: existing.ui_port ?? null,
        ui_url: existing.ui_url ?? null,
        daemon_file: daemonFile,
        state_file: getKeepaliveStatePath(homeDir),
        log_file: logFile
      };
    }
    throw err;
  }

  const startedAt = new Date().toISOString();
  const initialConfig = (() => {
    try { return resolveKeepaliveConfig({ homeDir }); } catch { return null; }
  })();
  const initialPoll = pollSecondsOverride ?? initialConfig?.poll_interval_seconds ?? 30;
  const preferredUiPort = uiPortOverride !== null && uiPortOverride !== undefined
    ? uiPortOverride
    : (initialConfig?.ui_port ?? DEFAULT_KEEPALIVE_UI_PORT);

  const state = readKeepaliveState(homeDir);
  let uiHandle = null;
  let uiError = null;
  if (typeof startUiServer === "function" && preferredUiPort !== 0) {
    try {
      uiHandle = await startUiServer({
        homeDir,
        orcaClient,
        preferredPort: preferredUiPort,
        triggerTick: () => runKeepaliveTick({
          homeDir,
          orcaClient,
          now: Date.now(),
          state,
          dryRun: false,
          log: (msg) => appendKeepaliveLog(logFile, msg)
        })
      });
    } catch (err) {
      uiError = err?.message || String(err);
      appendKeepaliveLog(logFile, `ui server failed to bind: ${uiError}`);
    }
  }

  const meta = {
    schema_version: 1,
    pid: process.pid,
    hostname: os.hostname(),
    started_at: startedAt,
    poll_interval_seconds: initialPoll,
    ui_port: uiHandle?.port ?? null,
    ui_url: uiHandle?.url ?? null
  };
  atomicWriteJson(daemonFile, meta);
  appendKeepaliveLog(logFile, `daemon started pid=${process.pid} poll=${initialPoll}s ui=${uiHandle?.url || "disabled"}`);

  const readyInfo = {
    started: true,
    already_running: false,
    pid: process.pid,
    started_at: startedAt,
    poll_interval_seconds: initialPoll,
    ui_port: uiHandle?.port ?? null,
    ui_url: uiHandle?.url ?? null,
    ...(uiError ? { ui_error: uiError } : {}),
    active: Boolean(initialConfig?.active),
    daemon_file: daemonFile,
    state_file: getKeepaliveStatePath(homeDir),
    log_file: logFile
  };
  if (typeof onReady === "function") {
    onReady(readyInfo);
  }

  let stopping = false;
  let sleepTimer = null;
  let wakeSleep = null;
  const requestStop = () => {
    stopping = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeSleep) {
      const fn = wakeSleep;
      wakeSleep = null;
      fn();
    }
  };

  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);
  if (signal) {
    if (signal.aborted) requestStop();
    else signal.addEventListener("abort", requestStop, { once: true });
  }

  try {
    while (!stopping) {
      let pollSec = pollSecondsOverride ?? 30;
      try {
        const latestCfg = resolveKeepaliveConfig({ homeDir });
        if (pollSecondsOverride == null) {
          pollSec = latestCfg.poll_interval_seconds;
        }
        await runKeepaliveTick({
          homeDir,
          orcaClient,
          now: Date.now(),
          state,
          dryRun: false,
          log: (msg) => appendKeepaliveLog(logFile, msg)
        });
      } catch (err) {
        const errMsg = err?.message || String(err);
        state.last_tick_at = new Date().toISOString();
        state.last_error = errMsg;
        try { saveKeepaliveState(homeDir, state); } catch { /* ignore */ }
        appendKeepaliveLog(logFile, `tick error: ${errMsg}`);
      }

      if (stopping) break;
      await new Promise((resolve) => {
        wakeSleep = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          wakeSleep = null;
          resolve();
        }, Math.max(1, pollSec) * 1000);
      });
    }
  } finally {
    process.removeListener("SIGTERM", requestStop);
    process.removeListener("SIGINT", requestStop);
    if (signal) signal.removeEventListener("abort", requestStop);
    if (uiHandle?.close) {
      try { await uiHandle.close(); } catch { /* ignore */ }
    }
    try {
      const diskMeta = readJsonIfExists(daemonFile, null);
      if (diskMeta?.pid === process.pid) fs.rmSync(daemonFile, { force: true });
    } catch { /* ignore */ }
    appendKeepaliveLog(logFile, `daemon stopped pid=${process.pid}`);
    lock.release();
  }

  return {
    stopped: true,
    pid: process.pid,
    started_at: startedAt,
    daemon_file: daemonFile
  };
}

export async function startKeepaliveBackground({
  cliScriptPath,
  homeDir = os.homedir(),
  pollSecondsOverride = null,
  uiPortOverride = null,
  env = process.env
} = {}) {
  const existing = getKeepaliveDaemonStatus({ homeDir });
  if (existing.running) {
    return {
      started: false,
      already_running: true,
      pid: existing.pid,
      started_at: existing.started_at,
      poll_interval_seconds: existing.poll_interval_seconds,
      ui_port: existing.ui_port,
      ui_url: existing.ui_url,
      daemon_file: existing.daemon_file,
      state_file: existing.state_file,
      log_file: existing.log_file
    };
  }

  const args = [cliScriptPath, "keepalive", "start", "--foreground", "--handshake-stdout"];
  if (pollSecondsOverride != null) {
    args.push("--poll-seconds", String(pollSecondsOverride));
  }
  if (uiPortOverride != null) {
    args.push("--ui-port", String(uiPortOverride));
  }

  // Strip caller's Orca agent/terminal session env so the background daemon never impersonates a terminal!
  const childEnv = stripAgentSessionEnv(env);
  childEnv.HOME = homeDir;
  if (process.platform === "win32") childEnv.USERPROFILE = homeDir;

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv
  });

  const ready = await new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const bootTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      reject(new OrcaTeamError("ERR_KEEPALIVE_START_TIMEOUT", `Timed out waiting for keepalive daemon to start. ${stderrBuf.trim()}`));
    }, 8000);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("ORCA_KEEPALIVE_READY ")) {
          clearTimeout(bootTimer);
          try {
            resolve(JSON.parse(line.slice("ORCA_KEEPALIVE_READY ".length)));
          } catch (err) {
            reject(new OrcaTeamError("ERR_KEEPALIVE_HANDSHAKE", `Invalid keepalive daemon handshake: ${err.message}`));
          }
          return;
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderrBuf += chunk.toString("utf8"); });
    child.once("error", (err) => { clearTimeout(bootTimer); reject(err); });
    child.once("exit", (code) => {
      clearTimeout(bootTimer);
      const latest = getKeepaliveDaemonStatus({ homeDir });
      if (latest.running) {
        resolve({
          started: false,
          already_running: true,
          pid: latest.pid,
          started_at: latest.started_at,
          poll_interval_seconds: latest.poll_interval_seconds,
          ui_port: latest.ui_port,
          ui_url: latest.ui_url,
          daemon_file: latest.daemon_file,
          state_file: latest.state_file,
          log_file: latest.log_file
        });
        return;
      }
      reject(new OrcaTeamError(
        "ERR_KEEPALIVE_EXITED",
        `Keepalive daemon exited early (code ${code}): ${stderrBuf.trim() || stdoutBuf.trim()}`
      ));
    });
  });

  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();

  return ready;
}

export async function stopKeepaliveDaemon({
  homeDir = os.homedir(),
  isPidAlive = defaultIsPidAlive,
  waitMs = 2500
} = {}) {
  const daemonFile = getKeepaliveDaemonPath(homeDir);
  const status = getKeepaliveDaemonStatus({ homeDir, isPidAlive });
  if (!status.pid) {
    return { stopped: false, was_running: false, pid: null, daemon_file: daemonFile };
  }
  if (!status.running) {
    if (status.stale) {
      try { fs.rmSync(daemonFile, { force: true }); } catch { /* ignore */ }
    }
    return { stopped: false, was_running: false, cleaned_stale: status.stale, pid: status.pid, daemon_file: daemonFile };
  }
  if (status.pid === process.pid || status.pid <= 1) {
    throw new OrcaTeamError("ERR_KEEPALIVE_STOP_REFUSED", `Refusing to signal PID ${status.pid}.`);
  }

  try {
    process.kill(status.pid, "SIGTERM");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }

  const deadline = Date.now() + Math.max(0, waitMs);
  while (Date.now() < deadline) {
    if (isPidAlive(status.pid) === "dead") break;
    await sleep(50);
  }
  const stillAlive = isPidAlive(status.pid) === "alive";
  if (!stillAlive) {
    try { fs.rmSync(daemonFile, { force: true }); } catch { /* ignore */ }
  }

  return {
    stopped: !stillAlive,
    was_running: true,
    still_alive: stillAlive,
    pid: status.pid,
    daemon_file: daemonFile
  };
}

/**
 * Best-effort auto-start hook called after router bind or monitored member open/join/reclaim.
 * Never throws or blocks normal team commands.
 */
export async function ensureKeepaliveDaemonIfEnabled({
  cliScriptPath,
  homeDir = os.homedir(),
  workspaceRoot = null,
  role = null,
  env = process.env
} = {}) {
  if (env.ORCA_TEAM_DISABLE_AUTO_KEEPALIVE === "1") {
    return { action: "disabled_by_env" };
  }
  let config;
  try {
    config = resolveKeepaliveConfig({ homeDir, workspaceRoot });
  } catch (err) {
    return { action: "config_error", error: err?.message || String(err) };
  }
  if (!config.active) {
    return { action: "disabled" };
  }
  if (role && !roleMatchesKeepalive(config, role)) {
    return { action: "role_not_monitored", role };
  }
  const current = getKeepaliveDaemonStatus({ homeDir });
  if (current.running) {
    return { action: "already_running", pid: current.pid, ui_url: current.ui_url };
  }
  try {
    const started = await startKeepaliveBackground({ cliScriptPath, homeDir, env });
    return {
      action: started.already_running ? "already_running" : "started",
      pid: started.pid,
      ui_url: started.ui_url || null
    };
  } catch (err) {
    return { action: "start_failed", error: err?.message || String(err) };
  }
}
