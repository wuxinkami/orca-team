import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { fetchHostLists } from "../orca/host-lists.mjs";
import { normalizeRoleKey } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { callerMatchesRecord, computeSessionRef, rowBelongsToWorkspace } from "../workspace.mjs";
import { inspectTerminalInstance, listRoster, readRoster, resolveEffectiveRoleFromSchedule } from "../roster.mjs";
import { fetchInboundMessageById, sendPacketMail } from "../domain/mail.mjs";
import { resolveMemberWorkspace } from "../domain/worktrees.mjs";
import { mintPacketId, readImmutablePacketSnapshot } from "../packet.mjs";
import {
  broadcastHandoffUpdate,
  closeOldMember,
  completeHandoff,
  finalizeHandoffStop,
  isOldMemberRetired,
  listActiveHandoffs,
  prepareHandoff,
  readHandoffState,
  resolveActiveHandoff,
  resolveHandoffTargets,
  saveHandoffSnapshot,
  spawnSuccessor,
  submitMemberHandoff,
  writeStopSummaryMarkdown
} from "../handoff.mjs";
import { preparePacket, sealPacket } from "./packet.mjs";
import { readBody, resolveContext, SKILL_ROOT } from "./context.mjs";

async function inspectLiveChatMember(orcaClient, member, workspace) {
  if (!orcaClient || !member) return null;
  const bareId = (member.orca_session_id || member.address || "").replace(/^orca_session_id:/, "");
  if (!bareId) return null;
  const expectedHost = member.host_id || workspace?.hostId || null;
  const { agents: rows } = await fetchHostLists({
    orcaClient, workspaces: [{ ...workspace, hostId: expectedHost }], terminals: false, fresh: true
  });
  const agents = rows.filter((a) => {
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

function resolveHandoffMemberWorkspace(roster, ho, member, homeWorkspace) {
  if (!ho || ho.target_kind === "router") return homeWorkspace;
  const seat = ho.seat_id ? roster?.seats?.[ho.seat_id] : null;
  return resolveMemberWorkspace(roster, member?.worktree_id ? member : seat, homeWorkspace);
}

function resolveHandoffOldWorkspace(runtimeDir, ho, homeWorkspace) {
  if (!ho || ho.target_kind === "router") return homeWorkspace;
  const roster = readRoster(runtimeDir);
  const oldMem = ho.old_member_id ? roster?.members?.[ho.old_member_id] : null;
  return resolveHandoffMemberWorkspace(roster, ho, oldMem, homeWorkspace);
}

function resolveSuccessorCandidate({ roster, seat, hoState, eff, requestedCandidate = null }) {
  const isRouterTarget = hoState?.target_kind === "router" || !seat;
  const targetRoleName = isRouterTarget ? "router" : seat.role;
  const canonicalRole = isRouterTarget ? "router" : normalizeRoleKey(seat.role, eff.pack);
  const roleCfg = resolveEffectiveRoleFromSchedule({ roster, effective: eff, pack: eff.pack, role: canonicalRole });
  const oldMember = roster.members?.[hoState.old_member_id] || null;
  const candId = requestedCandidate || oldMember?.candidate_id || roleCfg?.default_candidate;
  const cand = candId ? roleCfg?.candidates?.[candId] : null;
  if (cand) {
    if (cand.enabled === false) {
      if (!requestedCandidate && roleCfg?.default_candidate && candId !== roleCfg.default_candidate) {
        const defaultCand = roleCfg.candidates?.[roleCfg.default_candidate];
        if (defaultCand && defaultCand.enabled !== false && defaultCand.agent) {
          return defaultCand;
        }
      }
      throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candId}" is disabled for role "${targetRoleName}".`);
    }
    return cand;
  }
  if (!requestedCandidate && roleCfg?.candidates) {
    const defaultCand = roleCfg.default_candidate ? roleCfg.candidates[roleCfg.default_candidate] : null;
    if (defaultCand && defaultCand.enabled !== false && defaultCand.agent) return defaultCand;
    const firstEnabled = Object.values(roleCfg.candidates).find((c) => c && c.enabled !== false && c.agent);
    if (firstEnabled) return firstEnabled;
  }
  // Fallback for joined members or bound routers without a configured candidate_id in routing
  if (!requestedCandidate && oldMember?.agent) {
    return {
      candidate_id: null,
      agent: oldMember.agent,
      model: oldMember.model || undefined,
      effort: oldMember.effort || undefined,
      surface: oldMember.surface || undefined,
      enabled: true
    };
  }
  throw new OrcaTeamError("ERR_CANDIDATE_NOT_FOUND", `Candidate "${candId || "default"}" not found for role "${targetRoleName}".`);
}

function isTargetLiveInRoster(target, liveRoster) {
  if (!liveRoster || !liveRoster.host_verified) return true;
  if (target.target_kind === "router") {
    return Boolean(liveRoster.router?.live_on_host);
  }
  const seatRow = (liveRoster.seats || []).find((s) => s.seat_id === target.seat_id);
  return Boolean(seatRow?.current_member?.live_on_host);
}

async function requestSingleHandoffTarget({
  target,
  ctx,
  homeDir,
  flags,
  multi,
  cliScriptPath,
  isStopMode,
  liveRoster
}) {
  const preRoster = readRoster(ctx.runtimeDir);
  const isRouterTarget = target.target_kind === "router";
  const seatId = isRouterTarget ? null : target.seat_id;
  const targetSeat = isRouterTarget ? null : (preRoster?.seats?.[seatId] || target.seat);
  const preMember = isRouterTarget
    ? (preRoster?.router?.member_id ? preRoster.members?.[preRoster.router.member_id] : target.member)
    : (targetSeat?.current_member_id ? preRoster?.members?.[targetSeat.current_member_id] : target.member);
  const seatEff = workspaceConfig(ctx, homeDir, flags.pack ?? targetSeat?.pack_id, { allowUninitialized: true });
  const reason = flags.reason || (isStopMode ? "pause_without_reopen" : "context_near_limit");
  // Universal /handoff skill across all roles (including router) unless caller explicitly opts into --strict-sections.
  const useHandoffSkill = !flags["strict-sections"];

  const wsRoot = ctx.workspace?.workspaceRoot || preRoster?.workspace_root || "";
  const defaultBody = isStopMode
    ? (useHandoffSkill
        ? [
            `停工交接原因：${reason}。本次为停工交接（暂停工作、不新开继任者）。请立即冻结新写入、停止所有后台写者。`,
            "退役前请使用 /handoff 技能整理完整交接文档（写入系统临时目录如 /tmp/...，注明已完成/未完成事项、用户已确认决定与授权范围、相关文档/代码路径、建议加载技能及下次恢复的下一步），然后运行以下命令提交交接文档：",
            `node "${cliScriptPath}" handoff submit --workspace "${wsRoot}" --handoff-file "<交接文档路径>" --no-reopen --json`,
            "（若不便调用 CLI，也可直接原信回复停写控制头与完整交接正文。）"
          ].join("\n")
        : `停工交接原因：${reason}。本次为停工交接（不新开继任者）。请立即冻结新写入、停止所有后台写者，并原信回复停写回执与六节交接正文。`)
    : (useHandoffSkill
        ? [
            `换代原因：${reason}。请立即冻结新写入、停止所有后台写者。`,
            "退役前请使用 /handoff 技能整理完整交接文档（写入系统临时目录如 /tmp/...，注明已完成/未完成事项、用户已确认决定与授权范围、相关文档/代码路径、建议加载技能及下一步），然后运行以下命令将交接文档提交给交接负责人：",
            `node "${cliScriptPath}" handoff submit --workspace "${wsRoot}" --handoff-file "<交接文档路径>" --json`,
            "（若不便调用 CLI，也可直接原信回复停写控制头与完整交接正文。）"
          ].join("\n")
        : `换代原因：${reason}。请立即冻结新写入、停止所有后台写者，并原信回复停写回执与六节交接正文（或使用 /handoff 生成文档后运行 handoff submit 提交）。`);

  const userBody = (flags.body !== undefined || flags["body-file"] !== undefined)
    ? readBody(flags, { required: false })
    : defaultBody;

  const existingActiveHandoffId = isRouterTarget ? preRoster?.router_handoff_id : targetSeat?.handoff_id;
  // Pre-validate body, action skills, orchestration, and packet structure BEFORE freezing the old member!
  const plannedStopPacketId = mintPacketId("pkt_ho");
  if (preMember && !existingActiveHandoffId) {
    preparePacket({
      ctx,
      homeDir,
      eff: seatEff,
      flags: {
        ...flags,
        kind: "handoff",
        action: flags.action || "handoff.stop",
        "packet-id": plannedStopPacketId,
        "handoff-id": "ho_preflight",
        seat: seatId || undefined,
        task: targetSeat?.task_id || undefined,
        "to-role": preMember.role,
        "to-member": preMember.member_id,
        "to-gen": preMember.gen ?? undefined,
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
    seatId,
    targetKind: isRouterTarget ? "router" : "seat",
    reason,
    sourcePacketIds: multi["source-packet-id"] || [],
    requestId: flags["request-id"] || null,
    stopPacketId: plannedStopPacketId,
    useHandoffSkill,
    noReopen: isStopMode,
    resumeActiveForRequest: true
  });
  if (ho.already_completed || ho.stage === "completed" || ho.stage === "retired_no_reopen") {
    return {
      handoff: ho,
      packet_id: ho.stop_packet_id || null,
      no_reopen: Boolean(ho.no_reopen),
      already_completed: true,
      resumed_existing: true,
      delivery: null,
      status_note: "该 request_id 对应的交接已完成/终结，已按原状态返回，未冻结当前在岗成员。"
    };
  }
  if (ho.stage !== "freezing") {
    return {
      handoff: ho,
      packet_id: ho.stop_packet_id || null,
      no_reopen: Boolean(ho.no_reopen),
      resumed_existing: true,
      already_sent: true,
      delivery: ho.stop_control_msg_id ? { reused_existing: true, messageId: ho.stop_control_msg_id } : null,
      status_note: `该交接已处于阶段 "${ho.stage}"，已返回当前状态，未向旧代重复发送交接请求。`
    };
  }

  const roster = readRoster(ctx.runtimeDir);
  const seat = isRouterTarget ? null : roster.seats[ho.seat_id];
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
        seat: ho.seat_id || undefined,
        task: ho.task_id || undefined,
        "to-role": oldMember.role,
        "to-member": oldMember.member_id,
        "to-gen": oldMember.gen ?? undefined,
        "to-address": oldMember.address,
        body: userBody,
        "body-file": undefined
      },
      multi
    });
    sealPacket(ctx, record);
    snap = readImmutablePacketSnapshot(ctx.runtimeDir, packetId);
  }
  const effectiveLiveRoster = liveRoster || await listRoster(ctx);
  const delivery = await sendPacketMail({
    ctx,
    liveRoster: effectiveLiveRoster,
    pack: eff.pack,
    rawText: snap.raw_packet,
    to: oldMember.address,
    subject: `handoff:${ho.handoff_id}`,
    type: "handoff",
    retryRequest: flags["retry-request"]
  });
  const updatedHo = readHandoffState(ctx.runtimeDir, ho.handoff_id);
  const nextCommand = isStopMode
    ? `node "${cliScriptPath}" handoff finalize-stop --workspace "${wsRoot}" --handoff-id "${ho.handoff_id}" --json`
    : `node "${cliScriptPath}" handoff replace --workspace "${wsRoot}" --handoff-id "${ho.handoff_id}" --source-msg-id "<旧成员回信msg_id>" --json`;
  return {
    handoff: updatedHo,
    target_kind: updatedHo.target_kind || "seat",
    role: updatedHo.role || oldMember.role,
    display_name: updatedHo.display_name || seat?.display_name || oldMember.role,
    no_reopen: Boolean(updatedHo.no_reopen),
    packet_id: packetId,
    effective_skills: snap.effective_skills || [],
    skill_entries: snap.metadata?.skill_entries || record?.skill_entries || [],
    delivery,
    next_controller_command: nextCommand,
    next_router_command: nextCommand,
    status_note: isStopMode
      ? "停工交接单已投递（不新开继任者），待该成员通过 /handoff 提交交接文档后运行 handoff finalize-stop 关窗并生成停工汇总。"
      : "停写换代单已投递，待旧代通过 /handoff 回传停写确认与交接文档（收到后运行 handoff replace 一步完成归档、关旧、开新并发送交接文档）。"
  };
}

export async function handoffCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const mailSubs = new Set(["request", "stop", "submit", "replace", "finalize-stop", "complete", "notify"]);
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: true, forMail: mailSubs.has(sub) });
  const cliScriptPath = path.join(SKILL_ROOT, "scripts", "orca-team.mjs");

  if (sub === "submit") {
    const body = (flags.body !== undefined || flags["body-file"] !== undefined)
      ? readBody(flags, { required: false })
      : null;
    return submitMemberHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: flags["handoff-id"] || null,
      handoffFile: flags["handoff-file"] || null,
      body,
      reason: flags.reason || (flags["no-reopen"] ? "pause_without_reopen" : "context_near_limit"),
      noReopen: Boolean(flags["no-reopen"]),
      to: flags.to || null,
      skillEvidence: flags["skill-evidence"] || null,
      cliScriptPath
    });
  }

  if (sub === "request" || sub === "stop") {
    const isStopMode = sub === "stop" || Boolean(flags["no-reopen"]);
    const preRoster = readRoster(ctx.runtimeDir);
    const prePackHint = flags.pack || (flags.seat ? preRoster?.seats?.[flags.seat]?.pack_id : null);
    const preEff = workspaceConfig(ctx, homeDir, prePackHint, { allowUninitialized: true });
    const targets = resolveHandoffTargets(preRoster, {
      seats: multi.seat || [],
      roles: multi.role || [],
      members: multi.member || [],
      taskId: flags.task || null,
      all: Boolean(flags.all),
      includeRouter: Boolean(flags["include-router"]),
      caller: ctx.caller,
      pack: preEff?.pack || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });

    const isBatch = Boolean(flags.all) || targets.length > 1;
    const liveRoster = await listRoster(ctx);
    if (!isBatch) {
      return requestSingleHandoffTarget({
        target: targets[0],
        ctx,
        homeDir,
        flags,
        multi,
        cliScriptPath,
        isStopMode,
        liveRoster
      });
    }

    const results = [];
    const skippedOffline = [];
    for (const target of targets) {
      if (flags.all && !isTargetLiveInRoster(target, liveRoster)) {
        skippedOffline.push({
          target_kind: target.target_kind,
          role: target.role,
          display_name: target.display_name,
          seat_id: target.seat_id,
          member_id: target.member?.member_id || null,
          address: target.member?.address || null,
          reason: "offline"
        });
        continue;
      }
      const singleRes = await requestSingleHandoffTarget({
        target,
        ctx,
        homeDir,
        flags,
        multi,
        cliScriptPath,
        isStopMode,
        liveRoster
      });
      results.push(singleRes);
    }
    const wsRoot = ctx.workspace?.workspaceRoot || preRoster?.workspace_root || "";
    const nextControllerCommand = isStopMode
      ? `node "${cliScriptPath}" handoff finalize-stop --workspace "${wsRoot}" --all --json`
      : `node "${cliScriptPath}" handoff replace --workspace "${wsRoot}" --handoff-id "<handoff_id>" --json`;
    return {
      batch: true,
      no_reopen: isStopMode,
      requested_count: results.length,
      skipped_offline: skippedOffline,
      results,
      next_controller_command: nextControllerCommand,
      next_router_command: nextControllerCommand,
      status_note: isStopMode
        ? `已向 ${results.length} 名成员发出停工交接单（不新开继任者），待各成员用 /handoff 提交交接文档后运行 handoff finalize-stop --all 统一停工关窗并生成交接汇总文档。`
        : `已向 ${results.length} 名成员发出换代交接单，待各成员用 /handoff 提交交接文档后按需运行 handoff replace 完成换代。`
    };
  }

  if (sub === "prepare") {
    const preRoster = readRoster(ctx.runtimeDir);
    const preEff = workspaceConfig(ctx, homeDir, flags.pack || null, { allowUninitialized: true });
    const targets = resolveHandoffTargets(preRoster, {
      seats: multi.seat || [],
      roles: multi.role || [],
      members: multi.member || [],
      taskId: flags.task || null,
      caller: ctx.caller,
      pack: preEff?.pack || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    if (targets.length !== 1) {
      throw new OrcaTeamError("ERR_SEAT_AMBIGUOUS", `handoff prepare expects a single target (resolved ${targets.length}).`);
    }
    const target = targets[0];
    result = prepareHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      seatId: target.seat_id,
      targetKind: target.target_kind,
      reason: flags.reason,
      sourcePacketIds: multi["source-packet-id"] || [],
      requestId: flags["request-id"] || null,
      useHandoffSkill: Boolean(flags["use-handoff-skill"]),
      noReopen: Boolean(flags["no-reopen"])
    });
  } else if (sub === "save-snapshot") {
    const ho = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    const oldSurface = ho?.old_surface || "terminal";
    const oldRecord = {
      surface: oldSurface,
      address: ho.old_address,
      terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
      orca_session_id: ho.old_orca_session_id || null,
      session_ref: ho.old_session_ref || null
    };
    const isOldMember = Boolean(callerMatchesRecord(ctx.caller, oldRecord));
    if (isOldMember) {
      const body = flags["body-file"] ? fs.readFileSync(flags["body-file"], "utf8") : (flags.body || "");
      result = saveHandoffSnapshot({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        caller: ctx.caller,
        handoffId: ho.handoff_id,
        body,
        handoffFile: flags["handoff-file"] || null,
        sourceMsgId: flags["source-msg-id"] || null
      });
    } else {
      const msgId = flags["source-msg-id"] || ho.member_submitted_msg_id || null;
      const verifiedSourceMessage = await fetchInboundMessageById({
        orcaClient: ctx.orcaClient,
        callerAddress: ctx.caller.address,
        callerTerminalHandle: ctx.caller.terminalHandle || null,
        msgId
      });
      let liveOldInstance = null;
      if (oldSurface === "terminal" && ho?.old_address) {
        try {
          const oldWs = resolveHandoffOldWorkspace(ctx.runtimeDir, ho, ctx.workspace);
          liveOldInstance = await inspectTerminalInstance(ctx.orcaClient, ho.old_terminal_handle || ho.old_address, oldWs);
        } catch {
          liveOldInstance = null;
        }
      }
      result = saveHandoffSnapshot({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId: ho.handoff_id,
        handoffFile: flags["handoff-file"] || null,
        sourceMsgId: msgId,
        verifiedSourceMessage,
        liveOldInstance
      });
    }
  } else if (sub === "close-old") {
    const ho = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    const stopMsgId = flags["stop-msg-id"] || ho.member_submitted_msg_id || ho.snapshot_source_msg_id || null;
    const verifiedStopMessage = await fetchInboundMessageById({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: stopMsgId
    });
    result = await closeOldMember({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: ho.handoff_id,
      stopMsgId,
      verifiedStopMessage,
      keepWindow: Boolean(flags["keep-window"])
    });
  } else if (sub === "spawn-successor") {
    const roster = readRoster(ctx.runtimeDir);
    const hoState = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    const seat = hoState.target_kind === "router" ? null : (roster.seats?.[hoState.seat_id] || null);
    const eff = workspaceConfig(ctx, homeDir, seat?.pack_id, { allowUninitialized: hoState.target_kind === "router" });
    const cand = resolveSuccessorCandidate({
      roster,
      seat,
      hoState,
      eff,
      requestedCandidate: flags.candidate || null
    });
    result = await spawnSuccessor({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: hoState.handoff_id,
      candidate: cand,
      pack: eff.pack,
      effective: eff,
      inlineSnapshot: Boolean(flags["inline-snapshot"]),
      retryLaunch: flags["retry-launch"] || null
    });
  } else if (sub === "replace") {
    // Compound idempotent Controller step: save-snapshot (if needed) -> close-old (if needed) -> spawn-successor + deliver handoff doc!
    let ho = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    const handoffId = ho.handoff_id;
    const msgId = flags["stop-msg-id"] || flags["source-msg-id"] || ho.member_submitted_msg_id || ho.snapshot_source_msg_id || ho.stop_msg_id || null;
    const needSnapshot = !ho.snapshot_path || !fs.existsSync(ho.snapshot_path);
    const needClose = !isOldMemberRetired(ho);

    let verifiedInbound = null;
    if ((needSnapshot || needClose) && msgId) {
      verifiedInbound = await fetchInboundMessageById({
        orcaClient: ctx.orcaClient,
        callerAddress: ctx.caller.address,
        callerTerminalHandle: ctx.caller.terminalHandle || null,
        msgId
      });
    }

    let snapshotSaved = false;
    if (needSnapshot) {
      let liveOldInstance = null;
      if ((ho.old_surface || "terminal") === "terminal" && ho.old_address) {
        try {
          const oldWs = resolveHandoffOldWorkspace(ctx.runtimeDir, ho, ctx.workspace);
          liveOldInstance = await inspectTerminalInstance(ctx.orcaClient, ho.old_terminal_handle || ho.old_address, oldWs);
        } catch {
          liveOldInstance = null;
        }
      }
      ho = saveHandoffSnapshot({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId,
        handoffFile: flags["handoff-file"] || null,
        sourceMsgId: msgId,
        verifiedSourceMessage: verifiedInbound,
        liveOldInstance
      });
      snapshotSaved = true;
    }

    let closedOld = false;
    if (needClose) {
      ho = await closeOldMember({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId,
        stopMsgId: msgId,
        verifiedStopMessage: verifiedInbound,
        keepWindow: Boolean(flags["keep-window"])
      });
      closedOld = true;
    }

    const roster = readRoster(ctx.runtimeDir);
    const seat = ho.target_kind === "router" ? null : (roster.seats?.[ho.seat_id] || null);
    const eff = workspaceConfig(ctx, homeDir, seat?.pack_id, { allowUninitialized: ho.target_kind === "router" });
    const cand = resolveSuccessorCandidate({
      roster,
      seat,
      hoState: ho,
      eff,
      requestedCandidate: flags.candidate || null
    });
    const spawned = await spawnSuccessor({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId,
      candidate: cand,
      pack: eff.pack,
      effective: eff,
      inlineSnapshot: Boolean(flags["inline-snapshot"]),
      retryLaunch: flags["retry-launch"] || null
    });

    const wsRoot = ctx.workspace?.workspaceRoot || roster.workspace_root || "";
    result = {
      replaced: true,
      target_kind: ho.target_kind || "seat",
      snapshot_saved: snapshotSaved,
      closed_old: closedOld,
      ...spawned,
      next_complete_command: `node "${cliScriptPath}" handoff complete --workspace "${wsRoot}" --handoff-id "${handoffId}" --verify-msg-id "<新成员核验回信msg_id>" --json`,
      status_note: ho.target_kind === "router"
        ? "旧 Router 已退役关窗，新 Router 已启动并收到交接文档；待新 Router 回信核验后运行 handoff complete，将自动切换 Router 任期并通知全队其余在线成员。"
        : "旧成员已退役关窗，继任者已启动并收到交接文档；待继任者回信确认后运行 handoff complete，将自动激活并向团队其余在线成员广播新身份。"
    };
  } else if (sub === "finalize-stop") {
    const hoIds = (multi["handoff-id"] || []).filter(Boolean);
    const roles = (multi.role || []).filter(Boolean);
    const seats = (multi.seat || []).filter(Boolean);
    const members = (multi.member || []).filter(Boolean);
    const hasExplicitSelector = hoIds.length > 0 || roles.length > 0 || seats.length > 0 || members.length > 0;
    const isBatchMode = Boolean(flags.all) || hoIds.length > 1 || roles.length > 1 || seats.length > 1 || members.length > 1 || !hasExplicitSelector;

    let handoffs = [];
    if (flags.all || !hasExplicitSelector) {
      const allActive = listActiveHandoffs(ctx.runtimeDir, { noReopenOnly: !flags.all && !hasExplicitSelector });
      const candidates = allActive.length > 0 ? allActive : listActiveHandoffs(ctx.runtimeDir, { noReopenOnly: false });
      handoffs = flags.task ? candidates.filter((h) => h.task_id === flags.task) : candidates;
      if (handoffs.length === 0) {
        throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", "No active handoff found to finalize stop.");
      }
    } else {
      const seen = new Set();
      const pushHo = (ho) => {
        if (ho && !seen.has(ho.handoff_id)) {
          seen.add(ho.handoff_id);
          handoffs.push(ho);
        }
      };
      for (const hid of hoIds) {
        pushHo(resolveActiveHandoff(ctx.runtimeDir, { handoffId: hid, allowCompleted: true }));
      }
      for (const r of roles) {
        pushHo(resolveActiveHandoff(ctx.runtimeDir, {
          role: r,
          taskId: flags.task || null,
          homeDir,
          workspaceRoot: ctx.workspace?.workspaceRoot || null
        }));
      }
      for (const s of seats) {
        pushHo(resolveActiveHandoff(ctx.runtimeDir, {
          seatId: s,
          homeDir,
          workspaceRoot: ctx.workspace?.workspaceRoot || null
        }));
      }
      for (const m of members) {
        pushHo(resolveActiveHandoff(ctx.runtimeDir, {
          memberId: m,
          homeDir,
          workspaceRoot: ctx.workspace?.workspaceRoot || null
        }));
      }
    }

    const retired = [];
    const pending = [];
    for (let ho of handoffs) {
      const handoffId = ho.handoff_id;
      const msgId =
        (!isBatchMode ? (flags["stop-msg-id"] || flags["source-msg-id"]) : null) ||
        ho.member_submitted_msg_id ||
        ho.snapshot_source_msg_id ||
        ho.stop_msg_id ||
        null;
      const needSnapshot = !ho.snapshot_path || !fs.existsSync(ho.snapshot_path);
      const needClose = !isOldMemberRetired(ho);

      if (isBatchMode && (needSnapshot || needClose) && !msgId) {
        pending.push({
          handoff_id: handoffId,
          target_kind: ho.target_kind || "seat",
          role: ho.role || null,
          display_name: ho.display_name || ho.role || null,
          seat_id: ho.seat_id || null,
          stage: ho.stage,
          reason: "waiting_for_member_submit"
        });
        continue;
      }

      let verifiedInbound = null;
      if ((needSnapshot || needClose) && msgId) {
        verifiedInbound = await fetchInboundMessageById({
          orcaClient: ctx.orcaClient,
          callerAddress: ctx.caller.address,
          callerTerminalHandle: ctx.caller.terminalHandle || null,
          msgId
        });
      }

      if (needSnapshot) {
        let liveOldInstance = null;
        if ((ho.old_surface || "terminal") === "terminal" && ho.old_address) {
          try {
            const oldWs = resolveHandoffOldWorkspace(ctx.runtimeDir, ho, ctx.workspace);
            liveOldInstance = await inspectTerminalInstance(ctx.orcaClient, ho.old_terminal_handle || ho.old_address, oldWs);
          } catch {
            liveOldInstance = null;
          }
        }
        ho = saveHandoffSnapshot({
          homeDir,
          runtimeDir: ctx.runtimeDir,
          workspace: ctx.workspace,
          caller: ctx.caller,
          handoffId,
          handoffFile: !isBatchMode ? (flags["handoff-file"] || null) : null,
          sourceMsgId: msgId,
          verifiedSourceMessage: verifiedInbound,
          liveOldInstance
        });
      }

      const stoppedEntry = await finalizeHandoffStop({
        homeDir,
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId,
        stopMsgId: msgId,
        verifiedStopMessage: verifiedInbound,
        keepWindow: Boolean(flags["keep-window"])
      });
      retired.push(stoppedEntry);
    }

    const postRoster = readRoster(ctx.runtimeDir);
    const wsRoot = ctx.workspace?.workspaceRoot || postRoster?.workspace_root || "";
    const stopSummaryPath = writeStopSummaryMarkdown({
      runtimeDir: ctx.runtimeDir,
      workspaceRoot: wsRoot,
      controller: {
        role: ctx.caller?.role || (postRoster?.router && callerMatchesRecord(ctx.caller, postRoster.router, { allowUnpinnedSession: true }) ? "router" : "pm"),
        address: ctx.caller?.address || null
      },
      retiredEntries: retired
    });

    result = {
      stopped: true,
      no_reopen: true,
      finalized_count: retired.length,
      retired,
      pending,
      stop_summary_path: stopSummaryPath,
      status_note: pending.length > 0
        ? `已停工关窗 ${retired.length} 名成员（未新开继任者），另有 ${pending.length} 名成员尚未提交 /handoff 交接文档；待其回传后可再次运行 handoff finalize-stop --all。`
        : `已完成全部 ${retired.length} 名成员的停工交接与关窗（未新开任何继任者），汇总索引已写入 ${stopSummaryPath || "runtime/handoffs/"}。`
    };
  } else if (sub === "complete") {
    const preHo = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null
    });
    const verifiedVerifyMessage = await fetchInboundMessageById({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: flags["verify-msg-id"]
    });
    const preRoster = readRoster(ctx.runtimeDir);
    const preSucc = preHo?.new_member_id ? preRoster?.members?.[preHo.new_member_id] : null;
    const preSuccWs = resolveHandoffMemberWorkspace(preRoster, preHo, preSucc, ctx.workspace);
    let liveSuccessorInstance = null;
    if (preSucc?.surface === "terminal" && (preSucc.terminal_handle || preSucc.address)) {
      liveSuccessorInstance = await inspectTerminalInstance(
        ctx.orcaClient,
        preSucc.terminal_handle || preSucc.address,
        preSuccWs
      );
    } else if (preSucc?.surface === "chat") {
      liveSuccessorInstance = await inspectLiveChatMember(ctx.orcaClient, preSucc, preSuccWs);
    }
    const completed = completeHandoff({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: preHo.handoff_id,
      verifyMsgId: flags["verify-msg-id"],
      verifiedVerifyMessage,
      liveSuccessorInstance,
      verifiedSummary: flags["verified-summary"] || null,
    });

    let notifications = null;
    if (!flags["no-notify"]) {
      notifications = await broadcastHandoffUpdate({
        runtimeDir: ctx.runtimeDir,
        orcaClient: ctx.orcaClient,
        workspace: ctx.workspace,
        caller: ctx.caller,
        handoffId: preHo.handoff_id,
        homeDir
      });
    }
    result = {
      ...completed,
      ...(notifications ? { notifications } : {})
    };
  } else if (sub === "notify") {
    const ho = resolveActiveHandoff(ctx.runtimeDir, {
      handoffId: flags["handoff-id"] || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      memberId: flags.member || null,
      taskId: flags.task || null,
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null,
      allowCompleted: true
    });
    result = await broadcastHandoffUpdate({
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      handoffId: ho.handoff_id,
      homeDir
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown handoff subcommand "${sub}".`);
  }
  return result;
}
