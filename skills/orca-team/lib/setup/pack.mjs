import os from "node:os";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import {
  inspectAllPacks,
  inspectPackConfiguration,
  readConfigIndexFile,
  resolveConfiguredActivePack
} from "../config/routing.mjs";
import { listBuiltinPacks, loadBuiltinPack } from "../packs/registry.mjs";
import { withConfigIndexLock } from "./routing-file.mjs";

function checkWorkspaceOption(workspaceRoot) {
  if (workspaceRoot !== null && !workspaceRoot.trim()) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "--workspace requires a non-empty directory.");
  }
}

export function setupPackList({ homeDir = os.homedir(), workspaceRoot = null, skillRoot } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const inspected = inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: index });
  const byId = new Map(inspected.map((item) => [item.pack_id, item]));
  const packs = listBuiltinPacks({ skillRoot }).map((meta) => {
    const info = byId.get(meta.pack_id);
    return {
      ...meta,
      configured: Boolean(info?.configured),
      configured_scopes: info?.configured_scopes || [],
      global_routing_file: info?.global_routing_file || null,
      workspace_routing_file: info?.workspace_routing_file || null,
      expected_global_file: info?.expected_global_file || null,
      expected_workspace_file: info?.expected_workspace_file || null,
      fresh_worker_per_task: info?.fresh_worker_per_task ?? null,
      fresh_worker_per_task_source: info?.fresh_worker_per_task_source ?? null,
      ...(info?.error ? { config_error: info.error } : {})
    };
  });
  const configuredPacks = packs.filter((p) => p.configured).map((p) => p.pack_id);
  const activeEntry = packs.find((p) => p.pack_id === index.active_pack) || null;
  return {
    packs,
    configured_packs: configuredPacks,
    global_pack: index.global_pack,
    workspace_pack: index.workspace_pack,
    active_pack: index.active_pack,
    active_pack_configured: Boolean(activeEntry?.configured),
    source: index.source
  };
}

export function setupPackUse({ packId, homeDir = os.homedir(), workspaceRoot = null, skillRoot } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const pack = loadBuiltinPack(packId, { skillRoot });
  const scope = workspaceRoot ? "workspace" : "global";
  return withConfigIndexLock({ homeDir, workspaceRoot, scope, apply: true }, ({ file }) => {
    const inspected = inspectPackConfiguration({
      homeDir,
      workspaceRoot: scope === "workspace" ? workspaceRoot : null,
      packId: pack.pack_id,
      skillRoot
    });
    if (!inspected.configured) {
      throw new OrcaTeamError(
        "ERR_PACK_NOT_CONFIGURED",
        `Pack "${pack.pack_id}" has not been configured yet for ${scope} scope (missing configured packs/${pack.pack_id}/routing.json). Only configured packs may be activated or used by orca-team; run orca-team-setup to configure "${pack.pack_id}" first.`,
        {
          packId: pack.pack_id,
          scope,
          expectedGlobalFile: inspected.expected_global_file,
          expectedWorkspaceFile: inspected.expected_workspace_file
        }
      );
    }

    const existing = readConfigIndexFile(file, scope, scope === "workspace" ? workspaceRoot : null);
    const nextConfig = {
      ...(existing?.data || {}),
      schema_version: 2,
      active_pack: pack.pack_id
    };
    delete nextConfig.active_orchestration;
    atomicWriteJson(file, nextConfig);
    return {
      scope,
      active_pack: pack.pack_id,
      target_file: file,
      global_routing_file: inspected.global_routing_file,
      workspace_routing_file: inspected.workspace_routing_file
    };
  });
}
