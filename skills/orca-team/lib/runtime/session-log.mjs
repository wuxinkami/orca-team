import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteFile } from "../core/lock-store.mjs";
import { safeJoinUnder, safeRealpath } from "../core/paths.mjs";

export function getSessionLogDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".agents", "orca-team", "session");
}

function logDirectory(homeDir, sessionDir) {
  return sessionDir ? safeRealpath(sessionDir) : safeJoinUnder(homeDir || os.homedir(), ".agents", "orca-team", "session");
}

function slug(value) {
  const clean = String(value || "").normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  return [...clean].slice(0, 24).join("");
}

export function allocateSessionLogPath({ homeDir, sessionDir, workspaceRoot, workspaceKey, title = null, startedAt = new Date() }) {
  const dir = logDirectory(homeDir, sessionDir);
  fs.mkdirSync(dir, { recursive: true });
  const date = new Date(startedAt);
  const two = value => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
  const workspace = slug(path.basename(workspaceRoot || "")) || slug(workspaceKey) || "workspace";
  const base = [stamp, workspace, slug(title)].filter(Boolean).join("-");
  // Different workspaces share this directory but not the same workspace lock.
  for (let n = 1; ; n++) {
    const file = path.join(dir, base + (n === 1 ? "" : "-" + n) + ".md");
    try {
      fs.closeSync(fs.openSync(file, "wx", 0o600));
      return file;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
}

export function roundParticipants(roster, roundId) {
  const round = roster.rounds?.[roundId];
  if (!round) return [];
  const secretaries = new Set(round.secretary_member_ids || []);
  if (roster.active_round_id === roundId && roster.secretary) secretaries.add(roster.secretary.member_id);
  const members = Object.values(roster.members || {}).filter(member =>
    member.round_id === roundId || secretaries.has(member.member_id));
  if (secretaries.has(roster.secretary?.member_id) && !roster.members?.[roster.secretary.member_id]) {
    members.unshift({ ...roster.secretary, role: "secretary", status: "active" });
  }
  const labels = { ...round.unmanaged_labels };
  for (const label of Object.values(roster.unmanaged_labels || {})) {
    if (label.round_id === roundId) labels[label.address] = label;
  }
  const sessions = new Set(members.map(member => member.session_ref || member.address));
  return members.concat(Object.values(labels).filter(label => !sessions.has(label.session_ref || label.address)));
}

function cell(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n|[\r\n]/g, "<br>");
}

export function writeRoundSessionLog({ roster, roundId, sessionDir = null, homeDir = null }) {
  const round = roster.rounds?.[roundId];
  if (!round || (!homeDir && !sessionDir)) return null;
  const dir = logDirectory(homeDir, sessionDir);
  const file = round.session_log_path || allocateSessionLogPath({ homeDir, sessionDir, workspaceRoot: roster.workspace_root,
    workspaceKey: roster.workspace_key, title: round.title, startedAt: round.started_at });
  if (path.dirname(path.resolve(file)) !== dir || path.extname(file) !== ".md" || safeRealpath(file) !== path.resolve(file)) {
    throw new OrcaTeamError("ERR_PATH_ESCAPE", "The recorded session log is not a Markdown file inside the session directory.", { file, dir });
  }
  const lines = ["# 轮次会话台账", "", "- 轮次 ID: " + cell(roundId)];
  if (round.title) lines.push("- 标题: " + cell(round.title));
  lines.push("- 工作区: " + cell(roster.workspace_root), "- workspace_key: " + cell(roster.workspace_key),
    "- 激活模式: " + cell(round.pack_id), "- 开始时间: " + cell(round.started_at), "- 更新时间: " + cell(round.updated_at));
  if (round.ended_at) lines.push("- 结束时间: " + cell(round.ended_at));

  const conf = round.kickoff_confirmation || (roster.active_round_id === roundId ? roster.kickoff_confirmation : null);
  if (conf?.approved_schedule?.roles) {
    const reuseLabel = conf.fresh_worker_per_task
      ? "不复用（fresh_worker_per_task=true，执行成员完工后关闭/退役，下个任务新开）"
      : "默认复用（fresh_worker_per_task=false，如后端-01持续复用）";
    const recordedLabel = conf.recorded_by === "secretary_record"
      ? "秘书记录的确认"
      : (conf.recorded_by === "workspace_session" ? "工作区会话记录的确认（无秘书冷启动）" : (conf.recorded_by || "已记录的确认"));
    lines.push(
      "",
      "## 本轮已确认会话分工表（Session Schedule）",
      "",
      "- 确认编号: " + cell(conf.confirmation_id),
      "- 确认来源: " + cell(recordedLabel),
      "- 确认时间: " + cell(conf.confirmed_at),
      "- 已确认阶段: " + cell((conf.confirmed_phases || []).join(", ") || "default"),
      "- 执行者复用策略: " + cell(reuseLabel),
      "- 配置摘要: " + cell(conf.plan_hash)
    );
    if (conf.note) lines.push("- 确认说明: " + cell(conf.note));
    lines.push(
      "",
      "| 身份 | 候选 | Agent | 模型 | 思考等级 | 载体（来源） | 默认技能 |",
      "| --- | --- | --- | --- | --- | --- | --- |"
    );
    for (const [roleName, roleSpec] of Object.entries(conf.approved_schedule.roles)) {
      if (roleName === "secretary" || !roleSpec?.enabled) continue;
      const cands = Object.values(roleSpec.candidates || {}).filter((c) => c.enabled);
      if (cands.length === 0) continue;
      const skillsText = roleSpec.default_skills?.length ? roleSpec.default_skills.join(", ") : "无";
      for (const c of cands) {
        const surfText = c.surface ? `${c.surface}（${c.surface_source || "配置"}）` : "跟随 Orca";
        const candLabel = roleSpec.default_candidate === c.candidate_id ? `${c.candidate_id} (默认)` : c.candidate_id;
        lines.push("| " + [
          roleName,
          candLabel,
          c.agent || "未配置",
          c.model || "CLI 默认",
          c.effort || "默认",
          surfText,
          skillsText
        ].map(cell).join(" | ") + " |");
      }
    }
  }

  lines.push("", "## 轮次成员记录", "", "| 身份 | 模式 | 显示名 | Agent | 模型 | 思考等级 | 载体 | 会话 ID | 地址 | 状态 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const member of roundParticipants(roster, roundId)) {
    const seat = roster.seats?.[member.seat_id];
    let role = member.role || "手开成员";
    if (member.gen > 1) role += ` (g${member.gen})`;
    const roleTags = [];
    if (seat?.seat_role_tier) roleTags.push(seat.seat_role_tier);
    if (member.origin === "joined") roleTags.push("手开加入");
    if (roleTags.length) role += " (" + roleTags.join(", ") + ")";
    const surface = member.surface || (member.address?.startsWith("orca_session_id:") ? "chat" : "terminal");
    const session = member.orca_session_id || (surface === "chat" ? member.address?.replace(/^orca_session_id:/, "") : null);
    const mode = member.role === "secretary" ? round.pack_id : member.pack_id || seat?.pack_id || round.pack_id;
    const values = [role, mode, member.display_name || seat?.display_name || member.role || "手开成员",
      member.agent || "未核实", member.model || "CLI 默认", member.effort || "默认", surface,
      session || "未核实", member.address, member.status || "手开"];
    lines.push("| " + values.map(cell).join(" | ") + " |");
  }
  atomicWriteFile(file, lines.join("\n") + "\n");
  round.session_log_path = file;
  return file;
}
