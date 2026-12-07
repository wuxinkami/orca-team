import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { normalizeSurface } from "../orca/capabilities.mjs";
import { listOtherPackExclusiveRoles } from "../packs/registry.mjs";
import { workspaceConfig } from "./round.mjs";
import { listRoster, readRoster, spawnMember } from "../domain/roster.mjs";
import { resolveLaunchSeatTier } from "../domain/policy.mjs";
import { sendLightMail, sendPacketMail } from "../domain/mail.mjs";
import { buildMinimalLaunchPrompt } from "../packs/prompts.mjs";
import { readPendingOps } from "../runtime/intents.mjs";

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
  taskId, specPath, displayName, surface, forward, structured = false, seatTier, designArtifactPaths,
  preAllocatedPacketId, retryLaunch, secretaryOpen = false, packId = null }) {
  const effective = workspaceConfig(ctx, homeDir, packId);
  const pack = effective.pack;
  if (effective.disabled_orchestrations.includes(pack.pack_id)) {
    throw new OrcaTeamError("ERR_ORCHESTRATION_DISABLED", `The selected pack "${pack.pack_id}" is disabled.`);
  }
  const name = normalizeRoleKey(role, pack);
  if (!pack.roles[name] && listOtherPackExclusiveRoles(pack).has(name)) {
    throw new OrcaTeamError("ERR_ROLE_NOT_IN_PACK", `Role "${name}" belongs to another pack. Use round start --pack <id> or --pack <id>.`);
  }
  if (seatTier && !["primary", "co", "lead", "member"].includes(seatTier)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Unknown --seat-tier.");
  }
  const config = effective.roles[name];
  if (!config?.enabled) throw new OrcaTeamError("ERR_ROLE_DISABLED", `No enabled routing configuration for "${name}".`);
  const { candidates, total } = selectCandidates(config, requested, count);
  const isDevLead = name === pack.manifest.claim_policy.dev_phase_issuer_role;
  if (isDevLead && total > 1 && !pack.manifest.allow_multi_pm) {
    throw new OrcaTeamError("ERR_SINGLE_PM_ONLY", `Only one "${name}" can be opened for this pack.`);
  }

  const leadMode = pack.roles[name]?.multi_candidate_lead_mode;
  if (lead !== undefined && (candidates.filter(c => c.candidate_id === lead).length !== 1 ||
      (candidates.length === 1 && total > 1))) {
    throw new OrcaTeamError("ERR_INVALID_LEAD", "Select exactly one of the requested candidates as lead.");
  }
  if (leadMode && !lead && !seatTier && !retryLaunch) {
    const roster = readRoster(ctx.runtimeDir);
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
      const launch = await spawnMember({ ...ctx, homeDir, role: name,
        candidate: surface !== undefined ? { ...candidate, surface: normalizeSurface(surface) } : candidate,
        pack, promptBuilder: buildMinimalLaunchPrompt, seatTier: tier, autoTier: isDevLead || leadMode,
        designArtifactPaths, taskId, specPath,
        displayName, preAllocatedPacketId, retryLaunch,
        orchestrationMeta: { id: pack.pack_id, source: "builtin", sha256: pack.orchestration_sha256 } });
      if (namedLead) leadStatus = "opened";
      opened[index] = { ...launch, delivery_status: "not_requested" };
    } catch (err) {
      const status = err.code === "ERR_LAUNCH_PROMPT_FAILED" ? "unverified" : err.details?.launch_status;
      if (!secretaryOpen || (!status && !opened.length)) throw err;
      const problem = { candidate: candidate.candidate_id, code: err.code, message: err.message, details: err.details };
      if (status === "unverified") unverified.push(problem);
      else if (status === "unknown") unknown.push(problem);
      else failed.push(problem);
      if (namedLead) leadStatus = status || "failed";
      break;
    }
  }
  const ready = opened.filter(Boolean);
  const deliveryCounts = { delivered: 0, held: 0, not_delivered: 0, unknown: 0 };
  for (const item of ready) {
    if (forward === undefined) break;
    try {
      item.receipt = structured
        ? await sendPacketMail({ ctx, pack, liveRoster: await listRoster(ctx), rawText: forward, to: item.member.address })
        : await sendLightMail({ ctx, recipient: item.member, subject: taskId || "用户任务", body: forward,
          type: "question", verbatimUserTask: secretaryOpen });
      item.delivery_status = item.receipt.deliveryHeld ? "held" : "delivered";
    } catch (err) {
      item.delivery_status = err.details?.delivery_status === "unknown" ? "unknown" : "not_delivered";
      item.delivery_error = { code: err.code, message: err.message, details: err.details };
    }
    deliveryCounts[item.delivery_status]++;
  }
  const result = { role: name, pack_id: pack.pack_id, round_id: ready[0]?.member.round_id ?? null,
    ...(ready.find(item => item.session_log_error) ? { session_log_error: ready.find(item => item.session_log_error).session_log_error } : {}),
    session_log_path: ready[0]?.session_log_path ?? null, requested_count: total, opened_count: ready.length, delivered_count: deliveryCounts.delivered,
    opened: ready, failed, unverified, unknown, lead_status: leadStatus, delivery_counts: deliveryCounts,
    not_attempted_count: total - ready.length - failed.length - unverified.length - unknown.length };
  return { ...result, summary: summarizeOpen(result, forward !== undefined, isDevLead ? name.toUpperCase() : name) };
}
