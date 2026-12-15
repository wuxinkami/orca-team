import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OrcaTeamError } from "./errors.mjs";
import { endReadPhase } from "./read-phase.mjs";

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "unverifiable";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    if (err.code === "ESRCH") return "dead";
    if (err.code === "EPERM") return "unverifiable";
    return "unverifiable";
  }
}

export function atomicWriteFile(filePath, content) {
  endReadPhase();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function writeExclusiveFile(filePath, content) {
  endReadPhase();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.stage.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.linkSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    if (err.code === "EEXIST") {
      throw new OrcaTeamError(
        "ERR_ALREADY_EXISTS",
        `Immutable file already exists and cannot be overwritten: ${filePath}`,
        { filePath }
      );
    }
    throw err;
  }
  try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
}

export function readJsonIfExists(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readLockPayload(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    const data = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return { stat, data };
  } catch (err) {
    if (err.code === "ENOENT") return null;
    return { stat: null, data: null, corrupt: true };
  }
}

function tryReclaimDeadLock(lockPath, gatePath, expectedDead, { hostname, isPidAlive }) {
  const gateNonce = crypto.randomBytes(8).toString("hex");
  let gateFd;
  try {
    gateFd = fs.openSync(gatePath, "wx", 0o600);
    fs.writeFileSync(gateFd, JSON.stringify({ pid: process.pid, hostname, nonce: gateNonce }));
  } catch (err) {
    if (err.code === "EEXIST") {
      const gateInfo = readLockPayload(gatePath);
      if (gateInfo?.data && gateInfo.data.hostname === hostname && isPidAlive(gateInfo.data.pid) === "dead") {
        try {
          const recheck = readLockPayload(gatePath);
          if (recheck?.data?.nonce === gateInfo.data.nonce) {
            fs.unlinkSync(gatePath);
          }
        } catch { /* ignore */ }
      }
      return false;
    }
    throw err;
  } finally {
    if (gateFd !== undefined) fs.closeSync(gateFd);
  }

  try {
    const current = readLockPayload(lockPath);
    if (!current || !current.data || !current.stat) return false;
    if (
      current.stat.ino !== expectedDead.ino ||
      current.data.pid !== expectedDead.pid ||
      current.data.nonce !== expectedDead.nonce ||
      current.data.hostname !== hostname
    ) {
      return false;
    }
    if (isPidAlive(current.data.pid) !== "dead") {
      return false;
    }
    const tombstone = `${lockPath}.tomb.${process.pid}.${gateNonce}`;
    try {
      fs.renameSync(lockPath, tombstone);
      fs.unlinkSync(tombstone);
      return true;
    } catch {
      return false;
    }
  } finally {
    try {
      const gateNow = readLockPayload(gatePath);
      if (gateNow?.data?.nonce === gateNonce) {
        fs.unlinkSync(gatePath);
      }
    } catch { /* ignore */ }
  }
}

export function acquireWorkspaceLock(
  runtimeDir,
  {
    opId = `op_${crypto.randomBytes(6).toString("hex")}`,
    hostname = os.hostname(),
    isPidAlive = defaultIsPidAlive
  } = {}
) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const lockPath = path.join(runtimeDir, ".lock");
  const gatePath = path.join(runtimeDir, ".lock.reclaim-gate");
  const nonce = crypto.randomBytes(8).toString("hex");
  const payload = {
    pid: process.pid,
    hostname,
    op_id: opId,
    nonce,
    started_at: new Date().toISOString()
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Other processes must see either no lock or a complete owner record.
      writeExclusiveFile(lockPath, JSON.stringify(payload));
      let released = false;
      return {
        opId,
        nonce,
        lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            const now = readLockPayload(lockPath);
            if (now?.data?.nonce === nonce && now?.data?.pid === process.pid) {
              fs.unlinkSync(lockPath);
            }
          } catch { /* ignore */ }
        }
      };
    } catch (err) {
      if (err.code !== "ERR_ALREADY_EXISTS") throw err;
      const existing = readLockPayload(lockPath);
      if (!existing) continue;
      if (existing.corrupt || !existing.data || !existing.stat) {
        throw new OrcaTeamError(
          "ERR_LOCK_UNVERIFIABLE",
          `Workspace lock "${lockPath}" is corrupt or unreadable; refusing to delete automatically.`,
          { lockPath }
        );
      }
      if (existing.data.hostname !== hostname) {
        throw new OrcaTeamError(
          "ERR_LOCK_UNVERIFIABLE",
          `Workspace lock is held by another host "${existing.data.hostname}"; cannot verify liveness.`,
          { holder: existing.data }
        );
      }
      const liveness = isPidAlive(existing.data.pid);
      if (liveness === "alive") {
        throw new OrcaTeamError(
          "ERR_LOCK_HELD",
          `Workspace lock is actively held by PID ${existing.data.pid} (op ${existing.data.op_id}).`,
          { holder: existing.data }
        );
      }
      if (liveness === "unverifiable") {
        throw new OrcaTeamError(
          "ERR_LOCK_UNVERIFIABLE",
          `Cannot verify liveness of lock holder PID ${existing.data.pid}; leaving lock intact.`,
          { holder: existing.data }
        );
      }
      const reclaimed = tryReclaimDeadLock(
        lockPath,
        gatePath,
        { ino: existing.stat.ino, pid: existing.data.pid, nonce: existing.data.nonce },
        { hostname, isPidAlive }
      );
      if (!reclaimed) {
        continue;
      }
    }
  }

  throw new OrcaTeamError("ERR_LOCK_HELD", `Could not acquire workspace lock at "${lockPath}" after reclaim attempt.`);
}

export async function withWorkspaceLock(runtimeDir, options, fn) {
  const opts = typeof options === "function" ? {} : options;
  const callback = typeof options === "function" ? options : fn;
  const lock = acquireWorkspaceLock(runtimeDir, opts);
  try {
    return await callback(lock);
  } finally {
    lock.release();
  }
}

// Concurrent CLI processes can arrive during the short on-disk reservation.
// Wait for its owner to finish, without reclaiming a live or unverifiable lock.
export async function acquireLaunchLock(runtimeDir, options) {
  const deadline = Date.now() + 2000;
  let backoff = 10;
  for (;;) {
    try {
      return acquireWorkspaceLock(runtimeDir, options);
    } catch (err) {
      if (err.code !== "ERR_LOCK_HELD" || Date.now() >= deadline) throw err;
      await delay(Math.min(deadline - Date.now(), crypto.randomInt(5, backoff + 1)));
      backoff = Math.min(100, backoff * 2);
    }
  }
}
