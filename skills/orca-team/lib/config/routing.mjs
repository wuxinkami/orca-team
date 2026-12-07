import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeRealpath } from "../core/paths.mjs";
import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { loadBuiltinPack, normalizePackRole } from "../packs/registry.mjs";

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

export function readRoutingFile(filePath, layer, boundaryRoot) {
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

export function loadEffectiveConfig({ homeDir = os.homedir(), workspaceRoot = null, allowUninitialized = false, skillRoot, packId = null } = {}) {
  const globalDir = getGlobalConfigDir(homeDir);
  const globalFile = path.join(globalDir, "routing.json");
  const globalLayer = readRoutingFile(globalFile, "global", null);

  let projectLayer = null;
  let workspaceIsHome = false;
  if (workspaceRoot) {
    workspaceIsHome = isSameDir(homeDir, workspaceRoot);
    if (!workspaceIsHome) {
      const projDir = getProjectConfigDir(workspaceRoot);
      const projFile = path.join(projDir, "routing.json");
      projectLayer = readRoutingFile(projFile, "workspace", workspaceRoot);
    }
  }

  const initialized = Boolean(globalLayer || projectLayer);
  if (!initialized && !allowUninitialized) {
    throw new OrcaTeamError(
      "ERR_CONFIG_NOT_INITIALIZED",
      "No routing.json found in global (~/.agents/orca-team/) or workspace (.agents/orca-team/). Run orca-team-setup to initialize.",
      { globalFile, workspaceRoot }
    );
  }

  const gData = globalLayer?.data || {};
  const pData = projectLayer?.data || {};

  const selectedProject = pData.active_pack ?? pData.active_orchestration;
  const selectedGlobal = gData.active_pack ?? gData.active_orchestration;
  const activeOrchestration = packId ?? selectedProject ?? selectedGlobal ?? "default";
  const activeOrchestrationSource = packId != null ? "override" : selectedProject != null ? "workspace" : selectedGlobal != null ? "global" : "default";
  const pack = loadBuiltinPack(activeOrchestration, { skillRoot });
  for (const layer of [globalLayer, projectLayer]) {
    if (layer) validateRoleAliases(layer.data.roles || {}, { file: layer.file, layer: layer.layer }, pack);
  }

  const disabledOrchestrations = Array.from(
    new Set([...(gData.disabled_orchestrations || []), ...(pData.disabled_orchestrations || [])])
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
    sources: {
      global: globalLayer ? globalLayer.file : null,
      workspace: projectLayer ? projectLayer.file : null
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
