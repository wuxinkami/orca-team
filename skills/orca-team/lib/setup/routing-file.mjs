import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteFile, atomicWriteJson } from "../core/lock-store.mjs";
import {
  assertInsideDir,
  assertProjectWriteNotGlobal,
  canonicalRoutingRoles,
  getConfigIndexPath,
  getGlobalConfigDir,
  getOrchestrationsDir,
  getPackRoutingDir,
  getPackRoutingPath,
  getProjectConfigDir,
  inspectPackConfiguration,
  readLegacyRoutingPrefill,
  resolveConfiguredActivePack,
  scanForbiddenProjectKeys,
  validateRoleAliases
} from "../config/routing.mjs";
import { normalizeAgentModelEffort, normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { SECRETARY_ALLOWED_SKILLS, validateSkillName } from "../protocol/skills.mjs";
import { isPackId, normalizeTaskWorktreeConfig, validatePackManifest } from "../packs/manifest.mjs";
import { BUILTIN_SKILL_ROOT, loadPackForPreview, loadPackFromDirectory } from "../packs/registry.mjs";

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
  const pack = loadPackForPreview(resolvedPackId, { homeDir, workspaceRoot, skillRoot });
  const dir = getPackRoutingDir(baseDir, pack.pack_id);
  const file = getPackRoutingPath(baseDir, pack.pack_id);
  const configFile = getConfigIndexPath(baseDir);
  if (scope === "workspace") {
    assertInsideDir(workspaceRoot, getOrchestrationsDir(baseDir));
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

/**
 * Ensures the target `.agents/orca-team/orchestrations/<packId>/` directory contains
 * a complete strategy document set (`manifest.json`, `orchestration.md`, `roles/*.md`)
 * copied from `sourcePack` when not yet materialized.
 */
export function ensureStrategyDocsMaterialized(target, { sourcePack = target.pack } = {}) {
  const manifestDest = path.join(target.dir, "manifest.json");
  if (fs.existsSync(manifestDest)) return [];
  const written = [];
  const rolesDir = path.join(target.dir, sourcePack.manifest.roles_dir || "roles");
  fs.mkdirSync(rolesDir, { recursive: true });

  const orchDest = path.join(target.dir, sourcePack.manifest.orchestration_file || "orchestration.md");
  atomicWriteFile(orchDest, fs.readFileSync(sourcePack.orchestration_path, "utf8"));
  written.push(orchDest);

  for (const [, roleDef] of Object.entries(sourcePack.roles || {})) {
    const roleDest = path.join(rolesDir, roleDef.file);
    atomicWriteFile(roleDest, fs.readFileSync(roleDef.path, "utf8"));
    written.push(roleDest);
  }
  const cleanManifest = JSON.parse(fs.readFileSync(path.join(sourcePack.pack_dir, "manifest.json"), "utf8"));
  atomicWriteJson(manifestDest, cleanManifest);
  written.push(manifestDest);
  return written;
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
  // When initializing a complete project folder for an already-configured global strategy, inherit global routing as base!
  if (scope === "workspace") {
    const globalInspected = inspectPackConfiguration({ homeDir, workspaceRoot: null, packId: target.packId, skillRoot });
    if (globalInspected.global_layer?.data) {
      return {
        ...structuredClone(globalInspected.global_layer.data),
        schema_version: 2,
        pack_id: target.packId,
        roles: structuredClone(globalInspected.global_layer.data.roles || {})
      };
    }
  }
  // Read-only legacy prefill (old packs/<id>/routing.json or v1 flat routing.json)
  const legacy = readLegacyRoutingPrefill({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    scope,
    packId: target.packId,
    pack: target.pack,
    skillRoot
  });
  if (legacy?.data) {
    const migrated = {
      schema_version: 2,
      pack_id: target.packId,
      roles: canonicalRoutingRoles(legacy.data.roles || {}, target.pack)
    };
    if (legacy.data.fresh_worker_per_task !== undefined) {
      migrated.fresh_worker_per_task = Boolean(legacy.data.fresh_worker_per_task);
    }
    if (Array.isArray(legacy.data.disabled_orchestrations) && legacy.data.disabled_orchestrations.length > 0) {
      migrated.disabled_orchestrations = [...legacy.data.disabled_orchestrations];
    }
    return migrated;
  }
  return {
    schema_version: 2,
    pack_id: target.packId,
    roles: {}
  };
}

export function initialRouting({ homeDir = os.homedir(), workspaceRoot = null, scope = "global", pack = null, packId = null, skillRoot = BUILTIN_SKILL_ROOT }) {
  const loadedPack = pack || loadPackForPreview(packId || "default", { homeDir, workspaceRoot, skillRoot });
  // 1. If initializing a project strategy and global strategy exists, clone global complete routing!
  if (scope === "workspace") {
    const globalInspected = inspectPackConfiguration({ homeDir, workspaceRoot: null, packId: loadedPack.pack_id, skillRoot });
    if (globalInspected.global_layer?.data) {
      return {
        ...structuredClone(globalInspected.global_layer.data),
        schema_version: 2,
        pack_id: loadedPack.pack_id
      };
    }
  }
  // 2. Check legacy prefill in target scope before falling back to preset routing.example.json
  const legacy = readLegacyRoutingPrefill({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    scope,
    packId: loadedPack.pack_id,
    pack: loadedPack,
    skillRoot
  });
  if (legacy?.data && Object.keys(legacy.data.roles || {}).length > 0) {
    return {
      schema_version: 2,
      pack_id: loadedPack.pack_id,
      ...(legacy.data.fresh_worker_per_task !== undefined ? { fresh_worker_per_task: Boolean(legacy.data.fresh_worker_per_task) } : {}),
      roles: canonicalRoutingRoles(legacy.data.roles || {}, loadedPack)
    };
  }
  // 3. Preset routing.example.json defaults
  const tplPath = path.join(skillRoot, "templates", "routing.example.json");
  const tpl = fs.existsSync(tplPath) ? JSON.parse(fs.readFileSync(tplPath, "utf8")) : { roles: {} };
  const tplRoles = canonicalRoutingRoles(tpl.roles || {}, loadedPack);
  const packRoles = {};
  for (const roleName of Object.keys(loadedPack.roles)) {
    if (tplRoles[roleName]) {
      packRoles[roleName] = structuredClone(tplRoles[roleName]);
    } else {
      packRoles[roleName] = {
        enabled: true,
        default_candidate: "codex",
        default_skills: [],
        candidates: { codex: { enabled: true, agent: "codex" } }
      };
    }
  }
  return {
    schema_version: 2,
    pack_id: loadedPack.pack_id,
    fresh_worker_per_task: Boolean(tpl.fresh_worker_per_task),
    roles: packRoles
  };
}

function normalizePublishedRouting(rawRouting, manifest) {
  const rolesOut = {};
  const packShim = { manifest, roles: manifest.roles };
  validateRoleAliases(rawRouting?.roles || {}, { packId: manifest.pack_id }, packShim);
  const rawRoles = canonicalRoutingRoles(rawRouting?.roles || {}, packShim);
  for (const [roleName] of Object.entries(manifest.roles)) {
    const r = rawRoles[roleName];
    if (!r || typeof r !== "object") {
      throw new OrcaTeamError("ERR_INVALID_CONFIG", `Routing for role "${roleName}" is required when publishing strategy "${manifest.pack_id}".`, {
        packId: manifest.pack_id,
        role: roleName
      });
    }
    const skills = Array.isArray(r.default_skills)
      ? Array.from(new Set(r.default_skills.map((s) => validateSkillName(String(s).trim()))))
      : [];
    if (roleName === "secretary") {
      const forbidden = skills.filter((s) => !SECRETARY_ALLOWED_SKILLS.has(s));
      if (forbidden.length > 0) {
        throw new OrcaTeamError("ERR_SECRETARY_SKILL_FORBIDDEN", `Secretary cannot bind non-Orca skills: ${forbidden.join(", ")}.`, { forbidden });
      }
    }
    const candsOut = {};
    const candEntries = Object.entries(r.candidates || {});
    if (candEntries.length === 0) {
      throw new OrcaTeamError("ERR_INVALID_CONFIG", `Role "${roleName}" must have at least one candidate.`, { role: roleName });
    }
    for (const [cid, c] of candEntries) {
      const agent = String(c?.agent || "").trim();
      const enabled = c?.enabled !== false;
      let model = c?.model ? String(c.model).trim() : null;
      let effort = c?.effort ? String(c.effort).trim() : null;
      const surface = normalizeSurface(c?.surface);
      if (enabled) {
        if (!agent) throw new OrcaTeamError("ERR_MISSING_AGENT", `Candidate "${roleName}.${cid}" requires an agent ID.`);
        const validated = validateLaunchPreferences({ agent, surface, model: model || undefined, effort: effort || undefined });
        model = validated.model;
        effort = validated.effort;
      } else if (agent) {
        const norm = normalizeAgentModelEffort({ agent, model, effort });
        model = norm.model;
        effort = norm.effort;
      }
      const cleanCand = { enabled, agent };
      if (model) cleanCand.model = model;
      if (effort) cleanCand.effort = effort;
      if (surface) cleanCand.surface = surface;
      candsOut[cid] = cleanCand;
    }
    const defaultCand = r.default_candidate && Object.hasOwn(candsOut, r.default_candidate)
      ? r.default_candidate
      : Object.keys(candsOut)[0];
    const roleEntry = {
      enabled: r.enabled !== false,
      default_active: r.default_active !== undefined ? Boolean(r.default_active) : Boolean((manifest.default_active_roles || []).includes(roleName)),
      default_candidate: defaultCand,
      default_skills: skills,
      candidates: candsOut
    };
    const dr = r.default_review || r.default_dual_review || null;
    if (dr && typeof dr === "object" && Array.isArray(dr.participants) && dr.participants.length > 0) {
      roleEntry.default_review = {
        lead: dr.lead && Object.hasOwn(candsOut, dr.lead) ? dr.lead : dr.participants[0],
        participants: dr.participants.filter((pid) => Object.hasOwn(candsOut, pid))
      };
    }
    rolesOut[roleName] = roleEntry;
  }
  const normalizedTaskWorktree = rawRouting?.task_worktree !== undefined
    ? normalizeTaskWorktreeConfig(rawRouting.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_CONFIG" })
    : (manifest.task_worktree ? normalizeTaskWorktreeConfig(manifest.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_CONFIG" }) : null);
  return {
    schema_version: 2,
    pack_id: manifest.pack_id,
    fresh_worker_per_task: Boolean(rawRouting?.fresh_worker_per_task),
    ...(normalizedTaskWorktree ? { task_worktree: normalizedTaskWorktree } : {}),
    roles: rolesOut
  };
}

/**
 * Validates and atomically publishes a complete strategy folder (`manifest.json`,
 * `orchestration.md`, `roles/*.md`, `routing.json`) into `<target>/.agents/orca-team/orchestrations/<packId>/`.
 * Preserves any prior valid folder intact if validation or staging fails.
 */
export function publishStrategyFolder({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  strategySpec,
  apply = false
} = {}) {
  if (!strategySpec || typeof strategySpec !== "object") {
    throw new OrcaTeamError("ERR_INVALID_ARG", "publishStrategyFolder requires a strategy specification object.");
  }
  const baseDir = configDirTarget({ homeDir, workspaceRoot, scope });
  const packId = String(strategySpec.pack_id || strategySpec.manifest?.pack_id || "").trim();
  if (!isPackId(packId)) {
    throw new OrcaTeamError("ERR_INVALID_PACK_MANIFEST", `Invalid strategy pack_id "${packId}".`, { packId });
  }
  const rawManifest = structuredClone(strategySpec.manifest || {});
  rawManifest.pack_id = packId;
  rawManifest.schema_version = rawManifest.schema_version || 1;
  rawManifest.orchestration_file = "orchestration.md";
  rawManifest.roles_dir = "roles";
  const manifest = validatePackManifest(rawManifest, packId);

  const orchMd = String(strategySpec.orchestration_md ?? "").trim();
  if (!orchMd) {
    throw new OrcaTeamError("ERR_INVALID_PACK_MANIFEST", `Strategy "${packId}" requires non-empty orchestration.md content.`, { packId, field: "orchestration_md" });
  }
  const rolesMd = strategySpec.roles_md || {};
  const roleBodies = {};
  for (const [roleName] of Object.entries(manifest.roles)) {
    const md = String(rolesMd[roleName] ?? "").trim();
    if (!md) {
      throw new OrcaTeamError("ERR_INVALID_PACK_MANIFEST", `Role "${roleName}" in strategy "${packId}" requires non-empty roles/${roleName}.md content.`, {
        packId,
        role: roleName,
        field: `roles_md.${roleName}`
      });
    }
    roleBodies[roleName] = md + "\n";
  }

  const normalizedRouting = normalizePublishedRouting(strategySpec.routing, manifest);

  const orchRoot = getOrchestrationsDir(baseDir);
  const targetDir = path.join(orchRoot, packId);
  if (scope === "workspace") {
    assertInsideDir(workspaceRoot, orchRoot);
    assertInsideDir(workspaceRoot, targetDir);
    scanForbiddenProjectKeys(rawManifest, path.join(targetDir, "manifest.json"));
    scanForbiddenProjectKeys(normalizedRouting, path.join(targetDir, "routing.json"));
  }

  const plannedFiles = [
    path.join(targetDir, "manifest.json"),
    path.join(targetDir, "orchestration.md"),
    path.join(targetDir, "routing.json"),
    ...Object.keys(manifest.roles).map((r) => path.join(targetDir, "roles", `${r}.md`))
  ];
  const existedBefore = fs.existsSync(targetDir);

  if (!apply) {
    return {
      scope,
      pack_id: packId,
      target_dir: targetDir,
      applied: false,
      overwrote_existing: existedBefore,
      planned_writes: plannedFiles
    };
  }

  const lock = acquireWorkspaceLock(baseDir);
  try {
    fs.mkdirSync(orchRoot, { recursive: true });
    const nonce = `${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const stagingDir = path.join(orchRoot, `.staging_${packId}_${nonce}`);
    const backupDir = path.join(orchRoot, `.backup_${packId}_${nonce}`);

    fs.mkdirSync(path.join(stagingDir, "roles"), { recursive: true });
    try {
      atomicWriteJson(path.join(stagingDir, "manifest.json"), rawManifest);
      atomicWriteFile(path.join(stagingDir, "orchestration.md"), orchMd + "\n");
      for (const [roleName, content] of Object.entries(roleBodies)) {
        atomicWriteFile(path.join(stagingDir, "roles", `${roleName}.md`), content);
      }
      atomicWriteJson(path.join(stagingDir, "routing.json"), normalizedRouting);

      // Verify staged complete strategy folder BEFORE swapping it live!
      loadPackFromDirectory(stagingDir, packId, { source: scope, boundaryRoot: orchRoot, requireRouting: true });

      let movedOldToBackup = false;
      try {
        if (fs.existsSync(targetDir)) {
          fs.renameSync(targetDir, backupDir);
          movedOldToBackup = true;
        }
        fs.renameSync(stagingDir, targetDir);
      } catch (swapErr) {
        if (movedOldToBackup && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
          try { fs.renameSync(backupDir, targetDir); } catch { /* best-effort rollback */ }
        }
        throw swapErr;
      } finally {
        if (fs.existsSync(backupDir)) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } finally {
      if (fs.existsSync(stagingDir)) {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    // Ensure global config.json exists on first publish when none exists yet
    const configFile = getConfigIndexPath(baseDir);
    const written = [...plannedFiles];
    if (scope === "global" && !fs.existsSync(configFile)) {
      atomicWriteJson(configFile, { schema_version: 2, active_pack: packId });
      written.push(configFile);
    }

    return {
      scope,
      pack_id: packId,
      target_dir: targetDir,
      target_file: path.join(targetDir, "routing.json"),
      applied: true,
      overwrote_existing: existedBefore,
      written
    };
  } finally {
    lock.release();
  }
}
