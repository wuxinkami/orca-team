import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OrcaTeamError } from "../core/errors.mjs";
import { getPackActionSkillSpec, getPackWorkerRoles, getRolePhase, invalidManifest, isPackId, isRoleName, validatePackManifest } from "./manifest.mjs";

export { buildMinimalLaunchPrompt } from "./prompts.mjs";
export { getPackActionSkillSpec, getPackWorkerRoles, getRolePhase, validatePackManifest } from "./manifest.mjs";

export const BUILTIN_SKILL_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function hasManifest(dir) {
  return fs.statSync(path.join(dir, "manifest.json"), { throwIfNoEntry: false })?.isFile() === true;
}

export function discoverPackIds({ skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  const base = skillRoot ?? BUILTIN_SKILL_ROOT;
  if (!fs.existsSync(path.join(base, "orchestrations"))) return [];
  const root = bundledPath(base, "orchestrations");
  const ids = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isPackId(entry.name) && hasManifest(path.join(root, entry.name)))
    .map(entry => entry.name).sort();
  return ids.includes("default") ? ["default", ...ids.filter(id => id !== "default")] : ids;
}

function bundledPath(root, ...segments) {
  const file = path.join(root, ...segments);
  const relative = path.relative(fs.realpathSync(root), fs.realpathSync(file));
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw invalidManifest(file, "file resolves outside its built-in pack");
  }
  return file;
}

export function loadBuiltinPack(packId, { skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  const base = skillRoot ?? BUILTIN_SKILL_ROOT;
  const candidate = isPackId(packId) ? path.join(base, "orchestrations", packId) : null;
  if (!candidate || !fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() || !hasManifest(candidate)) {
    throw new OrcaTeamError("ERR_UNKNOWN_PACK", `Unknown built-in pack "${packId}". Select one with setup pack use <pack>.`, {
      pack_id: packId, available_packs: discoverPackIds({ skillRoot }), suggestion: "setup pack use <pack>"
    });
  }
  try {
    const packsRoot = bundledPath(base, "orchestrations");
    const dir = bundledPath(packsRoot, packId);
    const file = bundledPath(dir, "manifest.json");
    const manifest = validatePackManifest(JSON.parse(fs.readFileSync(file, "utf8")), packId);
    const orchestrationPath = bundledPath(dir, manifest.orchestration_file);
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(orchestrationPath)).digest("hex");
    const roles = Object.fromEntries(Object.entries(manifest.roles).map(([role, definition]) => {
      const rolePath = bundledPath(dir, manifest.roles_dir, definition.file);
      if (!fs.statSync(rolePath).isFile()) throw invalidManifest(rolePath, "expected a Markdown file");
      return [role, { ...definition, path: rolePath }];
    }));
    return { pack_id: packId, manifest, pack_dir: dir, orchestration_path: orchestrationPath, orchestration_sha256: sha256, roles };
  } catch (err) {
    if (err instanceof OrcaTeamError) throw err;
    throw invalidManifest(packId, err.message);
  }
}

export function listBuiltinPacks(options = {}) {
  return discoverPackIds(options).map(id => {
    const { pack_id, title, description, user_entry_roles, default_active_roles } = loadBuiltinPack(id, options).manifest;
    return { pack_id, title, description, user_entry_roles, default_active_roles };
  });
}

export function listOtherPackExclusiveRoles(currentPack, options = {}) {
  const roles = new Set();
  for (const id of discoverPackIds(options)) {
    if (id === currentPack.pack_id) continue;
    for (const role of Object.keys(loadBuiltinPack(id, options).roles)) {
      if (!Object.hasOwn(currentPack.roles, role) && !Object.hasOwn(currentPack.manifest.role_aliases, role)) roles.add(role);
    }
  }
  return roles;
}

export function normalizePackRole(pack, rawRole) {
  const original = typeof rawRole === "string" ? rawRole.trim() : "";
  if (!isRoleName(original)) throw new OrcaTeamError("ERR_INVALID_ROLE", `Invalid role "${rawRole}".`);
  const aliases = pack.manifest.role_aliases;
  const role = original === "router" ? "secretary" : Object.hasOwn(aliases, original) ? aliases[original] : original;
  // Preserve explicitly routed custom roles without giving them an issuer role or a built-in prompt.
  return { role, via_alias: original !== role, original };
}
