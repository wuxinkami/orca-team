import fs from "node:fs";
import path from "node:path";
import { readJsonIfExists } from "../core/lock-store.mjs";
import { sessionRefsMatch } from "../orca/identity.mjs";
import { readPendingOps } from "../runtime/intents.mjs";
import { readRoster } from "../runtime/roster-store.mjs";
import { buildCanonicalSchedule, getPackKickoffConfirmation } from "./kickoff.mjs";
import { getRuntimeRoutingPath, resolveKeepaliveConfig } from "../config/routing.mjs";
import { getKeepaliveDaemonStatus } from "./keepalive.mjs";
import { listRoster } from "./roster.mjs";
import { listPresetPacks, listRunnablePacks } from "../packs/registry.mjs";
import { roundParticipants } from "../runtime/session-log.mjs";

function activeRecords(runtimeDir, directory, suffix, include) {
  const dir = path.join(runtimeDir, directory);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return entries.filter(entry => entry.isFile() && entry.name.endsWith(suffix)).map(entry =>
    readJsonIfExists(path.join(dir, entry.name), null)
  ).filter(record => record && include(record));
}

function syncState(member, verified) {
  if (!member) return "vacant";
  if (!verified) return "unverified";
  if (!member.live_on_host) return "not_live";
  if (member.session_ref && member.live_session_ref && !sessionRefsMatch(member.session_ref, member.live_session_ref,
    { allowUnpinnedSession: !member.orca_session_id })) return "identity_drift";
  if (member.surface === "terminal" && !member.orca_session_id) {
    return member.live_orca_session_id ? "sync_required" : "awaiting_session";
  }
  return "synced";
}

export async function teamStatus({ workspace, runtimeDir, orcaClient, pack, effective = null, activePackSource = null, activeStrategyScope = null, homeDir = null }) {
  let live;
  try {
    live = await listRoster({ workspace, runtimeDir, orcaClient, pack });
  } catch (error) {
    if (!["ERR_HOST_UNAVAILABLE", "ERR_ORCA_CLI_FAILED", "ERR_ORCA_INVALID_JSON"].includes(error.code)) throw error;
    // Keep the roster visible, with no claims about liveness or reclaim.
    live = await listRoster({ workspace, runtimeDir, pack });
  }
  const stored = readRoster(runtimeDir);
  const active_round_id = stored?.active_round_id || null;
  const round = stored?.rounds?.[active_round_id];
  const activeRound = round ? { ...round, member_count: roundParticipants(stored, active_round_id).length } : null;
  const runnablePacks = listRunnablePacks({ homeDir: homeDir || undefined, workspaceRoot: workspace?.workspaceRoot || null });
  const presetTemplates = listPresetPacks();
  const activePackId = pack?.pack_id || activeRound?.pack_id || null;
  const runtimeRoutingFile = activePackId && runtimeDir ? getRuntimeRoutingPath(runtimeDir, activePackId) : null;
  const sessionSchedule = activePackId ? getPackKickoffConfirmation(stored, activePackId) : null;
  const liveSchedule = (sessionSchedule && effective?.roles && pack && effective.pack?.pack_id === activePackId)
    ? buildCanonicalSchedule({ effective, pack })
    : null;
  let keepaliveSummary = null;
  if (homeDir) {
    try {
      const kaCfg = resolveKeepaliveConfig({ homeDir, workspaceRoot: workspace?.workspaceRoot || null });
      const kaDaemon = getKeepaliveDaemonStatus({ homeDir });
      keepaliveSummary = {
        active: kaCfg.active,
        default_minutes: kaCfg.default_minutes,
        agents: kaCfg.agents,
        roles: kaCfg.roles,
        poll_interval_seconds: kaCfg.poll_interval_seconds,
        daemon_running: kaDaemon.running,
        daemon_pid: kaDaemon.pid,
        ui_url: kaDaemon.ui_url
      };
    } catch {
      keepaliveSummary = null;
    }
  }
  return {
    workspace_key: workspace.key,
    active_pack: activePackId,
    active_pack_source: activePackSource ?? activeRound?.pack_source ?? "config",
    active_strategy_scope: activeStrategyScope,
    runtime_routing_file: runtimeRoutingFile,
    runtime_routing_present: runtimeRoutingFile ? fs.existsSync(runtimeRoutingFile) : false,
    active_pack_dir: pack?.pack_dir || null,
    active_pack_orchestration_path: pack?.orchestration_path || null,
    active_pack_configured: pack ? !pack.is_preset_template : false,
    active_round: activeRound,
    session_log_path: activeRound?.session_log_path ?? null,
    session_schedule: sessionSchedule
      ? {
          confirmation_id: sessionSchedule.confirmation_id,
          pack_id: sessionSchedule.pack_id || activePackId,
          round_id: sessionSchedule.round_id || active_round_id,
          plan_hash: liveSchedule ? liveSchedule.plan_hash : sessionSchedule.plan_hash,
          confirmed_phases: sessionSchedule.confirmed_phases || [],
          fresh_worker_per_task: liveSchedule ? Boolean(liveSchedule.fresh_worker_per_task) : Boolean(sessionSchedule.fresh_worker_per_task),
          confirmed_at: sessionSchedule.confirmed_at,
          roles: liveSchedule ? liveSchedule.schedule.roles : (sessionSchedule.approved_schedule?.roles || {})
        }
      : null,
    available_packs: runnablePacks,
    preset_templates: presetTemplates,
    router_status: live.router_status,
    router_address: live.router_address,
    router: live.router,
    seats: live.seats.map(seat => ({ ...seat, sync_status: syncState(seat.current_member, live.host_verified) })),
    unmanaged: live.unmanaged,
    reclaim_candidates: live.reclaim_candidates || [],
    pending_operations: Object.values(readPendingOps(runtimeDir).ops),
    handoffs: activeRecords(runtimeDir, "handoffs", ".state.json", record => record.stage !== "completed"),
    reviews: activeRecords(runtimeDir, "reviews", ".json", record => !record.summarized),
    ...(keepaliveSummary ? { keepalive: keepaliveSummary } : {})
  };
}
