import fs from "node:fs";
import { writeExclusiveFile } from "../core/lock-store.mjs";
import { ensureStrategyDocsMaterialized, initialRouting, withRoutingLock } from "./routing-file.mjs";

export function setupInit({ skillRoot, homeDir, workspaceRoot, scope = "global", packId = null, apply = false } = {}) {
  return withRoutingLock({ homeDir, workspaceRoot, scope, packId, skillRoot, apply }, (target) => {
    const { baseDir, dir, file, configFile, pack, packId: resolvedPackId } = target;
    const result = {
      scope,
      pack_id: resolvedPackId,
      target_dir: baseDir,
      pack_dir: dir,
      target_file: file,
      config_file: configFile,
      applied: apply,
      planned_writes: [],
      written: [],
      skipped_existing: []
    };

    const manifestFile = `${dir}/manifest.json`;
    const docsExist = fs.existsSync(manifestFile);
    const routingExists = fs.existsSync(file);

    if (!docsExist) {
      result.planned_writes.push(manifestFile);
    }
    if (routingExists) {
      result.skipped_existing.push(file);
    } else {
      result.planned_writes.push(file);
    }

    const needGlobalConfigIndex = scope === "global" && !fs.existsSync(configFile);
    if (needGlobalConfigIndex) {
      result.planned_writes.push(configFile);
    }

    if (apply) {
      const docWrites = ensureStrategyDocsMaterialized(target, { sourcePack: pack });
      result.written.push(...docWrites);

      if (!routingExists) {
        const routing = initialRouting({ homeDir, workspaceRoot, scope, pack, skillRoot });
        try {
          writeExclusiveFile(file, JSON.stringify(routing, null, 2) + "\n");
          result.written.push(file);
        } catch (err) {
          if (err.code !== "ERR_ALREADY_EXISTS") throw err;
          result.skipped_existing.push(file);
        }
      }
      if (needGlobalConfigIndex) {
        try {
          writeExclusiveFile(configFile, JSON.stringify({ schema_version: 2, active_pack: resolvedPackId }, null, 2) + "\n");
          result.written.push(configFile);
        } catch (err) {
          if (err.code !== "ERR_ALREADY_EXISTS") throw err;
          result.skipped_existing.push(configFile);
        }
      }
    }
    return result;
  });
}
