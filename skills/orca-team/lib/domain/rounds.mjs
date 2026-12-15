import crypto from "node:crypto";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson } from "../core/lock-store.mjs";
import { loadRunnablePack } from "../packs/registry.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { assertControlCaller, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import { allocateSessionLogPath, indexRoundParticipants, writeRoundSessionLog } from "../runtime/session-log.mjs";

export function resolveWorkspacePackId({ runtimeDir, explicitPackId = null }) {
  if (explicitPackId) return { packId: explicitPackId, source: "cli" };
  const roster = readRoster(runtimeDir);
  const active = roster?.rounds?.[roster.active_round_id];
  if (active?.pack_source === "round" && active.pack_id) return { packId: active.pack_id, source: "round" };
  return { packId: null, source: "config" };
}

function ensureLogPath(roster, round, homeDir, sessionDir) {
  if ((homeDir || sessionDir) && !round.session_log_path) {
    round.session_log_path = allocateSessionLogPath({ homeDir, sessionDir, workspaceRoot: roster.workspace_root,
      workspaceKey: roster.workspace_key, title: round.title, startedAt: round.started_at });
  }
}

function addRound(roster, { packId, packSource, title, now }) {
  const id = "rnd_" + crypto.randomUUID();
  const round = { round_id: id, title: title || null, pack_id: packId, pack_source: packSource,
    started_at: now, updated_at: now, ended_at: null, session_log_path: null,
    router_member_ids: roster.router ? [roster.router.member_id] : [] };
  roster.rounds ??= {};
  roster.rounds[id] = round;
  roster.active_round_id = id;
  return round;
}

/**
 * Cold-start helper (call while holding workspace lock): creates a router-optional
 * roster when none exists yet, recording the verified caller without granting
 * destructive privileges.
 */
export function buildColdStartRoster({ workspace, caller, pack = null, packId = null, packSource = "config", title = null, now = new Date().toISOString() }) {
  if (!workspace || !workspace.key || !workspace.address?.worktree) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Verified workspace identity is required to initialize roster.");
  }
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required to initialize roster.");
  }
  if (caller.surface === "chat" && String(caller.agent || "").toLowerCase() === "hermes") {
    throw new OrcaTeamError("ERR_HERMES_CHAT_UNSUPPORTED", "Hermes Chat cannot execute Orca commands as itself.");
  }
  const resolvedPackId = pack?.pack_id || packId || "default";
  const surface = caller.surface || (caller.address.startsWith("orca_session_id:") ? "chat" : "terminal");
  const deliverable = caller.deliverableAddress || (surface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
  const roster = {
    schema_version: 1,
    workspace_key: workspace.key,
    workspace_root: workspace.workspaceRoot || null,
    worktree_id: workspace.worktreeId || null,
    orca_address: {
      environment: workspace.address.environment || null,
      worktree: workspace.address.worktree
    },
    active_orchestration: {
      id: resolvedPackId,
      source: pack?.source || "global",
      sha256: pack?.orchestration_sha256 || null
    },
    router: null,
    initialized_by: {
      address: deliverable,
      terminal_handle: surface === "terminal" ? deliverable : null,
      mail_sender_address: caller.mailSenderAddress || caller.address,
      orca_session_id: caller.orcaSessionId || null,
      surface,
      agent: caller.agent || null,
      session_ref: caller.sessionRef || null,
      initialized_at: now
    },
    seats: {},
    members: {},
    unmanaged_labels: {},
    tenure_history: []
  };
  ensureActiveRoundInRoster(roster, { packId: resolvedPackId, packSource, title, now });
  return roster;
}

export function ensureActiveRoundInRoster(roster, { packId = null, packSource = "config", title = null,
  homeDir = null, sessionDir = null, now = new Date() } = {}) {
  let round = roster.rounds?.[roster.active_round_id];
  if (!round) {
    round = addRound(roster, { packId: packId || roster.active_orchestration?.id || roster.active_pack || "default",
      packSource, title, now: new Date(now).toISOString() });
    for (const member of Object.values(roster.members || {})) member.round_id ??= round.round_id;
    for (const label of Object.values(roster.unmanaged_labels || {})) label.round_id ??= round.round_id;
  }
  round.router_member_ids ??= roster.router ? [roster.router.member_id] : [];
  if (roster.router && !round.router_member_ids.includes(roster.router.member_id)) {
    round.router_member_ids.push(roster.router.member_id);
  }
  ensureLogPath(roster, round, homeDir, sessionDir);
  return round;
}

export function syncRosterSessionLog({ roster, roundId = null, homeDir = null, sessionDir = null }) {
  if (!homeDir && !sessionDir) return null;
  return writeRoundSessionLog({ roster, roundId: roundId || roster.active_round_id, homeDir, sessionDir });
}

export function memberRoundIds(roster, member) {
  if (member?.role !== "router") return [member?.round_id || roster.active_round_id];
  return Object.values(roster.rounds || {}).filter(round =>
    round.router_member_ids?.includes(member.member_id) || round.round_id === member.round_id).map(round => round.round_id);
}

export function withSessionLogWarning(result, ...saves) {
  const warning = saves.find(save => save?.session_log_error)?.session_log_error;
  return warning ? { ...result, session_log_error: warning } : result;
}

export function saveRosterWithSessionLogs({ runtimeDir, roster, roundIds = [], homeDir = null, sessionDir = null }, afterWrite) {
  const active = ensureActiveRoundInRoster(roster);
  const ids = new Set(roundIds.filter(Boolean));
  if (!ids.size) ids.add(active.round_id);
  const now = new Date().toISOString();
  for (const id of ids) {
    const round = roster.rounds[id];
    if (round) round.updated_at = now;
  }
  atomicWriteJson(getRosterPath(runtimeDir), roster);
  afterWrite?.();
  const session_log_paths = [];
  if (!homeDir && !sessionDir) return { session_log_paths };
  try {
    const missing = [...ids].map(id => roster.rounds[id]).filter(round => round && !round.session_log_path);
    for (const round of missing) ensureLogPath(roster, round, homeDir, sessionDir);
    if (missing.length) atomicWriteJson(getRosterPath(runtimeDir), roster);
    const participants = indexRoundParticipants(roster, ids);
    for (const roundId of ids) {
      session_log_paths.push(writeRoundSessionLog({ roster, roundId, homeDir, sessionDir, participants: participants(roundId) }));
    }
  } catch (err) {
    if (err.code === "ERR_PATH_ESCAPE" || typeof err.errno !== "number") throw err;
    return { session_log_paths, session_log_error: { code: err.code, message: err.message } };
  }
  return { session_log_paths };
}

export function startRound({ runtimeDir, workspace = null, caller, pack = null, packSource = "round", title = null,
  homeDir = null, sessionDir = null, lockOptions = {} }) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    let roster = readRoster(runtimeDir);
    const now = new Date().toISOString();
    const resolveSelectedPack = (fallbackId) => {
      if (pack && typeof pack === "object") return pack;
      const targetId = typeof pack === "string" ? pack : fallbackId;
      try {
        return loadRunnablePack(targetId, {
          homeDir: homeDir || undefined,
          workspaceRoot: workspace?.workspaceRoot || roster?.workspace_root || null,
          requireRouting: false
        });
      } catch (err) {
        if (typeof pack === "string" || !roster) throw err;
        return {
          pack_id: targetId,
          source: roster?.active_orchestration?.source || "global",
          orchestration_sha256: roster?.active_orchestration?.sha256 || null
        };
      }
    };

    if (!roster) {
      if (!workspace) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster exists for this workspace and workspace metadata was not provided.");
      }
      const selected = resolveSelectedPack("default");
      roster = buildColdStartRoster({
        workspace,
        caller,
        pack: selected,
        packId: selected.pack_id,
        packSource: pack ? packSource : "config",
        title,
        now
      });
      const round = roster.rounds[roster.active_round_id];
      const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [round.round_id] });
      return withSessionLogWarning({ round, session_log_path: round.session_log_path, cold_started: true }, logRes);
    }

    assertControlCaller(roster, caller, { action: "round" });
    const previous = roster.rounds?.[roster.active_round_id];
    const selected = resolveSelectedPack(previous?.pack_id || roster.active_orchestration?.id || roster.active_pack || "default");
    const options = { packId: selected.pack_id, packSource: pack ? packSource : "config", title, now };
    let round;
    if (previous) {
      previous.ended_at = now;
      previous.unmanaged_labels = Object.fromEntries(Object.entries(roster.unmanaged_labels || {})
        .filter(([, label]) => label.round_id === previous.round_id));
      round = addRound(roster, options);
    } else {
      round = ensureActiveRoundInRoster(roster, options);
    }
    roster.active_orchestration = { id: selected.pack_id, source: selected.source || "global", sha256: selected.orchestration_sha256 || null };
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [previous?.round_id, round.round_id] });
    return withSessionLogWarning({ round, session_log_path: round.session_log_path }, logRes);
  } finally {
    lock.release();
  }
}

export function listRounds({ runtimeDir }) {
  const roster = readRoster(runtimeDir);
  const rounds = Object.values(roster?.rounds || {}).sort((a, b) => a.started_at.localeCompare(b.started_at));
  const participants = indexRoundParticipants(roster || {}, rounds.map(round => round.round_id));
  return { active_round_id: roster?.active_round_id || null, rounds: rounds.map(round =>
    ({ ...round, member_count: participants(round.round_id).length })) };
}
