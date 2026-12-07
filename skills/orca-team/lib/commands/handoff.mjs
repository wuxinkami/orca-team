import fs from "node:fs";
import { OrcaTeamError } from "../errors.mjs";
import { normalizeRoleKey } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { callerMatchesRecord, computeSessionRef, rowBelongsToWorkspace } from "../workspace.mjs";
import { inspectTerminalInstance, listRoster, readRoster, resolveEffectiveRoleFromSchedule } from "../roster.mjs";
import { fetchInboundMessageById, sendPacketMail } from "../domain/mail.mjs";
import { mintPacketId, readImmutablePacketSnapshot } from "../packet.mjs";
import { closeOldMember, completeHandoff, prepareHandoff, readHandoffState, saveHandoffSnapshot, spawnSuccessor } from "../handoff.mjs";
import { preparePacket, sealPacket } from "./packet.mjs";
import { readBody, resolveContext } from "./context.mjs";

async function inspectLiveChatMember(orcaClient, member, workspace) {
  if (!orcaClient || !member) return null;
  const bareId = (member.orca_session_id || member.address || "").replace(/^orca_session_id:/, "");
  if (!bareId) return null;
  const res = await orcaClient.agentList({
    worktree: workspace?.address?.worktree,
    environment: workspace?.address?.environment || undefined
  });
  const expectedHost = member.host_id || workspace?.hostId || null;
  const agents = (res?.result?.agents || []).filter((a) => {
    if ((a.kind || a.surface) !== "chat") return false;
    if (workspace && !rowBelongsToWorkspace(a, workspace)) return false;
    const rowHost = a.executionHostId || a.hostId || null;
    if (expectedHost && rowHost && rowHost !== expectedHost) return false;
    return true;
  });
  const matches = agents.filter((a) => (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === bareId);
  if (matches.length !== 1) {
    return { surface: "chat", live: false, duplicateLocation: matches.length > 1, orcaSessionId: bareId, hostId: null };
  }
  const row = matches[0];
  return {
    surface: "chat",
    live: row.sleeping !== true,
    duplicateLocation: false,
    orcaSessionId: bareId,
    sessionRef: computeSessionRef({ surface: "chat", orcaSessionId: bareId }),
    worktreeId: row.worktreeId || workspace?.worktreeId || null,
    hostId: row.executionHostId || row.hostId || null
  };
}

export async function handoffCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: true, forMail: sub === "request" });
  if (sub === "request") {
    const preRoster = readRoster(ctx.runtimeDir);
    const preSeat = preRoster?.seats?.[flags.seat];
    const preMember = preSeat?.current_member_id ? preRoster?.members?.[preSeat.current_member_id] : null;
    const preEff = workspaceConfig(ctx, homeDir, flags.pack ?? preSeat?.pack_id, { allowUninitialized: true });
    const reason = flags.reason || "context_near_limit";
    const userBody = (flags.body !== undefined || flags["body-file"] !== undefined)
      ? readBody(flags, { required: false })
      : `换代原因：${reason}。请立即冻结新写入、停止所有后台写者，并原信回复停写回执与六节交接正文。`;

    // Pre-validate body, action skills, orchestration, and packet structure BEFORE freezing the old member!
    const plannedStopPacketId = mintPacketId("pkt_ho");
    if (preSeat && preMember && !preSeat.handoff_id) {
      preparePacket({
        ctx,
        homeDir,
        eff: preEff,
        flags: {
          ...flags,
          kind: "handoff",
          action: flags.action || "handoff.stop",
          "packet-id": plannedStopPacketId,
          "handoff-id": "ho_preflight",
          seat: preSeat.seat_id,
          task: preSeat.task_id || undefined,
          "to-role": preMember.role,
          "to-member": preMember.member_id,
          "to-gen": preMember.gen,
          "to-address": preMember.address,
          body: userBody,
          "body-file": undefined
        },
        multi
      });
    }

    const ho = prepareHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      seatId: flags.seat,
      reason,
      sourcePacketIds: multi["source-packet-id"] || [],
      requestId: flags["request-id"] || null,
      stopPacketId: plannedStopPacketId,
      resumeActiveForRequest: true
    });
    if (ho.already_completed || ho.stage === "completed") {
      return {
        handoff: ho,
        packet_id: ho.stop_packet_id || null,
        already_completed: true,
        resumed_existing: true,
        delivery: null,
        status_note: "该 request_id 对应的换代已完成/终结，已按原状态返回，未冻结当前继任者。"
      };
    }
    if (ho.stage !== "freezing") {
      return {
        handoff: ho,
        packet_id: ho.stop_packet_id || null,
        resumed_existing: true,
        already_sent: true,
        delivery: ho.stop_control_msg_id ? { reused_existing: true, messageId: ho.stop_control_msg_id } : null,
        status_note: `该换代已处于阶段 "${ho.stage}"，已返回当前状态，未向旧代重复发送停写单。`
      };
    }

    const roster = readRoster(ctx.runtimeDir);
    const seat = roster.seats[ho.seat_id];
    const oldMember = roster.members[ho.old_member_id];
    const eff = workspaceConfig(ctx, homeDir, flags.pack ?? seat?.pack_id, { allowUninitialized: true });
    const packetId = ho.stop_packet_id || plannedStopPacketId;
    let snap = readImmutablePacketSnapshot(ctx.runtimeDir, packetId);
    let record = null;
    if (!snap) {
      record = preparePacket({
        ctx,
        homeDir,
        eff,
        flags: {
          ...flags,
          kind: "handoff",
          action: flags.action || "handoff.stop",
          "packet-id": packetId,
          "handoff-id": ho.handoff_id,
          seat: ho.seat_id,
          task: ho.task_id || undefined,
          "to-role": oldMember.role,
          "to-member": oldMember.member_id,
          "to-gen": oldMember.gen,
          "to-address": oldMember.address,
          body: userBody,
          "body-file": undefined
        },
        multi
      });
      sealPacket(ctx, eff.pack, record);
      snap = readImmutablePacketSnapshot(ctx.runtimeDir, packetId);
    }
    const liveRoster = await listRoster(ctx);
    const delivery = await sendPacketMail({
      ctx,
      liveRoster,
      pack: eff.pack,
      rawText: snap.raw_packet,
      to: oldMember.address,
      subject: `handoff:${ho.handoff_id}`,
      type: "handoff",
      retryRequest: flags["retry-request"]
    });
    const updatedHo = readHandoffState(ctx.runtimeDir, ho.handoff_id);
    return {
      handoff: updatedHo,
      packet_id: packetId,
      effective_skills: snap.effective_skills || [],
      skill_entries: snap.metadata?.skill_entries || record?.skill_entries || [],
      delivery,
      status_note: "停写换代单已投递，待旧代回传停写确认与交接正文（尚未停写完成或交接完成）。"
    };
  }
  if (sub === "prepare") {
    result = prepareHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      seatId: flags.seat,
      reason: flags.reason,
      sourcePacketIds: multi["source-packet-id"] || [],
      requestId: flags["request-id"] || null
    });
  } else if (sub === "save-snapshot") {
    const ho = readHandoffState(ctx.runtimeDir, flags["handoff-id"]);
    const oldSurface = ho?.old_surface || "terminal";
    const oldRecord = ho
      ? {
          surface: oldSurface,
          address: ho.old_address,
          terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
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
      if (oldSurface === "terminal" && ho?.old_address) {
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
    const canonicalRole = normalizeRoleKey(seat.role, eff.pack);
    const roleCfg = resolveEffectiveRoleFromSchedule({ roster, effective: eff, pack: eff.pack, role: canonicalRole });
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
      effective: eff,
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
    } else if (preSucc?.surface === "chat") {
      liveSuccessorInstance = await inspectLiveChatMember(ctx.orcaClient, preSucc, ctx.workspace);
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
