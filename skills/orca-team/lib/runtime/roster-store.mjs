import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { readJsonIfExists } from "../core/lock-store.mjs";
import { callerMatchesRecord } from "../orca/identity.mjs";

export function getRosterPath(runtimeDir) {
  return path.join(runtimeDir, "roster.json");
}

export function readRoster(runtimeDir) {
  return readJsonIfExists(getRosterPath(runtimeDir), null);
}

export function assertOnDutySecretary(roster, caller) {
  if (!roster || !roster.secretary) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No on-duty secretary is bound for this workspace.");
  }
  const sec = roster.secretary;
  if (!caller || !callerMatchesRecord(caller, sec, { allowUnpinnedSession: true })) {
    throw new OrcaTeamError(
      "ERR_NOT_ON_DUTY_SECRETARY",
      "Only the current on-duty secretary session may perform this management operation.",
      { callerAddress: caller?.address || null, callerSessionRef: caller?.sessionRef || null, expectedSessionRef: sec.session_ref || null }
    );
  }
  return sec;
}

export function isRetiredPreviousSecretary(roster, caller) {
  if (!roster || !caller) return false;
  if (roster.secretary && callerMatchesRecord(caller, roster.secretary, { allowUnpinnedSession: true })) {
    return false;
  }
  for (const mem of Object.values(roster.members || {})) {
    if (mem?.role === "secretary" && mem.status === "retired" && callerMatchesRecord(caller, mem, { allowUnpinnedSession: true })) {
      return true;
    }
  }
  return false;
}

export function buildControllerRecord(roster, caller) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required.");
  }
  if (roster?.secretary && callerMatchesRecord(caller, roster.secretary, { allowUnpinnedSession: true })) {
    return {
      ...roster.secretary,
      role: "secretary",
      is_secretary: true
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
    is_secretary: false,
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
 * Authorizes a control/lifecycle caller across both secretary-bound and secretary-optional workspaces.
 */
export function assertControlCaller(roster, caller, {
  allowSoftOpen = false,
  targetSeat = null,
  targetMember = null,
  handoffState = null,
  hasVerifiedStopReceipt = false,
  action = "management"
} = {}) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required.");
  }
  if (roster?.secretary) {
    if (callerMatchesRecord(caller, roster.secretary, { allowUnpinnedSession: true })) {
      return { ...roster.secretary, role: "secretary", is_secretary: true };
    }
    if (handoffState?.handler && callerMatchesRecord(caller, handoffState.handler, { allowUnpinnedSession: true })) {
      return buildControllerRecord(roster, caller);
    }
    if (allowSoftOpen) {
      if (isRetiredPreviousSecretary(roster, caller)) {
        throw new OrcaTeamError(
          "ERR_NOT_ON_DUTY_SECRETARY",
          "A retired previous secretary cannot open new members after tenure handover/takeover.",
          { callerAddress: caller.address }
        );
      }
      return buildControllerRecord(roster, caller);
    }
    return assertOnDutySecretary(roster, caller);
  }

  // Secretary-optional workspace (roster.secretary === null)
  const ctrl = buildControllerRecord(roster, caller);
  if (allowSoftOpen || action === "kickoff" || action === "round" || action === "roster_manage") {
    return ctrl;
  }

  // Destructive lifecycle actions (close / handoff): enforce ownership, lead authority, or verified stop receipt
  if (handoffState?.handler && callerMatchesRecord(caller, handoffState.handler, { allowUnpinnedSession: true })) {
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
    `Caller "${caller.address}" is not authorized to perform "${action}" on this seat/member without an active secretary, opener/lead ownership, or verified stop-write receipt.`,
    { callerAddress: caller.address, action }
  );
}
