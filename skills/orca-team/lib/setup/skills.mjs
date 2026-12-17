import fs from "node:fs";
import { ensureStrategyDocsMaterialized, readExistingPackRoutingRaw, withRoutingLock } from "./routing-file.mjs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { loadEffectiveConfig, normalizeRoleKey } from "../config/routing.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import { safeRealpath } from "../core/paths.mjs";
import { canonicalRoutingRoles } from "../config/routing.mjs";
import { SUPPORTED_HOOK_TARGETS, setupSessionHooks } from "./hooks.mjs";

export function getCliSkillDirs(homeDir, env = process.env) {
  const claudeBase = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(homeDir, ".claude");
  return {
    shared: path.join(homeDir, ".agents", "skills"),
    codex: path.join(homeDir, ".agents", "skills"),
    pi: path.join(homeDir, ".agents", "skills"),
    claude: path.join(claudeBase, "skills"),
    antigravity: path.join(homeDir, ".gemini", "skills"),
    gemini: path.join(homeDir, ".gemini", "skills"),
    cursor: path.join(homeDir, ".cursor", "skills"),
    opencode: path.join(homeDir, ".config", "opencode", "skills")
  };
}

export function scanLocalSkillCandidates(homeDir, workspaceRoot, env = process.env) {
  const dirs = getCliSkillDirs(homeDir, env);
  if (workspaceRoot) dirs.workspace = path.join(workspaceRoot, ".agents", "skills");

  const found = {};
  const seen = new Set();
  for (const [scope, dir] of Object.entries(dirs)) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      const real = safeRealpath(dir);
      if (seen.has(real)) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
      seen.add(real);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const candidatePath = path.join(dir, entry.name);
      const skillMd = path.join(candidatePath, "SKILL.md");
      if (fs.existsSync(skillMd)) {
        if (!found[entry.name]) {
          found[entry.name] = {
            skill: entry.name,
            verification_state: "candidate_found",
            locations: []
          };
        }
        found[entry.name].locations.push({ scope, path: candidatePath });
      }
    }
  }
  return found;
}

export function setupBindSkill(options = {}) {
  return withRoutingLock(options, target => updateSkills(options, target));
}

function updateSkills({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  skillRoot = undefined,
  role,
  addSkills = [],
  removeSkills = [],
  apply = false
}, target) {
  const { file: targetFile, packId: resolvedPackId } = target;
  const effective = loadEffectiveConfig({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    packId: resolvedPackId,
    skillRoot,
    allowUninitialized: true
  });
  const canonicalRole = normalizeRoleKey(role, effective.pack);
  const beforeSkills = [...(effective.roles?.[canonicalRole]?.default_skills || [])];
  const removeSet = new Set(removeSkills.map((s) => String(s).trim()).filter(Boolean));
  const afterSkills = Array.from(
    new Set([
      ...beforeSkills.filter((s) => !removeSet.has(s)),
      ...addSkills.map((s) => String(s).trim()).filter(Boolean)
    ])
  );

  const existingRaw = readExistingPackRoutingRaw(target, { homeDir, workspaceRoot, scope, skillRoot });
  const nextRaw = structuredClone(existingRaw);
  nextRaw.schema_version = 2;
  nextRaw.pack_id = resolvedPackId;
  delete nextRaw.active_pack;
  delete nextRaw.active_orchestration;
  nextRaw.roles = canonicalRoutingRoles(nextRaw.roles, effective.pack);
  nextRaw.roles[canonicalRole] = nextRaw.roles[canonicalRole] || {};
  nextRaw.roles[canonicalRole].default_skills = afterSkills;

  if (apply) {
    ensureStrategyDocsMaterialized(target, { sourcePack: target.pack });
    atomicWriteJson(targetFile, nextRaw);
  }

  return {
    scope,
    pack_id: resolvedPackId,
    target_file: targetFile,
    role: canonicalRole,
    before_skills: beforeSkills,
    after_skills: afterSkills,
    applied: Boolean(apply),
    note: "Project-layer default_skills replaces global list wholesale; merged inherited items were preserved automatically."
  };
}

function resolveHookTargetsForLink(targets = []) {
  const mapped = new Set();
  for (const raw of targets) {
    const clean = String(raw || "").trim().toLowerCase();
    if (!clean) continue;
    if (SUPPORTED_HOOK_TARGETS.includes(clean)) {
      mapped.add(clean);
    } else if (clean === "agy" || clean === "gemini") {
      mapped.add("antigravity");
    } else if (clean === "shared") {
      mapped.add("codex");
      mapped.add("pi");
    }
  }
  return [...mapped];
}

export function setupLink({
  skillRoot,
  homeDir = os.homedir(),
  targets = [],
  apply = false,
  includeHooks = true,
  env = process.env
} = {}) {
  const skillsParent = path.dirname(safeRealpath(skillRoot));
  const skillEntries = [
    { name: "orca-team", src: path.join(skillsParent, "orca-team") },
    { name: "orca-team-setup", src: path.join(skillsParent, "orca-team-setup") }
  ].filter((s) => fs.existsSync(s.src));

  const cliDirs = getCliSkillDirs(homeDir, env);
  const results = [];

  for (const target of targets) {
    const destRoot = cliDirs[target];
    if (!destRoot) {
      results.push({ target, skill: null, status: "unknown_target", detail: `No known skill directory mapping for "${target}".` });
      continue;
    }

    for (const sk of skillEntries) {
      const destPath = path.join(destRoot, sk.name);
      const realSrc = safeRealpath(sk.src);

      if (fs.existsSync(destPath)) {
        const lstat = fs.lstatSync(destPath);
        if (lstat.isSymbolicLink() && safeRealpath(destPath) === realSrc) {
          results.push({ target, skill: sk.name, dest: destPath, src: realSrc, status: "already_linked" });
          continue;
        }
        results.push({
          target,
          skill: sk.name,
          dest: destPath,
          src: realSrc,
          status: "conflict_skipped",
          detail: "Existing file or third-party directory found; refusing to overwrite."
        });
        continue;
      }

      let isBrokenLink = false;
      try {
        const lstat = fs.lstatSync(destPath);
        if (lstat.isSymbolicLink()) isBrokenLink = true;
      } catch {
        // ENOENT
      }
      if (isBrokenLink) {
        results.push({
          target,
          skill: sk.name,
          dest: destPath,
          src: realSrc,
          status: "conflict_skipped",
          detail: "Broken symlink exists at destination; refusing to overwrite automatically."
        });
        continue;
      }

      if (!apply) {
        results.push({ target, skill: sk.name, dest: destPath, src: realSrc, status: "planned_link" });
        continue;
      }

      try {
        fs.mkdirSync(destRoot, { recursive: true });
        fs.symlinkSync(realSrc, destPath, "dir");
        results.push({ target, skill: sk.name, dest: destPath, src: realSrc, status: "linked" });
      } catch (err) {
        results.push({
          target,
          skill: sk.name,
          dest: destPath,
          src: realSrc,
          status: "link_failed_skipped",
          detail: `Symlink failed (${err.code || err.message}); never falling back to copy.`
        });
      }
    }
  }

  let sessionHooks = null;
  if (includeHooks) {
    const hookTargets = resolveHookTargetsForLink(targets);
    if (hookTargets.length > 0) {
      sessionHooks = setupSessionHooks({
        skillRoot,
        homeDir,
        targets: hookTargets,
        apply: Boolean(apply),
        env
      });
    }
  }

  return {
    applied: Boolean(apply),
    results,
    ...(sessionHooks ? { session_hooks: sessionHooks } : {})
  };
}
