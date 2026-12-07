import fs from "node:fs";
import { OrcaTeamError } from "../errors.mjs";
import { normalizeRoleKey } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { callerMatchesRecord } from "../workspace.mjs";
import { inspectTerminalInstance, readRoster } from "../roster.mjs";
import { fetchInboundMessageById } from "../packet.mjs";
import { closeOldMember, completeHandoff, prepareHandoff, readHandoffState, saveHandoffSnapshot, spawnSuccessor } from "../handoff.mjs";
import { resolveContext } from "./context.mjs";

export async function handoffCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: true });
  if (sub === "prepare") {
    result = prepareHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      seatId: flags.seat,
      reason: flags.reason,
      sourcePacketIds: multi["source-packet-id"] || []
    });
  } else if (sub === "save-snapshot") {
    const ho = readHandoffState(ctx.runtimeDir, flags["handoff-id"]);
    const oldRecord = ho
      ? {
          surface: "terminal",
          address: ho.old_address,
          terminal_handle: ho.old_terminal_handle || ho.old_address,
          orca_session_id: ho.old_orca_session_id || null,
          session_ref: ho.old_session_ref || null
        }
      : null;
    const isOldMember = Boolean(oldRecord && callerMatchesRecord(ctx.caller, oldRecord));
    if (isOldMember) {
      const body = flags["body-file"] ? fs.readFileSync(flags["body-file"], "utf8") : (flags.body || "");
      result = saveHandoffSnapshot({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        caller: ctx.caller,
        handoffId: flags["handoff-id"],
        body,
        sourceMsgId: flags["source-msg-id"] || null
      });
    } else {
      const verifiedSourceMessage = await fetchInboundMessageById({
        orcaClient: ctx.orcaClient,
        callerAddress: ctx.caller.address,
        callerTerminalHandle: ctx.caller.terminalHandle || null,
        msgId: flags["source-msg-id"]
      });
      let liveOldInstance = null;
      if (ho?.old_address) {
        try {
          liveOldInstance = await inspectTerminalInstance(ctx.orcaClient, ho.old_terminal_handle || ho.old_address, ctx.workspace);
        } catch {
          liveOldInstance = null;
        }
      }
      result = saveHandoffSnapshot({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId: flags["handoff-id"],
        sourceMsgId: flags["source-msg-id"],
        verifiedSourceMessage,
        liveOldInstance
      });
    }
  } else if (sub === "close-old") {
    const verifiedStopMessage = await fetchInboundMessageById({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: flags["stop-msg-id"]
    });
    result = await closeOldMember({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: flags["handoff-id"],
      stopMsgId: flags["stop-msg-id"],
      verifiedStopMessage
    });
  } else if (sub === "spawn-successor") {
    const roster = readRoster(ctx.runtimeDir);
    const hoState = readHandoffState(ctx.runtimeDir, flags["handoff-id"]);
    if (!hoState) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${flags["handoff-id"]}" not found.`);
    const seat = roster.seats[hoState.seat_id];
    const eff = workspaceConfig(ctx, homeDir, seat.pack_id);
    const roleCfg = eff.roles?.[normalizeRoleKey(seat.role, eff.pack)];
    const candId = flags.candidate || roster.members[hoState.old_member_id]?.candidate_id || roleCfg?.default_candidate;
    const cand = roleCfg?.candidates?.[candId];
    if (!cand) throw new OrcaTeamError("ERR_CANDIDATE_NOT_FOUND", `Candidate "${candId}" not found for role "${seat.role}".`);
    if (cand.enabled === false) throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candId}" is disabled for role "${seat.role}".`);
    result = await spawnSuccessor({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: flags["handoff-id"],
      candidate: cand,
      pack: eff.pack,
      inlineSnapshot: Boolean(flags["inline-snapshot"]),
      retryLaunch: flags["retry-launch"] || null
    });
  } else if (sub === "complete") {
    const verifiedVerifyMessage = await fetchInboundMessageById({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: flags["verify-msg-id"]
    });
    const preHo = readHandoffState(ctx.runtimeDir, flags["handoff-id"]);
    const preRoster = readRoster(ctx.runtimeDir);
    const preSucc = preHo?.new_member_id ? preRoster?.members?.[preHo.new_member_id] : null;
    let liveSuccessorInstance = null;
    if (preSucc?.surface === "terminal" && (preSucc.terminal_handle || preSucc.address)) {
      liveSuccessorInstance = await inspectTerminalInstance(
        ctx.orcaClient,
        preSucc.terminal_handle || preSucc.address,
        ctx.workspace
      );
    }
    result = completeHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: flags["handoff-id"],
      verifyMsgId: flags["verify-msg-id"],
      verifiedVerifyMessage,
      liveSuccessorInstance,
      verifiedSummary: flags["verified-summary"] || null,
      newPacketIds: multi["new-packet-id"] || []
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown handoff subcommand "${sub}".`);
  }
  return result;
}
