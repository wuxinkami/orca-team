import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { normalizeSurface } from "../orca/capabilities.mjs";
import { getRoleWorktreePlacement, listOtherPackExclusiveRoles } from "../packs/registry.mjs";
import { isValidBranchName } from "../packs/manifest.mjs";
import { workspaceConfig } from "./round.mjs";
import { beginForwardedTask, finishForwardedTask, listRoster, readRoster, spawnMember } from "../domain/roster.mjs";
import { assertKickoffApprovedForLaunch, getPackKickoffConfirmation, resolveEffectiveRoleFromSchedule } from "../domain/kickoff.mjs";
import { resolveLaunchSeatTier } from "../domain/policy.mjs";
import { ensureTaskWorktree, mintNextTaskId, recordTaskPolicy, resolveHomeCurrentBranch, summarizeTaskTitle } from "../domain/worktrees.mjs";
import { sendLightMail, sendPacketMail } from "../domain/mail.mjs";
import { buildMinimalLaunchPrompt } from "../packs/prompts.mjs";
import { resolveRecipientSkills } from "../protocol/skills.mjs";
import { composeMailEnvelope, resolveSenderActor } from "../protocol/envelope.mjs";
import { readPendingOps } from "../runtime/intents.mjs";
import { buildKickoffPlan } from "../setup/form.mjs";
import { ensureKeepaliveDaemonIfEnabled } from "../domain/keepalive.mjs";
import { SKILL_ROOT } from "./context.mjs";

function selectCandidates(config, requested, count) {
  const total = count === undefined ? requested.length || 1 : Number(count);
  if (!Number.isSafeInteger(total) || total < 1) throw new OrcaTeamError("ERR_INVALID_ARG", "--count must be a positive integer.");
  if (requested.length > 1 && requested.length !== total) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "The number of named candidates must match --count.");
  }
  const ids = requested.length ? requested : [config.default_candidate];
  const candidates = ids.map(id => {
    const candidate = Object.hasOwn(config.candidates, id) ? config.candidates[id] : null;
    if (!candidate || !candidate.enabled) {
      throw new OrcaTeamError(candidate ? "ERR_CANDIDATE_DISABLED" : "ERR_CANDIDATE_NOT_FOUND", `No enabled candidate "${id}" for role "${config.role}".`);
    }
    return candidate;
  });
  return { candidates, total };
}

const deliveryText = {
  delivered: "已投递", held: "已排队", not_delivered: "未发出", unknown: "投递结果未知"
};

function summarizeOpen(result, forwarded, label) {
  const parts = [`${result.opened_count}个${label}开启成功`];
  if (forwarded && result.opened_count === 1) {
    const status = result.opened[0].delivery_status;
    parts[0] = status === "delivered" ? "已开启并已投递" : `已开启，任务${deliveryText[status]}`;
  } else if (forwarded && result.opened_count) {
    for (const [status, count] of Object.entries(result.delivery_counts)) {
      if (count) parts.push(`${count} 个任务${deliveryText[status]}`);
    }
  }
  if (result.unverified.length) parts.push(`${result.unverified.length} 个窗口已创建，待命指令未确认`);
  if (result.unknown.length) parts.push(`${result.unknown.length} 个开窗结果未知`);
  if (result.failed.length) parts.push(`其余 ${result.failed.length} 个未能开启`);
  if (result.not_attempted_count) parts.push(`${result.not_attempted_count} 个未尝试开窗`);
  if (result.lead_status && result.lead_status !== "opened") {
    const state = { failed: "未开启", unverified: "待命指令未确认", unknown: "开窗结果未知" };
    parts.push(`主责${state[result.lead_status]}${forwarded ? "，未转发任务" : ""}`);
  }
  return parts.join("，");
}

export async function openConfiguredMembers({ ctx, homeDir, role, requested = [], count, lead,
  taskId, specPath, displayName, surface, forward, structured = false, seatTier,
  preAllocatedPacketId, retryLaunch, routerOpen = false, packId = null,
  worktreeMode = null, baseBranch = null, branch = null, worktreeName = null, targetWorktree = null, newWorktree = false }) {
  const effective = workspaceConfig(ctx, homeDir, packId);
  const pack = effective.pack;
  if (effective.disabled_orchestrations.includes(pack.pack_id)) {
    throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `The selected pack "${pack.pack_id}" is disabled.`);
  }
  const name = normalizeRoleKey(role, pack);
  if (!pack.roles[name] && listOtherPackExclusiveRoles(pack, { homeDir, workspaceRoot: ctx.workspace.workspaceRoot }).has(name)) {
    throw new OrcaTeamError("ERR_ROLE_NOT_IN_PACK", `Role "${name}" belongs to another pack. Use round start --pack <id> or --pack <id>.`);
  }
  if (seatTier && !["primary", "co", "lead", "member"].includes(seatTier)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Unknown --seat-tier.");
  }
  const normalizedWtMode = worktreeMode !== null && worktreeMode !== undefined && String(worktreeMode).trim() !== ""
    ? String(worktreeMode).trim().toLowerCase()
    : null;
  if (normalizedWtMode && !["local", "new"].includes(normalizedWtMode)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid --worktree-mode "${worktreeMode}". Expected local or new.`);
  }
  const normalizedBaseBranch = baseBranch !== null && baseBranch !== undefined && String(baseBranch).trim() !== ""
    ? String(baseBranch).trim()
    : null;
  if (normalizedBaseBranch && !isValidBranchName(normalizedBaseBranch)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid --base-branch "${normalizedBaseBranch}".`);
  }
  const storedRoster = readRoster(ctx.runtimeDir);
  const config = resolveEffectiveRoleFromSchedule({ roster: storedRoster, effective, pack, role: name });
  if (!config?.enabled) throw new OrcaTeamError("ERR_ROLE_DISABLED", `No enabled routing configuration for "${name}".`);
  const { candidates, total } = selectCandidates(config, requested, count);
  const pmRole = pack.manifest.pm_role || null;
  const isDevLead = Boolean(pmRole && name === pmRole);
  // ADR 0007: Primary + deputy PMs on the same task (--lead naming primary) form ONE PM Group and are allowed even when allow_multi_pm=false.
  if (isDevLead && total > 1 && !pack.manifest.allow_multi_pm && !lead) {
    throw new OrcaTeamError("ERR_SINGLE_PM_ONLY", `Only one "${name}" can be opened for this pack (pass --lead to open a primary+deputy PM group).`);
  }

  const leadMode = pack.roles[name]?.multi_candidate_lead_mode || pack.roles[name]?.primary_deputy_mode;
  if (lead !== undefined && (candidates.filter(c => c.candidate_id === lead).length !== 1 ||
      (candidates.length === 1 && total > 1))) {
    throw new OrcaTeamError("ERR_INVALID_LEAD", "Select exactly one of the requested candidates as lead.");
  }
  if (leadMode && !lead && !seatTier && !retryLaunch) {
    const roster = storedRoster;
    const others = Object.values(roster?.seats || {}).some(s => s.role === name && (!s.pack_id || s.pack_id === pack.pack_id) &&
      (!taskId || !s.task_id || s.task_id === taskId) && (s.handoff_id || roster.members[s.current_member_id]?.status === "active"));
    if ((others || total > 1) && resolveLaunchSeatTier({ roster: roster ?? {}, pending: readPendingOps(ctx.runtimeDir),
      pack, role: name, taskId, autoTier: true }) === "lead") {
      throw new OrcaTeamError("ERR_MISSING_LEAD", `Multiple "${name}" candidates require one named lead (--lead <candidate>).`);
    }
  }

  // Open the named lead first; keep the public result in the caller's candidate order.
  const order = Array.from({ length: total }, (_, index) => ({ candidate: candidates[index] ?? candidates[0], index }));
  if (lead) order.sort((a, b) => Number(b.candidate.candidate_id === lead) - Number(a.candidate.candidate_id === lead));

  // Pre-validate kickoff confirmation for the ENTIRE batch before opening any member.
  if (!retryLaunch) {
    try {
      for (const { candidate } of order) {
        const effectiveCandidate = surface !== undefined ? { ...candidate, surface: normalizeSurface(surface) } : candidate;
        assertKickoffApprovedForLaunch({
          roster: storedRoster,
          pack,
          role: name,
          candidate: effectiveCandidate,
          requestedSurface: surface !== undefined ? normalizeSurface(surface) : undefined,
          effective
        });
      }
    } catch (err) {
      if (err instanceof OrcaTeamError && err.code.startsWith("ERR_KICKOFF_")) {
        let plan = null;
        try {
          plan = await buildKickoffPlan({
            skillRoot: SKILL_ROOT,
            homeDir,
            workspaceRoot: ctx.workspace.workspaceRoot,
            workspaceType: ctx.workspace.workspaceType || null,
            workspaceBranch: resolveHomeCurrentBranch(ctx.workspace),
            orcaClient: ctx.orcaClient,
            storedRoster,
            packId: pack.pack_id,
            runtimeDir: ctx.runtimeDir
          });
        } catch {
          plan = null;
        }
        throw new OrcaTeamError(err.code, err.message, {
          ...err.details,
          ...(plan ? { plan_hash: plan.plan_hash, markdown_plan: plan.markdown_plan } : {})
        });
      }
      throw err;
    }
  }

  // ADR 0007 & ADR 0009: Resolve task ID (auto-minting short t01/t02... when needed), PM task worktree policy,
  // pure Home Workspace isolation under "new" mode (only router + PM stay on Home; all other roles land in
  // Managed Task Worktrees), and 1-PM-to-N child worktree targeting (--target-worktree / --new-worktree).
  const prePackConf = getPackKickoffConfirmation(storedRoster, pack.pack_id);
  const roundWtChoice = prePackConf?.worktree_choice || (effective.task_worktree?.mode === "auto" ? "new" : "local");
  const isGitHome = ctx.workspace?.workspaceType === "worktree";
  const homeCurrentBranch = isGitHome ? resolveHomeCurrentBranch(ctx.workspace) : null;
  const isAddingCoPm = isDevLead && seatTier === "co";

  let resolvedTaskId = taskId ? String(taskId).trim() : null;
  if (resolvedTaskId === "auto") {
    resolvedTaskId = mintNextTaskId(storedRoster);
  }
  const cleanTargetWorktree = targetWorktree !== null && targetWorktree !== undefined && String(targetWorktree).trim() !== ""
    ? String(targetWorktree).trim()
    : null;
  if (cleanTargetWorktree && newWorktree) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Use either --target-worktree or --new-worktree, not both.");
  }

  let pmWorktreePolicy = null;
  let targetWorkspace = ctx.workspace;
  let resolvedManagedWt = null;

  if (isDevLead && !isAddingCoPm) {
    const existingTask = resolvedTaskId ? storedRoster?.tasks?.[resolvedTaskId] : null;
    let effectiveWtMode = "local";
    let effectiveBase = null;
    if (isGitHome) {
      if (normalizedWtMode) {
        effectiveWtMode = normalizedWtMode;
      } else if (existingTask?.worktree_mode) {
        effectiveWtMode = existingTask.worktree_mode;
      } else if (roundWtChoice === "per_task") {
        throw new OrcaTeamError(
          "ERR_WORKTREE_CHOICE_REQUIRED",
          "This round uses per_task worktree mode; ask the user and pass --worktree-mode local|new [--base-branch <ref>] when opening a task PM.",
          { packId: pack.pack_id, role: name }
        );
      } else {
        effectiveWtMode = roundWtChoice === "new" ? "new" : "local";
      }
      effectiveBase = normalizedBaseBranch || existingTask?.base_branch || prePackConf?.base_branch || effective.task_worktree?.base_branch || homeCurrentBranch || null;
      if (effectiveWtMode === "new" && !effectiveBase) {
        throw new OrcaTeamError(
          "ERR_BASE_BRANCH_REQUIRED",
          "Opening a PM with worktree mode \"new\" requires --base-branch <branch> (e.g. dev).",
          { packId: pack.pack_id, role: name }
        );
      }
    }
    const existingPrimaryPmExists = Object.values(storedRoster?.seats || {}).some(
      (s) => s.role === name && (!s.pack_id || s.pack_id === pack.pack_id) && s.seat_role_tier !== "co" &&
        (s.handoff_id || storedRoster?.members?.[s.current_member_id]?.status === "active")
    );
    if (!resolvedTaskId && (effectiveWtMode === "new" || (pack.manifest.allow_multi_pm && existingPrimaryPmExists && !lead))) {
      resolvedTaskId = mintNextTaskId(storedRoster);
    }
    pmWorktreePolicy = { worktree_mode: effectiveWtMode, base_branch: effectiveBase };
  } else if (!isDevLead && isGitHome) {
    const placement = getRoleWorktreePlacement(pack, name);
    const existingTask = resolvedTaskId ? storedRoster?.tasks?.[resolvedTaskId] : null;
    if (placement === "task") {
      if (normalizedWtMode === "local" && (roundWtChoice === "new" || existingTask?.worktree_mode === "new")) {
        throw new OrcaTeamError(
          "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN",
          `Role "${name}" cannot open on the Git Home Workspace (--worktree-mode local) while worktree isolation ("new") is active; only router and PM stay on the Home Workspace.`,
          { packId: pack.pack_id, role: name, taskId: resolvedTaskId, worktreeChoice: roundWtChoice }
        );
      }
      if (roundWtChoice === "per_task" && !normalizedWtMode && !newWorktree && !cleanTargetWorktree && !existingTask?.worktree_mode) {
        throw new OrcaTeamError(
          "ERR_WORKTREE_CHOICE_REQUIRED",
          `This round uses per_task worktree mode; ask the user and pass --worktree-mode local|new [--base-branch <ref>] when opening "${name}".`,
          { packId: pack.pack_id, role: name }
        );
      }
    }
    const taskWtMode = cleanTargetWorktree
      ? "new"
      : normalizedWtMode
        ? normalizedWtMode
        : newWorktree
          ? "new"
          : (placement === "task"
              ? (existingTask?.worktree_mode || (roundWtChoice === "new" ? "new" : "local"))
              : "local");
    if (taskWtMode === "new") {
      if (!cleanTargetWorktree && !resolvedTaskId) {
        resolvedTaskId = mintNextTaskId(storedRoster);
      }
      const effBase = normalizedBaseBranch || existingTask?.base_branch || prePackConf?.base_branch || effective.task_worktree?.base_branch || homeCurrentBranch || null;
      const ensured = await ensureTaskWorktree({
        runtimeDir: ctx.runtimeDir,
        homeDir,
        orcaClient: ctx.orcaClient,
        homeWorkspace: ctx.workspace,
        caller: ctx.caller,
        pack,
        taskId: resolvedTaskId,
        targetWorktree: cleanTargetWorktree,
        baseBranch: effBase,
        branch,
        name: worktreeName,
        forceNew: Boolean(newWorktree)
      });
      resolvedTaskId = ensured.taskId || resolvedTaskId;
      targetWorkspace = ensured.targetWorkspace;
      resolvedManagedWt = ensured.worktree;
    }
  }

  const opened = [];
  const failed = [];
  const unverified = [];
  const unknown = [];
  let leadStatus = null;
  for (const { candidate, index } of order) {
    const namedLead = lead && candidate.candidate_id === lead;
    let tier = seatTier;
    if (lead && isDevLead) tier = namedLead ? "primary" : "co";
    else if (lead) tier = namedLead ? "lead" : "member";
    try {
      const launch = await spawnMember({ ...ctx, targetWorkspace, homeDir, role: name,
        candidate: surface !== undefined ? { ...candidate, surface: normalizeSurface(surface) } : candidate,
        pack, effective, promptBuilder: buildMinimalLaunchPrompt, seatTier: tier, autoTier: isDevLead || leadMode,
        taskId: resolvedTaskId, specPath,
        displayName, preAllocatedPacketId, retryLaunch,
        orchestrationMeta: { id: pack.pack_id, source: pack.source || "global", sha256: pack.orchestration_sha256 } });
      if (namedLead) leadStatus = "opened";
      opened[index] = { ...launch, delivery_status: "not_requested" };
    } catch (err) {
      const status = err.code === "ERR_LAUNCH_PROMPT_FAILED" ? "unverified" : err.details?.launch_status;
      if (!routerOpen || (!status && !opened.length)) throw err;
      const problem = { candidate: candidate.candidate_id, code: err.code, message: err.message, details: err.details };
      if (status === "unverified") unverified.push(problem);
      else if (status === "unknown") unknown.push(problem);
      else failed.push(problem);
      if (namedLead) leadStatus = status || "failed";
      break;
    }
  }
  const ready = opened.filter(Boolean);
  if (isDevLead && pmWorktreePolicy && resolvedTaskId && ready.length > 0) {
    const primaryOpened = ready.find((item) => item.seat?.seat_role_tier !== "co") || ready[0];
    recordTaskPolicy({
      runtimeDir: ctx.runtimeDir,
      taskId: resolvedTaskId,
      title: summarizeTaskTitle(forward),
      packId: pack.pack_id,
      roundId: primaryOpened.member?.round_id || null,
      worktreeMode: pmWorktreePolicy.worktree_mode,
      baseBranch: pmWorktreePolicy.base_branch,
      pmSeatId: primaryOpened.seat?.seat_id || null
    });
  }
  const deliveryCounts = { delivered: 0, held: 0, not_delivered: 0, unknown: 0 };
  const latestRoster = readRoster(ctx.runtimeDir);
  const senderActor = resolveSenderActor(latestRoster, ctx.caller);
  const packConf = getPackKickoffConfirmation(latestRoster, pack.pack_id);
  const freshWorkerMode = effective.fresh_worker_per_task ?? packConf?.fresh_worker_per_task ?? false;
  const envelopeWorktree = resolvedManagedWt
    || (resolvedTaskId && latestRoster?.tasks?.[resolvedTaskId]?.managed_worktree_id
        ? latestRoster.managed_worktrees?.[latestRoster.tasks[resolvedTaskId].managed_worktree_id]
        : null)
    || (pmWorktreePolicy?.worktree_mode === "new" ? pmWorktreePolicy : null);
  for (const item of ready) {
    if (forward === undefined) break;
    try {
      if (structured) {
        item.receipt = await sendPacketMail({ ctx, pack, liveRoster: await listRoster(ctx), rawText: forward, to: item.member.address });
      } else {
        if (typeof forward !== "string" || forward.length === 0) {
          throw new OrcaTeamError("ERR_MISSING_ARG", "Lightweight mail requires text or a body file.");
        }
        const skillRes = resolveRecipientSkills({
          agent: item.member.agent,
          recipientRole: name,
          homeDir,
          workspaceRoot: ctx.workspace.workspaceRoot,
          roleDefaults: config.default_skills || [],
          mode: "inherit"
        });
        const envelopeBody = composeMailEnvelope({
          sender: senderActor,
          recipient: {
            role: name,
            display_name: item.seat?.display_name || name,
            member_id: item.member.member_id,
            gen: item.member.gen,
            address: item.member.address,
            seat_role_tier: item.seat?.seat_role_tier || null
          },
          workspaceRoot: ctx.workspace.workspaceRoot,
          pack,
          taskId: resolvedTaskId || null,
          kind: "light",
          skillEntries: skillRes.entries,
          freshWorkerPerTask: freshWorkerMode,
          taskWorktree: envelopeWorktree,
          replyToAddress: ctx.caller.address,
          body: forward
        });
        const subject = resolvedTaskId || "用户任务";
        const { forward_id: forwardId } = beginForwardedTask({
          runtimeDir: ctx.runtimeDir,
          caller: ctx.caller,
          memberId: item.member.member_id,
          subject,
          taskId: resolvedTaskId || null
        });
        let hostReceipt;
        try {
          hostReceipt = await sendLightMail({
            ctx,
            recipient: item.member,
            subject,
            body: envelopeBody,
            type: "question",
            verbatimUserTask: routerOpen
          });
        } catch (sendErr) {
          try {
            finishForwardedTask({
              runtimeDir: ctx.runtimeDir,
              memberId: item.member.member_id,
              forwardId,
              status: sendErr.details?.delivery_status === "unknown" ? "unknown" : "failed",
              errorCode: sendErr.code || "ERR_MAIL_DELIVERY_FAILED"
            });
          } catch {
            // Leave forwardId as in_flight rather than masking the host send error.
          }
          throw sendErr;
        }
        // Host accepted the message! Keep local ledger write strictly separated so a post-send lock/I/O error
        // NEVER downgrades a delivered task to "failed" or allows reset to treat this member as idle.
        item.receipt = hostReceipt;
        item.forward_id = forwardId;
        item.activated_skills = skillRes.effective_skills;
        try {
          finishForwardedTask({
            runtimeDir: ctx.runtimeDir,
            memberId: item.member.member_id,
            forwardId,
            status: hostReceipt.deliveryHeld ? "held" : "delivered",
            msgId: hostReceipt.messageId || null
          });
        } catch (ledgerErr) {
          item.forward_ledger_error = ledgerErr.message || String(ledgerErr);
        }
      }
      item.delivery_status = item.receipt.deliveryHeld ? "held" : "delivered";
    } catch (err) {
      item.delivery_status = err.details?.delivery_status === "unknown" ? "unknown" : "not_delivered";
      item.delivery_error = { code: err.code, message: err.message, details: err.details };
    }
    deliveryCounts[item.delivery_status]++;
  }
  let keepaliveDaemon = null;
  if (ready.length > 0) {
    keepaliveDaemon = await ensureKeepaliveDaemonIfEnabled({
      cliScriptPath: path.join(SKILL_ROOT, "scripts", "orca-team.mjs"),
      homeDir,
      workspaceRoot: ctx.workspace?.workspaceRoot || null,
      role: name
    });
  }
  const result = { role: name, pack_id: pack.pack_id, round_id: ready[0]?.member.round_id ?? null,
    task_id: resolvedTaskId || null,
    ...(resolvedManagedWt ? { task_worktree: resolvedManagedWt } : {}),
    ...(pmWorktreePolicy ? { worktree_policy: pmWorktreePolicy } : {}),
    ...(ready.find(item => item.session_log_error) ? { session_log_error: ready.find(item => item.session_log_error).session_log_error } : {}),
    ...(keepaliveDaemon && keepaliveDaemon.action !== "disabled" && keepaliveDaemon.action !== "disabled_by_env" && keepaliveDaemon.action !== "role_not_monitored"
      ? { keepalive_daemon: keepaliveDaemon }
      : {}),
    session_log_path: ready[0]?.session_log_path ?? null, requested_count: total, opened_count: ready.length, delivered_count: deliveryCounts.delivered,
    opened: ready, failed, unverified, unknown, lead_status: leadStatus, delivery_counts: deliveryCounts,
    not_attempted_count: total - ready.length - failed.length - unverified.length - unknown.length };
  return { ...result, summary: summarizeOpen(result, forward !== undefined, isDevLead ? name.toUpperCase() : name) };
}
