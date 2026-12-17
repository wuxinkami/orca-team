import { readRoster } from "./roster-store.mjs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson, defaultIsPidAlive, readJsonIfExists } from "../core/lock-store.mjs";

export function getPendingOpsPath(runtimeDir) {
  return path.join(runtimeDir, "pending-ops.json");
}

export function readPendingOps(runtimeDir) {
  return readJsonIfExists(getPendingOpsPath(runtimeDir), { schema_version: 1, ops: {} });
}

export function beginPendingOp(runtimeDir, op) {
  if (!op || !op.op_id) {
    throw new OrcaTeamError("ERR_INVALID_PENDING_OP", "Pending op must include op_id.");
  }
  const state = readPendingOps(runtimeDir);
  state.ops[op.op_id] = {
    ...op,
    pid: op.pid ?? process.pid,
    hostname: op.hostname ?? os.hostname(),
    started_at: op.started_at ?? new Date().toISOString()
  };
  atomicWriteJson(getPendingOpsPath(runtimeDir), state);
  return state.ops[op.op_id];
}

export function finishPendingOp(runtimeDir, opId) {
  const state = readPendingOps(runtimeDir);
  if (Object.prototype.hasOwnProperty.call(state.ops, opId)) {
    delete state.ops[opId];
    atomicWriteJson(getPendingOpsPath(runtimeDir), state);
  }
}

export function assertRuntimeConsistent(runtimeDir, options) {
  readConsistentRuntime(runtimeDir, options);
  return { consistent: true };
}

// A caller holding the workspace lock can operate on the exact files checked
// here. Never carry this snapshot over a release or a host query.
export function readConsistentRuntime(
  runtimeDir,
  { hostname = os.hostname(), isPidAlive = defaultIsPidAlive, ignorePendingOpIds = null } = {}
) {
  const roster = readRoster(runtimeDir);
  const pending = readPendingOps(runtimeDir);
  const issues = [];

  // 1. Dead crashed pending ops freeze writes (active live ops are legitimate!)
  for (const [opId, op] of Object.entries(pending.ops || {})) {
    if (ignorePendingOpIds && ignorePendingOpIds.has(opId)) continue;
    if (op.hostname === hostname) {
      const liveness = isPidAlive(op.pid);
      if (liveness === "dead") {
        issues.push({
          type: "orphaned_dead_pending_op",
          op_id: opId,
          kind: op.kind,
          pid: op.pid
        });
      }
    }
  }

  // 2. Roster internal invariants
  if (roster) {
    for (const [seatId, seat] of Object.entries(roster.seats || {})) {
      const curr = seat.current_member_id ? roster.members?.[seat.current_member_id] : null;
      if (seat.current_member_id && !curr) {
        issues.push({
          type: "missing_seat_current_member",
          seat_id: seatId,
          member_id: seat.current_member_id
        });
      }
      if (curr && curr.status === "retired" && !seat.handoff_id) {
        issues.push({
          type: "seat_points_to_retired_member",
          seat_id: seatId,
          member_id: seat.current_member_id
        });
      }
    }
    if (roster.router?.member_id) {
      const rMem = roster.members?.[roster.router.member_id] || null;
      if (rMem && rMem.status === "retired" && !roster.router_handoff_id) {
        issues.push({
          type: "router_points_to_retired_member",
          member_id: roster.router.member_id
        });
      }
    }
  }

  if (issues.length > 0) {
    throw new OrcaTeamError(
      "ERR_RUNTIME_INCONSISTENT",
      `Runtime state inconsistency detected (${issues.length} issue(s)); all mutating operations are frozen until explicit roster reconcile.`,
      { issues }
    );
  }

  return { roster, pending };
}
