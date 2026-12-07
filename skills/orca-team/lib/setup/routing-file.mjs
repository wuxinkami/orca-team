import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock } from "../core/lock-store.mjs";
import { assertInsideDir, assertProjectWriteNotGlobal, getGlobalConfigDir, getProjectConfigDir } from "../config/routing.mjs";
import { BUILTIN_SKILL_ROOT } from "../packs/registry.mjs";

export function routingTarget({ homeDir = os.homedir(), workspaceRoot, scope = "global" }) {
  if (scope !== "workspace" && scope !== "global") throw new OrcaTeamError("ERR_INVALID_SCOPE", "Use global or workspace scope.");
  let dir = getGlobalConfigDir(homeDir);
  if (scope === "workspace") {
    assertProjectWriteNotGlobal({ homeDir, workspaceRoot });
    if (!fs.statSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Workspace does not exist: "${workspaceRoot}".`);
    }
    dir = assertInsideDir(workspaceRoot, getProjectConfigDir(workspaceRoot));
  }
  const file = path.join(dir, "routing.json");
  if (scope === "workspace") assertInsideDir(workspaceRoot, file);
  return { dir, file };
}

export function withRoutingLock(options, update) {
  const target = routingTarget(options);
  if (!options.apply) return update(target);
  const lock = acquireWorkspaceLock(target.dir);
  try {
    return update(target);
  } finally {
    lock.release();
  }
}

export function initialRouting({ homeDir = os.homedir(), scope, skillRoot = BUILTIN_SKILL_ROOT }) {
  if (scope === "workspace" && fs.existsSync(path.join(getGlobalConfigDir(homeDir), "routing.json"))) {
    return { schema_version: 1, roles: {} };
  }
  return JSON.parse(fs.readFileSync(path.join(skillRoot, "templates", "routing.example.json"), "utf8"));
}
