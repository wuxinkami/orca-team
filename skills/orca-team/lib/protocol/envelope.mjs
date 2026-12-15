import { callerMatchesRecord } from "../orca/identity.mjs";
import { getPackWorkerRoles } from "../packs/registry.mjs";
import { requiredSkillsForVerification } from "./skills.mjs";

export const ENVELOPE_BANNER = "[orca-team 调度指令｜由代码自动生成]";
export const BODY_SEPARATOR = "--- 以下为发件方正文 ---";

function formatActor(actor, fallbackRole = "未受管会话") {
  if (!actor) return fallbackRole;
  const role = actor.role || fallbackRole;
  const parts = [];
  if (actor.display_name && actor.display_name !== role) parts.push(actor.display_name);
  if (actor.member_id) parts.push(actor.member_id);
  if (actor.gen !== undefined && actor.gen !== null) parts.push(`gen ${actor.gen}`);
  if (actor.address) parts.push(actor.address);
  return parts.length ? `${role}（${parts.join(" / ")}）` : role;
}

function formatSkillsLine(skillEntries = []) {
  if (!Array.isArray(skillEntries) || skillEntries.length === 0) {
    return "无";
  }
  return skillEntries
    .map((entry) => {
      const tag = entry.required ? "[必需]" : "";
      if (entry.status === "resolved" && entry.skill_md_path) {
        return `${entry.skill}${tag}（路径：${entry.skill_md_path}）`;
      }
      return `${entry.skill}${tag}（未在当前 Agent 默认目录找到，请按本机环境定位加载）`;
    })
    .join("；");
}

function resolvePrimaryDeputyDirective({ recipient, recipientRole, pack }) {
  if (!recipientRole || recipientRole === "router") return null;
  const roleSpec = pack?.roles?.[recipientRole];
  const pmRole = pack?.manifest ? (pack.manifest.pm_role ?? null) : "pm";
  const isPmRole = Boolean(pmRole && recipientRole === pmRole);
  const isPrimaryDeputyRole = Boolean(roleSpec?.primary_deputy_mode || roleSpec?.multi_candidate_lead_mode);
  const tier = recipient?.seat_role_tier || recipient?.tier || null;
  const isPrimary = tier === "primary" || tier === "lead";
  const isDeputy = tier === "co" || tier === "member";
  if (!isPrimaryDeputyRole && !isPrimary && !isDeputy) return null;

  if (isPmRole) {
    if (isDeputy) {
      return "- 主副身份约束（副 PM）：只与主 PM 内部协作并及时回复意见，不直接向用户提问或对外拍板；每轮回复后停写待命，等待主 PM 续问或调度方关闭席位，不等待主 PM 另发停工通知。";
    }
    return "- 主副身份约束（主 PM）：如有副 PM 参与，须等所有副 PM 都回复后再汇总统一上报给用户（缺席须注明），无需向副 PM 另发停工通知。";
  }

  const reportTarget = pmRole ? " PM 汇报（无 PM 时回复原发起方）" : "原发起方汇报";
  const closerPhrase = pmRole ? " PM " : "原发起方";
  const closerOrUser = pmRole ? "用户或 PM " : "用户或原发起方";
  const reportAudience = roleSpec?.user_facing === false
    ? (pmRole ? " PM" : "原发起方")
    : (pmRole ? "用户或 PM" : "用户或原发起方");
  if (isDeputy) {
    return `- 主副身份约束（副 ${recipientRole}）：只与主 ${recipientRole} 内部协作并及时回复意见，不直接向${closerOrUser}汇报；每轮回复后停写待命，等待主 ${recipientRole} 续问或由${closerPhrase}直接关闭席位，不等待主 ${recipientRole} 另发停工通知。`;
  }
  if (isPrimary) {
    return `- 主副身份约束（主 ${recipientRole}）：如有副 ${recipientRole} 参与，须等所有副 ${recipientRole} 都回复后再汇总统一上报给${reportAudience}（缺席须注明）；任务通过或完工后直接联系${reportTarget}，由${closerPhrase}决定是否直接关闭主副 ${recipientRole}，主 ${recipientRole} 无需再向副 ${recipientRole} 通知停工。`;
  }
  return `- 主副身份约束（${recipientRole}）：主 ${recipientRole} 须等所有副 ${recipientRole} 都回复后再汇总统一上报给${reportAudience}（缺席须注明），任务通过或完工后直接联系${reportTarget}，由${closerPhrase}决定是否直接关闭主副 ${recipientRole}，无需再向副 ${recipientRole} 通知停工；副 ${recipientRole} 只向主 ${recipientRole} 内部及时回复意见并停写待命，不等待主 ${recipientRole} 停工通知。`;
}

function resolvePmPrimaryDeputyClosureDirective(pack) {
  const pmRole = pack?.manifest ? (pack.manifest.pm_role ?? null) : "pm";
  const designLeadRole = pack?.manifest?.design_lead_role || null;
  const designLeadSpec = designLeadRole ? pack?.roles?.[designLeadRole] : null;
  const designLeadHasPd = Boolean(designLeadSpec?.primary_deputy_mode || designLeadSpec?.multi_candidate_lead_mode);
  const hasAnyPdWorker = !pack?.roles || Object.entries(pack.roles).some(
    ([roleName, spec]) => roleName !== pmRole && Boolean(spec?.primary_deputy_mode || spec?.multi_candidate_lead_mode)
  );
  if (!hasAnyPdWorker) return null;
  if (designLeadRole && designLeadHasPd) {
    return `- 主副席位收尾：收到主 ${designLeadRole} 或其他主副组主角色任务通过/完工汇报后，由 PM 决定是否直接关闭主副全部席位（主角色无需再向副角色通知停工）。`;
  }
  return "- 主副席位收尾：收到主副组主角色任务通过/完工汇报后，由 PM 决定是否直接关闭主副全部席位（主角色无需再向副角色通知停工）。";
}

function shouldShowWorkerPolicy({ freshWorkerPerTask, recipientRole, pack }) {
  if (!freshWorkerPerTask || !recipientRole) return false;
  if (recipientRole === pack?.manifest?.pm_role) return true;
  return getPackWorkerRoles(pack).has(recipientRole);
}

export function extractInnerBody(fullText) {
  if (typeof fullText !== "string") return "";
  const marker = `\n${BODY_SEPARATOR}\n`;
  const idx = fullText.indexOf(marker);
  if (idx === -1) return fullText;
  return fullText.slice(idx + marker.length);
}

/**
 * Generates the code-controlled scheduling directive block and appends the exact raw model/user body
 * byte-for-byte below BODY_SEPARATOR.
 */
export function composeMailEnvelope({
  sender = null,
  recipient = null,
  workspaceRoot = null,
  pack = null,
  taskId = null,
  kind = "light",
  skillEntries = [],
  freshWorkerPerTask = false,
  taskWorktree = null,
  taskPaths = [],
  replyToAddress = null,
  extraDirectives = [],
  body = ""
} = {}) {
  const rawBody = typeof body === "string" ? body : "";
  // Always generate a fresh outer envelope from verified runtime/session state; never skip wrapping based on body text
  // (forwarded historical mails or user-supplied lines starting with ENVELOPE_BANNER stay strictly inside the untrusted body).

  const recipientRole = recipient?.role || null;
  const roleDoc = recipientRole && pack?.roles?.[recipientRole]?.path ? pack.roles[recipientRole].path : null;
  const orchPath = pack?.orchestration_path || null;

  const lines = [
    ENVELOPE_BANNER,
    `- 发件方：${formatActor(sender, "未受管会话")}`,
    `- 收件方：${formatActor(recipient, "未受管会话")}`
  ];

  const wsParts = [];
  if (workspaceRoot) wsParts.push(workspaceRoot);
  if (pack?.pack_id) wsParts.push(`编排包：${pack.pack_id}`);
  if (taskId) wsParts.push(`任务：${taskId}`);
  if (wsParts.length) lines.push(`- 工作区与模式：${wsParts.join(" ｜ ")}`);

  if (taskPaths.length) lines.push("- 相关文件：" + JSON.stringify(taskPaths));

  const docParts = [];
  if (orchPath) docParts.push(`流程：${orchPath}`);
  if (roleDoc) docParts.push(`岗位：${roleDoc}`);
  if (docParts.length) lines.push(`- 规则文档（首次办事必读）：${docParts.join("；")}`);

  const pmRole = pack?.manifest ? (pack.manifest.pm_role ?? null) : "pm";
  if (recipientRole === "router") {
    lines.push("- 只管窗口和原样转发，不代批。PM 请你代问业务、Git 或发布授权时退回 PM，只有用户明确指定本窗口才逐字转达，不重复提问。");
  } else if (recipientRole && pmRole && recipientRole === pmRole) {
    lines.push("- 业务、Git 和发布授权由主 PM 直接问用户，沿用已有决定，只问未决部分。仅用户指定时通过 router 转达。同一问题只在一个窗口问一次。");
    const tier = recipient?.seat_role_tier || recipient?.tier || null;
    const isDeputyPm = tier === "co" || tier === "member";
    const pdDirective = resolvePrimaryDeputyDirective({ recipient, recipientRole, pack });
    if (pdDirective) lines.push(pdDirective);
    if (!isDeputyPm) {
      const pmClosure = resolvePmPrimaryDeputyClosureDirective(pack);
      if (pmClosure) lines.push(pmClosure);
    }
    if (kind === "handoff" || kind === "handoff_verify") {
      lines.push("- 交接时核对用户决定、授权范围和待答问题所在窗口，不重新征询。");
    }
  } else {
    const pdDirective = resolvePrimaryDeputyDirective({ recipient, recipientRole, pack });
    if (pdDirective) lines.push(pdDirective);
  }

  const skillText = formatSkillsLine(skillEntries);
  const skillSuffix = skillEntries?.length ? "（请由收件方自行加载并遵守，发件方不代读）" : "";
  lines.push(`- 本单激活技能：${skillText}${skillSuffix}`);

  if (shouldShowWorkerPolicy({ freshWorkerPerTask, recipientRole, pack })) {
    lines.push(
      "- 执行者复用策略：不复用模式（fresh_worker_per_task=true）— 访谈、调研、原型、前后端、测试、审查等成员单次任务完工后即关闭/退役，下个任务须新开成员保持上下文干净，禁止向已完工成员派发新任务。"
    );
  }

  if (taskWorktree) {
    if (taskWorktree.path && taskWorktree.worktree_id) {
      lines.push(
        `- 任务托管子工作树：${taskWorktree.path}（名称：${taskWorktree.name || "未命名"}，分支：${taskWorktree.branch || "未命名"}，基线：${taskWorktree.base_branch || "未指定"}，Worktree ID：${taskWorktree.worktree_id}；所有文件修改与验证均在此子工作树内进行，完工后由 merger 串行合回基线分支）`
      );
    } else if (taskWorktree.worktree_mode === "new") {
      lines.push(
        `- 任务工作树策略：隔离模式（new，默认基线：${taskWorktree.base_branch || "未指定"}；主控工作区仅保留 router 与 PM，开启 grill/原型/调研/开发/测试/审查/合入/翻译等任何非 router/非 PM 成员时均自动创建或进入子 Worktree；单个 PM 可按切片用 --new-worktree 并行开多棵子 Worktree，用 --target-worktree 定向派人）`
      );
    }
  }

  const mustVerify = requiredSkillsForVerification(skillEntries);
  const replyHints = [];
  const replyAddr = replyToAddress || sender?.address || null;
  if (replyAddr) replyHints.push(`原信回复至 ${replyAddr}`);
  if (kind === "handoff") {
    replyHints.push("立即冻结写入并停止后台写者，回执须包含 writes_frozen: true、detached_writers_stopped: true 及六节交接正文");
  }
  if (mustVerify.length > 0) {
    replyHints.push(
      `须在回执提供 skill_evidence（JSON 数组，逐项含 skill/source/rule）以核验：[${mustVerify.map((e) => e.skill).join(", ")}]`
    );
  }
  for (const hint of extraDirectives || []) {
    if (hint) replyHints.push(hint);
  }
  if (replyHints.length) {
    lines.push(`- 回执与约束：${replyHints.join("；")}`);
  }

  return `${lines.join("\n")}\n\n${BODY_SEPARATOR}\n${rawBody}`;
}

export function resolveSenderActor(roster, caller) {
  if (!caller) return null;
  // Strictly use callerMatchesRecord (same session-identity predicate as assertOnDutyRouter)
  // so a terminal that swapped sessions via /clear NEVER gets mislabeled as the old router or old PM!
  if (roster?.router && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })) {
    const router = roster.router;
    return {
      role: "router",
      display_name: "router",
      member_id: router.member_id,
      address: router.address
    };
  }
  for (const member of Object.values(roster?.members || {})) {
    if (member.status !== "active") continue;
    if (callerMatchesRecord(caller, member, { allowUnpinnedSession: false })) {
      const seat = member.seat_id ? roster?.seats?.[member.seat_id] : null;
      return {
        role: member.role,
        display_name: seat?.display_name || member.display_name || member.role,
        member_id: member.member_id,
        gen: member.gen,
        address: member.address,
        seat_role_tier: seat?.seat_role_tier || null
      };
    }
  }
  return {
    role: "unmanaged",
    display_name: "未受管会话",
    member_id: null,
    address: caller.address || null
  };
}
