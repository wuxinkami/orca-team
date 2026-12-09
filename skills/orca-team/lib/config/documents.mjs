import fs from "node:fs";
import os from "node:os";
import { OrcaTeamError } from "../core/errors.mjs";
import {
  BUILTIN_SKILL_ROOT,
  discoverUserPackIds,
  loadPackForPreview,
  loadRunnablePack,
  normalizePackRole
} from "../packs/registry.mjs";
import { loadEffectiveConfig } from "./routing.mjs";

export function resolveRoleDoc({ role, allowUninitialized = false, ...options } = {}) {
  const { pack } = loadEffectiveConfig({ ...options, allowUninitialized });
  const name = normalizePackRole(pack, role).role;
  const file = pack.roles[name]?.path;
  if (!file) return { role: name, mode: "missing", sources: [], content: null };
  const layer = pack.source || "global";
  return { role: name, mode: layer, sources: [{ layer, file }], content: fs.readFileSync(file, "utf8") };
}

function orchestrationRecord(pack, disabledOrchestrations) {
  return {
    id: pack.pack_id,
    source: pack.source || "global",
    is_preset_template: Boolean(pack.is_preset_template),
    pack_dir: pack.pack_dir,
    file: pack.orchestration_path,
    content: fs.readFileSync(pack.orchestration_path, "utf8"),
    sha256: pack.orchestration_sha256,
    disabled: disabledOrchestrations.includes(pack.pack_id)
  };
}

/**
 * Discovers runnable user-materialized orchestrations under project & global
 * `.agents/orca-team/orchestrations/`. Preset templates are never returned as runnable.
 */
export function discoverOrchestrations({
  homeDir = os.homedir(),
  workspaceRoot = null,
  disabledOrchestrations = []
} = {}) {
  const ids = discoverUserPackIds({ homeDir, workspaceRoot, requireRouting: true });
  const items = {};
  for (const id of ids) {
    try {
      const pack = loadRunnablePack(id, { homeDir, workspaceRoot, requireRouting: true });
      items[id] = orchestrationRecord(pack, disabledOrchestrations);
    } catch {
      // Skip malformed directories in summary scan
    }
  }
  return { items };
}

export function resolveActiveOrchestration({
  homeDir = os.homedir(),
  workspaceRoot = null,
  skillRoot = BUILTIN_SKILL_ROOT,
  id,
  disabledOrchestrations,
  allowUninitialized = false,
  ...configOptions
} = {}) {
  const effective = id == null
    ? loadEffectiveConfig({ ...configOptions, homeDir, workspaceRoot, skillRoot, allowUninitialized })
    : null;
  const pack = effective?.pack ?? (
    allowUninitialized
      ? loadPackForPreview(id, { homeDir, workspaceRoot, skillRoot })
      : loadRunnablePack(id, { homeDir, workspaceRoot, requireRouting: true })
  );
  const disabled = disabledOrchestrations ?? effective?.disabled_orchestrations ?? [];
  const record = orchestrationRecord(pack, disabled);
  if (record.disabled) {
    throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `Orchestration "${record.id}" is explicitly disabled.`, { id: record.id });
  }
  return record;
}
