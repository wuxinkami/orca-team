import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OrcaTeamError } from "../core/errors.mjs";
import { safeRealpath } from "../core/paths.mjs";
import { getPackActionSkillSpec, getPackWorkerRoles, getRolePhase, getRoleWorktreePlacement, invalidManifest, isPackId, isRoleName, normalizeTaskWorktreeConfig, validatePackManifest } from "./manifest.mjs";

export { buildMinimalLaunchPrompt } from "./prompts.mjs";
export { getPackActionSkillSpec, getPackWorkerRoles, getRolePhase, getRoleWorktreePlacement, normalizeTaskWorktreeConfig, validatePackManifest } from "./manifest.mjs";

export const BUILTIN_SKILL_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function hasManifest(dir) {
  return fs.statSync(path.join(dir, "manifest.json"), { throwIfNoEntry: false })?.isFile() === true;
}

function hasRoutingFile(dir) {
  return fs.statSync(path.join(dir, "routing.json"), { throwIfNoEntry: false })?.isFile() === true;
}

function sameDir(a, b) {
  if (!a || !b) return false;
  return safeRealpath(a) === safeRealpath(b);
}

function confinedPath(root, ...segments) {
  const file = path.join(root, ...segments);
  const relative = path.relative(fs.realpathSync(root), fs.realpathSync(file));
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw invalidManifest(file, "file resolves outside its pack directory");
  }
  return file;
}

function sortPackIds(ids) {
  const unique = Array.from(new Set(ids)).sort();
  return unique.includes("default") ? ["default", ...unique.filter(id => id !== "default")] : unique;
}

export function getGlobalOrchestrationsRoot(homeDir = os.homedir()) {
  return path.join(homeDir, ".agents", "orca-team", "orchestrations");
}

export function getProjectOrchestrationsRoot(workspaceRoot) {
  return workspaceRoot ? path.join(workspaceRoot, ".agents", "orca-team", "orchestrations") : null;
}

function scanPackIdsUnder(root, { requireRouting = false } = {}) {
  if (!root || !fs.existsSync(root)) return [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => {
      if (!entry.isDirectory() || !isPackId(entry.name)) return false;
      const candidate = path.join(root, entry.name);
      if (!hasManifest(candidate)) return false;
      if (requireRouting && !hasRoutingFile(candidate)) return false;
      return true;
    })
    .map((entry) => entry.name);
}

// Old packs keep their physical Markdown paths. Expose one role name to all runtime consumers.
function normalizeLegacyRouter(manifest, roles) {
  if (!roles.secretary) return;
  const canonical = name => name === "secretary" ? "router" : name;
  const definition = { ...manifest.roles.secretary, file: "router.md", title: "router" };
  if (definition.summary) definition.summary = "只管窗口和原样转发，不派工、不代问授权、不审批";
  manifest.roles.router = definition;
  roles.router = { ...definition, path: roles.secretary.path, file: roles.secretary.file };
  delete manifest.roles.secretary;
  delete roles.secretary;
  manifest.user_entry_roles = manifest.user_entry_roles.map(canonical);
  manifest.default_active_roles = manifest.default_active_roles.map(canonical);
  delete manifest.role_aliases.router;
  for (const [alias, role] of Object.entries(manifest.role_aliases)) manifest.role_aliases[alias] = canonical(role);
  for (const phase of Object.values(manifest.phases || {})) phase.roles = phase.roles.map(canonical);
}

export function loadPackFromDirectory(dir, packId, { source = "global", boundaryRoot = null, requireRouting = false } = {}) {
  if (!isPackId(packId) || !dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !hasManifest(dir)) {
    throw new OrcaTeamError("ERR_UNKNOWN_PACK", `Strategy pack "${packId}" not found in "${dir || ""}".`, {
      pack_id: packId,
      dir
    });
  }
  if (boundaryRoot) {
    const rel = path.relative(safeRealpath(boundaryRoot), safeRealpath(dir));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new OrcaTeamError("ERR_PROJECT_SECURITY_VIOLATION", `Strategy pack "${packId}" escapes workspace boundary.`, {
        pack_id: packId,
        dir,
        boundaryRoot
      });
    }
  }
  try {
    const file = confinedPath(dir, "manifest.json");
    const manifest = validatePackManifest(JSON.parse(fs.readFileSync(file, "utf8")), packId);
    const orchestrationPath = confinedPath(dir, manifest.orchestration_file);
    if (!fs.statSync(orchestrationPath).isFile()) {
      throw invalidManifest(orchestrationPath, "expected orchestration.md file");
    }
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(orchestrationPath)).digest("hex");
    const roles = Object.fromEntries(Object.entries(manifest.roles).map(([role, definition]) => {
      const rolePath = confinedPath(dir, manifest.roles_dir, definition.file);
      if (!fs.statSync(rolePath).isFile()) throw invalidManifest(rolePath, "expected a Markdown file");
      return [role, { ...definition, path: rolePath }];
    }));
    normalizeLegacyRouter(manifest, roles);
    const routingPath = path.join(dir, "routing.json");
    if (requireRouting) {
      const checkedRouting = confinedPath(dir, "routing.json");
      if (!fs.statSync(checkedRouting).isFile()) {
        throw invalidManifest(checkedRouting, "expected routing.json file");
      }
    }
    return {
      pack_id: packId,
      manifest,
      pack_dir: dir,
      orchestration_path: orchestrationPath,
      orchestration_sha256: sha256,
      routing_path: fs.existsSync(routingPath) ? routingPath : null,
      roles,
      source,
      is_preset_template: source === "preset"
    };
  } catch (err) {
    if (err instanceof OrcaTeamError) throw err;
    throw invalidManifest(packId, err.message);
  }
}

// ---------- Preset Templates (read-only blueprints inside skill/orchestrations/; NEVER directly runnable) ----------

export function discoverPresetIds({ skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  const base = skillRoot ?? BUILTIN_SKILL_ROOT;
  const root = path.join(base, "orchestrations");
  if (!fs.existsSync(root)) return [];
  const checkedRoot = confinedPath(base, "orchestrations");
  return sortPackIds(scanPackIdsUnder(checkedRoot, { requireRouting: false }));
}

export function loadPresetPack(packId, { skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  const base = skillRoot ?? BUILTIN_SKILL_ROOT;
  const candidate = isPackId(packId) ? path.join(base, "orchestrations", packId) : null;
  if (!candidate || !fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() || !hasManifest(candidate)) {
    throw new OrcaTeamError("ERR_UNKNOWN_PACK", `Unknown preset template "${packId}". Select one with setup pack use <pack>.`, {
      pack_id: packId,
      available_packs: discoverPresetIds({ skillRoot }),
      suggestion: "setup pack use <pack>"
    });
  }
  const packsRoot = confinedPath(base, "orchestrations");
  const dir = confinedPath(packsRoot, packId);
  return loadPackFromDirectory(dir, packId, { source: "preset", boundaryRoot: packsRoot, requireRouting: false });
}

export function listPresetPacks(options = {}) {
  return discoverPresetIds(options).map((id) => {
    const { pack_id, title, description, user_entry_roles, default_active_roles } = loadPresetPack(id, options).manifest;
    return {
      pack_id,
      title,
      description,
      user_entry_roles,
      default_active_roles,
      source: "preset",
      is_preset_template: true
    };
  });
}

// Backward-compatible exports for preset inspection (setup / checks / tests)
export const discoverPackIds = discoverPresetIds;
export const loadBuiltinPack = loadPresetPack;
export const listBuiltinPacks = listPresetPacks;

// ---------- Materialized Runnable Strategies (.agents/orca-team/orchestrations/<id>/) ----------

export function discoverUserPackIds({ homeDir = os.homedir(), workspaceRoot = null, requireRouting = false } = {}) {
  const globalIds = scanPackIdsUnder(getGlobalOrchestrationsRoot(homeDir), { requireRouting });
  let projectIds = [];
  if (workspaceRoot && !sameDir(homeDir, workspaceRoot)) {
    projectIds = scanPackIdsUnder(getProjectOrchestrationsRoot(workspaceRoot), { requireRouting });
  }
  return sortPackIds([...globalIds, ...projectIds]);
}

export function discoverAllKnownPackIds({ homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  const userIds = discoverUserPackIds({ homeDir, workspaceRoot, requireRouting: false });
  const presetIds = discoverPresetIds({ skillRoot });
  return sortPackIds([...userIds, ...presetIds]);
}

export function loadUserPackInScope(packId, { scope = "global", homeDir = os.homedir(), workspaceRoot = null, requireRouting = false } = {}) {
  if (!isPackId(packId)) return null;
  if (scope === "workspace") {
    if (!workspaceRoot || sameDir(homeDir, workspaceRoot)) return null;
    const wsOrchRoot = getProjectOrchestrationsRoot(workspaceRoot);
    const dir = path.join(wsOrchRoot, packId);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !hasManifest(dir)) return null;
    if (requireRouting && !hasRoutingFile(dir)) return null;
    return loadPackFromDirectory(dir, packId, { source: "workspace", boundaryRoot: workspaceRoot, requireRouting });
  }
  const globalOrchRoot = getGlobalOrchestrationsRoot(homeDir);
  const dir = path.join(globalOrchRoot, packId);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !hasManifest(dir)) return null;
  if (requireRouting && !hasRoutingFile(dir)) return null;
  return loadPackFromDirectory(dir, packId, { source: "global", boundaryRoot: globalOrchRoot, requireRouting });
}

/**
 * Loads a materialized runnable orchestration pack from project or global
 * `.agents/orca-team/orchestrations/<packId>/` (project takes priority on same packId).
 * NEVER executes directly from built-in preset templates under `skills/orca-team/orchestrations/`.
 */
export function loadRunnablePack(packId, { homeDir = os.homedir(), workspaceRoot = null, requireRouting = true } = {}) {
  if (isPackId(packId)) {
    const wsPack = loadUserPackInScope(packId, { scope: "workspace", homeDir, workspaceRoot, requireRouting });
    if (wsPack) return wsPack;
    const globalPack = loadUserPackInScope(packId, { scope: "global", homeDir, workspaceRoot, requireRouting });
    if (globalPack) return globalPack;
  }
  const available = discoverUserPackIds({ homeDir, workspaceRoot, requireRouting });
  throw new OrcaTeamError(
    "ERR_PACK_NOT_CONFIGURED",
    `Strategy pack "${packId}" is not materialized under .agents/orca-team/orchestrations/${packId}/. Built-in skill templates cannot be executed directly; run orca-team-setup to configure or create "${packId}" first.`,
    {
      pack_id: packId,
      available_runnable_packs: available,
      expected_global_dir: path.join(getGlobalOrchestrationsRoot(homeDir), String(packId || "")),
      expected_workspace_dir: workspaceRoot && !sameDir(homeDir, workspaceRoot)
        ? path.join(getProjectOrchestrationsRoot(workspaceRoot), String(packId || ""))
        : null
    }
  );
}

/**
 * Resolves a pack for setup/preview: prefers materialized runnable pack (project > global),
 * falling back to read-only Preset Template ONLY for preview/setup authoring.
 */
export function loadPackForPreview(packId, { homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  if (isPackId(packId)) {
    const wsPack = loadUserPackInScope(packId, { scope: "workspace", homeDir, workspaceRoot, requireRouting: false });
    if (wsPack) return wsPack;
    const globalPack = loadUserPackInScope(packId, { scope: "global", homeDir, workspaceRoot, requireRouting: false });
    if (globalPack) return globalPack;
  }
  return loadPresetPack(packId, { skillRoot });
}

export function listRunnablePacks({ homeDir = os.homedir(), workspaceRoot = null, requireRouting = true } = {}) {
  const ids = discoverUserPackIds({ homeDir, workspaceRoot, requireRouting });
  const out = [];
  for (const id of ids) {
    try {
      const wsPack = loadUserPackInScope(id, { scope: "workspace", homeDir, workspaceRoot, requireRouting });
      const globalPack = loadUserPackInScope(id, { scope: "global", homeDir, workspaceRoot, requireRouting });
      const active = wsPack || globalPack;
      if (!active) continue;
      const scopes = [];
      if (globalPack) scopes.push("global");
      if (wsPack) scopes.push("workspace");
      out.push({
        pack_id: active.pack_id,
        title: active.manifest.title,
        description: active.manifest.description,
        user_entry_roles: active.manifest.user_entry_roles,
        default_active_roles: active.manifest.default_active_roles,
        source: active.source,
        configured_scopes: scopes,
        pack_dir: active.pack_dir,
        global_pack_dir: globalPack?.pack_dir || null,
        workspace_pack_dir: wsPack?.pack_dir || null
      });
    } catch {
      // Skip malformed directories in summary listings; direct load surfaces detailed errors.
    }
  }
  return out;
}

export function listOtherPackExclusiveRoles(currentPack, { skillRoot = BUILTIN_SKILL_ROOT, homeDir = null, workspaceRoot = null } = {}) {
  const roles = new Set();
  const seen = new Set();
  const inspectPack = (other) => {
    if (!other || other.pack_id === currentPack.pack_id || seen.has(other.pack_id)) return;
    seen.add(other.pack_id);
    for (const role of Object.keys(other.roles || {})) {
      if (!Object.hasOwn(currentPack.roles, role) && !Object.hasOwn(currentPack.manifest.role_aliases || {}, role)) {
        roles.add(role);
      }
    }
  };
  if (homeDir) {
    for (const id of discoverUserPackIds({ homeDir, workspaceRoot, requireRouting: false })) {
      try {
        inspectPack(loadPackForPreview(id, { homeDir, workspaceRoot, skillRoot }));
      } catch {
        // ignore invalid sibling during role exclusion scan
      }
    }
  }
  for (const id of discoverPresetIds({ skillRoot })) {
    try {
      inspectPack(loadPresetPack(id, { skillRoot }));
    } catch {
      // ignore
    }
  }
  return roles;
}

export function normalizePackRole(pack, rawRole) {
  const original = typeof rawRole === "string" ? rawRole.trim() : "";
  if (!isRoleName(original)) throw new OrcaTeamError("ERR_INVALID_ROLE", `Invalid role "${rawRole}".`);
  const aliases = pack?.manifest?.role_aliases || {};
  let role = original;
  if (Object.hasOwn(aliases, original)) {
    role = aliases[original];
  } else if (original === "secretary") {
    role = "router";
  }
  return { role, via_alias: original !== role, original };
}
