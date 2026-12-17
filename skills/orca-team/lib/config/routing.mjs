import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeRealpath } from "../core/paths.mjs";
import { OrcaTeamError } from "../core/errors.mjs";
import { writeExclusiveFile } from "../core/lock-store.mjs";
import { isPackId } from "../packs/manifest.mjs";
import { isKeepaliveActive, mergeKeepaliveConfigs, normalizeKeepaliveConfig } from "./keepalive.mjs";
import { normalizeAgentModelEffort, normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import {
  BUILTIN_SKILL_ROOT,
  discoverAllKnownPackIds,
  discoverUserPackIds,
  listOtherPackExclusiveRoles,
  loadPackForPreview,
  loadUserPackInScope,
  normalizePackRole,
  normalizeTaskWorktreeConfig
} from "../packs/registry.mjs";

export const CORE_ROLES = Object.freeze(["router", "pm", "frontend", "backend", "reviewer", "merge"]);
export const OPTIONAL_ROLES = Object.freeze(["searcher", "designer", "translator"]);
export const IGNORED_ORCHESTRATION_FILES = new Set(["readme.md", "skill.md"]);

const FORBIDDEN_PROJECT_KEYS = new Set([
  "orca_cli_path",
  "cli_path",
  "command",
  "cmd",
  "bin",
  "executable",
  "args",
  "argv",
  "env",
  "environment",
  "host",
  "pairing_code",
  "approval",
  "approvals",
  "sandbox",
  "permissions"
]);

function isForbiddenProjectKey(key) {
  const lower = String(key).toLowerCase();
  if (FORBIDDEN_PROJECT_KEYS.has(lower)) return true;
  if (/^dangerously/i.test(lower)) return true;
  if (/^skip_?approval/i.test(lower)) return true;
  return false;
}

export function normalizeRoleKey(role, pack = null) {
  if (pack) return normalizePackRole(pack, role).role;
  if (!role || typeof role !== "string") {
    throw new OrcaTeamError("ERR_INVALID_ROLE", "Role name must be a non-empty string.");
  }
  const clean = role.trim();
  if (!clean || clean.includes("/") || clean.includes("\\") || clean.includes("..")) {
    throw new OrcaTeamError("ERR_INVALID_ROLE", `Invalid role name: "${role}"`, { role });
  }
  return clean === "secretary" ? "router" : clean;
}

export { safeRealpath } from "../core/paths.mjs";

export function isSameDir(a, b) {
  if (!a || !b) return false;
  return safeRealpath(a) === safeRealpath(b);
}

export function assertProjectWriteNotGlobal({ homeDir = os.homedir(), workspaceRoot } = {}) {
  if (!workspaceRoot) {
    throw new OrcaTeamError("ERR_MISSING_WORKSPACE", "Workspace root is required for project configuration.");
  }
  if (isSameDir(homeDir, workspaceRoot)) {
    throw new OrcaTeamError(
      "ERR_WORKSPACE_IS_HOME",
      "Workspace root resolves to $HOME; refusing to write project configuration into global ~/.agents/orca-team/.",
      { homeDir: safeRealpath(homeDir), workspaceRoot: safeRealpath(workspaceRoot) }
    );
  }
}

export function assertInsideDir(rootDir, targetPath, errorCode = "ERR_PROJECT_SECURITY_VIOLATION") {
  const resolvedRoot = safeRealpath(rootDir);
  let realTarget;
  try {
    realTarget = safeRealpath(targetPath);
  } catch (err) {
    throw new OrcaTeamError(errorCode, `Cannot resolve configuration path "${targetPath}": ${err.message}`, { rootDir, targetPath });
  }
  const rel = path.relative(resolvedRoot, realTarget);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new OrcaTeamError(
      errorCode,
      `Path "${targetPath}" escapes allowed root "${rootDir}".`,
      { rootDir: resolvedRoot, targetPath, resolvedTarget: realTarget }
    );
  }
  return realTarget;
}

export function getGlobalConfigDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".agents", "orca-team");
}

export function getProjectConfigDir(workspaceRoot) {
  return path.join(workspaceRoot, ".agents", "orca-team");
}

export function getConfigIndexPath(baseDir) {
  return path.join(baseDir, "config.json");
}

export function getOrchestrationsDir(baseDir) {
  return path.join(baseDir, "orchestrations");
}

export function getStrategyDir(baseDir, packId) {
  return path.join(baseDir, "orchestrations", packId);
}

// Unified path: routing.json lives inside orchestrations/<packId>/routing.json
export function getPackRoutingDir(baseDir, packId) {
  return getStrategyDir(baseDir, packId);
}

export function getPackRoutingPath(baseDir, packId) {
  return path.join(getStrategyDir(baseDir, packId), "routing.json");
}

// Per-team runtime routing snapshot: created once from project/global defaults and then authoritative for this team.
export function getRuntimeOrchestrationsDir(runtimeDir) {
  return path.join(runtimeDir, "orchestrations");
}

export function getRuntimeRoutingDir(runtimeDir, packId) {
  return path.join(getRuntimeOrchestrationsDir(runtimeDir), packId);
}

export function getRuntimeRoutingPath(runtimeDir, packId) {
  return path.join(getRuntimeRoutingDir(runtimeDir, packId), "routing.json");
}

// Legacy paths (read-only migration prefill for setup ONLY; NEVER runnable at runtime)
export function getLegacyPackRoutingPath(baseDir, packId) {
  return path.join(baseDir, "packs", packId, "routing.json");
}

export function getLegacyRoutingPath(baseDir) {
  return path.join(baseDir, "routing.json");
}

export function loadHostConfig({ homeDir = os.homedir() } = {}) {
  const hostPath = path.join(getGlobalConfigDir(homeDir), "host.json");
  if (!fs.existsSync(hostPath)) {
    return {};
  }
  try {
    const data = JSON.parse(fs.readFileSync(hostPath, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new OrcaTeamError("ERR_CONFIG_INVALID_SCHEMA", `host.json must be a JSON object: ${hostPath}`, { file: hostPath });
    }
    return data;
  } catch (err) {
    if (err instanceof OrcaTeamError) throw err;
    throw new OrcaTeamError("ERR_CONFIG_INVALID_JSON", `Malformed host.json at ${hostPath}: ${err.message}`, { file: hostPath });
  }
}

export function scanForbiddenProjectKeys(node, file, keyPath = []) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => scanForbiddenProjectKeys(item, file, [...keyPath, String(idx)]));
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    const nextPath = [...keyPath, k];
    if (isForbiddenProjectKey(k)) {
      throw new OrcaTeamError(
        "ERR_PROJECT_SECURITY_VIOLATION",
        `Project configuration "${file}" contains forbidden host/privilege key "${nextPath.join(".")}".`,
        { file, field: nextPath.join(".") }
      );
    }
    scanForbiddenProjectKeys(v, file, nextPath);
  }
}

export function readConfigIndexFile(filePath, layer, boundaryRoot) {
  if (!fs.existsSync(filePath)) return null;
  if (layer === "workspace" && boundaryRoot) {
    assertInsideDir(boundaryRoot, filePath, "ERR_PROJECT_SECURITY_VIOLATION");
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_JSON",
      `Invalid JSON in ${layer} config "${filePath}": ${err.message}`,
      { file: filePath, layer }
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Config "${filePath}" must be a JSON object.`,
      { file: filePath, layer }
    );
  }
  if (layer === "workspace") {
    scanForbiddenProjectKeys(raw, filePath);
  }
  if (raw.active_pack !== undefined && (typeof raw.active_pack !== "string" || !raw.active_pack.trim())) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "active_pack" in "${filePath}" must be a non-empty string.`,
      { file: filePath, layer, field: "active_pack" }
    );
  }
  if (raw.disabled_orchestrations !== undefined && !Array.isArray(raw.disabled_orchestrations)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "disabled_orchestrations" in "${filePath}" must be an array of strings.`,
      { file: filePath, layer, field: "disabled_orchestrations" }
    );
  }
  if (raw.keepalive !== undefined) {
    normalizeKeepaliveConfig(raw.keepalive, { layer, file: filePath });
  }
  return { file: filePath, layer, data: raw };
}

export function readRoutingFile(filePath, layer, boundaryRoot, { expectedPackId = null } = {}) {
  if (!fs.existsSync(filePath)) return null;
  if (layer === "workspace" && boundaryRoot) {
    assertInsideDir(boundaryRoot, filePath, "ERR_PROJECT_SECURITY_VIOLATION");
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_JSON",
      `Invalid JSON in ${layer} routing config "${filePath}": ${err.message}`,
      { file: filePath, layer }
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Routing config "${filePath}" must be a JSON object.`,
      { file: filePath, layer }
    );
  }
  if (layer === "workspace") {
    scanForbiddenProjectKeys(raw, filePath);
  }
  if (raw.pack_id !== undefined) {
    if (typeof raw.pack_id !== "string" || !raw.pack_id.trim()) {
      throw new OrcaTeamError(
        "ERR_CONFIG_INVALID_SCHEMA",
        `Field "pack_id" in "${filePath}" must be a non-empty string.`,
        { file: filePath, layer, field: "pack_id" }
      );
    }
    if (expectedPackId && raw.pack_id.trim() !== expectedPackId) {
      throw new OrcaTeamError(
        "ERR_CONFIG_INVALID_SCHEMA",
        `Pack routing file "${filePath}" declares pack_id "${raw.pack_id}", expected "${expectedPackId}".`,
        { file: filePath, layer, field: "pack_id", packId: raw.pack_id, expectedPackId }
      );
    }
  }
  if (raw.roles !== undefined && (!raw.roles || typeof raw.roles !== "object" || Array.isArray(raw.roles))) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "roles" in "${filePath}" must be an object.`,
      { file: filePath, layer, field: "roles" }
    );
  }
  validateRoleAliases(raw.roles || {}, { file: filePath, layer });
  if (raw.roles && Object.hasOwn(raw.roles, "secretary")) {
    raw.roles.router = raw.roles.secretary;
    delete raw.roles.secretary;
  }
  if (raw.disabled_orchestrations !== undefined && !Array.isArray(raw.disabled_orchestrations)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "disabled_orchestrations" in "${filePath}" must be an array of strings.`,
      { file: filePath, layer, field: "disabled_orchestrations" }
    );
  }
  if (raw.fresh_worker_per_task !== undefined && typeof raw.fresh_worker_per_task !== "boolean") {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "fresh_worker_per_task" in "${filePath}" must be a boolean.`,
      { file: filePath, layer, field: "fresh_worker_per_task" }
    );
  }
  if (raw.task_worktree !== undefined) {
    normalizeTaskWorktreeConfig(raw.task_worktree, { field: "task_worktree", errorCode: "ERR_CONFIG_INVALID_SCHEMA" });
  }
  return { file: filePath, layer, data: raw };
}

export function validateRoleAliases(roles, source, pack = null) {
  if (Object.hasOwn(roles, "router") && Object.hasOwn(roles, "secretary")) {
    throw new OrcaTeamError("ERR_ROLE_ALIAS_CONFLICT", 'The same layer defines both "router" and its alias "secretary".', source);
  }
  if (!pack) return;
  const spellings = new Map();
  for (const name of Object.keys(roles)) {
    const canonical = normalizeRoleKey(name, pack);
    const previous = spellings.get(canonical);
    if (previous && !isDeepStrictEqual(roles[previous], roles[name])) {
      throw new OrcaTeamError("ERR_ROLE_ALIAS_CONFLICT", `The same layer gives "${previous}" and "${name}" different settings.`, source);
    }
    spellings.set(canonical, name);
  }
}

export function canonicalRoutingRoles(rolesObj, pack) {
  const out = {};
  for (const [k, v] of Object.entries(rolesObj || {})) {
    const canonical = normalizeRoleKey(k, pack);
    out[canonical] = v;
  }
  return out;
}

const v1WebRoles = ["pm", "frontend", "backend"];
const v1TemplateRoles = [...CORE_ROLES, ...OPTIONAL_ROLES];

export function removeLegacyActivationDefaults(routing, layer) {
  if (!routing || routing.active_pack != null || routing.active_orchestration == null) return;
  const roles = routing.roles;
  const webTemplate = layer === "global"
    ? v1TemplateRoles.every(name => typeof roles?.[name]?.default_active === "boolean")
    : v1WebRoles.every(name => roles?.[name]?.default_active === true);
  if (!webTemplate) return;
  for (const name of v1TemplateRoles) {
    if (name === "merge" && Object.hasOwn(roles, "merger")) continue;
    if (roles[name]?.default_active === v1WebRoles.includes(name)) delete roles[name].default_active;
  }
}

function normalizeCandidate(rawCand, layer, roleName, candId) {
  const c = rawCand || {};
  const enabled = c.enabled !== undefined ? Boolean(c.enabled) : true;
  const agent = c.agent || null;
  let model = c.model || null;
  let effort = c.effort || null;
  const surface = normalizeSurface(c.surface);

  if (enabled) {
    if (!agent) {
      throw new OrcaTeamError(
        "ERR_CONFIG_INVALID_SCHEMA",
        `Enabled candidate "${roleName}.${candId}" is missing required field "agent".`,
        { role: roleName, candidateId: candId }
      );
    }
    const prefs = validateLaunchPreferences({ agent, surface, model: model || undefined, effort: effort || undefined });
    model = prefs.model;
    effort = prefs.effort;
  } else if (agent) {
    const norm = normalizeAgentModelEffort({ agent, model, effort });
    model = norm.model;
    effort = norm.effort;
  }

  const provenance = {
    enabled: c.enabled !== undefined ? layer : "default",
    agent: agent ? layer : "none",
    model: model ? layer : "none",
    effort: effort ? layer : "none",
    surface: c.surface !== undefined ? layer : "orca_default"
  };

  return {
    candidate_id: candId,
    enabled,
    agent,
    model,
    effort,
    surface,
    dropped_inherited_fields: [],
    provenance
  };
}

function legacyDeclaredPack(layer) {
  if (!layer?.data) return null;
  return layer.data.pack_id ?? layer.data.active_pack ?? layer.data.active_orchestration ?? null;
}

/**
 * Read-only helper for setup/migration prefill ONLY.
 * Never grants runtime executability to unmaterialized legacy `packs/<id>/routing.json` or v1 `routing.json`.
 */
export function readLegacyRoutingPrefill({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  packId,
  pack = null,
  skillRoot = BUILTIN_SKILL_ROOT
} = {}) {
  const baseDir = scope === "workspace"
    ? (workspaceRoot && !isSameDir(homeDir, workspaceRoot) ? getProjectConfigDir(workspaceRoot) : null)
    : getGlobalConfigDir(homeDir);
  if (!baseDir) return null;
  const boundaryRoot = scope === "workspace" ? workspaceRoot : null;

  // 1. Legacy packs/<packId>/routing.json
  const legacyPackPath = getLegacyPackRoutingPath(baseDir, packId);
  if (fs.existsSync(legacyPackPath)) {
    try {
      const parsed = readRoutingFile(legacyPackPath, scope, boundaryRoot, { expectedPackId: packId });
      if (parsed?.data) {
        return { file: legacyPackPath, format: "legacy_pack_v2", data: structuredClone(parsed.data) };
      }
    } catch {
      return null;
    }
  }

  // 2. Legacy v1 flat routing.json
  const flatPath = getLegacyRoutingPath(baseDir);
  if (fs.existsSync(flatPath)) {
    try {
      const parsed = readRoutingFile(flatPath, scope, boundaryRoot);
      if (parsed?.data) {
        const owner = legacyDeclaredPack(parsed) ?? "default";
        if (owner === packId) {
          const copy = structuredClone(parsed.data);
          removeLegacyActivationDefaults(copy, scope);
          if (pack && copy.roles) {
            const excluded = listOtherPackExclusiveRoles(pack, { skillRoot, homeDir, workspaceRoot });
            copy.roles = canonicalRoutingRoles(
              Object.fromEntries(Object.entries(copy.roles).filter(([k]) => !excluded.has(k))),
              pack
            );
          }
          return { file: flatPath, format: "legacy_v1", data: copy };
        }
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function resolveConfiguredActivePack({ homeDir = os.homedir(), workspaceRoot = null } = {}) {
  const globalDir = getGlobalConfigDir(homeDir);
  const globalConfig = readConfigIndexFile(getConfigIndexPath(globalDir), "global", null);

  let workspaceConfig = null;
  let workspaceIsHome = false;
  let projectDir = null;
  if (workspaceRoot) {
    workspaceIsHome = isSameDir(homeDir, workspaceRoot);
    if (!workspaceIsHome) {
      projectDir = getProjectConfigDir(workspaceRoot);
      workspaceConfig = readConfigIndexFile(getConfigIndexPath(projectDir), "workspace", workspaceRoot);
    }
  }

  const globalPack = globalConfig?.data.active_pack ?? globalConfig?.data.active_orchestration ?? null;
  const workspacePack = workspaceConfig?.data.active_pack ?? workspaceConfig?.data.active_orchestration ?? null;

  let activePack = workspacePack ?? globalPack ?? null;
  let source = workspacePack != null ? "workspace" : globalPack != null ? "global" : "default";
  if (!activePack) {
    const runnableIds = discoverUserPackIds({ homeDir, workspaceRoot, requireRouting: true });
    activePack = runnableIds.includes("default") ? "default" : (runnableIds[0] || "default");
  }

  return {
    global_dir: globalDir,
    project_dir: projectDir,
    workspace_is_home: workspaceIsHome,
    global_pack: globalPack,
    workspace_pack: workspacePack,
    active_pack: activePack,
    source,
    global_config: globalConfig,
    workspace_config: workspaceConfig
  };
}

export function resolveKeepaliveConfig({ homeDir = os.homedir(), workspaceRoot = null, resolvedIndex = null } = {}) {
  const index = resolvedIndex ?? resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const globalNorm = normalizeKeepaliveConfig(index.global_config?.data?.keepalive, {
    layer: "global",
    file: index.global_config?.file || getConfigIndexPath(index.global_dir)
  });
  const workspaceNorm = index.workspace_config?.data?.keepalive !== undefined
    ? normalizeKeepaliveConfig(index.workspace_config.data.keepalive, {
        layer: "workspace",
        file: index.workspace_config.file
      })
    : null;
  const merged = mergeKeepaliveConfigs(globalNorm, workspaceNorm);
  return {
    ...merged,
    active: isKeepaliveActive(merged),
    sources: {
      global_config: index.global_config?.file || null,
      workspace_config: index.workspace_config?.file || null
    }
  };
}

function loadMaterializedStrategyInScope({ baseDir, scope, boundaryRoot, packId }) {
  if (!baseDir) return null;
  const strategyDir = getStrategyDir(baseDir, packId);
  if (!fs.lstatSync(strategyDir, { throwIfNoEntry: false })?.isDirectory()) return null;
  if (scope === "workspace" && boundaryRoot) {
    assertInsideDir(boundaryRoot, strategyDir, "ERR_PROJECT_SECURITY_VIOLATION");
  }
  const manifestPath = path.join(strategyDir, "manifest.json");
  const routingPath = path.join(strategyDir, "routing.json");
  const hasManifest = fs.statSync(manifestPath, { throwIfNoEntry: false })?.isFile() === true;
  const hasRouting = fs.statSync(routingPath, { throwIfNoEntry: false })?.isFile() === true;
  if (!hasManifest && !hasRouting) return null;

  // Fail fast on bad JSON or forbidden keys in project scope
  if (scope === "workspace" && hasManifest) {
    let rawManifest;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
      throw new OrcaTeamError("ERR_CONFIG_INVALID_JSON", `Invalid JSON in workspace manifest "${manifestPath}": ${err.message}`, {
        file: manifestPath,
        layer: "workspace"
      });
    }
    scanForbiddenProjectKeys(rawManifest, manifestPath);
  }

  const routingLayer = hasRouting
    ? readRoutingFile(routingPath, scope, boundaryRoot, { expectedPackId: packId })
    : null;
  const pack = hasManifest
    ? loadUserPackInScope(packId, {
        scope,
        homeDir: scope === "global" ? path.resolve(baseDir, "..", "..") : os.homedir(),
        workspaceRoot: scope === "workspace" ? boundaryRoot : null,
        requireRouting: false
      })
    : null;

  if (!pack || !routingLayer) {
    throw new OrcaTeamError(
      "ERR_STRATEGY_INCOMPLETE",
      `Strategy folder "${strategyDir}" is incomplete (must contain manifest.json, orchestration.md, roles/*.md, and routing.json).`,
      { packId, scope, strategyDir, hasManifest, hasRouting }
    );
  }
  const hasRoles = Object.keys(routingLayer.data?.roles || {}).length > 0;
  return {
    scope,
    pack,
    routing_layer: { ...routingLayer, format: "strategy_v3" },
    complete: hasRoles,
    dir: strategyDir,
    file: routingPath
  };
}

function loadRuntimeStrategyInScope({ runtimeDir, packId, homeDir, workspaceRoot }) {
  if (!runtimeDir || !isPackId(packId)) return null;
  const dir = getRuntimeRoutingDir(runtimeDir, packId);
  const routingPath = path.join(dir, "routing.json");
  if (fs.statSync(routingPath, { throwIfNoEntry: false })?.isFile() !== true) return null;
  const pack = loadUserPackInScope(packId, {
    scope: "workspace",
    homeDir,
    workspaceRoot,
    requireRouting: false
  }) || loadUserPackInScope(packId, {
    scope: "global",
    homeDir,
    workspaceRoot,
    requireRouting: false
  });
  if (!pack) {
    throw new OrcaTeamError(
      "ERR_STRATEGY_INCOMPLETE",
      `Team runtime routing "${routingPath}" exists but no materialized strategy docs were found under .agents/orca-team/orchestrations/${packId}/.`,
      { packId, scope: "runtime", runtimeRoutingFile: routingPath }
    );
  }
  const routingLayer = readRoutingFile(routingPath, "runtime", null, { expectedPackId: packId });
  const hasRoles = Object.keys(routingLayer.data?.roles || {}).length > 0;
  return {
    scope: "runtime",
    pack,
    routing_layer: { ...routingLayer, format: "runtime_v1" },
    complete: hasRoles,
    dir,
    file: routingPath
  };
}

export function ensureRuntimeRoutingSnapshot({
  runtimeDir = null,
  homeDir = os.homedir(),
  workspaceRoot = null,
  packId,
  skillRoot = BUILTIN_SKILL_ROOT
} = {}) {
  if (!runtimeDir || !isPackId(packId)) return null;
  const file = getRuntimeRoutingPath(runtimeDir, packId);
  if (fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true) {
    return { file, created: false, existed: true };
  }
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const inspected = inspectPackConfiguration({
    homeDir,
    workspaceRoot,
    packId,
    skillRoot,
    resolvedIndex: index
  });
  const sourceMat = inspected.workspace_materialized || inspected.global_materialized || null;
  if (!sourceMat?.complete || !sourceMat.routing_layer?.data) {
    return { file, created: false, existed: false, source_file: null, source_scope: null };
  }
  const snapshot = structuredClone(sourceMat.routing_layer.data);
  snapshot.schema_version = snapshot.schema_version || 2;
  snapshot.pack_id = packId;
  delete snapshot.active_pack;
  delete snapshot.active_orchestration;
  try {
    writeExclusiveFile(file, `${JSON.stringify(snapshot, null, 2)}\n`);
    return { file, created: true, existed: false, source_file: sourceMat.file, source_scope: sourceMat.scope };
  } catch (err) {
    if (err.code === "ERR_ALREADY_EXISTS") return { file, created: false, existed: true };
    throw err;
  }
}

export function inspectPackConfiguration({
  homeDir = os.homedir(),
  workspaceRoot = null,
  packId,
  skillRoot = BUILTIN_SKILL_ROOT,
  resolvedIndex = null,
  runtimeDir = null
} = {}) {
  const index = resolvedIndex ?? resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const runtimeMat = runtimeDir
    ? loadRuntimeStrategyInScope({ runtimeDir, packId, homeDir, workspaceRoot })
    : null;
  // When this team already has its runtime routing snapshot, source routing edits must not leak in or break the team.
  const projectMat = runtimeMat
    ? null
    : (index.project_dir
        ? loadMaterializedStrategyInScope({
            baseDir: index.project_dir,
            scope: "workspace",
            boundaryRoot: workspaceRoot,
            packId
          })
        : null);
  const globalMat = runtimeMat
    ? null
    : loadMaterializedStrategyInScope({
        baseDir: index.global_dir,
        scope: "global",
        boundaryRoot: null,
        packId
      });

  // Precedence: runtime team copy > project complete strategy folder > global complete strategy folder.
  // Preset template is loaded ONLY for preview/setup inspection (never runnable!).
  const winningMat = runtimeMat || projectMat || globalMat || null;
  const pack = winningMat ? winningMat.pack : loadPackForPreview(packId, { homeDir, workspaceRoot, skillRoot });

  const configuredScopes = [];
  if (runtimeMat?.complete) configuredScopes.push("runtime");
  if (globalMat?.complete) configuredScopes.push("global");
  if (projectMat?.complete) configuredScopes.push("workspace");
  const configured = Boolean(winningMat?.complete);
  const activeScope = runtimeMat?.complete
    ? "runtime"
    : projectMat?.complete ? "workspace" : globalMat?.complete ? "global" : null;

  const winningRouting = winningMat?.routing_layer?.data || null;
  const freshWorkerPerTask = winningRouting?.fresh_worker_per_task !== undefined
    ? Boolean(winningRouting.fresh_worker_per_task)
    : false;
  const freshWorkerPerTaskSource = winningRouting?.fresh_worker_per_task !== undefined
    ? winningMat.scope
    : "default";
  const taskWorktreeRaw = winningRouting?.task_worktree !== undefined
    ? winningRouting.task_worktree
    : (pack.manifest?.task_worktree !== undefined ? pack.manifest.task_worktree : null);
  const taskWorktree = normalizeTaskWorktreeConfig(taskWorktreeRaw, { field: "task_worktree", errorCode: "ERR_CONFIG_INVALID_SCHEMA" });
  const taskWorktreeSource = winningRouting?.task_worktree !== undefined
    ? winningMat.scope
    : (pack.manifest?.task_worktree !== undefined ? (winningMat?.scope || "manifest") : "default");

  return {
    pack_id: pack.pack_id,
    pack,
    configured,
    is_preset_template: !configured && Boolean(pack.is_preset_template),
    active_scope: activeScope,
    has_routing_file: Boolean(winningMat),
    configured_scopes: configuredScopes,
    global_materialized: globalMat,
    workspace_materialized: projectMat,
    runtime_materialized: runtimeMat,
    global_layer: globalMat?.routing_layer || null,
    workspace_layer: projectMat?.routing_layer || null,
    runtime_layer: runtimeMat?.routing_layer || null,
    global_pack_dir: globalMat?.dir || null,
    workspace_pack_dir: projectMat?.dir || null,
    runtime_pack_dir: runtimeMat?.dir || null,
    global_routing_file: globalMat?.file || null,
    workspace_routing_file: projectMat?.file || null,
    runtime_routing_file: runtimeMat?.file || null,
    expected_global_dir: getStrategyDir(index.global_dir, pack.pack_id),
    expected_workspace_dir: index.project_dir ? getStrategyDir(index.project_dir, pack.pack_id) : null,
    expected_runtime_file: runtimeDir && isPackId(pack.pack_id) ? getRuntimeRoutingPath(runtimeDir, pack.pack_id) : null,
    expected_global_file: getPackRoutingPath(index.global_dir, pack.pack_id),
    expected_workspace_file: index.project_dir ? getPackRoutingPath(index.project_dir, pack.pack_id) : null,
    fresh_worker_per_task: configured ? freshWorkerPerTask : null,
    fresh_worker_per_task_source: configured ? freshWorkerPerTaskSource : null,
    task_worktree: taskWorktree,
    task_worktree_source: taskWorktreeSource
  };
}

export function inspectAllPacks({ homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT, resolvedIndex = null } = {}) {
  const index = resolvedIndex ?? resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const ids = discoverAllKnownPackIds({ homeDir, workspaceRoot, skillRoot });
  return ids.map((id) => {
    try {
      return inspectPackConfiguration({ homeDir, workspaceRoot, packId: id, skillRoot, resolvedIndex: index });
    } catch (err) {
      return {
        pack_id: id,
        configured: false,
        is_preset_template: false,
        active_scope: null,
        has_routing_file: false,
        configured_scopes: [],
        global_pack_dir: null,
        workspace_pack_dir: null,
        global_routing_file: null,
        workspace_routing_file: null,
        expected_global_dir: getStrategyDir(index.global_dir, id),
        expected_workspace_dir: index.project_dir ? getStrategyDir(index.project_dir, id) : null,
        expected_global_file: getPackRoutingPath(index.global_dir, id),
        expected_workspace_file: index.project_dir ? getPackRoutingPath(index.project_dir, id) : null,
        fresh_worker_per_task: null,
        fresh_worker_per_task_source: null,
        error: { code: err.code || "ERR_CONFIG_INVALID", message: err.message }
      };
    }
  });
}

export function listConfiguredPacks({ homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT, resolvedIndex = null } = {}) {
  return inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex })
    .filter((entry) => entry.configured)
    .map((entry) => entry.pack_id);
}

export function loadEffectiveConfig({
  homeDir = os.homedir(),
  workspaceRoot = null,
  allowUninitialized = false,
  skillRoot = BUILTIN_SKILL_ROOT,
  packId = null,
  runtimeDir = null
} = {}) {
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const workspaceIsHome = index.workspace_is_home;

  const activeOrchestration = packId ?? index.active_pack;
  const activeOrchestrationSource = packId != null ? "override" : index.source;

  if (runtimeDir) {
    ensureRuntimeRoutingSnapshot({
      runtimeDir,
      homeDir,
      workspaceRoot,
      packId: activeOrchestration,
      skillRoot
    });
  }

  const inspected = inspectPackConfiguration({
    homeDir,
    workspaceRoot,
    packId: activeOrchestration,
    skillRoot,
    resolvedIndex: index,
    runtimeDir
  });
  const pack = inspected.pack;
  const winningMat = inspected.runtime_materialized
    || inspected.workspace_materialized
    || inspected.global_materialized
    || null;
  const winningLayer = winningMat?.routing_layer || null;
  const winningScope = winningMat?.scope || null;

  if (winningLayer) {
    validateRoleAliases(winningLayer.data?.roles || {}, { file: winningLayer.file, layer: winningLayer.layer }, pack);
  }

  const configuredPacks = listConfiguredPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: index });
  const initialized = inspected.configured;
  if (!initialized && !allowUninitialized) {
    if (configuredPacks.length === 0 && packId == null) {
      throw new OrcaTeamError(
        "ERR_CONFIG_NOT_INITIALIZED",
        `No runnable strategy found under ~/.agents/orca-team/orchestrations/ or .agents/orca-team/orchestrations/. Built-in skill templates cannot be executed directly; run orca-team-setup to configure a strategy first.`,
        {
          packId: pack.pack_id,
          expectedGlobalDir: inspected.expected_global_dir,
          expectedWorkspaceDir: inspected.expected_workspace_dir,
          expectedGlobalFile: inspected.expected_global_file,
          expectedWorkspaceFile: inspected.expected_workspace_file,
          expectedRuntimeFile: inspected.expected_runtime_file,
          workspaceRoot
        }
      );
    }
    throw new OrcaTeamError(
      "ERR_PACK_NOT_CONFIGURED",
      `Strategy "${pack.pack_id}" is not materialized under .agents/orca-team/orchestrations/${pack.pack_id}/. Built-in skill templates cannot be executed directly; run orca-team-setup to configure "${pack.pack_id}" first.`,
      {
        packId: pack.pack_id,
        expectedGlobalDir: inspected.expected_global_dir,
        expectedWorkspaceDir: inspected.expected_workspace_dir,
        expectedGlobalFile: inspected.expected_global_file,
        expectedWorkspaceFile: inspected.expected_workspace_file,
        expectedRuntimeFile: inspected.expected_runtime_file,
        configuredPacks
      }
    );
  }

  const winningData = winningLayer?.data ? structuredClone(winningLayer.data) : {};
  const disabledOrchestrations = Array.from(
    new Set([
      ...(index.global_config?.data?.disabled_orchestrations || []),
      ...(index.workspace_config?.data?.disabled_orchestrations || []),
      ...(winningData.disabled_orchestrations || [])
    ])
  );
  const freshWorkerPerTask = winningData.fresh_worker_per_task !== undefined
    ? Boolean(winningData.fresh_worker_per_task)
    : false;
  const freshWorkerPerTaskSource = winningData.fresh_worker_per_task !== undefined && winningScope
    ? winningScope
    : "default";
  const taskWorktreeRaw = winningData.task_worktree !== undefined
    ? winningData.task_worktree
    : (pack.manifest?.task_worktree !== undefined ? pack.manifest.task_worktree : null);
  const taskWorktree = normalizeTaskWorktreeConfig(taskWorktreeRaw, { field: "task_worktree", errorCode: "ERR_CONFIG_INVALID_SCHEMA" });
  const taskWorktreeSource = winningData.task_worktree !== undefined && winningScope
    ? winningScope
    : (pack.manifest?.task_worktree !== undefined ? (winningScope || "manifest") : "default");

  const canonicalRoles = canonicalRoutingRoles(winningData.roles, pack);
  const allRoleNames = new Set(Object.keys(canonicalRoles));
  if (allRoleNames.size) {
    for (const name of pack.manifest.default_active_roles || []) allRoleNames.add(name);
  }

  const mergedRoles = {};
  for (const roleName of allRoleNames) {
    const r = canonicalRoles[roleName] || {};
    const hasRole = Object.prototype.hasOwnProperty.call(canonicalRoles, roleName);
    const layerTag = hasRole && winningScope ? winningScope : "default";

    const enabled = r.enabled !== undefined ? Boolean(r.enabled) : true;
    const defaultActive = Boolean(r.default_active ?? (pack.manifest.default_active_roles || []).includes(roleName));
    const defaultCandidate = r.default_candidate ?? null;
    const defaultReview = r.default_review !== undefined ? r.default_review : (r.default_dual_review ?? null);

    let defaultSkills = [];
    if (r.default_skills !== undefined) {
      if (!Array.isArray(r.default_skills)) {
        throw new OrcaTeamError(
          "ERR_CONFIG_INVALID_SCHEMA",
          `Role "${roleName}.default_skills" must be an array of skill names.`,
          { role: roleName }
        );
      }
      defaultSkills = [...r.default_skills];
    }

    const mergedCandidates = {};
    for (const [cid, cand] of Object.entries(r.candidates || {})) {
      mergedCandidates[cid] = normalizeCandidate(cand, winningScope || "global", roleName, cid);
    }

    mergedRoles[roleName] = {
      role: roleName,
      enabled,
      default_active: defaultActive,
      default_candidate: defaultCandidate,
      default_review: defaultReview,
      default_dual_review: defaultReview,
      default_skills: Array.from(new Set(defaultSkills)),
      candidates: mergedCandidates,
      source: hasRole && winningScope ? winningScope : "unconfigured",
      provenance: {
        enabled: r.enabled !== undefined ? layerTag : "default",
        default_active: r.default_active !== undefined ? layerTag : "default",
        default_candidate: r.default_candidate !== undefined ? layerTag : "none",
        default_review: defaultReview !== null ? layerTag : "none",
        default_dual_review: defaultReview !== null ? layerTag : "none",
        default_skills: r.default_skills !== undefined ? layerTag : "default"
      }
    };
  }

  const keepalive = resolveKeepaliveConfig({ homeDir, workspaceRoot, resolvedIndex: index });

  return {
    initialized,
    pack_configured: initialized,
    configured_packs: configuredPacks,
    active_strategy_scope: winningScope,
    sources: {
      runtime: inspected.runtime_routing_file,
      global: inspected.global_routing_file,
      workspace: inspected.workspace_routing_file,
      global_pack_dir: inspected.global_pack_dir,
      workspace_pack_dir: inspected.workspace_pack_dir,
      runtime_pack_dir: inspected.runtime_pack_dir,
      global_config: index.global_config ? index.global_config.file : null,
      workspace_config: index.workspace_config ? index.workspace_config.file : null
    },
    workspace_is_home: workspaceIsHome,
    active_pack: activeOrchestration,
    active_pack_source: activeOrchestrationSource,
    pack,
    active_orchestration: activeOrchestration,
    active_orchestration_source: activeOrchestrationSource,
    disabled_orchestrations: disabledOrchestrations,
    fresh_worker_per_task: freshWorkerPerTask,
    fresh_worker_per_task_source: freshWorkerPerTaskSource,
    task_worktree: taskWorktree,
    task_worktree_source: taskWorktreeSource,
    keepalive,
    roles: mergedRoles
  };
}
