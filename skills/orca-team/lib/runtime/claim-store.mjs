import path from "node:path";
import { readJsonIfExists } from "../core/lock-store.mjs";

export function getClaimsPath(runtimeDir) {
  return path.join(runtimeDir, "write-claims.json");
}

export function readWriteClaims(runtimeDir) {
  return readJsonIfExists(getClaimsPath(runtimeDir), { schema_version: 1, claims: {} });
}
