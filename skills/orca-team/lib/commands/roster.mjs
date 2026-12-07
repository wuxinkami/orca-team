import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { labelUnmanaged, listRoster, reconcileRoster } from "../roster.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { listRounds, resolveWorkspacePackId } from "../domain/rounds.mjs";
import { workspaceConfig } from "./round.mjs";
import { buildKickoffPlan } from "../setup.mjs";
import { SKILL_ROOT, getClient, resolveContext } from "./context.mjs";

export async function rosterCommand({ sub, flags, homeDir, context }) {
  let result;
  if (sub === "kickoff-plan") {
    let orcaClient = null;
    let workspaceRoot = flags.workspace ? path.resolve(flags.workspace) : null;
    let liveRoster = null;
    let ctx;
    try {
      ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: false });
      orcaClient = ctx.orcaClient;
      workspaceRoot = ctx.workspace.workspaceRoot;
      liveRoster = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    } catch {
      try { orcaClient = getClient(homeDir); } catch { orcaClient = null; }
    }
    const resolved = ctx ? resolveWorkspacePackId({ runtimeDir: ctx.runtimeDir, explicitPackId: flags.pack }) : null;
    const history = ctx ? listRounds({ runtimeDir: ctx.runtimeDir }) : null;
    result = await buildKickoffPlan({
      skillRoot: SKILL_ROOT,
      homeDir,
      workspaceRoot,
      orcaClient,
      liveRoster,
      packId: resolved?.packId ?? flags.pack,
      packSource: resolved?.source === "config" ? null : resolved?.source,
      round: history?.rounds.find(item => item.round_id === history.active_round_id)
    });
    if (flags.markdown && !flags.json) {
      console.log(result.markdown_plan);
      return;
    }
  } else {
    const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: sub !== "list" });
    const pack = (sub === "list" || flags.role) ? workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: true }).pack : null;
    const role = flags.role ? normalizeRoleKey(flags.role, pack) : null;
    if (sub === "list") {
      result = await listRoster({
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        pack,
        role,
        taskId: flags.task || null,
        specPath: flags.spec || null
      });
    } else if (sub === "label-unmanaged") {
      result = await labelUnmanaged({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller,
        address: flags.address,
        pack,
        role,
        taskId: flags.task || null,
        note: flags.note || null
      });
    } else if (sub === "reconcile") {
      result = await reconcileRoster({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller
      });
    } else {
      throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown roster subcommand "${sub}".`);
    }
  }
  return result;
}
