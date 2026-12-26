import { commandReads } from "../core/read-phase.mjs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { readJsonIfExists } from "../core/lock-store.mjs";
import { callerMatchesRecord } from "../orca/identity.mjs";

export function getRosterPath(runtimeDir) {
  return path.join(runtimeDir, "roster.json");
}

// Upgrade only schema fields in memory. Leave user text, IDs and sealed evidence intact.
function moveLegacyField(record, oldKey, key) {
  if (!record || !Object.hasOwn(record, oldKey)) return;
  if (Object.hasOwn(record, key)) {
    throw new OrcaTeamError("ERR_ROLE_ALIAS_CONFLICT", `Roster contains both "${oldKey}" and "${key}".`);
  }
  record[key] = record[oldKey];
  delete record[oldKey];
}

export function normalizeController(actor) {
  if (actor?.role === "secretary") actor.role = "router";
  moveLegacyField(actor, "is_secretary", "is_router");
}

function normalizeConfirmation(conf) {
  if (!conf) return;
  if (conf.recorded_by === "secretary_record") conf.recorded_by = "router_record";
  if (conf.recorded_by_role === "secretary") conf.recorded_by_role = "router";
  const schedule = conf.approved_schedule;
  for (const map of [schedule?.roles, schedule?.role_hashes, conf.role_hashes, conf.source_disk_role_hashes]) {
    moveLegacyField(map, "secretary", "router");
  }
  normalizeController(schedule?.roles?.router);
}

export function readRoster(runtimeDir) {
  const snapshots = commandReads()?.rosters;
  const file = getRosterPath(runtimeDir);
  if (snapshots?.has(file)) return snapshots.get(file);
  const roster = loadRoster(file);
  snapshots?.set(file, roster);
  return roster;
}

function loadRoster(file) {
  const roster = readJsonIfExists(file, null);
  if (!roster || !Object.hasOwn(roster, "secretary")) return roster;
  moveLegacyField(roster, "secretary", "router");
  normalizeController(roster.router);
  normalizeController(roster.initialized_by);
  for (const collection of [roster.members, roster.seats]) {
    for (const record of Object.values(collection || {})) {
      normalizeController(record);
      normalizeController(record?.opened_by);
    }
  }
  normalizeConfirmation(roster.kickoff_confirmation);
  for (const conf of Object.values(roster.kickoff_confirmations || {})) normalizeConfirmation(conf);
  for (const round of Object.values(roster.rounds || {})) {
    moveLegacyField(round, "secretary_member_ids", "router_member_ids");
    normalizeConfirmation(round.kickoff_confirmation);
  }
  return roster;
}

export function assertOnDutyRouter(roster, caller) {
  if (!roster || !roster.router) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No on-duty router is bound for this workspace.");
  }
  const router = roster.router;
  if (!caller || !callerMatchesRecord(caller, router, { allowUnpinnedSession: true })) {
    throw new OrcaTeamError(
      "ERR_NOT_ON_DUTY_ROUTER",
      "Only the current on-duty router session may perform this management operation (仅在岗 router 会话可执行此管理命令；PM 等业务成员无需调用 member sync-session，派工请用 dispatch，换代请用 handoff request).",
      { callerAddress: caller?.address || null, callerSessionRef: caller?.sessionRef || null, expectedSessionRef: router.session_ref || null }
    );
  }
  return router;
}

export function isRetiredPreviousRouter(roster, caller) {
  if (!roster || !caller) return false;
  if (roster.router && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })) {
    return false;
  }
  for (const mem of Object.values(roster.members || {})) {
    if (mem?.role === "router" && mem.status === "retired" && callerMatchesRecord(caller, mem, { allowUnpinnedSession: true })) {
      return true;
    }
  }
  return false;
}

export function isActiveOnDutyPm(roster, caller, { pmRole = "pm" } = {}) {
  if (!roster || !caller || !caller.address) return false;
  if (isRetiredPreviousRouter(roster, caller)) return false;
  const allowedRoles = new Set(["pm"]);
  if (pmRole && typeof pmRole === "string") allowedRoles.add(pmRole.trim().toLowerCase());
  return Object.values(roster.members || {}).some((m) => {
    if (!m || !m.managed || m.status !== "active" || m.retired_at) return false;
    if (!callerMatchesRecord(caller, m, { allowUnpinnedSession: true })) return false;
    const seat = m.seat_id ? roster.seats?.[m.seat_id] : null;
    if (seat && seat.current_member_id !== m.member_id) return false;
    const memRole = String(m.role || "").trim().toLowerCase();
    const seatRole = String(seat?.role || "").trim().toLowerCase();
    return allowedRoles.has(memRole) || allowedRoles.has(seatRole);
  });
}

export function buildControllerRecord(roster, caller) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required.");
  }
  if (roster?.router && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })) {
    return {
      ...roster.router,
      role: "router",
      is_router: true
    };
  }
  const activeMember = Object.values(roster?.members || {}).find(
    (m) => m && m.status === "active" && callerMatchesRecord(caller, m, { allowUnpinnedSession: true })
  ) || null;
  const surface = caller.surface || activeMember?.surface || (caller.address.startsWith("orca_session_id:") ? "chat" : "terminal");
  const deliverable = caller.deliverableAddress || (surface === "terminal" ? (caller.terminalHandle || caller.address) : caller.address);
  return {
    tenure_id: null,
    member_id: activeMember?.member_id || null,
    seat_id: activeMember?.seat_id || null,
    role: activeMember?.role || "workspace_session",
    is_router: false,
    address: deliverable,
    terminal_handle: surface === "terminal" ? deliverable : null,
    mail_sender_address: caller.mailSenderAddress || activeMember?.mail_sender_address || caller.address,
    orca_session_id: caller.orcaSessionId || activeMember?.orca_session_id || null,
    surface,
    agent: caller.agent || activeMember?.agent || null,
    session_ref: caller.sessionRef || activeMember?.session_ref || null
  };
}

/**
 * Authorizes a control/lifecycle caller across both router-bound and router-optional workspaces.
 */
export function assertControlCaller(roster, caller, {
  allowSoftOpen = false,
  targetSeat = null,
  targetMember = null,
  handoffState = null,
  hasVerifiedStopReceipt = false,
  action = "management",
  pmRole = "pm"
} = {}) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required.");
  }
  if (roster?.router) {
    if (callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })) {
      return { ...roster.router, role: "router", is_router: true };
    }
    if (handoffState?.handler && callerMatchesRecord(caller, handoffState.handler, { allowUnpinnedSession: true })) {
      return buildControllerRecord(roster, caller);
    }
    if (action === "handoff" && isActiveOnDutyPm(roster, caller, { pmRole })) {
      return buildControllerRecord(roster, caller);
    }
    if (allowSoftOpen) {
      if (isRetiredPreviousRouter(roster, caller)) {
        throw new OrcaTeamError(
          "ERR_NOT_ON_DUTY_ROUTER",
          "A retired previous router cannot open new members after tenure handover/takeover (已退役的旧 router 不可继续管理成员，请在当前在岗 router 会话中执行).",
          { callerAddress: caller.address }
        );
      }
      return buildControllerRecord(roster, caller);
    }
    return assertOnDutyRouter(roster, caller);
  }

  // Router-optional workspace (roster.router === null)
  const ctrl = buildControllerRecord(roster, caller);
  if (allowSoftOpen || action === "kickoff" || action === "round" || action === "roster_manage") {
    return ctrl;
  }

  // Destructive lifecycle actions (close / handoff): enforce ownership, lead authority, active PM handoff authority, or verified stop receipt
  if (handoffState?.handler && callerMatchesRecord(caller, handoffState.handler, { allowUnpinnedSession: true })) {
    return ctrl;
  }
  if (action === "handoff" && isActiveOnDutyPm(roster, caller, { pmRole })) {
    return ctrl;
  }
  const opener = targetSeat?.opened_by || targetMember?.opened_by || null;
  if (opener && callerMatchesRecord(caller, opener, { allowUnpinnedSession: true })) {
    return ctrl;
  }
  if (roster?.initialized_by && callerMatchesRecord(caller, roster.initialized_by, { allowUnpinnedSession: true })) {
    return ctrl;
  }
  if (ctrl.seat_id) {
    const callerSeat = roster?.seats?.[ctrl.seat_id];
    const targetPackId = targetSeat?.pack_id || targetMember?.pack_id || null;
    const samePack = !targetPackId || !callerSeat?.pack_id || callerSeat.pack_id === targetPackId;
    if (samePack && (callerSeat?.seat_role_tier === "primary" || callerSeat?.seat_role_tier === "lead")) {
      return ctrl;
    }
  }
  if (hasVerifiedStopReceipt) {
    return ctrl;
  }
  throw new OrcaTeamError(
    "ERR_UNAUTHORIZED",
    `Caller "${caller.address}" is not authorized to perform "${action}" on this seat/member without an active router, opener/lead ownership, or verified stop-write receipt.`,
    { callerAddress: caller.address, action }
  );
}
