import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { confirmKickoffSchedule, labelUnmanaged, listRoster, parseScheduleInput, readRoster, reconcileRoster, resetWorkspaceRoster } from "../roster.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { listRounds, resolveWorkspacePackId } from "../domain/rounds.mjs";
import { resolveHomeCurrentBranch } from "../domain/worktrees.mjs";
import { workspaceConfig } from "./round.mjs";
import { buildKickoffPlan, setupSetRole } from "../setup.mjs";
import { routingTarget, withRoutingLock } from "../setup/routing-file.mjs";
import { SKILL_ROOT, getClient, resolveContext } from "./context.mjs";

export async function rosterCommand({ sub, flags, multi = {}, homeDir, context }) {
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
    const storedRoster = ctx ? readRoster(ctx.runtimeDir) : null;
    result = await buildKickoffPlan({
      skillRoot: SKILL_ROOT,
      homeDir,
      workspaceRoot,
      workspaceType: ctx?.workspace?.workspaceType || null,
      workspaceBranch: resolveHomeCurrentBranch(ctx?.workspace),
      orcaClient,
      liveRoster,
      storedRoster,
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
    } else if (sub === "kickoff-confirm") {
      const effective = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: false });
      const scheduleInput = parseScheduleInput({
        scheduleJson: flags["schedule-json"] || null,
        fromJsonPath: flags["from-json"] || null
      });
      const saveScope = flags["save-scope"] || null;
      if (saveScope && saveScope !== "global" && saveScope !== "workspace") {
        throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use --save-scope global or workspace.");
      }
      let touchedRoles = [];
      let policyPatch = undefined;
      if (saveScope && scheduleInput) {
        if (typeof scheduleInput.fresh_worker_per_task === "boolean") {
          policyPatch = scheduleInput.fresh_worker_per_task;
        }
        const rawRoles = scheduleInput.roles && typeof scheduleInput.roles === "object" ? scheduleInput.roles : scheduleInput;
        for (const [k, v] of Object.entries(rawRoles)) {
          if (["fresh_worker_per_task", "pack_id", "phase", "note", "user_reply", "worktree_choice", "base_branch"].includes(k)) continue;
          if (v && typeof v === "object") {
            touchedRoles.push(normalizeRoleKey(k, effective.pack));
          }
        }
      }
      result = confirmKickoffSchedule({
        runtimeDir: ctx.runtimeDir,
        workspace: ctx.workspace,
        homeDir,
        caller: ctx.caller,
        effective,
        pack: effective.pack,
        planHash: flags["plan-hash"] || null,
        scheduleInput,
        phase: flags.phase || null,
        note: flags["user-reply"] || flags.note || null,
        worktreeChoice: flags["worktree-choice"] || null,
        baseBranch: flags["base-branch"] || null,
        onValidatedBeforeWrite: (saveScope && (touchedRoles.length > 0 || policyPatch !== undefined))
          ? ({ canonical }) => {
              // Build routing patch DIRECTLY from the canonical normalized schedule so default_candidate, candidates & default_skills match 100%!
              let batchRoles = null;
              if (touchedRoles.length > 0) {
                batchRoles = {};
                for (const roleName of touchedRoles) {
                  const canonRole = canonical.schedule.roles?.[roleName];
                  if (!canonRole) continue;
                  const candMap = {};
                  for (const [cid, c] of Object.entries(canonRole.candidates || {})) {
                    candMap[cid] = {
                      enabled: c.enabled,
                      agent: c.agent,
                      model: c.model,
                      effort: c.effort,
                      surface: c.surface
                    };
                  }
                  batchRoles[roleName] = {
                    enabled: canonRole.enabled,
                    default_active: canonRole.default_active,
                    default_candidate: canonRole.default_candidate,
                    default_skills: canonRole.default_skills,
                    candidates: candMap
                  };
                }
              }
              const target = routingTarget({
                homeDir,
                workspaceRoot: ctx.workspace.workspaceRoot,
                scope: saveScope,
                packId: effective.pack.pack_id,
                skillRoot: SKILL_ROOT
              });
              const hadFileBefore = fs.existsSync(target.file);
              const priorBytes = hadFileBefore ? fs.readFileSync(target.file) : null;
              setupSetRole({
                homeDir,
                workspaceRoot: ctx.workspace.workspaceRoot,
                scope: saveScope,
                packId: effective.pack.pack_id,
                skillRoot: SKILL_ROOT,
                batchRoles,
                freshWorkerPerTask: policyPatch,
                apply: true
              });
              return {
                postSaveEffective: workspaceConfig(ctx, homeDir, effective.pack.pack_id, { allowUninitialized: false }),
                rollback: () => {
                  withRoutingLock({
                    homeDir,
                    workspaceRoot: ctx.workspace.workspaceRoot,
                    scope: saveScope,
                    packId: effective.pack.pack_id,
                    skillRoot: SKILL_ROOT,
                    apply: true
                  }, ({ file }) => {
                    if (hadFileBefore) {
                      const tmp = `${file}.rollback.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
                      fs.writeFileSync(tmp, priorBytes);
                      fs.renameSync(tmp, file);
                    } else {
                      fs.rmSync(file, { force: true });
                    }
                  });
                }
              };
            }
          : null
      });
    } else if (sub === "reset") {
      const seatIds = flags.seat ? String(flags.seat).split(",").map((s) => s.trim()).filter(Boolean) : [];
      result = await resetWorkspaceRoster({
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller,
        seatIds,
        roundId: flags.round || null,
        discardReadonly: Boolean(flags["discard-readonly"]),
        reason: flags.reason || "kickoff_reset",
        homeDir
      });
    } else {
      throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown roster subcommand "${sub}".`);
    }
  }
  return result;
}
