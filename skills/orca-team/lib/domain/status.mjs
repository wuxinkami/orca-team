import fs from "node:fs";
import path from "node:path";
import { readJsonIfExists } from "../core/lock-store.mjs";
import { sessionRefsMatch } from "../orca/identity.mjs";
import { readPendingOps } from "../runtime/intents.mjs";
import { readWriteClaims } from "../runtime/claim-store.mjs";
import { listRoster } from "./roster.mjs";
import { listBuiltinPacks } from "../packs/registry.mjs";
import { listRounds } from "./rounds.mjs";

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

export async function teamStatus({ workspace, runtimeDir, orcaClient, pack, activePackSource = null }) {
  const live = await listRoster({ workspace, runtimeDir, orcaClient });
  const { active_round_id, rounds } = listRounds({ runtimeDir });
  const activeRound = rounds.find(round => round.round_id === active_round_id) || null;
  return {
    workspace_key: workspace.key,
    active_pack: pack.pack_id,
    active_pack_source: activePackSource ?? activeRound?.pack_source ?? "config",
    active_round: activeRound,
    session_log_path: activeRound?.session_log_path ?? null,
    available_packs: listBuiltinPacks(),
    secretary: live.secretary,
    seats: live.seats.map(seat => ({ ...seat, sync_status: syncState(seat.current_member, live.host_verified) })),
    unmanaged: live.unmanaged,
    active_claims: Object.values(readWriteClaims(runtimeDir).claims).filter(claim =>
      claim.status === "active" || claim.status === "handoff_locked"),
    pending_operations: Object.values(readPendingOps(runtimeDir).ops),
    handoffs: activeRecords(runtimeDir, "handoffs", ".state.json", record => record.stage !== "completed"),
    reviews: activeRecords(runtimeDir, "reviews", ".json", record => !record.summarized)
  };
}
