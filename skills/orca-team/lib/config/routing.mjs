import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeRealpath } from "../core/paths.mjs";
import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { discoverPackIds, listOtherPackExclusiveRoles, loadBuiltinPack, normalizePackRole } from "../packs/registry.mjs";

export const CORE_ROLES = Object.freeze(["secretary", "pm", "frontend", "backend", "reviewer", "merge"]);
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
  return clean === "router" ? "secretary" : clean;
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

export function getPackRoutingDir(baseDir, packId) {
  return path.join(baseDir, "packs", packId);
}

export function getPackRoutingPath(baseDir, packId) {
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

function scanForbiddenProjectKeys(node, file, keyPath = []) {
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
  return { file: filePath, layer, data: raw };
}

export function validateRoleAliases(roles, source, pack = null) {
  if (Object.hasOwn(roles, "secretary") && Object.hasOwn(roles, "router")) {
    throw new OrcaTeamError("ERR_ROLE_ALIAS_CONFLICT", 'The same layer defines both "secretary" and its alias "router".', source);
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
  if (routing.active_pack != null || routing.active_orchestration == null) return;
  const roles = routing.roles;
  // The v1 global initializer wrote a boolean for each of its nine roles.
  const webTemplate = layer === "global"
    ? v1TemplateRoles.every(name => typeof roles?.[name]?.default_active === "boolean")
    : v1WebRoles.every(name => roles?.[name]?.default_active === true);
  if (!webTemplate) return;
  for (const name of v1TemplateRoles) {
    // If both spellings are present, keep their shared explicit value; they must stay identical.
    if (name === "merge" && Object.hasOwn(roles, "merger")) continue;
    if (roles[name]?.default_active === v1WebRoles.includes(name)) delete roles[name].default_active;
  }
}

function mergeCandidate(globalCand, projCand, roleName, candId) {
  const dropped = [];
  const provenance = {};

  const hasGlobal = Boolean(globalCand);
  const hasProj = Boolean(projCand);

  const g = globalCand || {};
  const p = projCand || {};

  let enabled = g.enabled !== undefined ? Boolean(g.enabled) : true;
  provenance.enabled = hasGlobal && g.enabled !== undefined ? "global" : "default";
  if (hasProj && p.enabled !== undefined) {
    enabled = Boolean(p.enabled);
    provenance.enabled = "workspace";
  }

  let agent = g.agent || null;
  provenance.agent = g.agent ? "global" : "none";
  const agentChanged = Boolean(hasProj && p.agent !== undefined && p.agent !== g.agent);
  if (hasProj && p.agent !== undefined) {
    agent = p.agent;
    provenance.agent = "workspace";
  }

  let model = g.model || null;
  provenance.model = g.model ? "global" : "none";
  let effort = g.effort || null;
  provenance.effort = g.effort ? "global" : "none";

  if (agentChanged) {
    if (g.model && p.model === undefined) dropped.push("model");
    if (g.effort && p.effort === undefined) dropped.push("effort");
    model = p.model !== undefined ? (p.model || null) : null;
    provenance.model = p.model !== undefined ? "workspace" : "dropped";
    effort = p.effort !== undefined ? (p.effort || null) : null;
    provenance.effort = p.effort !== undefined ? "workspace" : "dropped";
  } else {
    const modelChanged = Boolean(hasProj && p.model !== undefined && p.model !== g.model);
    if (hasProj && p.model !== undefined) {
      model = p.model || null;
      provenance.model = "workspace";
    }
    if (modelChanged) {
      if (g.effort && p.effort === undefined) dropped.push("effort");
      effort = p.effort !== undefined ? (p.effort || null) : null;
      provenance.effort = p.effort !== undefined ? "workspace" : "dropped";
    } else if (hasProj && p.effort !== undefined) {
      effort = p.effort || null;
      provenance.effort = "workspace";
    }
  }

  const globalSurface = normalizeSurface(g.surface);
  const surface = p.surface !== undefined ? normalizeSurface(p.surface) : globalSurface;
  provenance.surface = p.surface !== undefined ? "workspace" : g.surface !== undefined ? "global" : "orca_default";

  if (enabled) {
    if (!agent) {
      throw new OrcaTeamError(
        "ERR_CONFIG_INVALID_SCHEMA",
        `Enabled candidate "${roleName}.${candId}" is missing required field "agent".`,
        { role: roleName, candidateId: candId }
      );
    }
    validateLaunchPreferences({ agent, surface, model: model || undefined, effort: effort || undefined });
  }

  return {
    candidate_id: candId,
    enabled,
    agent,
    model,
    effort,
    surface,
    dropped_inherited_fields: dropped,
    provenance
  };
}

function legacyDeclaredPack(layer) {
  if (!layer?.data) return null;
  return layer.data.pack_id ?? layer.data.active_pack ?? layer.data.active_orchestration ?? null;
}

export function resolveConfiguredActivePack({ homeDir = os.homedir(), workspaceRoot = null } = {}) {
  const globalDir = getGlobalConfigDir(homeDir);
  const globalConfig = readConfigIndexFile(getConfigIndexPath(globalDir), "global", null);
  const legacyGlobal = readRoutingFile(getLegacyRoutingPath(globalDir), "global", null);

  let workspaceConfig = null;
  let legacyWorkspace = null;
  let workspaceIsHome = false;
  let projectDir = null;
  if (workspaceRoot) {
    workspaceIsHome = isSameDir(homeDir, workspaceRoot);
    if (!workspaceIsHome) {
      projectDir = getProjectConfigDir(workspaceRoot);
      workspaceConfig = readConfigIndexFile(getConfigIndexPath(projectDir), "workspace", workspaceRoot);
      legacyWorkspace = readRoutingFile(getLegacyRoutingPath(projectDir), "workspace", workspaceRoot);
    }
  }

  const globalPack =
    globalConfig?.data.active_pack ??
    globalConfig?.data.active_orchestration ??
    legacyGlobal?.data.active_pack ??
    legacyGlobal?.data.active_orchestration ??
    null;
  const workspacePack =
    workspaceConfig?.data.active_pack ??
    workspaceConfig?.data.active_orchestration ??
    legacyWorkspace?.data.active_pack ??
    legacyWorkspace?.data.active_orchestration ??
    null;

  const activePack = workspacePack ?? globalPack ?? "default";
  const source = workspacePack != null ? "workspace" : globalPack != null ? "global" : "default";

  return {
    global_dir: globalDir,
    project_dir: projectDir,
    workspace_is_home: workspaceIsHome,
    global_pack: globalPack,
    workspace_pack: workspacePack,
    active_pack: activePack,
    source,
    global_config: globalConfig,
    workspace_config: workspaceConfig,
    legacy_global: legacyGlobal,
    legacy_workspace: legacyWorkspace
  };
}

function readPackRoutingLayer({ baseDir, layer, boundaryRoot, packId, legacyLayer, fallbackLegacyOwner = "default" }) {
  if (!baseDir) return null;
  const packFile = getPackRoutingPath(baseDir, packId);
  const direct = readRoutingFile(packFile, layer, boundaryRoot, { expectedPackId: packId });
  if (direct) {
    return { ...direct, format: "pack_v2" };
  }
  if (legacyLayer) {
    const owner = legacyDeclaredPack(legacyLayer) ?? fallbackLegacyOwner;
    if (owner === packId) {
      return { ...legacyLayer, format: "legacy_v1" };
    }
  }
  return null;
}

export function inspectPackConfiguration({
  homeDir = os.homedir(),
  workspaceRoot = null,
  packId,
  skillRoot,
  resolvedIndex = null
} = {}) {
  const index = resolvedIndex ?? resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const pack = loadBuiltinPack(packId, { skillRoot });
  const globalOwnerFallback = legacyDeclaredPack(index.legacy_global) ?? "default";
  const globalLayer = readPackRoutingLayer({
    baseDir: index.global_dir,
    layer: "global",
    boundaryRoot: null,
    packId: pack.pack_id,
    legacyLayer: index.legacy_global,
    fallbackLegacyOwner: "default"
  });
  const projectLayer = index.project_dir
    ? readPackRoutingLayer({
        baseDir: index.project_dir,
        layer: "workspace",
        boundaryRoot: workspaceRoot,
        packId: pack.pack_id,
        legacyLayer: index.legacy_workspace,
        fallbackLegacyOwner: index.global_pack ?? globalOwnerFallback
      })
    : null;

  const excluded = listOtherPackExclusiveRoles(pack, { skillRoot });
  const filterRoles = (layer) => {
    const raw = layer?.data?.roles || {};
    if (layer?.format !== "legacy_v1") return raw;
    return Object.fromEntries(Object.entries(raw).filter(([k]) => !excluded.has(k)));
  };
  const gRoles = filterRoles(globalLayer);
  const pRoles = filterRoles(projectLayer);
  const hasAnyRole = Object.keys(gRoles).length > 0 || Object.keys(pRoles).length > 0;
  const hasRoutingFile = Boolean(globalLayer || projectLayer);
  const configured = hasRoutingFile && hasAnyRole;
  const configuredScopes = [];
  if (globalLayer && Object.keys(gRoles).length > 0) configuredScopes.push("global");
  if (projectLayer && (Object.keys(pRoles).length > 0 || configuredScopes.includes("global"))) configuredScopes.push("workspace");

  const freshWorkerPerTask =
    projectLayer?.data?.fresh_worker_per_task !== undefined
      ? Boolean(projectLayer.data.fresh_worker_per_task)
      : globalLayer?.data?.fresh_worker_per_task !== undefined
        ? Boolean(globalLayer.data.fresh_worker_per_task)
        : false;
  const freshWorkerPerTaskSource =
    projectLayer?.data?.fresh_worker_per_task !== undefined
      ? "workspace"
      : globalLayer?.data?.fresh_worker_per_task !== undefined
        ? "global"
        : "default";

  return {
    pack_id: pack.pack_id,
    pack,
    configured,
    has_routing_file: hasRoutingFile,
    configured_scopes: configuredScopes,
    global_layer: globalLayer,
    workspace_layer: projectLayer,
    global_routing_file: globalLayer?.file || null,
    workspace_routing_file: projectLayer?.file || null,
    expected_global_file: getPackRoutingPath(index.global_dir, pack.pack_id),
    expected_workspace_file: index.project_dir ? getPackRoutingPath(index.project_dir, pack.pack_id) : null,
    fresh_worker_per_task: configured ? freshWorkerPerTask : null,
    fresh_worker_per_task_source: configured ? freshWorkerPerTaskSource : null
  };
}

export function inspectAllPacks({ homeDir = os.homedir(), workspaceRoot = null, skillRoot, resolvedIndex = null } = {}) {
  const index = resolvedIndex ?? resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const ids = discoverPackIds({ skillRoot });
  return ids.map((id) => {
    try {
      return inspectPackConfiguration({ homeDir, workspaceRoot, packId: id, skillRoot, resolvedIndex: index });
    } catch (err) {
      return {
        pack_id: id,
        configured: false,
        has_routing_file: false,
        configured_scopes: [],
        global_routing_file: null,
        workspace_routing_file: null,
        expected_global_file: getPackRoutingPath(index.global_dir, id),
        expected_workspace_file: index.project_dir ? getPackRoutingPath(index.project_dir, id) : null,
        fresh_worker_per_task: null,
        fresh_worker_per_task_source: null,
        error: { code: err.code || "ERR_CONFIG_INVALID", message: err.message }
      };
    }
  });
}

export function listConfiguredPacks({ homeDir = os.homedir(), workspaceRoot = null, skillRoot, resolvedIndex = null } = {}) {
  return inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex })
    .filter((entry) => entry.configured)
    .map((entry) => entry.pack_id);
}

export function loadEffectiveConfig({ homeDir = os.homedir(), workspaceRoot = null, allowUninitialized = false, skillRoot, packId = null } = {}) {
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const workspaceIsHome = index.workspace_is_home;

  const activeOrchestration = packId ?? index.active_pack;
  const activeOrchestrationSource = packId != null ? "override" : index.source;
  const pack = loadBuiltinPack(activeOrchestration, { skillRoot });

  const inspected = inspectPackConfiguration({
    homeDir,
    workspaceRoot,
    packId: pack.pack_id,
    skillRoot,
    resolvedIndex: index
  });
  const globalLayer = inspected.global_layer;
  const projectLayer = inspected.workspace_layer;

  const gData = globalLayer?.data ? structuredClone(globalLayer.data) : {};
  const pData = projectLayer?.data ? structuredClone(projectLayer.data) : {};

  // Drop roles belonging exclusively to other packs when reading a legacy v1 flat routing.json.
  const excluded = listOtherPackExclusiveRoles(pack, { skillRoot });
  if (globalLayer?.format === "legacy_v1" && gData.roles) {
    gData.roles = Object.fromEntries(Object.entries(gData.roles).filter(([k]) => !excluded.has(k)));
  }
  if (projectLayer?.format === "legacy_v1" && pData.roles) {
    pData.roles = Object.fromEntries(Object.entries(pData.roles).filter(([k]) => !excluded.has(k)));
  }

  for (const [layer, data] of [[globalLayer, gData], [projectLayer, pData]]) {
    if (layer) validateRoleAliases(data.roles || {}, { file: layer.file, layer: layer.layer }, pack);
  }

  const configuredPacks = listConfiguredPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: index });
  const initialized = inspected.configured;
  if (!initialized && !allowUninitialized) {
    if (configuredPacks.length === 0 && packId == null) {
      throw new OrcaTeamError(
        "ERR_CONFIG_NOT_INITIALIZED",
        `No configured pack routing found under ~/.agents/orca-team/packs/<pack>/routing.json or .agents/orca-team/packs/<pack>/routing.json. Run orca-team-setup to initialize.`,
        {
          packId: pack.pack_id,
          expectedGlobalFile: inspected.expected_global_file,
          expectedWorkspaceFile: inspected.expected_workspace_file,
          workspaceRoot
        }
      );
    }
    throw new OrcaTeamError(
      "ERR_PACK_NOT_CONFIGURED",
      `Pack "${pack.pack_id}" has not been configured yet (missing configured packs/${pack.pack_id}/routing.json). Only configured packs may be used by orca-team; run orca-team-setup to configure "${pack.pack_id}" first.`,
      {
        packId: pack.pack_id,
        expectedGlobalFile: inspected.expected_global_file,
        expectedWorkspaceFile: inspected.expected_workspace_file,
        configuredPacks
      }
    );
  }

  const disabledOrchestrations = Array.from(
    new Set([
      ...(index.global_config?.data?.disabled_orchestrations || []),
      ...(index.workspace_config?.data?.disabled_orchestrations || []),
      ...(index.legacy_global?.data?.disabled_orchestrations || []),
      ...(index.legacy_workspace?.data?.disabled_orchestrations || []),
      ...(gData.disabled_orchestrations || []),
      ...(pData.disabled_orchestrations || [])
    ])
  );
  const freshWorkerPerTask =
    pData.fresh_worker_per_task !== undefined
      ? Boolean(pData.fresh_worker_per_task)
      : gData.fresh_worker_per_task !== undefined
        ? Boolean(gData.fresh_worker_per_task)
        : false;
  const freshWorkerPerTaskSource =
    pData.fresh_worker_per_task !== undefined
      ? "workspace"
      : gData.fresh_worker_per_task !== undefined
        ? "global"
        : "default";

  removeLegacyActivationDefaults(gData, "global");
  removeLegacyActivationDefaults(pData, "workspace");
  const gRoles = canonicalRoutingRoles(gData.roles, pack);
  const pRoles = canonicalRoutingRoles(pData.roles, pack);
  const allRoleNames = new Set([...Object.keys(gRoles), ...Object.keys(pRoles)]);
  // Older routing files may predate the selected pack's entry role. Do not invent a candidate for it.
  if (allRoleNames.size) {
    for (const name of pack.manifest.default_active_roles) allRoleNames.add(name);
  }

  const mergedRoles = {};
  for (const roleName of allRoleNames) {
    const gr = gRoles[roleName] || {};
    const pr = pRoles[roleName] || {};
    const hasGr = Object.prototype.hasOwnProperty.call(gRoles, roleName);
    const hasPr = Object.prototype.hasOwnProperty.call(pRoles, roleName);

    const provenance = {};
    const enabled = pr.enabled !== undefined ? Boolean(pr.enabled) : gr.enabled !== undefined ? Boolean(gr.enabled) : true;
    provenance.enabled = pr.enabled !== undefined ? "workspace" : gr.enabled !== undefined ? "global" : "default";

    const globalActive = gr.default_active;
    const projectActive = pr.default_active;
    const defaultActive = Boolean(projectActive ?? globalActive ?? pack.manifest.default_active_roles.includes(roleName));
    provenance.default_active = projectActive !== undefined ? "workspace" : globalActive !== undefined ? "global" : "default";

    const defaultCandidate = pr.default_candidate !== undefined ? pr.default_candidate : gr.default_candidate ?? null;
    provenance.default_candidate =
      pr.default_candidate !== undefined ? "workspace" : gr.default_candidate !== undefined ? "global" : "none";

    // Support both `default_review` (preferred N>=1) and backwards-compatible `default_dual_review`
    const projReview = pr.default_review !== undefined ? pr.default_review : pr.default_dual_review;
    const globReview = gr.default_review !== undefined ? gr.default_review : gr.default_dual_review;
    const defaultReview = projReview !== undefined ? projReview : globReview ?? null;
    provenance.default_review = projReview !== undefined ? "workspace" : globReview !== undefined ? "global" : "none";
    provenance.default_dual_review = provenance.default_review;

    // Project default_skills replaces global list wholesale; [] clears
    let defaultSkills = Array.isArray(gr.default_skills) ? [...gr.default_skills] : [];
    provenance.default_skills = Array.isArray(gr.default_skills) ? "global" : "default";
    if (hasPr && pr.default_skills !== undefined) {
      if (!Array.isArray(pr.default_skills)) {
        throw new OrcaTeamError(
          "ERR_CONFIG_INVALID_SCHEMA",
          `Role "${roleName}.default_skills" must be an array of skill names.`,
          { role: roleName }
        );
      }
      defaultSkills = [...pr.default_skills];
      provenance.default_skills = "workspace";
    }

    const gCands = gr.candidates || {};
    const pCands = pr.candidates || {};
    const allCandIds = Array.from(new Set([...Object.keys(gCands), ...Object.keys(pCands)]));
    const mergedCandidates = {};
    for (const cid of allCandIds) {
      mergedCandidates[cid] = mergeCandidate(gCands[cid], pCands[cid], roleName, cid);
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
      source: hasPr && hasGr ? "merged" : hasPr ? "workspace" : hasGr ? "global" : "unconfigured",
      provenance
    };
  }

  return {
    initialized,
    pack_configured: initialized,
    configured_packs: configuredPacks,
    sources: {
      global: globalLayer ? globalLayer.file : null,
      workspace: projectLayer ? projectLayer.file : null,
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
    roles: mergedRoles
  };
}
