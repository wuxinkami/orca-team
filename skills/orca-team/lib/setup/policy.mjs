import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import { loadEffectiveConfig } from "../config/routing.mjs";
import { normalizeTaskWorktreeConfig, validatePackManifest } from "../packs/manifest.mjs";
import { ensureStrategyDocsMaterialized, readExistingPackRoutingRaw, withRoutingLock } from "./routing-file.mjs";

function parseTriStateBoolean(value, flagName = "--fresh-worker-per-task") {
  if (value === undefined) return { provided: false, value: undefined };
  if (typeof value === "boolean") return { provided: true, value };
  const clean = String(value).trim().toLowerCase();
  if (clean === "true" || clean === "1" || clean === "on" || clean === "yes") return { provided: true, value: true };
  if (clean === "false" || clean === "0" || clean === "off" || clean === "no") return { provided: true, value: false };
  if (clean === "inherit" || clean === "default" || clean === "auto") return { provided: true, value: null };
  throw new OrcaTeamError(
    "ERR_INVALID_ARG",
    `Expected true, false, or inherit for ${flagName} (got "${value}").`,
    { value, flag: flagName }
  );
}

export function setupSetPolicy(options = {}) {
  return withRoutingLock(options, (target) => updatePolicy(options, target));
}

function updatePolicy({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  skillRoot = undefined,
  freshWorkerPerTask,
  allowMultiPm,
  worktreeMode,
  baseBranch,
  apply = false
}, target) {
  const { file: targetFile, packId: resolvedPackId } = target;
  const parsedFresh = parseTriStateBoolean(freshWorkerPerTask, "--fresh-worker-per-task");
  const parsedMultiPm = parseTriStateBoolean(allowMultiPm, "--allow-multi-pm");
  const hasWorktreeUpdate = worktreeMode !== undefined || baseBranch !== undefined;

  if (!parsedFresh.provided && !parsedMultiPm.provided && !hasWorktreeUpdate) {
    throw new OrcaTeamError(
      "ERR_MISSING_ARG",
      "setup set-policy requires at least one of --fresh-worker-per-task, --allow-multi-pm, --worktree-mode, or --base-branch."
    );
  }
  const beforeEff = loadEffectiveConfig({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    packId: resolvedPackId,
    skillRoot,
    allowUninitialized: true
  });

  const existingRaw = readExistingPackRoutingRaw(target, { homeDir, workspaceRoot, scope, skillRoot });
  const nextRaw = structuredClone(existingRaw);
  nextRaw.schema_version = 2;
  nextRaw.pack_id = resolvedPackId;
  delete nextRaw.active_pack;
  delete nextRaw.active_orchestration;
  nextRaw.roles = nextRaw.roles || {};

  if (parsedFresh.provided) {
    if (parsedFresh.value === null) {
      delete nextRaw.fresh_worker_per_task;
    } else {
      nextRaw.fresh_worker_per_task = parsedFresh.value;
    }
  }

  let nextTaskWorktree = beforeEff.task_worktree || { mode: "ask", base_branch: null };
  if (hasWorktreeUpdate) {
    const baseCfg = nextRaw.task_worktree
      ? normalizeTaskWorktreeConfig(nextRaw.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_ARG" })
      : { ...nextTaskWorktree };
    if (worktreeMode !== undefined) {
      const m = String(worktreeMode).trim().toLowerCase();
      if (m === "inherit" || m === "default") {
        baseCfg.mode = "ask";
      } else {
        baseCfg.mode = m;
      }
    }
    if (baseBranch !== undefined) {
      const b = String(baseBranch).trim();
      baseCfg.base_branch = (!b || b === "clear" || b === "none" || b === "null") ? null : b;
    }
    nextTaskWorktree = normalizeTaskWorktreeConfig(baseCfg, { field: "task_worktree", errorCode: "ERR_INVALID_ARG" });
    nextRaw.task_worktree = nextTaskWorktree;
  }

  let afterAllowMultiPm = Boolean(target.pack?.manifest?.allow_multi_pm);
  let nextManifest = null;
  if (parsedMultiPm.provided && parsedMultiPm.value !== null) {
    afterAllowMultiPm = parsedMultiPm.value;
    const baseManifest = structuredClone(target.pack.manifest);
    const devIssuer = baseManifest.claim_policy?.dev_phase_issuer_role || null;
    baseManifest.allow_multi_pm = afterAllowMultiPm;
    baseManifest.single_pm_scope = devIssuer && !afterAllowMultiPm ? "workspace" : null;
    if (baseManifest.claim_policy) {
      baseManifest.claim_policy.allow_pm_delegation = Boolean(devIssuer && afterAllowMultiPm);
    }
    nextManifest = validatePackManifest(baseManifest, resolvedPackId);
  }

  if (apply) {
    ensureStrategyDocsMaterialized(target, { sourcePack: target.pack });
    if (nextManifest) {
      const manifestPath = path.join(path.dirname(targetFile), "manifest.json");
      if (fs.existsSync(manifestPath)) {
        const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        const devIssuer = diskManifest.claim_policy?.dev_phase_issuer_role || null;
        diskManifest.allow_multi_pm = afterAllowMultiPm;
        diskManifest.single_pm_scope = devIssuer && !afterAllowMultiPm ? "workspace" : null;
        if (diskManifest.claim_policy) {
          diskManifest.claim_policy.allow_pm_delegation = Boolean(devIssuer && afterAllowMultiPm);
        }
        const validated = validatePackManifest(diskManifest, resolvedPackId);
        atomicWriteJson(manifestPath, validated);
      } else {
        atomicWriteJson(manifestPath, nextManifest);
      }
    }
    atomicWriteJson(targetFile, nextRaw);
  }

  const afterEffective = parsedFresh.provided
    ? (parsedFresh.value !== null ? parsedFresh.value : false)
    : beforeEff.fresh_worker_per_task;

  return {
    scope,
    pack_id: resolvedPackId,
    target_file: targetFile,
    applied: Boolean(apply),
    before_fresh_worker_per_task: beforeEff.fresh_worker_per_task,
    after_fresh_worker_per_task: afterEffective,
    stored_value: Object.hasOwn(nextRaw, "fresh_worker_per_task") ? nextRaw.fresh_worker_per_task : null,
    allow_multi_pm: afterAllowMultiPm,
    task_worktree: nextTaskWorktree
  };
}
