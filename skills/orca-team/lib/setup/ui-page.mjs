// Self-contained local setup configurator page (no external CDNs, no fake data).
// All agents, effort levels, local skills, packs, and role rows are fetched live from /api/state.

export function renderSetupUiHtml({ token }) {
  const safeTokenJson = JSON.stringify(String(token || ""));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Orca Team 配置台（临时草稿）</title>
  <style>
    :root {
      --bg: #0f1117;
      --panel: #161a23;
      --panel-2: #1c2230;
      --border: #2a3245;
      --border-strong: #3a4660;
      --text: #e6ebf5;
      --muted: #93a0b8;
      --accent: #5b8cff;
      --accent-hover: #749fff;
      --green: #38c172;
      --green-bg: rgba(56, 193, 114, 0.12);
      --amber: #f5b041;
      --amber-bg: rgba(245, 176, 65, 0.14);
      --red: #f16a6a;
      --red-bg: rgba(241, 106, 106, 0.14);
      --radius: 10px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.5;
    }
    .wrap {
      max-width: 1380px;
      margin: 0 auto;
      padding: 20px 24px 96px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 18px;
      flex-wrap: wrap;
    }
    .title-group h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: 0.2px;
    }
    .title-group p {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 12px;
    }
    .badges {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .badge.live { color: var(--green); border-color: rgba(56, 193, 114, 0.35); background: var(--green-bg); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 18px;
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 13px;
      font-weight: 600;
      margin: 0 0 12px;
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 16px;
    }
    .radio-row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }
    .radio-card {
      flex: 1 1 220px;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--panel-2);
      cursor: pointer;
      transition: border-color 0.15s;
    }
    .radio-card:hover { border-color: var(--border-strong); }
    .radio-card.selected { border-color: var(--accent); background: rgba(91, 140, 255, 0.09); }
    .radio-card.disabled { opacity: 0.45; cursor: not-allowed; }
    .radio-card input { margin-top: 3px; accent-color: var(--accent); }
    .radio-card strong { display: block; font-size: 13px; }
    .radio-card span { display: block; font-size: 11px; color: var(--muted); word-break: break-all; margin-top: 2px; font-family: var(--mono); }
    .hint {
      font-size: 12px;
      color: var(--muted);
      margin-top: 8px;
    }
    .tabs {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .tab-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      cursor: pointer;
      font-size: 13px;
      transition: border-color 0.15s, background 0.15s;
    }
    .tab-btn:hover { border-color: var(--border-strong); }
    .tab-btn.active {
      border-color: var(--accent);
      background: rgba(91, 140, 255, 0.15);
    }
    .pill {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .pill.ok { color: var(--green); border-color: rgba(56, 193, 114, 0.4); background: var(--green-bg); }
    .pill.primary { color: var(--accent); border-color: rgba(91, 140, 255, 0.45); background: rgba(91, 140, 255, 0.12); }
    .pack-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      padding: 12px 14px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 14px;
    }
    .check-label {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      font-weight: 500;
    }
    .check-label input { accent-color: var(--accent); width: 15px; height: 15px; }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 1060px;
    }
    th, td {
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }
    th {
      background: var(--panel-2);
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    tr:last-child td { border-bottom: none; }
    tr.deputy-row td { background: rgba(91, 140, 255, 0.04); }
    .role-cell {
      white-space: nowrap;
      min-width: 138px;
    }
    .role-tag {
      display: inline-block;
      font-family: var(--mono);
      font-size: 12px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .role-tag.primary { border-color: rgba(91, 140, 255, 0.45); color: #9dbbff; }
    .role-tag.deputy { border-color: rgba(147, 160, 184, 0.35); color: var(--muted); }
    .role-actions {
      display: flex;
      gap: 6px;
      margin-top: 6px;
      flex-wrap: wrap;
    }
    input[type="text"], select {
      width: 100%;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      font-size: 12px;
      font-family: var(--mono);
      outline: none;
    }
    select { font-family: var(--sans); }
    input[type="text"]:focus, select:focus { border-color: var(--accent); }
    input[type="text"]:disabled, select:disabled { opacity: 0.5; cursor: not-allowed; }
    .inline-group {
      display: flex;
      gap: 4px;
      align-items: center;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 14px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { border-color: var(--border-strong); background: #232b3d; }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-sm { padding: 3px 7px; font-size: 11px; border-radius: 5px; }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
    .btn-danger { color: var(--red); border-color: rgba(241, 106, 106, 0.35); }
    .btn-danger:hover { background: var(--red-bg); }
    .desc-cell {
      font-size: 12px;
      color: var(--muted);
      min-width: 240px;
      max-width: 340px;
      line-height: 1.45;
    }
    .skills-cell { min-width: 175px; }
    .skill-chips {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
      margin-top: 5px;
    }
    .chip {
      font-size: 11px;
      font-family: var(--mono);
      padding: 1px 6px;
      border-radius: 5px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--muted);
      cursor: pointer;
    }
    .chip.selected {
      background: rgba(91, 140, 255, 0.18);
      border-color: var(--accent);
      color: #bcd2ff;
    }
    .issues {
      display: none;
      margin-bottom: 16px;
      padding: 12px 14px;
      border-radius: 8px;
      border: 1px solid var(--amber);
      background: var(--amber-bg);
    }
    .issues.has-errors { border-color: var(--red); background: var(--red-bg); }
    .issues.visible { display: block; }
    .issues ul { margin: 6px 0 0; padding-left: 18px; }
    .issues li { margin: 3px 0; font-size: 12px; }
    .footer {
      position: fixed;
      left: 0; right: 0; bottom: 0;
      background: rgba(15, 17, 23, 0.94);
      backdrop-filter: blur(8px);
      border-top: 1px solid var(--border);
      padding: 12px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      z-index: 20;
    }
    .footer-note {
      font-size: 12px;
      color: var(--muted);
      font-family: var(--mono);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .footer-actions { display: flex; gap: 10px; }
    .done-overlay {
      display: none;
      max-width: 720px;
      margin: 48px auto;
      padding: 28px;
      border-radius: 12px;
      background: var(--panel);
      border: 1px solid var(--green);
    }
    .done-overlay.cancelled { border-color: var(--border-strong); }
    .done-overlay.visible { display: block; }
    .done-overlay h2 { margin: 0 0 10px; font-size: 18px; }
    .done-overlay pre {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      color: var(--text);
    }
    .agent-warn {
      font-size: 11px;
      color: var(--amber);
      margin-top: 3px;
    }
  </style>
</head>
<body>
  <div class="wrap" id="appWrap">
    <div class="topbar">
      <div class="title-group">
        <h1>Orca Team 配置台</h1>
        <p>修改完成后仅保存到 <code>.agents/orca-team/.setup-drafts/</code> 临时草稿并自动关闭本服务，再由会话内 Agent 检验并正式落盘。</p>
      </div>
      <div class="badges">
        <span class="badge live" id="serverBadge"><span class="dot"></span>本地临时服务运行中</span>
        <span class="badge" id="timerBadge">自动关闭：--:--</span>
      </div>
    </div>

    <div id="issuesBox" class="issues"></div>

    <div class="card">
      <div class="card-title">1. 保存范围与默认激活策略</div>
      <div class="grid-2">
        <div>
          <div class="radio-row" id="scopeGroup"></div>
          <div class="hint">全部配置与运行态仅存放在 <code>.agents/orca-team/</code> 目录内，手动删除即可彻底清理并重新初始化。</div>
        </div>
        <div>
          <label for="activePackSelect" style="display:block;font-size:12px;color:var(--muted);margin-bottom:6px;">
            默认激活的蜂群策略（写入 <code>config.json</code> 的 <code>active_pack</code>；仅限已配置策略）
          </label>
          <select id="activePackSelect"></select>
          <div class="hint" id="installedAgentsHint"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>2. 各蜂群策略独立配置（每套独立 <code>packs/&lt;策略&gt;/routing.json</code>）</span>
        <span style="font-size:12px;color:var(--muted);font-weight:400;">只有勾选配置的策略才会被 orca-team 使用</span>
      </div>
      <div class="tabs" id="packTabs"></div>
      <div id="packPanel"></div>
    </div>
  </div>

  <div class="done-overlay" id="doneOverlay"></div>

  <div class="footer" id="footerBar">
    <div class="footer-note" id="draftPathNote">草稿路径加载中...</div>
    <div class="footer-actions">
      <button class="btn btn-danger" id="cancelBtn" type="button">取消并关闭服务</button>
      <button class="btn" id="validateBtn" type="button">预检草稿</button>
      <button class="btn btn-primary" id="submitBtn" type="button">暂存草稿并关闭服务</button>
    </div>
  </div>

  <datalist id="installedAgentsList"></datalist>

  <script>
    const TOKEN = ${safeTokenJson};
    const state = {
      loaded: null,
      scope: "global",
      activePack: "default",
      currentTab: "default",
      packs: {},
      modelsCache: {},
      expiresAt: 0,
      closed: false
    };

    function apiFetch(url, options = {}) {
      const headers = Object.assign({ "X-Orca-Setup-Token": TOKEN }, options.headers || {});
      return fetch(url, Object.assign({}, options, { headers })).then(async (res) => {
        const data = await res.json().catch(() => ({ ok: false, error: { message: "非 JSON 响应" } }));
        if (!res.ok || data.ok === false) {
          throw new Error(data.error?.message || ("请求失败: HTTP " + res.status));
        }
        return data;
      });
    }

    function escapeHtml(str) {
      return String(str ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
    }

    function getAgentCap(agentId) {
      const clean = String(agentId || "").trim();
      return (state.loaded?.known_agents && state.loaded.known_agents[clean]) || null;
    }

    function getInstalledAgentSet() {
      const list = state.loaded?.installed_agents;
      if (!Array.isArray(list)) return null;
      return new Set(list.map((a) => a.id));
    }

    function collectPayload() {
      const packsOut = {};
      for (const [packId, p] of Object.entries(state.packs)) {
        packsOut[packId] = {
          configure: Boolean(p.configure),
          fresh_worker_per_task: Boolean(p.fresh_worker_per_task),
          roles: p.roles.map((r) => ({
            role: r.role,
            enabled: Boolean(r.enabled),
            default_active: Boolean(r.default_active),
            default_skills: r.default_skills.map((s) => s.trim()).filter(Boolean),
            candidates: r.candidates.map((c, idx) => ({
              candidate_id: c.candidate_id || (idx === 0 ? (c.agent || "primary") : ("deputy_" + idx)),
              tier: r.primary_deputy_mode ? (idx === 0 ? "primary" : "deputy") : null,
              enabled: true,
              agent: String(c.agent || "").trim(),
              model: String(c.model || "").trim() || null,
              effort: String(c.effort || "").trim() || null,
              surface: c.surface || null
            }))
          }))
        };
      }
      return {
        scope: state.scope,
        workspace_root: state.loaded?.workspace_root || null,
        active_pack: state.activePack,
        packs: packsOut
      };
    }

    function renderIssues(report) {
      const box = document.getElementById("issuesBox");
      if (!report || ((!report.errors || !report.errors.length) && (!report.warnings || !report.warnings.length))) {
        box.className = "issues";
        box.innerHTML = "";
        return;
      }
      const hasErr = report.errors && report.errors.length > 0;
      box.className = "issues visible" + (hasErr ? " has-errors" : "");
      const items = [
        ...(report.errors || []).map((e) => "<li><strong>[错误]</strong> " + escapeHtml(e.message) + "</li>"),
        ...(report.warnings || []).map((w) => "<li><strong>[提示]</strong> " + escapeHtml(w.message) + "</li>")
      ].join("");
      box.innerHTML =
        "<strong>" + (hasErr ? "预检发现需要关注的配置项（仍可暂存草稿交由会话内 Agent 核对与纠正）：" : "预检提示：") + "</strong>" +
        "<ul>" + items + "</ul>";
    }

    function renderScopeAndActivePack() {
      const scopeGroup = document.getElementById("scopeGroup");
      const globalPath = state.loaded.storage_dirs.global;
      const wsPath = state.loaded.storage_dirs.workspace;
      const wsAllowed = Boolean(wsPath);
      if (!wsAllowed && state.scope === "workspace") state.scope = "global";

      scopeGroup.innerHTML =
        '<label class="radio-card ' + (state.scope === "global" ? "selected" : "") + '">' +
          '<input type="radio" name="scope" value="global" ' + (state.scope === "global" ? "checked" : "") + ' />' +
          '<div><strong>全局（默认推荐）</strong><span>' + escapeHtml(globalPath) + '</span></div>' +
        '</label>' +
        '<label class="radio-card ' + (state.scope === "workspace" ? "selected" : "") + (wsAllowed ? "" : " disabled") + '">' +
          '<input type="radio" name="scope" value="workspace" ' + (state.scope === "workspace" ? "checked" : "") + (wsAllowed ? "" : " disabled") + ' />' +
          '<div><strong>当前项目覆盖</strong><span>' + escapeHtml(wsPath || "未指定项目工作区或工作区为 $HOME") + '</span></div>' +
        '</label>';

      scopeGroup.querySelectorAll('input[name="scope"]').forEach((el) => {
        el.addEventListener("change", () => {
          state.scope = el.value;
          renderScopeAndActivePack();
        });
      });

      const select = document.getElementById("activePackSelect");
      const selectable = Object.values(state.packs).filter((p) => p.configure || p.already_configured);
      const list = selectable.length ? selectable : Object.values(state.packs);
      if (!list.some((p) => p.pack_id === state.activePack) && list.length > 0) {
        state.activePack = list[0].pack_id;
      }
      select.innerHTML = list.map((p) => {
        const tag = p.configure ? "本次配置" : (p.already_configured ? "已配置" : "未配置");
        return '<option value="' + escapeHtml(p.pack_id) + '"' + (p.pack_id === state.activePack ? " selected" : "") + '>' +
          escapeHtml(p.pack_id + "（" + (p.title || p.pack_id) + "｜" + tag + "）") + '</option>';
      }).join("");
      select.onchange = () => {
        state.activePack = select.value;
        renderTabs();
      };
    }

    function renderTabs() {
      const wrap = document.getElementById("packTabs");
      wrap.innerHTML = Object.values(state.packs).map((p) => {
        const active = p.pack_id === state.currentTab;
        const statusPill = p.configure
          ? '<span class="pill ok">本次配置</span>'
          : (p.already_configured ? '<span class="pill">已配置</span>' : '<span class="pill">未配置</span>');
        const defPill = p.pack_id === state.activePack ? '<span class="pill primary">默认激活</span>' : "";
        return '<button type="button" class="tab-btn ' + (active ? "active" : "") + '" data-pack="' + escapeHtml(p.pack_id) + '">' +
          '<span>' + escapeHtml(p.pack_id) + '</span>' + statusPill + defPill +
        '</button>';
      }).join("");
      wrap.querySelectorAll(".tab-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.currentTab = btn.dataset.pack;
          renderTabs();
          renderPackPanel();
        });
      });
    }

    function renderPackPanel() {
      const p = state.packs[state.currentTab];
      const panel = document.getElementById("packPanel");
      if (!p) { panel.innerHTML = ""; return; }

      const installedSet = getInstalledAgentSet();
      const localSkills = state.loaded.local_skills || [];

      let html = '<div class="pack-controls">' +
        '<div>' +
          '<label class="check-label">' +
            '<input type="checkbox" id="packConfigureToggle" ' + (p.configure ? "checked" : "") + ' />' +
            '<span>独立配置策略 <code>' + escapeHtml(p.pack_id) + '</code>（' + escapeHtml(p.title || "") + '）</span>' +
          '</label>' +
          '<div class="hint" style="margin-top:4px;">' + escapeHtml(p.description || "") + '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">' +
          '<label class="check-label" title="开启后执行成员完成单次任务并释放写权即关闭/退役，下个任务新开窗口">' +
            '<input type="checkbox" id="packFreshToggle" ' + (p.fresh_worker_per_task ? "checked" : "") + ' />' +
            '<span>不复用执行 Agent（<code>fresh_worker_per_task</code>）</span>' +
          '</label>' +
        '</div>' +
      '</div>';

      html += '<div class="table-wrap"><table><thead><tr>' +
        '<th>身份</th><th>默认状态</th><th>Agent</th><th>模型</th><th>思考等级</th><th>载体</th><th>默认启用 Skill</th><th>说明</th>' +
      '</tr></thead><tbody>';

      p.roles.forEach((r, rIdx) => {
        const cands = r.candidates.length ? r.candidates : [{ candidate_id: "primary", agent: "codex", model: null, effort: null, surface: null }];
        r.candidates = cands;
        const isSecretary = r.role === "secretary";
        const stateVal = !r.enabled ? "disabled" : (r.default_active ? "default_active" : "on_demand");

        cands.forEach((c, cIdx) => {
          const isPrimary = cIdx === 0;
          const displayRole = r.primary_deputy_mode ? (r.role + (isPrimary ? "(主)" : "(副)")) : r.role;
          const cap = getAgentCap(c.agent);
          const agentClean = String(c.agent || "").trim();
          const unknownAgent = agentClean && !cap;
          const notInstalled = agentClean && cap && installedSet && !installedSet.has(agentClean);
          const effortLevels = Array.isArray(cap?.effortLevels) ? cap.effortLevels : null;
          const effortDisabled = Boolean(cap && Array.isArray(cap.effortLevels) && cap.effortLevels.length === 0);
          const modelDisabled = Boolean(cap && cap.launchModel === "none");
          const modelListId = "models_" + p.pack_id + "_" + rIdx + "_" + cIdx;
          const cachedModels = state.modelsCache[agentClean] || [];

          const desc = r.primary_deputy_mode
            ? (isPrimary
                ? escapeHtml(r.summary) + "；最少1主0副，可以多副，主角色接管副角色统一汇总报告"
                : escapeHtml(r.title || r.role) + "（副角色）：独立协作与提交意见，由主角色接管并统一汇总报告")
            : escapeHtml(r.summary);

          html += '<tr class="' + (r.primary_deputy_mode && !isPrimary ? "deputy-row" : "") + '">';

          // 身份列
          html += '<td class="role-cell">' +
            '<span class="role-tag ' + (r.primary_deputy_mode ? (isPrimary ? "primary" : "deputy") : "") + '">' + escapeHtml(displayRole) + '</span>' +
            '<div class="role-actions">';
          if (r.primary_deputy_mode && isPrimary) {
            html += '<button type="button" class="btn btn-sm" data-add-deputy="' + rIdx + '">+ 添加副角色</button>';
          }
          if (r.primary_deputy_mode && !isPrimary) {
            html += '<button type="button" class="btn btn-sm" data-promote="' + rIdx + ':' + cIdx + '">设为(主)</button>';
            html += '<button type="button" class="btn btn-sm btn-danger" data-del-deputy="' + rIdx + ':' + cIdx + '">删除</button>';
          }
          html += '</div></td>';

          // 默认状态
          if (isSecretary) {
            html += '<td><span class="pill">当前会话</span></td>';
          } else if (isPrimary) {
            html += '<td><select data-role-state="' + rIdx + '">' +
              '<option value="default_active"' + (stateVal === "default_active" ? " selected" : "") + '>默认激活</option>' +
              '<option value="on_demand"' + (stateVal === "on_demand" ? " selected" : "") + '>按需动态启用</option>' +
              '<option value="disabled"' + (stateVal === "disabled" ? " selected" : "") + '>已禁用</option>' +
            '</select></td>';
          } else {
            html += '<td><span style="color:var(--muted);font-size:12px;">跟随主角色</span></td>';
          }

          // Agent
          html += '<td style="min-width:140px;">' +
            '<input type="text" list="installedAgentsList" value="' + escapeHtml(c.agent || "") + '" placeholder="如 codex" data-cand-field="' + rIdx + ':' + cIdx + ':agent" />' +
            (unknownAgent ? '<div class="agent-warn">未识别 Agent，保存后将由模型核对</div>' :
              (notInstalled ? '<div class="agent-warn">本机未检测到已装此 Agent</div>' : '')) +
          '</td>';

          // 模型
          html += '<td style="min-width:190px;">' +
            '<div class="inline-group">' +
              '<input type="text" list="' + escapeHtml(modelListId) + '" value="' + escapeHtml(c.model || "") + '" placeholder="' + (modelDisabled ? "不支持指定模型" : "留空 = CLI 默认") + '"' + (modelDisabled ? " disabled" : "") + ' data-cand-field="' + rIdx + ':' + cIdx + ':model" />' +
              (modelDisabled ? "" : '<button type="button" class="btn btn-sm" title="按需从本机 Orca 查询该 Agent 真实可选模型" data-fetch-models="' + rIdx + ':' + cIdx + '">查模型</button>') +
            '</div>' +
            '<datalist id="' + escapeHtml(modelListId) + '">' +
              cachedModels.map((m) => '<option value="' + escapeHtml(m) + '"></option>').join("") +
            '</datalist>' +
          '</td>';

          // 思考等级
          html += '<td style="min-width:115px;">';
          if (effortDisabled) {
            html += '<select disabled><option>不支持</option></select>';
          } else if (effortLevels && effortLevels.length > 0) {
            const curEff = String(c.effort || "");
            const hasCustom = curEff && !effortLevels.includes(curEff);
            html += '<select data-cand-field="' + rIdx + ':' + cIdx + ':effort">' +
              '<option value="">默认</option>' +
              effortLevels.map((lv) => '<option value="' + escapeHtml(lv) + '"' + (curEff === lv ? " selected" : "") + '>' + escapeHtml(lv) + '</option>').join("") +
              (hasCustom ? '<option value="' + escapeHtml(curEff) + '" selected>' + escapeHtml(curEff) + '</option>' : '') +
            '</select>';
          } else {
            html += '<input type="text" value="' + escapeHtml(c.effort || "") + '" placeholder="默认" data-cand-field="' + rIdx + ':' + cIdx + ':effort" />';
          }
          html += '</td>';

          // 载体
          const curSurf = c.surface || "";
          html += '<td style="min-width:120px;"><select data-cand-field="' + rIdx + ':' + cIdx + ':surface">' +
            '<option value=""' + (!curSurf ? " selected" : "") + '>跟随 Orca</option>' +
            '<option value="chat"' + (curSurf === "chat" ? " selected" : "") + '>chat</option>' +
            '<option value="terminal"' + (curSurf === "terminal" ? " selected" : "") + '>terminal</option>' +
          '</select></td>';

          // 默认启用 Skill
          if (isPrimary) {
            const skillCsv = r.default_skills.join(", ");
            const allowedChips = isSecretary
              ? localSkills.filter((s) => s === "orca-team" || s === "orca-team-setup")
              : localSkills;
            html += '<td class="skills-cell">' +
              '<input type="text" value="' + escapeHtml(skillCsv) + '" placeholder="' + (isSecretary ? "仅限 orca-team" : "逗号分隔，可留空") + '" data-role-skills="' + rIdx + '" />' +
              (allowedChips.length > 0
                ? '<div class="skill-chips">' + allowedChips.slice(0, 12).map((sk) => {
                    const sel = r.default_skills.includes(sk);
                    return '<span class="chip ' + (sel ? "selected" : "") + '" data-toggle-skill="' + rIdx + ':' + escapeHtml(sk) + '">' + escapeHtml(sk) + '</span>';
                  }).join("") + '</div>'
                : '') +
            '</td>';
          } else {
            html += '<td><span style="color:var(--muted);font-size:12px;">共用本岗位 Skill</span></td>';
          }

          // 说明
          html += '<td class="desc-cell">' + desc + '</td>';
          html += '</tr>';
        });
      });

      html += '</tbody></table></div>';
      panel.innerHTML = html;

      // Wire events
      document.getElementById("packConfigureToggle").onchange = (e) => {
        p.configure = e.target.checked;
        renderScopeAndActivePack();
        renderTabs();
      };
      document.getElementById("packFreshToggle").onchange = (e) => {
        p.fresh_worker_per_task = e.target.checked;
      };
      panel.querySelectorAll("[data-add-deputy]").forEach((btn) => {
        btn.onclick = () => {
          const r = p.roles[Number(btn.dataset.addDeputy)];
          const used = new Set(r.candidates.map((c) => c.candidate_id));
          let n = 1;
          while (used.has("deputy_" + n)) n++;
          const baseAgent = r.candidates[0]?.agent || (state.loaded.installed_agents?.[0]?.id || "codex");
          r.candidates.push({
            candidate_id: "deputy_" + n,
            agent: baseAgent,
            model: null,
            effort: null,
            surface: null
          });
          renderPackPanel();
        };
      });
      panel.querySelectorAll("[data-del-deputy]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.delDeputy.split(":").map(Number);
          const r = p.roles[rIdx];
          if (r.candidates.length > 1) {
            r.candidates.splice(cIdx, 1);
            renderPackPanel();
          }
        };
      });
      panel.querySelectorAll("[data-promote]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.promote.split(":").map(Number);
          const r = p.roles[rIdx];
          if (cIdx > 0 && cIdx < r.candidates.length) {
            const [picked] = r.candidates.splice(cIdx, 1);
            r.candidates.unshift(picked);
            renderPackPanel();
          }
        };
      });
      panel.querySelectorAll("[data-role-state]").forEach((sel) => {
        sel.onchange = () => {
          const r = p.roles[Number(sel.dataset.roleState)];
          if (sel.value === "disabled") { r.enabled = false; r.default_active = false; }
          else if (sel.value === "default_active") { r.enabled = true; r.default_active = true; }
          else { r.enabled = true; r.default_active = false; }
        };
      });
      panel.querySelectorAll("[data-cand-field]").forEach((el) => {
        const handler = () => {
          const [rIdxStr, cIdxStr, field] = el.dataset.candField.split(":");
          const cand = p.roles[Number(rIdxStr)].candidates[Number(cIdxStr)];
          const val = el.value.trim();
          if (field === "agent") {
            const changed = cand.agent !== val;
            cand.agent = val;
            if (changed) {
              const cap = getAgentCap(val);
              if (cap && cap.launchModel === "none") { cand.model = null; cand.effort = null; }
              else if (cap && Array.isArray(cap.effortLevels) && cap.effortLevels.length === 0) { cand.effort = null; }
              renderPackPanel();
            }
          } else if (field === "model") {
            cand.model = val || null;
          } else if (field === "effort") {
            cand.effort = val || null;
          } else if (field === "surface") {
            cand.surface = val || null;
          }
        };
        el.onchange = handler;
        if (el.tagName === "INPUT" && el.dataset.candField.endsWith(":model")) {
          el.oninput = handler;
        }
      });
      panel.querySelectorAll("[data-role-skills]").forEach((el) => {
        el.onchange = () => {
          const r = p.roles[Number(el.dataset.roleSkills)];
          r.default_skills = Array.from(new Set(el.value.split(",").map((s) => s.trim()).filter(Boolean)));
          renderPackPanel();
        };
      });
      panel.querySelectorAll("[data-toggle-skill]").forEach((chip) => {
        chip.onclick = () => {
          const idx = chip.dataset.toggleSkill.indexOf(":");
          const rIdx = Number(chip.dataset.toggleSkill.slice(0, idx));
          const sk = chip.dataset.toggleSkill.slice(idx + 1);
          const r = p.roles[rIdx];
          if (r.default_skills.includes(sk)) {
            r.default_skills = r.default_skills.filter((s) => s !== sk);
          } else {
            r.default_skills = [...r.default_skills, sk];
          }
          renderPackPanel();
        };
      });
      panel.querySelectorAll("[data-fetch-models]").forEach((btn) => {
        btn.onclick = async () => {
          const [rIdx, cIdx] = btn.dataset.fetchModels.split(":").map(Number);
          const cand = p.roles[rIdx].candidates[cIdx];
          const agentId = String(cand.agent || "").trim();
          if (!agentId) return;
          btn.disabled = true;
          btn.textContent = "查询中...";
          try {
            const res = await apiFetch("/api/models?agent=" + encodeURIComponent(agentId));
            state.modelsCache[agentId] = res.models || [];
            renderPackPanel();
            if (!res.models || res.models.length === 0) {
              alert("Orca 返回该 Agent 暂无可选模型列表，留空将沿用 CLI 默认模型。");
            }
          } catch (err) {
            alert("查询模型失败：" + err.message);
            btn.disabled = false;
            btn.textContent = "查模型";
          }
        };
      });
    }

    function showDone({ cancelled, draftFile, validation }) {
      state.closed = true;
      document.getElementById("appWrap").style.display = "none";
      document.getElementById("footerBar").style.display = "none";
      const overlay = document.getElementById("doneOverlay");
      overlay.className = "done-overlay visible" + (cancelled ? " cancelled" : "");
      if (cancelled) {
        overlay.innerHTML =
          "<h2>已取消本次配置</h2>" +
          "<p style='color:var(--muted);'>未写入任何正式配置，临时本地服务端口已自动关闭。你可以直接关闭此标签页。</p>";
        return;
      }
      const warnCount = (validation?.errors?.length || 0) + (validation?.warnings?.length || 0);
      const issueHtml = warnCount > 0
        ? "<p style='color:var(--amber);'>预检标记了 " + warnCount + " 条待核对项（会话内 Agent 读到草稿后会与你确认后再落盘）：</p>" +
          "<ul>" +
          [...(validation.errors || []), ...(validation.warnings || [])]
            .map((item) => "<li style='font-size:12px;margin:3px 0;'>" + escapeHtml(item.message) + "</li>").join("") +
          "</ul>"
        : "<p style='color:var(--green);'>基础格式预检通过，等待会话内 Agent 最终复核并正式写入 <code>.agents/orca-team/</code>。</p>";
      overlay.innerHTML =
        "<h2>草稿已暂存，临时服务端口已自动关闭</h2>" +
        issueHtml +
        "<p style='color:var(--muted);'>草稿文件位置：</p>" +
        "<pre>" + escapeHtml(draftFile) + "</pre>" +
        "<p>请回到 Agent 会话回复：<strong>「已填好，请检验并保存」</strong>，随后可关闭此标签页。</p>";
    }

    function tickTimer() {
      if (state.closed || !state.expiresAt) return;
      const remain = Math.max(0, Math.floor((state.expiresAt - Date.now()) / 1000));
      const mm = String(Math.floor(remain / 60)).padStart(2, "0");
      const ss = String(remain % 60).padStart(2, "0");
      document.getElementById("timerBadge").textContent = "自动关闭：" + mm + ":" + ss;
      if (remain > 0) setTimeout(tickTimer, 1000);
    }

    async function boot() {
      const data = await apiFetch("/api/state");
      state.loaded = data;
      state.scope = data.initial_scope || "global";
      state.activePack = data.active_pack || "default";
      state.currentTab = data.initial_tab || state.activePack || "default";
      state.expiresAt = data.expires_at ? Date.parse(data.expires_at) : 0;

      for (const p of data.packs || []) {
        state.packs[p.pack_id] = {
          pack_id: p.pack_id,
          title: p.title,
          description: p.description,
          already_configured: Boolean(p.configured),
          configure: Boolean(p.configure_selected),
          fresh_worker_per_task: Boolean(p.fresh_worker_per_task),
          roles: (p.roles || []).map((r) => ({
            role: r.role,
            title: r.title,
            summary: r.summary,
            primary_deputy_mode: Boolean(r.primary_deputy_mode),
            enabled: r.enabled !== false,
            default_active: Boolean(r.default_active),
            default_skills: [...(r.default_skills || [])],
            candidates: (r.candidates || []).map((c) => ({
              candidate_id: c.candidate_id,
              agent: c.agent || "",
              model: c.model || null,
              effort: c.effort || null,
              surface: c.surface || null
            }))
          }))
        };
      }

      const dl = document.getElementById("installedAgentsList");
      const agentOptions = Array.isArray(data.installed_agents) && data.installed_agents.length > 0
        ? data.installed_agents.map((a) => a.id)
        : Object.keys(data.known_agents || {});
      dl.innerHTML = agentOptions.map((id) => '<option value="' + escapeHtml(id) + '"></option>').join("");

      const hint = document.getElementById("installedAgentsHint");
      if (Array.isArray(data.installed_agents) && data.installed_agents.length > 0) {
        hint.textContent = "本机 Orca 已装 Agent：" + data.installed_agents.map((a) => a.id).join("、");
      } else {
        hint.textContent = "未连接 Orca 宿主，仍可直接选择官方 Agent ID；保存草稿后由会话内 Agent 核对。";
      }

      document.getElementById("draftPathNote").textContent = "临时草稿：" + (data.draft_file || "");

      renderScopeAndActivePack();
      renderTabs();
      renderPackPanel();
      tickTimer();

      document.getElementById("validateBtn").onclick = async () => {
        try {
          const res = await apiFetch("/api/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(collectPayload())
          });
          renderIssues(res.validation);
          if (res.validation.valid && (!res.validation.warnings || res.validation.warnings.length === 0)) {
            const box = document.getElementById("issuesBox");
            box.className = "issues visible";
            box.style.borderColor = "var(--green)";
            box.style.background = "var(--green-bg)";
            box.innerHTML = "<strong>预检通过，未发现错误或拼写警告。</strong>";
          }
        } catch (err) {
          alert("预检失败：" + err.message);
        }
      };

      document.getElementById("submitBtn").onclick = async () => {
        const btn = document.getElementById("submitBtn");
        btn.disabled = true;
        btn.textContent = "保存中...";
        try {
          const res = await apiFetch("/api/submit", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(collectPayload())
          });
          showDone({ cancelled: false, draftFile: res.draft_file, validation: res.validation });
        } catch (err) {
          alert("保存草稿失败：" + err.message);
          btn.disabled = false;
          btn.textContent = "暂存草稿并关闭服务";
        }
      };

      document.getElementById("cancelBtn").onclick = async () => {
        try {
          await apiFetch("/api/cancel", { method: "POST" });
        } catch {
          // ignore if server already closing
        }
        showDone({ cancelled: true });
      };
    }

    boot().catch((err) => {
      document.getElementById("appWrap").innerHTML =
        "<div class='card'><h2>加载配置台失败</h2><p style='color:var(--red);'>" + escapeHtml(err.message) + "</p></div>";
    });
  </script>
</body>
</html>
`;
}
