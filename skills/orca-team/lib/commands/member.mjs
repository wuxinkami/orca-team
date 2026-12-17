import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { openConfiguredMembers } from "./open.mjs";
import { workspaceConfig } from "./round.mjs";
import { assignPmTask, closeDeadMembers, closeMember, joinMember, leaveMember, reclaimMember, resumeMemberSession, syncMemberSessionFromHost } from "../roster.mjs";
import { ensureKeepaliveDaemonIfEnabled } from "../domain/keepalive.mjs";
import { fetchInboundMessageById } from "../packet.mjs";
import { SKILL_ROOT, readBody, resolveContext } from "./context.mjs";

export async function memberCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const forMail =
    (sub === "spawn" && (flags["packet-file"] !== undefined || flags.prompt !== undefined)) ||
    (sub === "open" && (flags["forward-text"] !== undefined || flags["forward-file"] !== undefined));
  const ctx = context ?? await resolveContext(flags, {
    homeDir,
    forMail,
    requireCaller: !(sub === "resume" && Boolean(flags["dry-run"])),
    autoRebindCaller: sub !== "reclaim" && sub !== "join"
  });
  if (sub === "open") {
    const hasTask = flags["forward-text"] !== undefined || flags["forward-file"] !== undefined;
    return openConfiguredMembers({
      ctx,
      homeDir,
      role: flags.role,
      requested: multi.candidate || [],
      count: flags.count,
      lead: flags.lead,
      taskId: flags.task,
      routerOpen: false,
      packId: flags.pack,
      surface: flags.surface,
      worktreeMode: flags["worktree-mode"] || null,
      baseBranch: flags["base-branch"] || null,
      branch: flags.branch || null,
      worktreeName: flags["worktree-name"] || null,
      targetWorktree: flags["target-worktree"] || null,
      newWorktree: Boolean(flags["new-worktree"]),
      forward: hasTask ? readBody(flags, { textKey: "forward-text", fileKey: "forward-file" }) : undefined
    });
  }
  if (sub === "join") {
    const effective = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: false });
    if (effective.disabled_orchestrations.includes(effective.pack.pack_id)) {
      throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `The selected pack "${effective.pack.pack_id}" is disabled.`);
    }
    const joined = await joinMember({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      callerWorkspace: ctx.callerWorkspace,
      caller: ctx.caller,
      role: flags.role,
      targetAddress: flags.address || null,
      candidateId: flags.candidate || null,
      taskId: flags.task || null,
      specPath: flags.spec || null,
      displayName: flags.name || null,
      pack: effective.pack,
      packSource: flags.pack !== undefined ? "round" : (effective.active_pack_source === "round" ? "round" : "config"),
      effective,
      seatTier: flags["seat-tier"] || null,
      worktreeMode: flags["worktree-mode"] || null,
      baseBranch: flags["base-branch"] || null
    });
    const keepaliveDaemon = await ensureKeepaliveDaemonIfEnabled({
      cliScriptPath: path.join(SKILL_ROOT, "scripts", "orca-team.mjs"),
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null,
      role: joined?.member?.role || flags.role || null
    });
    if (keepaliveDaemon && keepaliveDaemon.action !== "disabled" && keepaliveDaemon.action !== "disabled_by_env" && keepaliveDaemon.action !== "role_not_monitored") {
      return { ...joined, keepalive_daemon: keepaliveDaemon };
    }
    return joined;
  }
  if (sub === "leave") {
    return leaveMember({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      memberId: flags.member || null
    });
  }
  if (sub === "reclaim") {
    let pack = null;
    if (flags.role || flags.pack) {
      try {
        pack = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: true }).pack;
      } catch {
        pack = null;
      }
    }
    const reclaimed = await reclaimMember({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      callerWorkspace: ctx.callerWorkspace,
      caller: ctx.caller,
      memberId: flags.member || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      targetAddress: flags.address || null,
      approvalRef: flags["approval-ref"] || null,
      pack
    });
    const keepaliveDaemon = await ensureKeepaliveDaemonIfEnabled({
      cliScriptPath: path.join(SKILL_ROOT, "scripts", "orca-team.mjs"),
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null,
      role: reclaimed?.member?.role || flags.role || null
    });
    if (keepaliveDaemon && keepaliveDaemon.action !== "disabled" && keepaliveDaemon.action !== "disabled_by_env" && keepaliveDaemon.action !== "role_not_monitored") {
      return { ...reclaimed, keepalive_daemon: keepaliveDaemon };
    }
    return reclaimed;
  }
  if (sub === "spawn") {
    if (flags["packet-file"] !== undefined && flags.prompt !== undefined) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "Use --prompt or --packet-file, not both.");
    }
    const firstTask = flags["packet-file"] ? fs.readFileSync(flags["packet-file"], "utf8") : flags.prompt;
    const opened = await openConfiguredMembers({ ctx, homeDir, role: flags.role, requested: flags.candidate ? [flags.candidate] : [],
      taskId: flags.task, specPath: flags.spec, displayName: flags.name, surface: flags.surface, packId: flags.pack,
      preAllocatedPacketId: flags["pre-packet-id"], retryLaunch: flags["retry-launch"],
      seatTier: flags["seat-tier"],
      worktreeMode: flags["worktree-mode"] || null, baseBranch: flags["base-branch"] || null,
      branch: flags.branch || null, worktreeName: flags["worktree-name"] || null,
      targetWorktree: flags["target-worktree"] || null, newWorktree: Boolean(flags["new-worktree"]),
      forward: firstTask, structured: Boolean(flags["packet-file"] && firstTask?.startsWith("schema: orca-team/packet/v1")) });
    result = opened.opened[0];
  } else if (sub === "close") {
    const memberIds = [...new Set(multi.member || [])];
    if (!memberIds.length || memberIds.some(id => !id.trim())) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "member close requires --member <member_id>.");
    }
    if (!flags.dead && (memberIds.length > 1 || flags["discard-readonly"] || flags.reason !== undefined)) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "Multiple members, --discard-readonly and --reason require --dead.");
    }
    if (flags.dead && (flags["stop-msg-id"] !== undefined || flags["request-id"] !== undefined)) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "--dead cannot be combined with --stop-msg-id or --request-id.");
    }
    let verifiedStopMessage = null;
    if (flags["stop-msg-id"]) {
      verifiedStopMessage = await fetchInboundMessageById({
        orcaClient: ctx.orcaClient,
        callerAddress: ctx.caller.address,
        callerTerminalHandle: ctx.caller.terminalHandle || null,
        msgId: flags["stop-msg-id"]
      });
    }
    const shared = { homeDir, runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace, caller: ctx.caller };
    if (flags.dead) {
      return closeDeadMembers({ ...shared, memberIds,
        standbyCheck: { discardReadonly: flags["discard-readonly"], reason: flags.reason?.trim() } });
    }
    return closeMember({
      ...shared,
      memberId: memberIds[0],
      stopMsgId: flags["stop-msg-id"] || null,
      verifiedStopMessage,
      retireRequestId: flags["request-id"] || null
    });
  } else if (sub === "assign-task") {
    result = assignPmTask({
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      taskId: flags.task,
      memberId: flags.member || null,
      unassign: Boolean(flags.unassign)
    });
  } else if (sub === "resume") {
    result = await resumeMemberSession({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      memberId: flags.member || null,
      seatId: flags.seat || null,
      role: flags.role || null,
      providerSessionId: flags["provider-session-id"] || null,
      providerSessionPath: flags["provider-session-path"] || null,
      shell: flags.shell || null,
      keepOld: Boolean(flags["keep-old"]),
      focus: Boolean(flags.focus),
      dryRun: Boolean(flags["dry-run"])
    });
  } else if (sub === "sync-session") {
    result = await syncMemberSessionFromHost({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      memberId: flags.member
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown member subcommand "${sub}".`);
  }
  return result;
}
