import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock } from "../core/lock-store.mjs";
import {
  assertInsideDir,
  assertProjectWriteNotGlobal,
  canonicalRoutingRoles,
  getConfigIndexPath,
  getGlobalConfigDir,
  getPackRoutingDir,
  getPackRoutingPath,
  getProjectConfigDir,
  inspectPackConfiguration,
  removeLegacyActivationDefaults,
  resolveConfiguredActivePack
} from "../config/routing.mjs";
import { BUILTIN_SKILL_ROOT, listOtherPackExclusiveRoles, loadBuiltinPack } from "../packs/registry.mjs";

export function configDirTarget({ homeDir = os.homedir(), workspaceRoot, scope = "global" }) {
  if (scope !== "workspace" && scope !== "global") throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use global or workspace scope.");
  let dir = getGlobalConfigDir(homeDir);
  if (scope === "workspace") {
    assertProjectWriteNotGlobal({ homeDir, workspaceRoot });
    if (!fs.statSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Workspace does not exist: "${workspaceRoot}".`);
    }
    dir = assertInsideDir(workspaceRoot, getProjectConfigDir(workspaceRoot));
  }
  return dir;
}

export function configIndexTarget(options = {}) {
  const { workspaceRoot = null, scope = "global" } = options;
  const baseDir = configDirTarget(options);
  const file = getConfigIndexPath(baseDir);
  if (scope === "workspace") assertInsideDir(workspaceRoot, file);
  return { baseDir, dir: baseDir, file };
}

export function resolveTargetPackId({ homeDir = os.homedir(), workspaceRoot = null, scope = "global", packId = null } = {}) {
  if (packId != null && String(packId).trim()) return String(packId).trim();
  const idx = resolveConfiguredActivePack({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null
  });
  return idx.active_pack || "default";
}

export function routingTarget({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  packId = null,
  skillRoot = BUILTIN_SKILL_ROOT
} = {}) {
  const baseDir = configDirTarget({ homeDir, workspaceRoot, scope });
  const resolvedPackId = resolveTargetPackId({ homeDir, workspaceRoot, scope, packId });
  const pack = loadBuiltinPack(resolvedPackId, { skillRoot });
  const dir = getPackRoutingDir(baseDir, pack.pack_id);
  const file = getPackRoutingPath(baseDir, pack.pack_id);
  const configFile = getConfigIndexPath(baseDir);
  if (scope === "workspace") {
    assertInsideDir(workspaceRoot, path.join(baseDir, "packs"));
    assertInsideDir(workspaceRoot, dir);
    assertInsideDir(workspaceRoot, file);
    assertInsideDir(workspaceRoot, configFile);
  }
  return { baseDir, dir, file, configFile, pack, packId: pack.pack_id };
}

export function withRoutingLock(options, update) {
  const target = routingTarget(options);
  if (!options.apply) return update(target);
  const lock = acquireWorkspaceLock(target.baseDir);
  try {
    return update(target);
  } finally {
    lock.release();
  }
}

export function withConfigIndexLock(options, update) {
  const target = configIndexTarget(options);
  if (!options.apply) return update(target);
  const lock = acquireWorkspaceLock(target.baseDir);
  try {
    return update(target);
  } finally {
    lock.release();
  }
}

export function readExistingPackRoutingRaw(target, { homeDir = os.homedir(), workspaceRoot = null, scope = "global", skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  if (fs.existsSync(target.file)) {
    const raw = JSON.parse(fs.readFileSync(target.file, "utf8"));
    return {
      ...raw,
      schema_version: raw.schema_version || 2,
      pack_id: target.packId,
      roles: raw.roles || {}
    };
  }
  const inspected = inspectPackConfiguration({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    packId: target.packId,
    skillRoot
  });
  const legacyLayer = scope === "workspace" ? inspected.workspace_layer : inspected.global_layer;
  if (legacyLayer?.format === "legacy_v1" && legacyLayer.data) {
    const legacyCopy = structuredClone(legacyLayer.data);
    removeLegacyActivationDefaults(legacyCopy, scope);
    const excluded = listOtherPackExclusiveRoles(target.pack, { skillRoot });
    const filteredRoles = Object.fromEntries(
      Object.entries(legacyCopy.roles || {}).filter(([k]) => !excluded.has(k))
    );
    const migrated = {
      schema_version: 2,
      pack_id: target.packId,
      roles: canonicalRoutingRoles(filteredRoles, target.pack)
    };
    if (legacyCopy.fresh_worker_per_task !== undefined) {
      migrated.fresh_worker_per_task = Boolean(legacyCopy.fresh_worker_per_task);
    }
    if (Array.isArray(legacyCopy.disabled_orchestrations) && legacyCopy.disabled_orchestrations.length > 0) {
      migrated.disabled_orchestrations = [...legacyCopy.disabled_orchestrations];
    }
    return migrated;
  }
  return { schema_version: 2, pack_id: target.packId, roles: {} };
}

export function initialRouting({ homeDir = os.homedir(), scope = "global", pack = null, packId = null, skillRoot = BUILTIN_SKILL_ROOT }) {
  const loadedPack = pack || loadBuiltinPack(packId || "default", { skillRoot });
  const globalStatus = inspectPackConfiguration({ homeDir, workspaceRoot: null, packId: loadedPack.pack_id, skillRoot });
  if (scope === "workspace" && globalStatus.configured) {
    return { schema_version: 2, pack_id: loadedPack.pack_id, roles: {} };
  }
  const tpl = JSON.parse(fs.readFileSync(path.join(skillRoot, "templates", "routing.example.json"), "utf8"));
  const tplRoles = canonicalRoutingRoles(tpl.roles || {}, loadedPack);
  const packRoles = {};
  for (const roleName of Object.keys(loadedPack.roles)) {
    if (tplRoles[roleName]) {
      packRoles[roleName] = structuredClone(tplRoles[roleName]);
    }
  }
  return {
    schema_version: 2,
    pack_id: loadedPack.pack_id,
    fresh_worker_per_task: Boolean(tpl.fresh_worker_per_task),
    roles: packRoles
  };
}
