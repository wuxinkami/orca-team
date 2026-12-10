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

function shouldShowWorkerPolicy({ freshWorkerPerTask, recipientRole, pack }) {
  if (!freshWorkerPerTask || !recipientRole) return false;
  if (recipientRole === pack?.manifest?.claim_policy?.dev_phase_issuer_role) return true;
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
  writeClaimId = null,
  writeScope = [],
  freshWorkerPerTask = false,
  taskWorktree = null,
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

  const docParts = [];
  if (orchPath) docParts.push(`流程：${orchPath}`);
  if (roleDoc) docParts.push(`岗位：${roleDoc}`);
  if (docParts.length) lines.push(`- 规则文档（收件方按需自读）：${docParts.join("；")}`);

  const skillText = formatSkillsLine(skillEntries);
  const skillSuffix = skillEntries?.length ? "（请由收件方自行加载并遵守，发件方不代读）" : "";
  lines.push(`- 本单激活技能：${skillText}${skillSuffix}`);

  if (shouldShowWorkerPolicy({ freshWorkerPerTask, recipientRole, pack })) {
    lines.push(
      "- 执行者复用策略：不复用模式（fresh_worker_per_task=true）— 前后端等执行成员单次任务完工并释放写单后即关闭/退役，下个任务须新开成员保持上下文干净，禁止向已完工执行成员派发新任务。"
    );
  }

  if (taskWorktree) {
    if (taskWorktree.path && taskWorktree.worktree_id) {
      lines.push(
        `- 任务临时工作树：${taskWorktree.path}（分支：${taskWorktree.branch || "未命名"}，基线：${taskWorktree.base_branch || "未指定"}，Worktree ID：${taskWorktree.worktree_id}；代码修改与测试均在此临时工作树内进行，合入基线由 Git 执行）`
      );
    } else if (taskWorktree.worktree_mode === "new") {
      lines.push(
        `- 任务工作树策略：新开临时 Orca Worktree 模式（基线分支：${taskWorktree.base_branch || "未指定"}；当前处于领单/设计期尚未建树，首次为本任务开启代码实施/测试/审查成员时由秘书自动从基线分支懒创建并绑定本任务）`
      );
    }
  }

  if (writeClaimId && Array.isArray(writeScope) && writeScope.length > 0) {
    lines.push(`- 写权状态：已授权写单 ${writeClaimId}，可改路径：${JSON.stringify(writeScope)}（写前须先 claim check）`);
  } else {
    lines.push("- 写权状态：只读（本信未授权写单，禁止修改业务文件）");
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
  // Strictly use callerMatchesRecord (same session-identity predicate as assertOnDutySecretary / claim checks)
  // so a terminal that swapped sessions via /clear NEVER gets mislabeled as the old secretary or old PM!
  if (roster?.secretary && callerMatchesRecord(caller, roster.secretary, { allowUnpinnedSession: true })) {
    const sec = roster.secretary;
    return {
      role: "secretary",
      display_name: "当值秘书",
      member_id: sec.member_id,
      address: sec.address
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
        address: member.address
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
