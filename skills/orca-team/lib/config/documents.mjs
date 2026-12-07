import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { discoverPackIds, loadBuiltinPack, normalizePackRole } from "../packs/registry.mjs";
import { loadEffectiveConfig } from "./routing.mjs";

export function resolveRoleDoc({ role, ...options } = {}) {
  const { pack } = loadEffectiveConfig({ ...options, allowUninitialized: true });
  const name = normalizePackRole(pack, role).role;
  const file = pack.roles[name]?.path;
  if (!file) return { role: name, mode: "missing", sources: [], content: null };
  return { role: name, mode: "builtin", sources: [{ layer: "builtin", file }], content: fs.readFileSync(file, "utf8") };
}

function orchestrationRecord(pack, disabledOrchestrations) {
  return {
    id: pack.pack_id,
    source: "builtin",
    file: pack.orchestration_path,
    content: fs.readFileSync(pack.orchestration_path, "utf8"),
    sha256: pack.orchestration_sha256,
    disabled: disabledOrchestrations.includes(pack.pack_id)
  };
}

export function discoverOrchestrations({ skillRoot, disabledOrchestrations = [] } = {}) {
  const items = Object.fromEntries(discoverPackIds({ skillRoot }).map(id =>
    [id, orchestrationRecord(loadBuiltinPack(id, { skillRoot }), disabledOrchestrations)]
  ));
  return { items };
}

export function resolveActiveOrchestration({ skillRoot, id, disabledOrchestrations, ...configOptions } = {}) {
  const effective = id == null ? loadEffectiveConfig({ ...configOptions, skillRoot, allowUninitialized: true }) : null;
  const pack = effective?.pack ?? loadBuiltinPack(id, { skillRoot });
  const record = orchestrationRecord(pack, disabledOrchestrations ?? effective?.disabled_orchestrations ?? []);
  if (record.disabled) {
    throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `Orchestration "${record.id}" is explicitly disabled.`, { id: record.id });
  }
  return record;
}
