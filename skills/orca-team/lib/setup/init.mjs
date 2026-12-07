import fs from "node:fs";
import { writeExclusiveFile } from "../core/lock-store.mjs";
import { initialRouting, withRoutingLock } from "./routing-file.mjs";

export function setupInit({ skillRoot, homeDir, workspaceRoot, scope = "global", apply = false } = {}) {
  return withRoutingLock({ homeDir, workspaceRoot, scope, apply }, ({ dir, file }) => {
    const result = { scope, target_dir: dir, applied: apply, planned_writes: [], written: [], skipped_existing: [] };
    if (fs.existsSync(file)) {
      result.skipped_existing.push(file);
      return result;
    }
    result.planned_writes.push(file);
    if (apply) {
      const routing = initialRouting({ homeDir, scope, skillRoot });
      try {
        writeExclusiveFile(file, JSON.stringify(routing, null, 2) + "\n");
        result.written.push(file);
      } catch (err) {
        if (err.code !== "ERR_ALREADY_EXISTS") throw err;
        result.skipped_existing.push(file);
      }
    }
    return result;
  });
}
