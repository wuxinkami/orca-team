import { loadEffectiveConfig } from "../config/routing.mjs";
import { OrcaTeamError } from "../core/errors.mjs";
import { listRounds, resolveWorkspacePackId, startRound } from "../domain/rounds.mjs";
import { callerMatchesRecord } from "../orca/identity.mjs";
import { readRoster } from "../runtime/roster-store.mjs";
import { resolveContext } from "./context.mjs";

export function workspaceConfig(ctx, homeDir, explicitPackId, { allowUninitialized = false } = {}) {
  const resolved = resolveWorkspacePackId({ runtimeDir: ctx.runtimeDir, explicitPackId });
  const config = loadEffectiveConfig({
    homeDir,
    workspaceRoot: ctx.workspace.workspaceRoot,
    packId: resolved.packId,
    allowUninitialized,
    runtimeDir: ctx.runtimeDir
  });
  return { ...config, active_pack_source: resolved.source === "config" ? config.active_pack_source : resolved.source };
}

// A new round does not change the policy of a seat that is still working.
export function callerSeatPackId(ctx) {
  const roster = readRoster(ctx.runtimeDir);
  for (const seat of Object.values(roster?.seats || {})) {
    const member = roster.members[seat.current_member_id];
    if (member?.status === "active" && callerMatchesRecord(ctx.caller, member)) return seat.pack_id ?? null;
  }
  return null;
}

export async function roundCommand({ sub, flags, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: sub !== "list" });
  if (sub === "list") return listRounds({ runtimeDir: ctx.runtimeDir });
  // A new round without --pack follows configured active_pack, and ONLY configured packs may be used.
  const { pack, disabled_orchestrations } = loadEffectiveConfig({
    homeDir,
    workspaceRoot: ctx.workspace.workspaceRoot,
    packId: flags.pack,
    allowUninitialized: false,
    runtimeDir: ctx.runtimeDir
  });
  if (disabled_orchestrations.includes(pack.pack_id)) {
    throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `The selected pack "${pack.pack_id}" is disabled.`);
  }
  return startRound({ runtimeDir: ctx.runtimeDir, workspace: ctx.workspace, caller: ctx.caller, pack,
    packSource: flags.pack !== undefined ? "round" : "config", title: flags.title || null, homeDir });
}
