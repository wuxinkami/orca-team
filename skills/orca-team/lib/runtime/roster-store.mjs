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
