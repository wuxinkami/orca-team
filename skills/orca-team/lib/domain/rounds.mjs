import { acquireWorkspaceLock, atomicWriteJson } from "../core/lock-store.mjs";
import { loadBuiltinPack } from "../packs/registry.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { assertOnDutySecretary, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import { allocateSessionLogPath, roundParticipants, writeRoundSessionLog } from "../runtime/session-log.mjs";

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
    secretary_member_ids: roster.secretary ? [roster.secretary.member_id] : [] };
  roster.rounds ??= {};
  roster.rounds[id] = round;
  roster.active_round_id = id;
  return round;
}

export function ensureActiveRoundInRoster(roster, { packId = null, packSource = "config", title = null,
  homeDir = null, sessionDir = null, now = new Date() } = {}) {
  let round = roster.rounds?.[roster.active_round_id];
  if (!round) {
    round = addRound(roster, { packId: packId || roster.active_orchestration?.id || roster.active_pack || "default",
      packSource, title, now: new Date(now).toISOString() });
    // A pre-round roster is one team history, including retired generations.
    for (const member of Object.values(roster.members || {})) member.round_id ??= round.round_id;
    for (const label of Object.values(roster.unmanaged_labels || {})) label.round_id ??= round.round_id;
  }
  round.secretary_member_ids ??= roster.secretary ? [roster.secretary.member_id] : [];
  ensureLogPath(roster, round, homeDir, sessionDir);
  return round;
}

export function syncRosterSessionLog({ roster, roundId = null, homeDir = null, sessionDir = null }) {
  if (!homeDir && !sessionDir) return null;
  return writeRoundSessionLog({ roster, roundId: roundId || roster.active_round_id, homeDir, sessionDir });
}

export function memberRoundIds(roster, member) {
  if (member?.role !== "secretary") return [member?.round_id || roster.active_round_id];
  return Object.values(roster.rounds || {}).filter(round =>
    round.secretary_member_ids?.includes(member.member_id) || round.round_id === member.round_id).map(round => round.round_id);
}

// Warnings describe this call, not the member, roster or handoff saved on disk.
export function withSessionLogWarning(result, ...saves) {
  const warning = saves.find(save => save?.session_log_error)?.session_log_error;
  return warning ? { ...result, session_log_error: warning } : result;
}

// Call while holding the workspace lock. Finish any multi-file state change
// before rendering the derived log, even if its directory becomes unwritable.
export function saveRosterWithSessionLogs({ runtimeDir, roster, roundIds = [], homeDir = null, sessionDir = null }, afterWrite) {
  const active = ensureActiveRoundInRoster(roster);
  const ids = new Set(roundIds.filter(Boolean));
  if (!ids.size) ids.add(active.round_id);
  const now = new Date().toISOString();
  for (const id of ids) {
    const round = roster.rounds[id];
    round.updated_at = now;
  }
  atomicWriteJson(getRosterPath(runtimeDir), roster);
  afterWrite?.();
  const session_log_paths = [];
  if (!homeDir && !sessionDir) return { session_log_paths };
  try {
    const missing = [...ids].map(id => roster.rounds[id]).filter(round => !round.session_log_path);
    for (const round of missing) ensureLogPath(roster, round, homeDir, sessionDir);
    if (missing.length) atomicWriteJson(getRosterPath(runtimeDir), roster);
    for (const roundId of ids) session_log_paths.push(syncRosterSessionLog({ roster, roundId, homeDir, sessionDir }));
  } catch (err) {
    if (err.code === "ERR_PATH_ESCAPE" || typeof err.errno !== "number") throw err;
    return { session_log_paths, session_log_error: { code: err.code, message: err.message } };
  }
  return { session_log_paths };
}

export function startRound({ runtimeDir, caller, pack = null, packSource = "round", title = null,
  homeDir = null, sessionDir = null, lockOptions = {} }) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    assertOnDutySecretary(roster, caller);
    const now = new Date().toISOString();
    const previous = roster.rounds?.[roster.active_round_id];
    const selected = typeof pack === "string" ? loadBuiltinPack(pack) :
      pack || loadBuiltinPack(previous?.pack_id || roster.active_orchestration?.id || roster.active_pack || "default");
    const options = { packId: selected.pack_id, packSource: pack ? packSource : "config", title, now };
    let round;
    if (previous) {
      previous.ended_at = now;
      // An address can be labelled again in a later round; preserve this round's label.
      previous.unmanaged_labels = Object.fromEntries(Object.entries(roster.unmanaged_labels || {})
        .filter(([, label]) => label.round_id === previous.round_id));
      round = addRound(roster, options);
    } else {
      round = ensureActiveRoundInRoster(roster, options);
    }
    roster.active_orchestration = { id: selected.pack_id, source: "builtin", sha256: selected.orchestration_sha256 || null };
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [previous?.round_id, round.round_id] });
    return withSessionLogWarning({ round, session_log_path: round.session_log_path }, logRes);
  } finally {
    lock.release();
  }
}

export function listRounds({ runtimeDir }) {
  const roster = readRoster(runtimeDir);
  const rounds = Object.values(roster?.rounds || {}).sort((a, b) => a.started_at.localeCompare(b.started_at));
  return { active_round_id: roster?.active_round_id || null, rounds: rounds.map(round =>
    ({ ...round, member_count: roundParticipants(roster, round.round_id).length })) };
}
