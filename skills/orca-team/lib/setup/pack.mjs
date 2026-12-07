import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import { getGlobalConfigDir, getProjectConfigDir, isSameDir, readRoutingFile, removeLegacyActivationDefaults, validateRoleAliases } from "../config/routing.mjs";
import { listBuiltinPacks, loadBuiltinPack } from "../packs/registry.mjs";

import { initialRouting, withRoutingLock } from "./routing-file.mjs";

function selection(layer) {
  return layer?.data.active_pack ?? layer?.data.active_orchestration ?? null;
}

function checkWorkspaceOption(workspaceRoot) {
  if (workspaceRoot !== null && !workspaceRoot.trim()) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "--workspace requires a non-empty directory.");
  }
}

export function setupPackList({ homeDir = os.homedir(), workspaceRoot = null, skillRoot } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const globalFile = path.join(getGlobalConfigDir(homeDir), "routing.json");
  const globalPack = selection(readRoutingFile(globalFile, "global"));
  let workspacePack = null;
  if (workspaceRoot && !isSameDir(homeDir, workspaceRoot)) {
    const file = path.join(getProjectConfigDir(workspaceRoot), "routing.json");
    workspacePack = selection(readRoutingFile(file, "workspace", workspaceRoot));
  }
  return {
    packs: listBuiltinPacks({ skillRoot }),
    global_pack: globalPack, workspace_pack: workspacePack,
    active_pack: workspacePack ?? globalPack ?? "default",
    source: workspacePack != null ? "workspace" : globalPack != null ? "global" : "default"
  };
}

export function setupPackUse({ packId, homeDir = os.homedir(), workspaceRoot = null, skillRoot } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const pack = loadBuiltinPack(packId, { skillRoot });
  const scope = workspaceRoot ? "workspace" : "global";
  return withRoutingLock({ homeDir, workspaceRoot, scope, apply: true }, ({ file }) => {
    const layer = readRoutingFile(file, scope, workspaceRoot);
    const routing = layer?.data ?? initialRouting({ homeDir, scope, skillRoot });
    validateRoleAliases(routing.roles || {}, { file, layer: scope }, pack);
    removeLegacyActivationDefaults(routing, scope);
    routing.active_pack = pack.pack_id;
    atomicWriteJson(file, routing);
    return { scope, active_pack: packId, target_file: file };
  });
}
