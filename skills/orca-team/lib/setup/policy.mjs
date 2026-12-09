import os from "node:os";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import { loadEffectiveConfig } from "../config/routing.mjs";
import { readExistingPackRoutingRaw, withRoutingLock } from "./routing-file.mjs";

function parseTriStateBoolean(value) {
  if (value === undefined) return { provided: false, value: undefined };
  if (typeof value === "boolean") return { provided: true, value };
  const clean = String(value).trim().toLowerCase();
  if (clean === "true" || clean === "1" || clean === "on" || clean === "yes") return { provided: true, value: true };
  if (clean === "false" || clean === "0" || clean === "off" || clean === "no") return { provided: true, value: false };
  if (clean === "inherit" || clean === "default" || clean === "auto") return { provided: true, value: null };
  throw new OrcaTeamError(
    "ERR_INVALID_ARG",
    `Expected true, false, or inherit for --fresh-worker-per-task (got "${value}").`,
    { value }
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
  apply = false
}, target) {
  const { file: targetFile, packId: resolvedPackId } = target;
  const parsed = parseTriStateBoolean(freshWorkerPerTask);
  if (!parsed.provided) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "setup set-policy requires --fresh-worker-per-task <true|false|inherit>.");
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

  if (parsed.value === null) {
    delete nextRaw.fresh_worker_per_task;
  } else {
    nextRaw.fresh_worker_per_task = parsed.value;
  }

  if (apply) {
    atomicWriteJson(targetFile, nextRaw);
  }

  const afterEffective =
    parsed.value !== null
      ? parsed.value
      : scope === "workspace"
        ? loadEffectiveConfig({ homeDir, workspaceRoot: null, packId: resolvedPackId, skillRoot, allowUninitialized: true }).fresh_worker_per_task
        : false;

  return {
    scope,
    pack_id: resolvedPackId,
    target_file: targetFile,
    applied: Boolean(apply),
    before_fresh_worker_per_task: beforeEff.fresh_worker_per_task,
    after_fresh_worker_per_task: afterEffective,
    stored_value: Object.hasOwn(nextRaw, "fresh_worker_per_task") ? nextRaw.fresh_worker_per_task : null
  };
}
