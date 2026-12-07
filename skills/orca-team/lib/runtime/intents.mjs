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

export function assertRuntimeConsistent(
  runtimeDir,
  { hostname = os.hostname(), isPidAlive = defaultIsPidAlive, ignorePendingOpIds = null } = {}
) {
  const roster = readJsonIfExists(path.join(runtimeDir, "roster.json"), null);
  const claims = readJsonIfExists(path.join(runtimeDir, "write-claims.json"), null);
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
  }

  // 3. Cross-table invariants between roster.json & write-claims.json (catches half-committed prepare AND complete!)
  if (claims) {
    for (const [packetId, claim] of Object.entries(claims.claims || {})) {
      const seat = claim.seat_id ? roster?.seats?.[claim.seat_id] : null;
      const recMember = claim.recipient_member_id ? roster?.members?.[claim.recipient_member_id] : null;

      if (claim.status === "handoff_locked") {
        if (!seat || !claim.handoff_id || seat.handoff_id !== claim.handoff_id) {
          issues.push({
            type: "orphaned_handoff_locked_claim",
            packet_id: packetId,
            seat_id: claim.seat_id,
            claim_handoff_id: claim.handoff_id || null,
            seat_handoff_id: seat?.handoff_id || null
          });
        }
      }

      if (claim.status === "active" && claim.recipient_managed) {
        if (!recMember || recMember.status !== "active") {
          issues.push({
            type: "active_claim_on_non_active_member",
            packet_id: packetId,
            member_id: claim.recipient_member_id,
            member_status: recMember?.status || "missing"
          });
        }
        if (seat && seat.handoff_id && claim.supersedes_packet_id) {
          issues.push({
            type: "half_committed_handoff_complete",
            packet_id: packetId,
            seat_id: claim.seat_id,
            seat_handoff_id: seat.handoff_id
          });
        }
        if (seat && seat.current_member_id !== claim.recipient_member_id) {
          issues.push({
            type: "active_claim_seat_member_mismatch",
            packet_id: packetId,
            seat_id: claim.seat_id,
            claim_member_id: claim.recipient_member_id,
            seat_current_member_id: seat.current_member_id
          });
        }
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

  return { consistent: true };
}
