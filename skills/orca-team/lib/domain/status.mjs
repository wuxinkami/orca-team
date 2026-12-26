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
import { listPresetPacks, listRunnablePacks, loadPackForPreview, loadPresetPack } from "../packs/registry.mjs";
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

function slimRoundConfirmation(conf, activePackId, activeRoundId) {
  if (!conf || typeof conf !== "object") return null;
  return {
    confirmation_id: conf.confirmation_id || null,
    pack_id: conf.pack_id || activePackId,
    round_id: conf.round_id || activeRoundId,
    plan_hash: conf.plan_hash || null,
    confirmed_phases: conf.confirmed_phases || [],
    fresh_worker_per_task: Boolean(conf.fresh_worker_per_task),
    worktree_choice: conf.worktree_choice || "local",
    base_branch: conf.base_branch || null,
    confirmed_at: conf.confirmed_at || null
  };
}

function slimSessionScheduleRoles(roles) {
  if (!roles || typeof roles !== "object") return {};
  const out = {};
  for (const [roleName, roleObj] of Object.entries(roles)) {
    if (!roleObj || typeof roleObj !== "object" || roleObj.enabled === false) continue;
    const cands = {};
    for (const [cid, c] of Object.entries(roleObj.candidates || {})) {
      if (!c || typeof c !== "object" || c.enabled === false) continue;
      cands[cid] = {
        agent: c.agent,
        ...(c.model ? { model: c.model } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
        ...(c.surface ? { surface: c.surface } : {})
      };
    }
    out[roleName] = {
      default_active: Boolean(roleObj.default_active),
      default_candidate: roleObj.default_candidate || null,
      ...(Array.isArray(roleObj.default_skills) && roleObj.default_skills.length > 0
        ? { default_skills: roleObj.default_skills }
        : {}),
      candidates: cands
    };
  }
  return out;
}

function slimMemberForStatus(mem) {
  if (!mem || typeof mem !== "object") return null;
  return {
    member_id: mem.member_id,
    seat_id: mem.seat_id || null,
    managed: Boolean(mem.managed),
    ...(mem.origin ? { origin: mem.origin } : {}),
    gen: mem.gen ?? null,
    role: mem.role,
    ...(mem.candidate_id ? { candidate_id: mem.candidate_id } : {}),
    agent: mem.agent || null,
    ...(mem.model ? { model: mem.model } : {}),
    ...(mem.effort ? { effort: mem.effort } : {}),
    surface: mem.surface || "terminal",
    address: mem.address || null,
    ...(mem.orca_session_id ? { orca_session_id: mem.orca_session_id } : {}),
    ...(mem.provider_session_id ? { provider_session_id: mem.provider_session_id } : {}),
    ...(mem.pane_key ? { pane_key: mem.pane_key } : {}),
    ...(mem.worktree_id ? { worktree_id: mem.worktree_id } : {}),
    ...(mem.worktree_path ? { worktree_path: mem.worktree_path } : {}),
    ...(mem.worktree_branch ? { worktree_branch: mem.worktree_branch } : {}),
    session_ref: mem.session_ref || null,
    status: mem.status,
    ...(Object.hasOwn(mem, "live_on_host") ? { live_on_host: Boolean(mem.live_on_host) } : {}),
    ...(mem.live_session_ref ? { live_session_ref: mem.live_session_ref } : {}),
    ...(mem.live_orca_session_id ? { live_orca_session_id: mem.live_orca_session_id } : {})
  };
}

export function slimRosterSeat(seat) {
  return {
    seat_id: seat.seat_id,
    role: seat.role,
    display_name: seat.display_name || seat.role,
    ...(seat.pack_id ? { pack_id: seat.pack_id } : {}),
    ...(seat.seat_role_tier ? { seat_role_tier: seat.seat_role_tier } : {}),
    task_id: seat.task_id ?? null,
    ...(seat.spec_path ? { spec_path: seat.spec_path } : {}),
    ...(seat.worktree_id ? { worktree_id: seat.worktree_id } : {}),
    ...(seat.worktree_path ? { worktree_path: seat.worktree_path } : {}),
    ...(seat.worktree_branch ? { worktree_branch: seat.worktree_branch } : {}),
    current_member_id: seat.current_member_id ?? null,
    next_gen: seat.next_gen ?? 1,
    handoff_id: seat.handoff_id ?? null,
    current_member: slimMemberForStatus(seat.current_member)
  };
}

function slimHandoffRecord(record) {
  return {
    handoff_id: record.handoff_id,
    stage: record.stage,
    ...(record.target_kind ? { target_kind: record.target_kind } : {}),
    seat_id: record.seat_id || null,
    ...(record.role ? { role: record.role } : {}),
    ...(record.task_id ? { task_id: record.task_id } : {}),
    old_member_id: record.old_member_id || null,
    ...(record.new_member_id ? { new_member_id: record.new_member_id } : {}),
    ...(record.no_reopen ? { no_reopen: true } : {}),
    updated_at: record.updated_at || null
  };
}

function slimSeatForStatus(seat, syncStatus) {
  return {
    ...slimRosterSeat(seat),
    sync_status: syncStatus
  };
}

export async function teamStatus({
  workspace,
  runtimeDir,
  orcaClient,
  pack,
  effective = null,
  activePackSource = null,
  activeStrategyScope = null,
  homeDir = null,
  includeClosed = false,
  verbose = false
}) {
  let live;
  try {
    live = await listRoster({ workspace, runtimeDir, orcaClient, pack, includeClosed });
  } catch (error) {
    if (!["ERR_HOST_UNAVAILABLE", "ERR_ORCA_CLI_FAILED", "ERR_ORCA_INVALID_JSON"].includes(error.code)) throw error;
    // Keep the roster visible, with no claims about liveness or reclaim.
    live = await listRoster({ workspace, runtimeDir, pack, includeClosed });
  }
  const stored = readRoster(runtimeDir);
  const active_round_id = stored?.active_round_id || null;
  const round = stored?.rounds?.[active_round_id];
  const activePackId = pack?.pack_id || round?.pack_id || null;
  const rawActiveRound = round ? { ...round, member_count: roundParticipants(stored, active_round_id).length } : null;
  const activeRound = rawActiveRound
    ? (verbose || !rawActiveRound.kickoff_confirmation
        ? rawActiveRound
        : {
            ...rawActiveRound,
            kickoff_confirmation: slimRoundConfirmation(rawActiveRound.kickoff_confirmation, activePackId, active_round_id)
          })
    : null;
  const runnablePacks = listRunnablePacks({ homeDir: homeDir || undefined, workspaceRoot: workspace?.workspaceRoot || null });
  const presetTemplates = listPresetPacks();
  const configuredPackIds = new Set(runnablePacks.map((p) => p.pack_id));
  const expandPackRoles = (packId, isPreset) => {
    try {
      const loaded = isPreset
        ? loadPresetPack(packId)
        : loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot: workspace?.workspaceRoot || null });
      return loaded?.manifest?.roles || loaded?.roles || null;
    } catch {
      return null;
    }
  };
  const availablePacksOut = verbose
    ? runnablePacks.map((p) => ({ ...p, configured: true, roles: expandPackRoles(p.pack_id, false) }))
    : runnablePacks.map((p) => ({ pack_id: p.pack_id, source: p.source, configured: true }));
  const presetTemplatesOut = verbose
    ? presetTemplates.map((p) => ({ ...p, configured: configuredPackIds.has(p.pack_id), roles: expandPackRoles(p.pack_id, true) }))
    : presetTemplates.map((p) => ({ pack_id: p.pack_id, source: p.source, configured: configuredPackIds.has(p.pack_id) }));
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
          roles: verbose
            ? (liveSchedule ? liveSchedule.schedule.roles : (sessionSchedule.approved_schedule?.roles || {}))
            : slimSessionScheduleRoles(liveSchedule ? liveSchedule.schedule.roles : (sessionSchedule.approved_schedule?.roles || {}))
        }
      : null,
    available_packs: availablePacksOut,
    preset_templates: presetTemplatesOut,
    router_status: live.router_status,
    router_address: live.router_address,
    router: live.router,
    total_seat_count: live.total_seat_count,
    archived_seat_count: live.archived_seat_count,
    omitted_vacant_seat_count: live.omitted_vacant_seat_count,
    seats: live.seats.map((seat) => {
      const sync = syncState(seat.current_member, live.host_verified);
      return verbose ? { ...seat, sync_status: sync } : slimSeatForStatus(seat, sync);
    }),
    unmanaged: live.unmanaged,
    reclaim_candidates: live.reclaim_candidates || [],
    pending_operations: Object.values(readPendingOps(runtimeDir).ops),
    handoffs: activeRecords(runtimeDir, "handoffs", ".state.json", record => record.stage !== "completed")
      .map(record => (verbose ? record : slimHandoffRecord(record))),
    reviews: activeRecords(runtimeDir, "reviews", ".json", record => !record.summarized),
    ...(keepaliveSummary ? { keepalive: keepaliveSummary } : {})
  };
}
