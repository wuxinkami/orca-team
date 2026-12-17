import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canonicalRoutingRoles,
  getGlobalConfigDir,
  getPackRoutingPath,
  getProjectConfigDir,
  getRuntimeRoutingPath,
  inspectAllPacks,
  loadEffectiveConfig,
  normalizeRoleKey,
  resolveConfiguredActivePack
} from "../config/routing.mjs";
import { resolveActiveOrchestration } from "../config/documents.mjs";
import { buildCanonicalSchedule, getPackKickoffConfirmation } from "../domain/kickoff.mjs";
import { AGENT_CAPABILITIES, normalizeSurface } from "../orca/capabilities.mjs";
import { listOtherPackExclusiveRoles, listPresetPacks } from "../packs/registry.mjs";

function surfaceLabel(surface, source = null) {
  const srcMap = { runtime: "本团队临时路由", workspace: "项目覆盖", global: "全局", orca_default: "跟随 Orca", confirmed_schedule: "本次确认" };
  if (!surface) return source === "workspace" ? "跟随 Orca（项目清除）" : "跟随 Orca";
  const srcText = srcMap[source] || null;
  return srcText ? `\`${surface}\`（${srcText}）` : `\`${surface}\``;
}

function configSourceLabel(source) {
  const map = {
    runtime: "本团队临时路由",
    workspace: "项目覆盖",
    global: "全局配置",
    default: "内置默认",
    override: "命令指定",
    template_default: "默认模板"
  };
  return map[source] || source || "默认";
}

const PRIMARY_DEPUTY_RULE = "最少1主0副，可以多副，主角色接管副角色统一汇总报告";

function orderCandidatesPrimaryFirst(roleRow, cands) {
  if (!roleRow.primary_deputy_mode || cands.length <= 1) return cands;
  const dr = roleRow.default_review || roleRow.default_dual_review;
  const primaryId =
    (dr?.lead && cands.some((c) => c.candidate_id === dr.lead) ? dr.lead : null) ||
    (roleRow.default_candidate && cands.some((c) => c.candidate_id === roleRow.default_candidate) ? roleRow.default_candidate : null) ||
    cands[0]?.candidate_id;
  return [
    ...cands.filter((c) => c.candidate_id === primaryId),
    ...cands.filter((c) => c.candidate_id !== primaryId)
  ];
}

function expandRoleDisplayRows(roleRow) {
  const baseCands = roleRow.candidates && roleRow.candidates.length > 0
    ? roleRow.candidates
    : [{ candidate_id: null, agent: "未配置", model: null, effort: null, surface: null, surface_source: null }];
  const primaryDeputy = roleRow.primary_deputy_mode;
  const ordered = orderCandidatesPrimaryFirst(roleRow, baseCands);
  const purpose = roleRow.summary || roleRow.title || roleRow.role;
  return ordered.map((c, idx) => {
    if (primaryDeputy) {
      const isPrimary = idx === 0;
      const displayRole = isPrimary ? `${roleRow.role}(主)` : `${roleRow.role}(副)`;
      const description = isPrimary
        ? `${purpose}；${PRIMARY_DEPUTY_RULE}`
        : `${roleRow.title || roleRow.role}（副角色）：独立协作与提交意见，由主角色接管并统一汇总报告`;
      return {
        candidate: c,
        tier: isPrimary ? "primary" : "deputy",
        displayRole,
        description
      };
    }
    return {
      candidate: c,
      tier: null,
      displayRole: roleRow.role,
      description: purpose
    };
  });
}

function formatActivationTag(roleRow) {
  if (roleRow.role === "router") return "当前会话";
  if (roleRow.enabled === false) return "已禁用";
  return roleRow.default_active ? "默认激活" : "按需动态启用";
}

function renderSetupMarkdownForm({
  installedAgents,
  roles,
  workspaceRoot,
  workspaceIsHome = false,
  sources = {},
  activePack = "default",
  activePackSource = "default",
  configuredDefaultPack = "default",
  configuredDefaultPackSource = "default",
  packConfigured = false,
  availablePacks = [],
  freshWorkerPerTask = false,
  freshWorkerPerTaskSource = "default",
  allowMultiPm = false,
  taskWorktree = { mode: "ask", base_branch: null },
  taskWorktreeSource = "default",
  exampleRole
}) {
  const showWorkspaceScope = Boolean(workspaceRoot && !workspaceIsHome);
  const scopeLabel = showWorkspaceScope ? `项目：\`${workspaceRoot}\`` : "全局配置（`~/.agents/orca-team/`）";
  const lines = [`### 可填写身份配置表（策略：\`${activePack}\`｜${scopeLabel}）`, ""];

  const packRelPath = `orchestrations/${activePack}/`;
  const packStatusLines = Array.isArray(availablePacks) && availablePacks.length > 0
    ? availablePacks.map((p) => {
        const scopes = p.configured_scopes?.length ? p.configured_scopes.map((s) => (s === "global" ? "全局" : "项目")).join("+") : "";
        const stateTag = p.configured ? `已配置（${scopes}）` : (p.is_preset_template ? "出厂模板（未配置，不可直接运行）" : "未配置（不可被 orca-team 使用）");
        const defaultTag = p.pack_id === configuredDefaultPack ? " [当前默认激活]" : "";
        return `  - \`${p.pack_id}\`${p.title ? `（${p.title}）` : ""}：${stateTag}${defaultTag}`;
      })
    : [`  - \`${activePack}\`：${packConfigured ? "已配置" : "未配置"}`];

  const reuseText = freshWorkerPerTask
    ? `\`true\`（不复用，来源：${configSourceLabel(freshWorkerPerTaskSource)}；执行成员单次任务完工后关闭/退役，下个任务新开窗口）`
    : `\`false\`（默认复用，来源：${configSourceLabel(freshWorkerPerTaskSource)}；如创建 \`后端-01\` 后持续复用）`;
  const reviewSummaries = roles
    .filter((r) => r.primary_deputy_mode && Array.isArray(r.default_review?.participants) && r.default_review.participants.length > 0)
    .map((r) => {
      const candById = new Map((r.candidates || []).map((c) => [c.candidate_id, c]));
      const leadId = r.default_review.lead || r.default_review.participants[0];
      const leadAgent = candById.get(leadId)?.agent || leadId;
      const deputyAgents = r.default_review.participants
        .filter((pid) => pid !== leadId)
        .map((pid) => candById.get(pid)?.agent || pid);
      const deputyText = deputyAgents.length > 0
        ? `，副角色 ${deputyAgents.map((a) => `\`${a}\``).join(" + ")}`
        : "，0 名副角色";
      return `\`${r.role}(主)\` \`${leadAgent}\`${deputyText}（共 ${r.default_review.participants.length} 人）`;
    });

  lines.push("**全部可配置项总览（最终写入前须由用户确认）：**");
  lines.push(
    `- **保存范围（默认全局）**：全局 \`~/.agents/orca-team/${packRelPath}\`（${sources.global ? "已存在" : "尚未初始化"}）` +
    (showWorkspaceScope ? `；或当前项目 \`${workspaceRoot}/.agents/orca-team/${packRelPath}\`（${sources.workspace ? "已存在项目覆盖" : "无项目覆盖"}）` : "")
  );
  lines.push(`- **存储目录约定**：所有配置（\`config.json\`、\`orchestrations/<策略>/\` 完整文件夹含 \`manifest.json\`/\`orchestration.md\`/\`roles/*.md\`/\`routing.json\`）、运行态（\`runtime/\`）、会话台账（\`session/\`）与本机 \`host.json\` 仅存放在 \`.agents/orca-team/\` 内，不写入其他位置；同名策略优先采用项目目录，手动删除该目录即可彻底清理并重新初始化。`);
  lines.push(`- **各编排策略配置状态**（技能内置的仅为不可直接运行的出厂预装模板；**只有落盘到 \`.agents/orca-team/orchestrations/<策略>/\` 的完整策略才能被 \`orca-team\` 运行**）：`);
  lines.push(...packStatusLines);
  lines.push(`- **默认激活的蜂群策略（\`config.json\` 中的 \`active_pack\`）**：\`${configuredDefaultPack}\`（来源：${configSourceLabel(configuredDefaultPackSource)}；当前预览策略：\`${activePack}\`，来源：${configSourceLabel(activePackSource)}）`);
  lines.push(`- **本策略执行 Agent 复用策略（\`fresh_worker_per_task\`）**：${reuseText}`);
  lines.push(`- **本策略多任务并行 PM（\`allow_multi_pm\`）**：${allowMultiPm ? "`true`（允许 1 位 router 下同时开启多个不同任务的独立 PM；同任务主/副 PM 始终视为 1 个 PM 组）" : "`false`（默认单任务 PM 组；仍允许同一任务开主/副 PM）"}`);
  lines.push(`- **本策略任务临时 Worktree（\`task_worktree\`）**：\`mode=${taskWorktree?.mode || "ask"}\`${taskWorktree?.base_branch ? `，默认基线分支 \`${taskWorktree.base_branch}\`` : "，默认基线分支未指定"}（来源：${configSourceLabel(taskWorktreeSource)}）`);
  lines.push(`- **本策略默认审查组合（\`default_review\`）**：${reviewSummaries.length ? reviewSummaries.join("；") : "未设置（可用 `--review-lead` / `--review-participant` 配置）"}`);
  lines.push("");

  if (Array.isArray(installedAgents) && installedAgents.length > 0) {
    lines.push("**本机已装 Agent 与思考等级（`effort`）范围：**");
    for (const a of installedAgents) {
      const modelHint = a.launch_model === "none"
        ? "不支持启动指定模型"
        : (a.requires_provider_slash_id ? "模型格式须为 `provider/id`" : "支持指定模型");
      const effortHint = a.effort_in_model_suffix
        ? `思考等级拼在模型后缀（如 \`gemini-4-neon-xhigh\`，可用后缀：\`${(a.effort_levels || []).join(" / ")}\`，\`effort\` 留空；填 model+effort 时自动合并）`
        : Array.isArray(a.effort_levels)
          ? (a.effort_levels.length > 0 ? `effort: \`${a.effort_levels.join(" / ")}\`` : "不支持 `--effort`")
          : "按模型支持";
      lines.push(`- \`${a.id}\`${a.default ? "（Orca 默认）" : ""}：${modelHint}；${effortHint}`);
    }
    lines.push("");
  }

  lines.push("只填写要改的项。模型留空或填 `default` 表示沿用本机模型；指定思考等级时也要指定模型。载体可填 `chat`、`terminal`（或 `cli`），填 `auto` 则跟随 Orca。", "");
  lines.push("| 身份 | 默认状态 | Agent | 模型 | 思考等级 | 载体（来源） | 默认启用 Skill | 说明 |");
  lines.push("|---|---|---|---|---|---|---|---|");

  for (const r of roles) {
    const actTag = formatActivationTag(r);
    const skillsText = r.default_skills?.length ? r.default_skills.join(", ") : "无";
    for (const row of expandRoleDisplayRows(r)) {
      const c = row.candidate;
      lines.push(
        `| \`${row.displayRole}\` | ${actTag} | \`${c.agent}\` | ${c.model ? `\`${c.model}\`` : "CLI 默认"} | ${c.effort ? `\`${c.effort}\`` : "默认"} | ${surfaceLabel(c.surface, c.surface_source)} | ${skillsText} | ${row.description} |`
      );
    }
  }

  lines.push(
    "",
    "**最终确认项（请确认后再落盘）：**",
    `1. 保存位置：**全局 \`~/.agents/orca-team/${packRelPath}\`（默认）**${showWorkspaceScope ? ` 还是 **当前项目 \`${workspaceRoot}/.agents/orca-team/${packRelPath}\`**` : ""}`,
    "2. 本次要独立配置哪些蜂群策略（如 `default`、`mattpocock`，未配置的策略不能被 `orca-team` 使用）以及默认激活哪套策略（`active_pack`）",
    "3. 本策略是否复用执行 Agent（`fresh_worker_per_task`：`false` 默认复用 / `true` 单任务新开）、是否允许多任务并行 PM（`allow_multi_pm`）及临时 Worktree 默认模式（`task_worktree`：`ask` / `off` / `auto` + 默认基线分支）",
    "4. 上表各岗位的 Agent 工具、模型、思考等级、载体、默认启用 Skill 与默认审查组合",
    "",
    "**快捷填写示例**（岗位：Agent / 模型 / 思考等级 / 可选载体）：",
    "```text",
    `${exampleRole}: codex / default / default / chat`,
    "```"
  );
  return lines.join("\n");
}

export async function setupForm({
  skillRoot = null,
  homeDir = os.homedir(),
  workspaceRoot = null,
  orcaClient = null,
  packId = null,
  roles = [],
  runtimeDir = null
} = {}) {
  let installedAgents = null;
  let installedAgentsError = null;
  if (orcaClient) {
    try {
      const inst = await orcaClient.agentInstalled({ allowErrorEnvelope: true });
      if (inst?.ok === true) {
        installedAgents = (inst.result?.agents || []).map((item) => {
          const id = typeof item === "string" ? item : item.id;
          const cap = AGENT_CAPABILITIES[id] || null;
          return {
            id,
            name: typeof item === "string" ? id : (item.name || id),
            default: Boolean(typeof item === "object" && item.default),
            known_official_id: Boolean(cap),
            launch_model: cap?.launchModel || "unknown",
            effort_levels: cap ? cap.effortLevels : null,
            effort_in_model_suffix: Boolean(cap?.effortInModelSuffix),
            requires_provider_slash_id: Boolean(cap?.requiresProviderSlashId),
            native_chat: cap?.nativeChat ?? null
          };
        });
      } else {
        installedAgentsError = inst?.error || { code: "ERR_AGENT_INSTALLED_FAILED", message: "agent installed returned ok:false" };
      }
    } catch (err) {
      installedAgentsError = { code: err.code || "ERR_AGENT_INSTALLED_FAILED", message: err.message };
    }
  }

  const effective = loadEffectiveConfig({ homeDir, workspaceRoot, skillRoot, packId, allowUninitialized: true, runtimeDir });
  let sourceRoles = effective.roles || {};
  let usedTemplateFallback = false;
  if (Object.keys(sourceRoles).length === 0 && skillRoot) {
    const tplPath = path.join(skillRoot, "templates", "routing.example.json");
    if (fs.existsSync(tplPath)) {
      const tpl = JSON.parse(fs.readFileSync(tplPath, "utf8"));
      sourceRoles = Object.fromEntries(
        Object.entries(tpl.roles || {}).map(([rk, rv]) => [rk, { ...rv, source: "template_default" }])
      );
      usedTemplateFallback = true;
    }
  }

  const pack = effective.pack;
  const filterSet = new Set(
    (Array.isArray(roles) ? roles : [])
      .flatMap((r) => String(r).split(","))
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => normalizeRoleKey(r, pack))
  );

  const roleRows = [];
  const excluded = listOtherPackExclusiveRoles(pack, { skillRoot });
  const roleChoices = {
    ...Object.fromEntries(Object.keys(pack.roles).map(name => [name, { source: "unconfigured" }])),
    ...canonicalRoutingRoles(sourceRoles, pack)
  };
  for (const [roleName, roleCfg] of Object.entries(roleChoices)) {
    if (excluded.has(roleName)) continue;
    if (filterSet.size > 0 && !filterSet.has(roleName)) continue;
    const candidates = Object.entries(roleCfg.candidates || {}).map(([cid, c]) => ({
      candidate_id: cid,
      enabled: c.enabled !== false,
      agent: c.agent,
      model: c.model || null,
      effort: c.effort || null,
      surface: normalizeSurface(c.surface),
      surface_source: c.provenance?.surface || (c.surface ? (roleCfg.source || "config") : "orca_default")
    }));
    const defaultReview = roleCfg.default_review || roleCfg.default_dual_review || null;
    const defaultActive =
      roleCfg.default_active !== undefined ? Boolean(roleCfg.default_active) : pack.manifest.default_active_roles.includes(roleName);
    const manifestRole = pack.roles[roleName] || {};
    const primaryDeputyMode = manifestRole.primary_deputy_mode === true;
    const rowObj = {
      role: roleName,
      title: manifestRole.title || roleName,
      summary: manifestRole.summary || manifestRole.title || roleName,
      primary_deputy_mode: primaryDeputyMode,
      enabled: roleCfg.enabled !== false,
      default_active: defaultActive,
      source: roleCfg.source || (usedTemplateFallback ? "template_default" : "unknown"),
      default_candidate: roleCfg.default_candidate || null,
      default_review: defaultReview,
      default_dual_review: defaultReview,
      default_skills: roleCfg.default_skills || [],
      candidates
    };
    const orderedCands = orderCandidatesPrimaryFirst(rowObj, candidates).map((c, idx) => ({
      ...c,
      ...(primaryDeputyMode ? { tier: idx === 0 ? "primary" : "deputy", display_role: idx === 0 ? `${roleName}(主)` : `${roleName}(副)` } : { display_role: roleName })
    }));
    roleRows.push({
      ...rowObj,
      candidates: orderedCands
    });
  }

  const configIndex = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const inspectedList = inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: configIndex });
  const presetIds = new Set(listPresetPacks({ skillRoot }).map((p) => p.pack_id));
  const availablePacks = inspectedList.map((info) => {
    const manifest = info.pack?.manifest;
    return {
      pack_id: info.pack_id,
      title: manifest?.title || info.pack_id,
      description: manifest?.description || "",
      user_entry_roles: manifest?.user_entry_roles || [],
      default_active_roles: manifest?.default_active_roles || [],
      configured: Boolean(info.configured),
      is_preset_template: !info.configured && presetIds.has(info.pack_id),
      active_scope: info.active_scope || null,
      configured_scopes: info.configured_scopes || [],
      global_pack_dir: info.global_pack_dir || null,
      workspace_pack_dir: info.workspace_pack_dir || null,
      global_routing_file: info.global_routing_file || null,
      workspace_routing_file: info.workspace_routing_file || null,
      fresh_worker_per_task: info.fresh_worker_per_task ?? null
    };
  });
  const globalDir = getGlobalConfigDir(homeDir);
  const workspaceDir = workspaceRoot && !effective.workspace_is_home ? getProjectConfigDir(workspaceRoot) : null;
  const storageDirs = {
    global: globalDir,
    workspace: workspaceDir,
    global_pack_routing: getPackRoutingPath(globalDir, pack.pack_id),
    workspace_pack_routing: workspaceDir ? getPackRoutingPath(workspaceDir, pack.pack_id) : null,
    ...(runtimeDir ? {
      runtime: runtimeDir,
      runtime_pack_routing: getRuntimeRoutingPath(runtimeDir, pack.pack_id)
    } : {})
  };
  const markdownForm = renderSetupMarkdownForm({
    installedAgents,
    roles: roleRows,
    workspaceRoot,
    workspaceIsHome: Boolean(effective.workspace_is_home),
    sources: effective.sources || { global: null, workspace: null },
    activePack: pack.pack_id,
    activePackSource: effective.active_pack_source || "default",
    configuredDefaultPack: configIndex.active_pack || "default",
    configuredDefaultPackSource: configIndex.source || "default",
    packConfigured: Boolean(effective.pack_configured ?? effective.initialized),
    availablePacks,
    freshWorkerPerTask: Boolean(effective.fresh_worker_per_task),
    freshWorkerPerTaskSource: effective.fresh_worker_per_task_source || "default",
    allowMultiPm: Boolean(pack.manifest.allow_multi_pm),
    taskWorktree: effective.task_worktree || { mode: "ask", base_branch: null },
    taskWorktreeSource: effective.task_worktree_source || "default",
    exampleRole: pack.manifest.user_entry_roles[0]
  });

  return {
    scope: workspaceRoot ? "global+workspace" : "global_only",
    default_write_scope: "global",
    workspace_root: workspaceRoot,
    storage_dirs: storageDirs,
    active_pack: pack.pack_id,
    active_pack_source: effective.active_pack_source || "default",
    configured_default_pack: configIndex.active_pack || "default",
    configured_default_pack_source: configIndex.source || "default",
    pack_configured: Boolean(effective.pack_configured ?? effective.initialized),
    configured_packs: effective.configured_packs || [],
    available_packs: availablePacks,
    fresh_worker_per_task: Boolean(effective.fresh_worker_per_task),
    fresh_worker_per_task_source: effective.fresh_worker_per_task_source || "default",
    allow_multi_pm: Boolean(pack.manifest.allow_multi_pm),
    task_worktree: effective.task_worktree || { mode: "ask", base_branch: null },
    task_worktree_source: effective.task_worktree_source || "default",
    initialized: Boolean(effective.initialized),
    used_template_fallback: usedTemplateFallback,
    sources: effective.sources || { global: null, workspace: null },
    installed_agents: installedAgents,
    installed_agents_error: installedAgentsError,
    roles: roleRows,
    markdown_form: markdownForm,
    note: `每套编排策略以完整文件夹保存至 .agents/orca-team/orchestrations/<pack>/（含 manifest.json、orchestration.md、roles/*.md、routing.json），同名优先项目、无项目用全局；技能自带模板不可直接运行。默认写入全局 ~/.agents/orca-team/orchestrations/${pack.pack_id}/，落盘前须由用户最终确认保存范围与全部配置项。model 为 null 表示沿用该 CLI 本机默认模型；指定 effort 必须同时指定 model。`
  };
}

export async function buildKickoffPlan({
  skillRoot = null,
  homeDir = os.homedir(),
  workspaceRoot = null,
  workspaceType = null,
  workspaceBranch = null,
  orcaClient = null,
  liveRoster = null,
  storedRoster = null,
  packId = null,
  packSource = null,
  round = null,
  runtimeDir = null
} = {}) {
  const effective = loadEffectiveConfig({ homeDir, workspaceRoot, skillRoot, packId, allowUninitialized: false, runtimeDir });
  const form = await setupForm({ skillRoot, homeDir, workspaceRoot, orcaClient, packId: effective.active_pack, runtimeDir });

  const source = packSource || effective.active_pack_source;
  let orchestration = { id: effective.active_pack, source: "builtin", summary: "" };
  try {
    const resolvedOrch = resolveActiveOrchestration({
      homeDir,
      workspaceRoot,
      skillRoot,
      id: effective.active_pack,
      disabledOrchestrations: effective.disabled_orchestrations || []
    });
    const firstNonHeading = String(resolvedOrch.content || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#")) || "";
    orchestration = {
      id: resolvedOrch.id,
      source: resolvedOrch.source,
      sha256: resolvedOrch.sha256,
      summary: firstNonHeading
    };
  } catch {
    // Allow kickoff plan preview even before orchestration file is initialized
  }

  const activeByRole = new Map();
  for (const s of liveRoster?.seats || []) {
    if (s.current_member?.status === "active" && s.current_member.live_on_host !== false) {
      const agentPart = s.current_member.agent || "手开面板";
      const suffix = s.current_member.origin === "joined" ? `${agentPart}·已加入` : agentPart;
      activeByRole.set(s.role, [...(activeByRole.get(s.role) || []), `${s.display_name || s.seat_id} (${suffix})`]);
    }
  }

  // Merge any active same-round confirmed overrides so the displayed table and plan_hash match confirmKickoffSchedule 100%!
  const prevConf = getPackKickoffConfirmation(storedRoster, effective.pack.pack_id);
  const priorConfirmation = prevConf && prevConf.pack_id === effective.pack.pack_id ? prevConf : null;
  const canonical = buildCanonicalSchedule({ effective, pack: effective.pack, priorConfirmation });

  const formByRole = new Map(form.roles.map((r) => [r.role, r]));
  const activeRoles = [];
  const onDemandRoles = [];
  const disabledRoles = [];
  for (const [roleName, schedRole] of Object.entries(canonical.schedule.roles || {})) {
    if (roleName === "router") continue;
    const formMeta = formByRole.get(roleName) || {};
    const cands = Object.values(schedRole.candidates || {})
      .filter((c) => c.enabled !== false)
      .map((c) => ({
        candidate_id: c.candidate_id,
        agent: c.agent,
        model: c.model || null,
        effort: c.effort || null,
        surface: c.surface || null,
        surface_source: c.surface_source || (c.surface ? "config" : "orca_default"),
        is_default: schedRole.default_candidate === c.candidate_id
      }));
    const entry = {
      ...formMeta,
      role: roleName,
      enabled: schedRole.enabled !== false,
      default_active: Boolean(schedRole.default_active),
      default_candidate: schedRole.default_candidate || null,
      default_skills: schedRole.default_skills || [],
      candidates: cands,
      live_seats: activeByRole.get(roleName) || []
    };
    if (!entry.enabled) disabledRoles.push(entry);
    else if (entry.default_active) activeRoles.push(entry);
    else onDemandRoles.push(entry);
  }

  const effectiveFresh = canonical.fresh_worker_per_task;
  const freshSource =
    !effective.sources?.runtime &&
    priorConfirmation &&
    priorConfirmation.source_disk_fresh_worker_per_task !== undefined &&
    Boolean(priorConfirmation.source_disk_fresh_worker_per_task) === Boolean(effective.fresh_worker_per_task) &&
    Boolean(priorConfirmation.fresh_worker_per_task) !== Boolean(effective.fresh_worker_per_task)
      ? "confirmed_schedule"
      : effective.fresh_worker_per_task_source;
  const reuseText = effectiveFresh
    ? `开启不复用（\`fresh_worker_per_task=true\`，来源：${freshSource}；执行成员单次任务完工后即关闭/退役，下个任务新开）`
    : `默认复用（\`fresh_worker_per_task=false\`，来源：${freshSource}；如后端-01创建后持续复用）`;

  const twPolicy = effective.task_worktree || { mode: "ask", base_branch: null };
  const isFolderWs = workspaceType === "folder";
  const confirmedWtChoice = priorConfirmation?.worktree_choice || null;
  const defaultBaseBranch = priorConfirmation?.base_branch || twPolicy.base_branch || workspaceBranch || null;
  const confirmedBaseBranch = defaultBaseBranch;
  const worktreeChoiceRequired = !isFolderWs && twPolicy.mode === "ask" && !confirmedWtChoice;
  const twSummaryText = isFolderWs
    ? "普通文件夹工作区（不涉及 Git Worktree，自动留在当前工作区）"
    : `\`mode=${twPolicy.mode}\`${defaultBaseBranch ? `，默认基线 \`${defaultBaseBranch}\`` : ""}${confirmedWtChoice ? `（本轮已选：\`${confirmedWtChoice}\`${confirmedBaseBranch ? ` / 基线 \`${confirmedBaseBranch}\`` : ""}）` : "（本轮尚未确认，必答）"}`;

  const routerStatus = liveRoster?.router_status ?? (storedRoster?.router ? "unverifiable" : "unbound");
  const routerAddress = liveRoster?.router_address ?? storedRoster?.router?.address ?? null;
  const routerLabel = { active: "已绑定", offline: "已离线", unverifiable: "暂时无法核实" };
  const routerLine = routerStatus === "unbound"
    ? "- **router**：未绑定（支持无 router 直接冷启动，后续可随时补绑）"
    : `- **router**：${routerLabel[routerStatus]}（\`${routerAddress}\`）`;
  const runtimeRoutingFile = runtimeDir ? getRuntimeRoutingPath(runtimeDir, effective.pack.pack_id) : null;
  const lines = [
    `### 开工前团队模式与 Agent 工具确认表`,
    "",
    `- **工作区**：\`${workspaceRoot || "全局默认"}\``,
    `- **轮次**：${round ? [round.round_id, round.title].filter(Boolean).join(" / ") : "尚未开始"}`,
    `- **当前编排模式**：\`${orchestration.id}\`（来源：${source}）${orchestration.summary ? `。${orchestration.summary}` : ""}`,
    ...(runtimeRoutingFile ? [`- **本团队临时路由**：\`${runtimeRoutingFile}\`（首次启动从全局/项目默认复制；本团队始终以此为准）`] : []),
    `- **多任务并行 PM（\`allow_multi_pm\`）**：${effective.pack.manifest.allow_multi_pm ? "`true`（支持 1 位 router 下并行开启多个独立任务 PM）" : "`false`（单任务 PM 组）"}`,
    `- **执行者复用策略**：${reuseText}`,
    `- **任务临时 Worktree 策略**：${twSummaryText}`,
    routerLine,
    `- **配置摘要（\`plan_hash\`）**：\`${canonical.plan_hash}\``
  ];

  const pushRoleRows = (list) => {
    for (const r of list) {
      const skillsText = r.default_skills?.length ? r.default_skills.join(", ") : "无";
      const liveText = r.live_seats?.length ? r.live_seats.join("; ") : "未启动";
      for (const row of expandRoleDisplayRows(r)) {
        const c = row.candidate;
        lines.push(
          `| \`${row.displayRole}\` | \`${c.agent}\` | ${c.model ? `\`${c.model}\`` : "CLI 默认"} | ${c.effort ? `\`${c.effort}\`` : "默认"} | ${surfaceLabel(c.surface, c.surface_source)} | ${skillsText} | ${liveText} | ${row.description} |`
        );
      }
    }
  };

  if (activeRoles.length > 0) {
    lines.push(
      "",
      "**本次默认激活的岗位**",
      "",
      "| 身份 | Agent | 模型 | 思考等级 | 载体（来源） | 默认启用 Skill | 当前在线 | 说明 |",
      "|---|---|---|---|---|---|---|---|"
    );
    pushRoleRows(activeRoles);
  } else {
    lines.push(
      "",
      "**本次默认激活的岗位**：无（所有岗位均按需开启，由你按本次任务指定开窗）"
    );
  }

  lines.push(
    "",
    "**按需开启的岗位**",
    "",
    "| 身份 | Agent | 模型 | 思考等级 | 载体（来源） | 默认启用 Skill | 当前在线 | 说明 |",
    "|---|---|---|---|---|---|---|---|"
  );
  pushRoleRows(onDemandRoles);

  if (disabledRoles.length > 0) {
    lines.push(
      "",
      "**已禁用的岗位**",
      "",
      "| 身份 | Agent | 模型 | 思考等级 | 载体（来源） | 默认启用 Skill | 当前在线 | 说明 |",
      "|---|---|---|---|---|---|---|---|"
    );
    pushRoleRows(disabledRoles);
  }

  if (!isFolderWs) {
    lines.push(
      "",
      "**必答确认项：任务代码隔离与临时 Orca Worktree 选择（回答结果必须传给 `orca-team.mjs`）**",
      "- `local`：本轮默认留在当前工作区协作（单任务可随时显式覆盖为新开）",
      `- \`new\`（默认基线分支 \`${defaultBaseBranch || "dev"}\`，可传 \`--base-branch\` 覆盖）：**启用主控区纯净化硬约束**——主控工作区仅保留 1 位 router 与 1~N 位 PM（允许手开面板 \`member join --role pm\`），其余所有岗位（含 \`grill\`、调研、原型、翻译、开发、测试、审查与合入）一律落入子 Orca Worktree；单个 PM 可按切片并行开出 1~N 棵子 Worktree，完工后串行合回基线分支`,
      "- `per_task`：每个新任务开窗前都单独确认一次 `local` 或 `new` 并把选择传给 `orca-team.mjs`"
    );
  }

  const wtCmdHint = !isFolderWs
    ? ` --worktree-choice <local|new|per_task>${confirmedBaseBranch ? ` [--base-branch ${confirmedBaseBranch}]` : " [--base-branch <基线分支>]"}`
    : "";
  lines.push(
    "",
    "请先将上表完整展示给用户确认。拿到用户明确答复后，运行 `roster kickoff-confirm --workspace \"$workspace\" --plan-hash \"" + canonical.plan_hash + "\"" + wtCmdHint + "`（如有按本次调整，传入 `--schedule-json` 或 `--from-json`）登记本次实际调度模型与 Worktree 选择，再开窗。严禁将其他成员（如 grill / pm）邮件中的模型建议当作用户确认。"
  );

  return {
    workspace_root: workspaceRoot,
    workspace_type: workspaceType || null,
    orchestration,
    round_id: round?.round_id ?? null,
    router_status: routerStatus,
    router_address: routerAddress,
    active_pack: form.active_pack,
    active_pack_source: source,
    allow_multi_pm: Boolean(effective.pack.manifest.allow_multi_pm),
    fresh_worker_per_task: effectiveFresh,
    fresh_worker_per_task_source: freshSource,
    task_worktree: twPolicy,
    runtime_routing_file: runtimeRoutingFile,
    worktree_choice_required: worktreeChoiceRequired,
    confirmed_worktree_choice: confirmedWtChoice,
    confirmed_base_branch: confirmedBaseBranch,
    default_base_branch: defaultBaseBranch,
    plan_hash: canonical.plan_hash,
    schedule: canonical.schedule,
    installed_agents: form.installed_agents,
    default_active_roles: activeRoles.map((r) => r.role),
    active_roles: activeRoles,
    on_demand_roles: onDemandRoles,
    disabled_roles: disabledRoles,
    markdown_plan: lines.join("\n")
  };
}
