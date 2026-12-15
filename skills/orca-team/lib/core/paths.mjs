import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "./errors.mjs";
import { commandReads } from "./read-phase.mjs";

export function validateSafeId(value, label = "id") {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value.includes("..")) {
    throw new OrcaTeamError("ERR_INVALID_ID", `Invalid ${label}: expected a single safe identifier.`, { label, id: value });
  }
  return value;
}

// Resolve the existing prefix even when the requested file has not been created yet.
export function safeRealpath(targetPath) {
  const absolute = path.resolve(targetPath);
  const paths = commandReads()?.paths;
  if (paths?.has(absolute)) return paths.get(absolute);
  let cursor = absolute;
  for (;;) {
    try {
      const result = path.join(fs.realpathSync.native(cursor), path.relative(cursor, absolute));
      paths?.set(absolute, result);
      return result;
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      // A dangling symlink is not an ordinary missing directory.
      if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw err;
      cursor = parent;
    }
  }
}

function isOutside(relative) {
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
}

export function normalizeWorkspacePath(rawPath, { workspaceRoot } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new OrcaTeamError("ERR_INVALID_PATH", "Write path must be a non-empty string.");
  }
  const root = safeRealpath(workspaceRoot);
  const input = rawPath.trim();
  const segments = input.split(path.sep === "/" ? "/" : /[\\/]/);
  let resolved;
  if (segments.includes("..")) {
    // A link followed by ".." refers to the target's parent, not the
    // lexical parent of the link. Resolve components in filesystem order.
    const prefix = path.parse(input).root;
    resolved = prefix || root;
    for (const part of input.slice(prefix.length).split(path.sep === "/" ? "/" : /[\\/]/)) {
      if (part && part !== ".") resolved = part === ".." ? path.dirname(resolved) : safeRealpath(path.join(resolved, part));
    }
  } else {
    resolved = safeRealpath(path.resolve(root, input));
  }
  const relative = path.relative(root, resolved);
  if (isOutside(relative)) {
    throw new OrcaTeamError("ERR_PATH_OUTSIDE_WORKSPACE", `Path "${rawPath}" is outside workspace "${root}".`, { rawPath, workspaceRoot: root, resolved });
  }
  return relative.split(path.sep).join("/") || ".";
}

export function safeJoinUnder(baseDir, ...segments) {
  const base = safeRealpath(baseDir);
  let target = base;
  for (const segment of segments) {
    if (!segment || path.isAbsolute(segment) || segment.split(/[\\/]/).includes("..")) {
      throw new OrcaTeamError("ERR_PATH_ESCAPE", "Expected a relative path under the base directory.", { baseDir, segment });
    }
    target = safeRealpath(path.join(target, segment));
    if (isOutside(path.relative(base, target))) {
      throw new OrcaTeamError("ERR_PATH_ESCAPE", "Path resolves outside the base directory.", { baseDir, target });
    }
  }
  return target;
}
