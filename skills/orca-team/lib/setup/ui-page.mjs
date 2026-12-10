// Self-contained local Strategy Studio configurator page (no external CDNs, no fake data).
// Uses pure in-DOM floating menus, drawers, and modals (zero native <select>/<datalist>/alert/prompt).
// Supports creating custom orchestration strategies, editing orchestration.md and per-role roles/*.md,
// and stays open with NO auto-countdown until the user submits/cancels or Agent runs setup ui-stop.

export function renderSetupUiHtml({ token }) {
  const safeTokenJson = JSON.stringify(String(token || ""));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Orca Team 编排策略配置台（临时草稿）</title>
  <style>
    :root {
      --bg: #0f1117;
      --panel: #161a23;
      --panel-2: #1c2230;
      --panel-3: #22293a;
      --border: #2a3245;
      --border-strong: #3d4a66;
      --text: #e6ebf5;
      --muted: #94a2bc;
      --muted-2: #6f7d99;
      --accent: #5b8cff;
      --accent-hover: #749fff;
      --accent-soft: rgba(91, 140, 255, 0.14);
      --green: #38c172;
      --green-bg: rgba(56, 193, 114, 0.12);
      --amber: #f5b041;
      --amber-bg: rgba(245, 176, 65, 0.14);
      --red: #f16a6a;
      --red-bg: rgba(241, 106, 106, 0.14);
      --radius: 10px;
      --shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(91, 140, 255, 0.18);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.5;
      overflow-x: hidden;
    }
    code {
      font-family: var(--mono);
      font-size: 12px;
      background: rgba(255, 255, 255, 0.05);
      padding: 1px 5px;
      border-radius: 4px;
    }
    .wrap {
      max-width: 1360px;
      margin: 0 auto;
      padding: 18px 20px 96px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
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
      white-space: nowrap;
    }
    .badge.live { color: var(--green); border-color: rgba(56, 193, 114, 0.35); background: var(--green-bg); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 15px 16px;
      margin-bottom: 14px;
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
      flex-wrap: wrap;
    }
    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 16px;
    }
    .radio-row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }
    .radio-card {
      flex: 1 1 210px;
      min-width: 0;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--panel-2);
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .radio-card:hover { border-color: var(--border-strong); }
    .radio-card.selected { border-color: var(--accent); background: rgba(91, 140, 255, 0.1); }
    .radio-card.disabled { opacity: 0.45; cursor: not-allowed; }
    .radio-card input { margin-top: 3px; accent-color: var(--accent); flex-shrink: 0; }
    .radio-card > div { min-width: 0; }
    .radio-card strong { display: block; font-size: 13px; }
    .radio-card span { display: block; font-size: 11px; color: var(--muted); word-break: break-all; margin-top: 2px; font-family: var(--mono); }
    .hint {
      font-size: 12px;
      color: var(--muted);
      margin-top: 6px;
    }
    .tabs {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 12px;
      align-items: center;
    }
    .tab-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 13px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      cursor: pointer;
      font-size: 13px;
      white-space: nowrap;
      transition: border-color 0.15s, background 0.15s;
    }
    .tab-btn:hover { border-color: var(--border-strong); }
    .tab-btn.active {
      border-color: var(--accent);
      background: rgba(91, 140, 255, 0.16);
    }
    .tab-btn.add-pack {
      border-style: dashed;
      border-color: rgba(91, 140, 255, 0.55);
      color: #a9c4ff;
      background: rgba(91, 140, 255, 0.06);
    }
    .tab-btn.add-pack:hover { background: rgba(91, 140, 255, 0.15); }
    .pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--muted);
      white-space: nowrap;
      line-height: 1.35;
    }
    .pill.ok { color: var(--green); border-color: rgba(56, 193, 114, 0.4); background: var(--green-bg); }
    .pill.primary { color: #9dbbff; border-color: rgba(91, 140, 255, 0.45); background: rgba(91, 140, 255, 0.14); }
    .pill.amber { color: var(--amber); border-color: rgba(245, 176, 65, 0.45); background: var(--amber-bg); }
    .pack-controls {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 13px 15px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 12px;
    }
    .pack-controls-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      align-items: start;
      gap: 14px 20px;
    }
    .pack-meta-row {
      display: grid;
      grid-template-columns: minmax(180px, 1fr) minmax(260px, 2fr) auto;
      gap: 10px;
      align-items: end;
      padding-top: 10px;
      border-top: 1px solid rgba(42, 50, 69, 0.75);
    }
    .field-stack label {
      display: block;
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .pack-toolbar {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
    }
    .check-label {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      font-weight: 500;
    }
    .check-label input { accent-color: var(--accent); width: 15px; height: 15px; flex-shrink: 0; }

    /* Structured responsive role list */
    .roles-shell {
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      background: var(--panel);
    }
    .roles-head {
      display: grid;
      grid-template-columns: 144px 116px 136px minmax(205px, 1.35fr) 104px 112px minmax(150px, 1fr);
      gap: 10px;
      padding: 9px 12px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--border);
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      align-items: center;
    }
    .role-group { border-bottom: 1px solid var(--border); }
    .role-group:last-child { border-bottom: none; }
    .role-row { padding: 10px 12px; transition: background 0.12s; }
    .role-row:hover { background: rgba(255, 255, 255, 0.015); }
    .role-row.deputy-row {
      background: rgba(91, 140, 255, 0.045);
      border-top: 1px dashed rgba(91, 140, 255, 0.22);
      box-shadow: inset 3px 0 0 rgba(91, 140, 255, 0.55);
    }
    .role-grid {
      display: grid;
      grid-template-columns: 144px 116px 136px minmax(205px, 1.35fr) 104px 112px minmax(150px, 1fr);
      gap: 10px;
      align-items: start;
    }
    .cell { min-width: 0; }
    .cell-label {
      display: none;
      font-size: 11px;
      color: var(--muted-2);
      margin-bottom: 4px;
      font-weight: 500;
    }
    .role-desc {
      margin-top: 8px;
      padding-top: 7px;
      border-top: 1px solid rgba(42, 50, 69, 0.55);
      font-size: 12px;
      color: var(--muted);
      line-height: 1.45;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .role-desc-left {
      display: flex;
      align-items: baseline;
      gap: 6px;
      min-width: 0;
      flex: 1 1 360px;
    }
    .role-desc-tag { font-size: 11px; color: var(--muted-2); flex-shrink: 0; }
    .role-desc-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .role-tag {
      display: inline-flex;
      align-items: center;
      font-family: var(--mono);
      font-size: 12px;
      padding: 3px 8px;
      border-radius: 6px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--text);
      white-space: nowrap;
    }
    .role-tag.primary { border-color: rgba(91, 140, 255, 0.5); color: #a7c2ff; background: rgba(91, 140, 255, 0.1); }
    .role-tag.deputy { border-color: rgba(147, 160, 184, 0.35); color: var(--muted); }
    .role-actions {
      display: flex;
      gap: 5px;
      margin-top: 6px;
      flex-wrap: wrap;
    }

    /* Unified inputs, comboboxes & pure-DOM select buttons */
    .control-input {
      width: 100%;
      min-width: 0;
      height: 31px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0 8px;
      font-size: 12px;
      font-family: var(--mono);
      outline: none;
    }
    .control-input.sans { font-family: var(--sans); }
    .control-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(91, 140, 255, 0.18); }
    .control-input:disabled { opacity: 0.5; cursor: not-allowed; }
    .combo-wrap {
      display: flex;
      align-items: stretch;
      width: 100%;
      min-width: 0;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .combo-wrap:focus-within {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(91, 140, 255, 0.18);
    }
    .combo-wrap.disabled { opacity: 0.5; }
    .combo-wrap input {
      flex: 1 1 auto;
      min-width: 0;
      height: 29px;
      border: none;
      background: transparent;
      color: var(--text);
      padding: 0 8px;
      font-size: 12px;
      font-family: var(--mono);
      outline: none;
    }
    .combo-caret {
      flex: 0 0 26px;
      border: none;
      border-left: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.02);
      color: var(--muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .combo-caret:hover:not(:disabled) { background: var(--panel-3); color: var(--text); }
    .combo-caret:disabled { cursor: not-allowed; }
    .caret-icon {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-right: 1.5px solid currentColor;
      border-bottom: 1.5px solid currentColor;
      transform: rotate(45deg) translate(-1px, -1px);
      flex-shrink: 0;
    }
    .inline-group { display: flex; gap: 5px; align-items: stretch; min-width: 0; }
    .picker-btn {
      width: 100%;
      min-width: 0;
      height: 31px;
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0 9px;
      font-size: 12px;
      font-family: var(--sans);
      cursor: pointer;
      text-align: left;
      transition: border-color 0.15s, background 0.15s;
    }
    .picker-btn:hover:not(:disabled) { border-color: var(--border-strong); background: #131722; }
    .picker-btn.open { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(91, 140, 255, 0.18); }
    .picker-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .picker-btn-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .picker-btn-arrow { display: inline-flex; align-items: center; justify-content: center; color: var(--muted); flex-shrink: 0; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 7px 14px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      transition: border-color 0.15s, background 0.15s;
    }
    .btn:hover:not(:disabled) { border-color: var(--border-strong); background: var(--panel-3); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-sm { height: 26px; padding: 0 8px; font-size: 11px; border-radius: 5px; }
    .btn-field { height: 31px; padding: 0 9px; font-size: 11px; border-radius: 6px; }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
    .btn-danger { color: var(--red); border-color: rgba(241, 106, 106, 0.35); }
    .btn-danger:hover:not(:disabled) { background: var(--red-bg); }
    .btn-soft { border-color: rgba(91, 140, 255, 0.45); color: #b4ccff; background: rgba(91, 140, 255, 0.08); }
    .btn-soft:hover:not(:disabled) { background: rgba(91, 140, 255, 0.18); }

    /* Compact Skill summary box */
    .skills-box { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-height: 31px; }
    .skill-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px 2px 7px;
      border-radius: 5px;
      background: rgba(91, 140, 255, 0.16);
      border: 1px solid rgba(91, 140, 255, 0.42);
      color: #c2d6ff;
      font-family: var(--mono);
      font-size: 11px;
      max-width: 100%;
    }
    .skill-pill span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px; }
    .skill-pill button { border: none; background: transparent; color: #9bb8ff; cursor: pointer; padding: 0 2px; font-size: 12px; line-height: 1; }
    .skill-pill button:hover { color: #fff; }
    .muted-cell { height: 31px; display: inline-flex; align-items: center; color: var(--muted); font-size: 12px; white-space: nowrap; }
    .agent-warn { font-size: 11px; color: var(--amber); margin-top: 4px; line-height: 1.35; }

    /* Top-level in-DOM floating popover menu */
    .float-menu {
      position: fixed;
      z-index: 1200;
      background: #1a202e;
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      max-width: calc(100vw - 20px);
    }
    .float-menu[hidden] { display: none; }
    .float-head {
      padding: 8px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .float-head-title { font-size: 11px; color: var(--muted); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .float-search {
      width: 100%;
      height: 28px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0 8px;
      font-size: 12px;
      outline: none;
    }
    .float-search:focus { border-color: var(--accent); }
    .float-list { overflow-y: auto; max-height: 260px; padding: 4px; }
    .float-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 9px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--text);
      font-size: 12px;
      cursor: pointer;
      text-align: left;
    }
    .float-item:hover { background: var(--panel-3); }
    .float-item.active { background: var(--accent-soft); color: #bcd2ff; }
    .float-item-main { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .float-item-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .float-item-label.mono { font-family: var(--mono); }
    .float-item-sub { font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .float-check { flex-shrink: 0; font-size: 12px; color: var(--accent); font-weight: 700; }
    .float-checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      user-select: none;
    }
    .float-checkbox-row:hover { background: var(--panel-3); }
    .float-checkbox-row input { accent-color: var(--accent); width: 14px; height: 14px; flex-shrink: 0; }
    .float-checkbox-row span { font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .float-empty { padding: 14px 10px; text-align: center; color: var(--muted); font-size: 12px; }
    .float-foot { padding: 8px; border-top: 1px solid var(--border); background: var(--panel); display: flex; gap: 6px; align-items: center; }

    /* Slide-over Markdown Editor Drawer & Modal */
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(6, 8, 13, 0.68);
      backdrop-filter: blur(2px);
      z-index: 1050;
      display: flex;
      justify-content: flex-end;
    }
    .backdrop[hidden] { display: none; }
    .backdrop.centered { justify-content: center; align-items: center; padding: 16px; }
    .drawer {
      width: min(740px, 96vw);
      height: 100vh;
      background: var(--panel);
      border-left: 1px solid var(--border-strong);
      display: flex;
      flex-direction: column;
      box-shadow: -16px 0 40px rgba(0, 0, 0, 0.55);
    }
    .modal-box {
      width: min(540px, 96vw);
      max-height: 90vh;
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .panel-head {
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      background: var(--panel-2);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .panel-head h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .panel-body {
      padding: 16px 18px;
      overflow-y: auto;
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .panel-foot {
      padding: 12px 18px;
      border-top: 1px solid var(--border);
      background: var(--panel-2);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .md-textarea {
      width: 100%;
      flex: 1 1 auto;
      min-height: 360px;
      resize: vertical;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.6;
      outline: none;
    }
    .md-textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(91, 140, 255, 0.18); }

    /* Issues banner & toast */
    .issues {
      display: none;
      margin-bottom: 14px;
      padding: 11px 14px;
      border-radius: 8px;
      border: 1px solid var(--amber);
      background: var(--amber-bg);
    }
    .issues.has-errors { border-color: var(--red); background: var(--red-bg); }
    .issues.ok-box { border-color: var(--green); background: var(--green-bg); }
    .issues.visible { display: block; }
    .issues ul { margin: 6px 0 0; padding-left: 18px; }
    .issues li { margin: 3px 0; font-size: 12px; }
    .toast {
      position: fixed;
      right: 20px;
      bottom: 68px;
      z-index: 1300;
      max-width: min(440px, calc(100vw - 40px));
      padding: 9px 13px;
      border-radius: 8px;
      background: #1d2434;
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-size: 12px;
      box-shadow: var(--shadow);
      opacity: 0;
      transform: translateY(6px);
      pointer-events: none;
      transition: opacity 0.16s, transform 0.16s;
    }
    .toast.visible { opacity: 1; transform: translateY(0); }
    .toast.error { border-color: var(--red); background: #2c191d; color: #ffd4d4; }
    .toast.ok { border-color: var(--green); background: #14261e; color: #ccf2dc; }

    /* Sticky footer & done view */
    .footer {
      position: fixed;
      left: 0; right: 0; bottom: 0;
      background: rgba(15, 17, 23, 0.95);
      backdrop-filter: blur(8px);
      border-top: 1px solid var(--border);
      padding: 11px 20px;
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
      min-width: 0;
    }
    .footer-actions { display: flex; gap: 8px; flex-shrink: 0; }
    .done-overlay {
      display: none;
      max-width: 720px;
      margin: 44px auto;
      padding: 26px;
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

    @media (max-width: 1060px) {
      .roles-head { display: none; }
      .role-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px 12px; }
      .cell-label { display: block; }
      .cell-role { grid-column: span 1; }
      .cell-model { grid-column: span 2; }
      .cell-skills { grid-column: span 2; }
      .pack-meta-row { grid-template-columns: 1fr; }
    }
    @media (max-width: 680px) {
      .wrap { padding: 14px 12px 104px; }
      .role-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .cell-role, .cell-model, .cell-skills { grid-column: span 2; }
      .footer { flex-direction: column; align-items: stretch; }
      .footer-actions { justify-content: flex-end; flex-wrap: wrap; }
    }
  </style>
</head>
<body>
  <div class="wrap" id="appWrap">
    <div class="topbar">
      <div class="title-group">
        <h1>Orca Team 配置台</h1>
        <p>可自定义整套编排策略（含 <code>orchestration.md</code>、岗位职责 <code>roles/*.md</code> 与本机模型路由）。提交后仅写入临时草稿并关闭服务，由会话内 Agent 核查/补全并交你审核后落盘至 <code>.agents/orca-team/orchestrations/</code>。</p>
      </div>
      <div class="badges">
        <span class="badge live" id="serverBadge"><span class="dot"></span>本地配置服务运行中</span>
        <span class="badge" id="timerBadge">无倒计时 · 手动提交或取消后关闭</span>
      </div>
    </div>

    <div id="issuesBox" class="issues"></div>

    <div class="card">
      <div class="card-title">1. 保存范围与默认激活策略</div>
      <div class="grid-2">
        <div>
          <div class="radio-row" id="scopeGroup"></div>
          <div class="hint">全局与项目均保存为完整 <code>orchestrations/&lt;策略&gt;/</code> 文件夹；同名策略优先使用项目配置，无项目则用全局。删除目录即可彻底清理重来。</div>
        </div>
        <div>
          <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">
            默认激活的编排策略（写入 <code>config.json</code> 的 <code>active_pack</code>；仅限已落盘策略）
          </div>
          <button type="button" class="picker-btn" id="activePackBtn">
            <span class="picker-btn-text" id="activePackBtnText">加载中...</span>
            <span class="picker-btn-arrow"><span class="caret-icon"></span></span>
          </button>
          <div class="hint" id="installedAgentsHint"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>2. 编排策略工作室（一个文件夹 = 一套完整可运行策略）</span>
        <span style="font-size:12px;color:var(--muted);font-weight:400;">自带模板不可直接运行，须勾选启用或新建自定义策略并落盘</span>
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

  <div id="floatingMenu" class="float-menu" hidden></div>
  <div id="mdDrawerBackdrop" class="backdrop" hidden></div>
  <div id="modalBackdrop" class="backdrop centered" hidden></div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>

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

    const floatState = {
      open: false,
      kind: null,
      key: null,
      anchor: null,
      width: 220,
      onClose: null
    };

    let toastTimer = null;
    function showToast(msg, tone = "info") {
      const el = document.getElementById("toast");
      el.textContent = String(msg || "");
      el.className = "toast visible" + (tone === "error" ? " error" : tone === "ok" ? " ok" : "");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.className = "toast"; }, 3400);
    }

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

    function getDefaultAgentId() {
      const list = state.loaded?.installed_agents;
      if (Array.isArray(list) && list.length > 0) {
        return (list.find((a) => a.default) || list[0]).id;
      }
      return "codex";
    }

    function getAgentOptions() {
      const installed = Array.isArray(state.loaded?.installed_agents) ? state.loaded.installed_agents : [];
      if (installed.length > 0) {
        return installed.map((a) => {
          const cap = getAgentCap(a.id);
          const subParts = [];
          if (a.default) subParts.push("Orca 默认");
          if (cap?.launchModel === "none") subParts.push("不支持指定模型");
          else if (cap?.requiresProviderSlashId) subParts.push("模型格式 provider/id");
          if (Array.isArray(cap?.effortLevels)) {
            subParts.push(cap.effortLevels.length ? ("effort: " + cap.effortLevels.join("/")) : "无 effort");
          }
          return { value: a.id, label: a.id, sub: subParts.join(" · "), mono: true };
        });
      }
      return Object.keys(state.loaded?.known_agents || {}).map((id) => ({
        value: id, label: id, sub: "官方 Agent ID", mono: true
      }));
    }

    function roleStateLabel(r) {
      if (!r.enabled) return "已禁用";
      return r.default_active ? "默认激活" : "按需启用";
    }

    function surfaceLabel(val) {
      if (val === "chat") return "chat";
      if (val === "terminal") return "terminal";
      return "跟随 Orca";
    }

    function writeModeLabel(mode) {
      if (mode === "all") return "写权: 全部代码";
      if (mode === "design_artifacts") return "写权: 设计产物";
      return "写权: 只读";
    }

    function closeFloatingMenu() {
      const menu = document.getElementById("floatingMenu");
      if (floatState.anchor) floatState.anchor.classList.remove("open");
      const prevClose = floatState.onClose;
      floatState.open = false;
      floatState.kind = null;
      floatState.key = null;
      floatState.anchor = null;
      floatState.onClose = null;
      menu.hidden = true;
      menu.innerHTML = "";
      if (typeof prevClose === "function") prevClose();
    }

    function positionFloatingMenu(anchorEl, minWidth = 180) {
      const menu = document.getElementById("floatingMenu");
      if (!anchorEl || !document.body.contains(anchorEl)) {
        closeFloatingMenu();
        return;
      }
      const rect = anchorEl.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        closeFloatingMenu();
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 10;
      const width = Math.min(Math.max(rect.width, minWidth), vw - margin * 2);
      menu.style.width = width + "px";

      let left = rect.left;
      if (left + width > vw - margin) left = Math.max(margin, vw - width - margin);
      if (left < margin) left = margin;

      const spaceBelow = vh - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const openAbove = spaceBelow < 210 && spaceAbove > spaceBelow;

      menu.style.left = Math.round(left) + "px";
      if (openAbove) {
        menu.style.maxHeight = Math.max(120, Math.min(340, spaceAbove - 6)) + "px";
        menu.style.top = "auto";
        menu.style.bottom = Math.round(vh - rect.top + 4) + "px";
      } else {
        menu.style.maxHeight = Math.max(120, Math.min(340, spaceBelow - 6)) + "px";
        menu.style.bottom = "auto";
        menu.style.top = Math.round(rect.bottom + 4) + "px";
      }
    }

    function openSingleMenu({ key, anchorEl, title = null, options = [], currentValue = "", searchable = false, searchPlaceholder = "筛选...", minWidth = 190, onSelect }) {
      if (floatState.open && floatState.key === key) {
        closeFloatingMenu();
        return;
      }
      closeFloatingMenu();
      const menu = document.getElementById("floatingMenu");
      floatState.open = true;
      floatState.kind = "single";
      floatState.key = key;
      floatState.anchor = anchorEl;
      floatState.width = minWidth;
      anchorEl.classList.add("open");

      let query = "";
      function draw() {
        const q = query.trim().toLowerCase();
        const filtered = q
          ? options.filter((o) =>
              String(o.label || "").toLowerCase().includes(q) ||
              String(o.value || "").toLowerCase().includes(q) ||
              String(o.sub || "").toLowerCase().includes(q)
            )
          : options;

        let listHtml = filtered.length === 0
          ? '<div class="float-empty">没有匹配项</div>'
          : filtered.map((o, idx) => {
              const active = String(o.value ?? "") === String(currentValue ?? "");
              return '<button type="button" class="float-item ' + (active ? "active" : "") + '" data-opt-idx="' + idx + '">' +
                '<span class="float-item-main">' +
                  '<span class="float-item-label ' + (o.mono ? "mono" : "") + '">' + escapeHtml(o.label) + '</span>' +
                  (o.sub ? '<span class="float-item-sub">' + escapeHtml(o.sub) + '</span>' : '') +
                '</span>' +
                (active ? '<span class="float-check">✓</span>' : '') +
              '</button>';
            }).join("");

        const listEl = menu.querySelector(".float-list");
        if (listEl) {
          listEl.innerHTML = listHtml;
        } else {
          let headHtml = "";
          if (title || searchable) {
            headHtml = '<div class="float-head">' +
              (title ? '<div class="float-head-title"><span>' + escapeHtml(title) + '</span><span>' + options.length + ' 项</span></div>' : '') +
              (searchable ? '<input type="text" class="float-search" placeholder="' + escapeHtml(searchPlaceholder) + '" value="' + escapeHtml(query) + '" />' : '') +
            '</div>';
          }
          menu.innerHTML = headHtml + '<div class="float-list">' + listHtml + '</div>';
          const searchInput = menu.querySelector(".float-search");
          if (searchInput) {
            searchInput.addEventListener("input", () => { query = searchInput.value; draw(); });
            setTimeout(() => searchInput.focus(), 0);
          }
        }

        menu.querySelectorAll("[data-opt-idx]").forEach((btn) => {
          btn.onclick = () => {
            const picked = filtered[Number(btn.dataset.optIdx)];
            closeFloatingMenu();
            if (picked) onSelect(picked.value);
          };
        });
      }

      menu.hidden = false;
      draw();
      positionFloatingMenu(anchorEl, minWidth);
    }

    function openSkillMultiMenu({ key, anchorEl, roleObj, allowedSkills, isSecretary, onChange }) {
      if (floatState.open && floatState.key === key) {
        closeFloatingMenu();
        return;
      }
      closeFloatingMenu();
      const menu = document.getElementById("floatingMenu");
      floatState.open = true;
      floatState.kind = "skills";
      floatState.key = key;
      floatState.anchor = anchorEl;
      floatState.width = 320;
      anchorEl.classList.add("open");

      let query = "";
      function getAllListedSkills() {
        const merged = new Set(allowedSkills);
        for (const s of roleObj.default_skills) merged.add(s);
        return Array.from(merged);
      }

      function drawList() {
        const listEl = menu.querySelector(".float-list");
        const countEl = menu.querySelector("[data-skill-count]");
        const all = getAllListedSkills();
        if (countEl) countEl.textContent = "已选 " + roleObj.default_skills.length + " / 共 " + all.length;
        const q = query.trim().toLowerCase();
        const filtered = q ? all.filter((s) => s.toLowerCase().includes(q)) : all;

        if (filtered.length === 0) {
          listEl.innerHTML = '<div class="float-empty">未匹配到技能，可在下方手动添加</div>';
          return;
        }
        listEl.innerHTML = filtered.map((sk) => {
          const checked = roleObj.default_skills.includes(sk);
          return '<label class="float-checkbox-row">' +
            '<input type="checkbox" data-sk="' + escapeHtml(sk) + '"' + (checked ? " checked" : "") + ' />' +
            '<span title="' + escapeHtml(sk) + '">' + escapeHtml(sk) + '</span>' +
          '</label>';
        }).join("");

        listEl.querySelectorAll("input[data-sk]").forEach((cb) => {
          cb.onchange = () => {
            const sk = cb.dataset.sk;
            if (cb.checked) {
              if (!roleObj.default_skills.includes(sk)) roleObj.default_skills = [...roleObj.default_skills, sk];
            } else {
              roleObj.default_skills = roleObj.default_skills.filter((x) => x !== sk);
            }
            onChange();
            if (countEl) countEl.textContent = "已选 " + roleObj.default_skills.length + " / 共 " + getAllListedSkills().length;
          };
        });
      }

      menu.innerHTML =
        '<div class="float-head">' +
          '<div class="float-head-title">' +
            '<span>' + (isSecretary ? "秘书仅限 orca-team 技能" : "选择本岗位默认启用 Skill") + '</span>' +
            '<span data-skill-count></span>' +
          '</div>' +
          '<input type="text" class="float-search" placeholder="搜索本机已装 Skill..." />' +
        '</div>' +
        '<div class="float-list"></div>' +
        '<div class="float-foot">' +
          '<input type="text" class="float-search" data-manual-skill placeholder="' + (isSecretary ? "如 orca-team" : "手动输入技能名，回车添加") + '" />' +
          '<button type="button" class="btn btn-sm btn-primary" data-close-skills>完成</button>' +
        '</div>';

      menu.hidden = false;
      drawList();
      positionFloatingMenu(anchorEl, 320);

      const searchEl = menu.querySelector(".float-head .float-search");
      searchEl.addEventListener("input", () => { query = searchEl.value; drawList(); });
      const manualEl = menu.querySelector("[data-manual-skill]");
      manualEl.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        const raw = manualEl.value.trim();
        if (!raw) return;
        const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
        roleObj.default_skills = Array.from(new Set([...roleObj.default_skills, ...parts]));
        manualEl.value = "";
        onChange();
        drawList();
      });
      menu.querySelector("[data-close-skills]").onclick = () => closeFloatingMenu();
      setTimeout(() => searchEl.focus(), 0);
    }

    // Slide-over Markdown Editor Drawer (for orchestration.md and roles/<role>.md)
    function closeMdDrawer() {
      const bd = document.getElementById("mdDrawerBackdrop");
      bd.hidden = true;
      bd.innerHTML = "";
    }

    function openMdDrawer({ title, subtitle, initialValue, extraMetaHtml = "", placeholder = "", onSave }) {
      closeFloatingMenu();
      const bd = document.getElementById("mdDrawerBackdrop");
      bd.innerHTML =
        '<div class="drawer" role="dialog" aria-modal="true">' +
          '<div class="panel-head">' +
            '<div><h3>' + escapeHtml(title) + '</h3><div class="hint" style="margin-top:2px;">' + escapeHtml(subtitle) + '</div></div>' +
            '<button type="button" class="btn btn-sm" id="drawerCloseX">关闭</button>' +
          '</div>' +
          '<div class="panel-body">' +
            extraMetaHtml +
            '<textarea class="md-textarea" id="drawerMdArea" spellcheck="false" placeholder="' + escapeHtml(placeholder) + '">' + escapeHtml(initialValue || "") + '</textarea>' +
            '<div class="hint">可编写完整 Markdown，也可只写简短目标/约束，提交草稿后由会话内 Agent 自动补全并先交你审核。</div>' +
          '</div>' +
          '<div class="panel-foot">' +
            '<span class="hint" style="margin:0;">保存仅更新页面草稿，不修改磁盘文件</span>' +
            '<div style="display:flex;gap:8px;">' +
              '<button type="button" class="btn" id="drawerCancelBtn">取消</button>' +
              '<button type="button" class="btn btn-primary" id="drawerSaveBtn">保存到草稿</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      bd.hidden = false;
      bd.onclick = (e) => { if (e.target === bd) closeMdDrawer(); };
      document.getElementById("drawerCloseX").onclick = closeMdDrawer;
      document.getElementById("drawerCancelBtn").onclick = closeMdDrawer;
      document.getElementById("drawerSaveBtn").onclick = () => {
        const val = document.getElementById("drawerMdArea").value;
        onSave(val, bd);
        closeMdDrawer();
      };
      setTimeout(() => document.getElementById("drawerMdArea")?.focus(), 0);
    }

    // Pure-DOM Modal for creating a new custom strategy or adding a new role
    function closeModal() {
      const bd = document.getElementById("modalBackdrop");
      bd.hidden = true;
      bd.innerHTML = "";
    }

    function openNewPackModal() {
      closeFloatingMenu();
      const bd = document.getElementById("modalBackdrop");
      const existingIds = Object.keys(state.packs);
      let baseChoice = "blank";
      bd.innerHTML =
        '<div class="modal-box" role="dialog" aria-modal="true">' +
          '<div class="panel-head">' +
            '<h3>新建自定义编排策略</h3>' +
            '<button type="button" class="btn btn-sm" id="modalCloseX">关闭</button>' +
          '</div>' +
          '<div class="panel-body">' +
            '<div class="field-stack"><label>策略 ID（英文小写开头，如 <code>dual-analyst</code>、<code>pm-lite</code>）</label>' +
              '<input type="text" class="control-input" id="newPackId" placeholder="my-strategy" autocomplete="off" /></div>' +
            '<div class="field-stack"><label>策略名称</label>' +
              '<input type="text" class="control-input sans" id="newPackTitle" placeholder="例如：双分析员只读共议 / 轻量无秘书开发" /></div>' +
            '<div class="field-stack"><label>策略目标简述（留空职责 MD 时 Agent 会按此代写并交你审核）</label>' +
              '<input type="text" class="control-input sans" id="newPackDesc" placeholder="例如：不设秘书，由两名分析员分主副共议，不做代码写入" /></div>' +
            '<div class="field-stack"><label>创建起点</label>' +
              '<div class="radio-row" id="newPackBaseRow">' +
                '<label class="radio-card selected" data-base="blank"><input type="radio" name="npBase" value="blank" checked /><div><strong>从空白创建</strong><span>默认仅 1 个自定义入口角色，无秘书无 PM</span></div></label>' +
                existingIds.map((id) =>
                  '<label class="radio-card" data-base="' + escapeHtml(id) + '"><input type="radio" name="npBase" value="' + escapeHtml(id) + '" /><div><strong>克隆 ' + escapeHtml(id) + '</strong><span>复制其流程、角色与职责 MD</span></div></label>'
                ).join("") +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="panel-foot">' +
            '<span class="hint" style="margin:0;">创建后可在标签页中继续增删角色与编辑 MD</span>' +
            '<div style="display:flex;gap:8px;">' +
              '<button type="button" class="btn" id="modalCancelBtn">取消</button>' +
              '<button type="button" class="btn btn-primary" id="modalCreateBtn">创建策略</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      bd.hidden = false;
      bd.onclick = (e) => { if (e.target === bd) closeModal(); };
      document.getElementById("modalCloseX").onclick = closeModal;
      document.getElementById("modalCancelBtn").onclick = closeModal;
      bd.querySelectorAll('input[name="npBase"]').forEach((r) => {
        r.onchange = () => {
          baseChoice = r.value;
          bd.querySelectorAll("#newPackBaseRow .radio-card").forEach((c) => c.classList.toggle("selected", c.dataset.base === baseChoice));
        };
      });
      document.getElementById("modalCreateBtn").onclick = () => {
        const rawId = document.getElementById("newPackId").value.trim().toLowerCase();
        if (!/^[a-z][a-z0-9_-]*$/.test(rawId)) {
          showToast("策略 ID 须以小写字母开头，仅含小写字母/数字/-/_", "error");
          return;
        }
        if (state.packs[rawId]) {
          showToast("策略 ID 「" + rawId + "」 已存在，请换一个名称", "error");
          return;
        }
        const title = document.getElementById("newPackTitle").value.trim() || rawId;
        const desc = document.getElementById("newPackDesc").value.trim() || ("自定义编排策略：" + title);
        const defAgent = getDefaultAgentId();
        let newPack;
        if (baseChoice !== "blank" && state.packs[baseChoice]) {
          const cloned = JSON.parse(JSON.stringify(state.packs[baseChoice]));
          newPack = {
            ...cloned,
            pack_id: rawId,
            title,
            description: desc,
            already_configured: false,
            is_preset_template: false,
            is_custom: true,
            configure: true
          };
        } else {
          newPack = {
            pack_id: rawId,
            title,
            description: desc,
            already_configured: false,
            is_preset_template: false,
            is_custom: true,
            configure: true,
            fresh_worker_per_task: false,
            require_kickoff_confirmation: true,
            allow_multi_pm: false,
            task_worktree: { mode: "ask", base_branch: null },
            orchestration_md: "# " + title + "\\n\\n" + desc + "\\n",
            roles: [
              {
                role: "lead",
                title: "主协作者",
                summary: "主协作者：对齐目标、统筹协作并汇总输出",
                primary_deputy_mode: true,
                write_claim_mode: "none",
                user_facing: true,
                enabled: true,
                default_active: false,
                default_skills: [],
                role_md: "",
                candidates: [{ candidate_id: defAgent, agent: defAgent, model: null, effort: null, surface: null }]
              }
            ]
          };
        }
        state.packs[rawId] = newPack;
        state.currentTab = rawId;
        closeModal();
        renderScopeAndActivePack();
        renderTabs();
        renderPackPanel({ preserveScroll: false });
        showToast("已新建策略 " + rawId + "，可继续编辑流程与角色 MD", "ok");
      };
      setTimeout(() => document.getElementById("newPackId")?.focus(), 0);
    }

    function openAddRoleModal(packObj) {
      closeFloatingMenu();
      const bd = document.getElementById("modalBackdrop");
      let writeMode = "none";
      bd.innerHTML =
        '<div class="modal-box" role="dialog" aria-modal="true">' +
          '<div class="panel-head">' +
            '<h3>向策略 <code>' + escapeHtml(packObj.pack_id) + '</code> 新增角色</h3>' +
            '<button type="button" class="btn btn-sm" id="modalCloseX">关闭</button>' +
          '</div>' +
          '<div class="panel-body">' +
            '<div class="field-stack"><label>角色 ID（英文小写，如 <code>analyst</code>、<code>qa</code>、<code>architect</code>）</label>' +
              '<input type="text" class="control-input" id="newRoleId" placeholder="analyst" autocomplete="off" /></div>' +
            '<div class="field-stack"><label>角色名称</label>' +
              '<input type="text" class="control-input sans" id="newRoleTitle" placeholder="例如：需求分析员" /></div>' +
            '<div class="field-stack"><label>职责简述（显示在表格说明列）</label>' +
              '<input type="text" class="control-input sans" id="newRoleSummary" placeholder="例如：负责调研资料、提出方案并参与共议" /></div>' +
            '<div style="display:flex;gap:16px;flex-wrap:wrap;">' +
              '<label class="check-label"><input type="checkbox" id="newRolePrimaryDeputy" /><span>支持主副模式（最少 1 主 0 副，可加多副）</span></label>' +
              '<label class="check-label"><input type="checkbox" id="newRoleDefaultActive" /><span>默认激活</span></label>' +
            '</div>' +
            '<div class="field-stack"><label>写单签发权限</label>' +
              '<div class="radio-row" id="newRoleWriteRow">' +
                '<label class="radio-card selected" data-wm="none"><input type="radio" name="nrWrite" value="none" checked /><div><strong>只读 / 不签发写单</strong><span>普通执行或只读协作</span></div></label>' +
                '<label class="radio-card" data-wm="design_artifacts"><input type="radio" name="nrWrite" value="design_artifacts" /><div><strong>仅设计产物</strong><span>docs/specs/tickets 等</span></div></label>' +
                '<label class="radio-card" data-wm="all"><input type="radio" name="nrWrite" value="all" /><div><strong>全部代码</strong><span>项目实施写单签发者</span></div></label>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="panel-foot">' +
            '<span class="hint" style="margin:0;">添加后可点「编辑职责 MD」细化 roles/&lt;角色&gt;.md</span>' +
            '<div style="display:flex;gap:8px;">' +
              '<button type="button" class="btn" id="modalCancelBtn">取消</button>' +
              '<button type="button" class="btn btn-primary" id="modalAddRoleBtn">添加角色</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      bd.hidden = false;
      bd.onclick = (e) => { if (e.target === bd) closeModal(); };
      document.getElementById("modalCloseX").onclick = closeModal;
      document.getElementById("modalCancelBtn").onclick = closeModal;
      bd.querySelectorAll('input[name="nrWrite"]').forEach((r) => {
        r.onchange = () => {
          writeMode = r.value;
          bd.querySelectorAll("#newRoleWriteRow .radio-card").forEach((c) => c.classList.toggle("selected", c.dataset.wm === writeMode));
        };
      });
      document.getElementById("modalAddRoleBtn").onclick = () => {
        const rawId = document.getElementById("newRoleId").value.trim().toLowerCase();
        if (!/^[a-z][a-z0-9_-]*$/.test(rawId)) {
          showToast("角色 ID 须以小写字母开头，仅含小写字母/数字/-/_", "error");
          return;
        }
        if (packObj.roles.some((r) => r.role === rawId)) {
          showToast("角色 「" + rawId + "」 已存在", "error");
          return;
        }
        const title = document.getElementById("newRoleTitle").value.trim() || rawId;
        const summary = document.getElementById("newRoleSummary").value.trim() || (title + "：按策略职责完成协作任务");
        const pd = document.getElementById("newRolePrimaryDeputy").checked;
        const defAct = document.getElementById("newRoleDefaultActive").checked;
        const defAgent = getDefaultAgentId();
        packObj.roles.push({
          role: rawId,
          title,
          summary,
          primary_deputy_mode: pd,
          write_claim_mode: writeMode,
          user_facing: pd || rawId === "secretary",
          enabled: true,
          default_active: defAct,
          default_skills: [],
          role_md: "",
          candidates: [{ candidate_id: defAgent, agent: defAgent, model: null, effort: null, surface: null }]
        });
        closeModal();
        renderPackPanel();
        showToast("已新增角色 " + rawId, "ok");
      };
      setTimeout(() => document.getElementById("newRoleId")?.focus(), 0);
    }

    document.addEventListener("mousedown", (e) => {
      if (!floatState.open) return;
      const menu = document.getElementById("floatingMenu");
      if (menu.contains(e.target)) return;
      if (floatState.anchor && floatState.anchor.contains(e.target)) return;
      closeFloatingMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (floatState.open) closeFloatingMenu();
        else if (!document.getElementById("mdDrawerBackdrop").hidden) closeMdDrawer();
        else if (!document.getElementById("modalBackdrop").hidden) closeModal();
      }
    });
    window.addEventListener("scroll", (e) => {
      if (!floatState.open || !floatState.anchor) return;
      const menu = document.getElementById("floatingMenu");
      if (menu && e.target instanceof Node && menu.contains(e.target)) return;
      positionFloatingMenu(floatState.anchor, floatState.width);
    }, true);
    window.addEventListener("resize", () => {
      if (floatState.open && floatState.anchor) positionFloatingMenu(floatState.anchor, floatState.width);
    });

    const MODEL_SUFFIX_EFFORT_RE = /-(minimal|low|medium|high|xhigh|max|ultra)$/i;

    function extractEffortSuffix(model) {
      const m = String(model || "").trim().match(MODEL_SUFFIX_EFFORT_RE);
      return m ? m[1].toLowerCase() : "";
    }

    function applyEffortSuffixToModel(model, effort) {
      const cleanModel = String(model || "").trim();
      if (!cleanModel) return null;
      const base = cleanModel.replace(MODEL_SUFFIX_EFFORT_RE, "");
      const cleanEff = String(effort || "").trim().toLowerCase();
      return cleanEff ? (base + "-" + cleanEff) : base;
    }

    function syncSuffixEffortButton(panel, rIdx, cIdx, cand) {
      const cap = getAgentCap(cand.agent);
      if (!cap?.effortInModelSuffix) return;
      const btn = panel.querySelector('[data-pick-effort="' + rIdx + ':' + cIdx + '"] .picker-btn-text');
      if (!btn) return;
      const suf = extractEffortSuffix(cand.model);
      btn.textContent = suf ? ("后缀: " + suf) : "随模型后缀";
    }

    function collectPayload() {
      const packsOut = {};
      for (const [packId, p] of Object.entries(state.packs)) {
        packsOut[packId] = {
          configure: Boolean(p.configure),
          title: String(p.title || packId).trim(),
          description: String(p.description || "").trim(),
          fresh_worker_per_task: Boolean(p.fresh_worker_per_task),
          require_kickoff_confirmation: p.require_kickoff_confirmation !== false,
          allow_multi_pm: Boolean(p.allow_multi_pm),
          task_worktree: {
            mode: String(p.task_worktree?.mode || "ask"),
            base_branch: p.task_worktree?.base_branch ? String(p.task_worktree.base_branch).trim() : null
          },
          orchestration_md: String(p.orchestration_md || ""),
          roles: p.roles.map((r) => ({
            role: r.role,
            title: String(r.title || r.role).trim(),
            summary: String(r.summary || r.title || r.role).trim(),
            primary_deputy_mode: Boolean(r.primary_deputy_mode),
            write_claim_mode: r.write_claim_mode || "none",
            user_facing: Boolean(r.user_facing),
            enabled: Boolean(r.enabled),
            default_active: Boolean(r.default_active),
            default_skills: r.default_skills.map((s) => s.trim()).filter(Boolean),
            role_md: String(r.role_md || ""),
            candidates: r.candidates.map((c, idx) => {
              const agent = String(c.agent || "").trim();
              const cap = getAgentCap(agent);
              let model = String(c.model || "").trim() || null;
              let effort = String(c.effort || "").trim() || null;
              if (cap?.effortInModelSuffix && model && effort && !extractEffortSuffix(model)) {
                model = applyEffortSuffixToModel(model, effort);
                effort = null;
              } else if (cap?.effortInModelSuffix && model && effort && extractEffortSuffix(model) === effort.toLowerCase()) {
                effort = null;
              }
              return {
                candidate_id: c.candidate_id || (idx === 0 ? (agent || "primary") : ("deputy_" + idx)),
                tier: r.primary_deputy_mode ? (idx === 0 ? "primary" : "deputy") : null,
                enabled: true,
                agent,
                model,
                effort,
                surface: c.surface || null
              };
            })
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
      const globalPath = state.loaded.storage_dirs.global + "/orchestrations/";
      const wsPath = state.loaded.storage_dirs.workspace ? (state.loaded.storage_dirs.workspace + "/orchestrations/") : null;
      const wsAllowed = Boolean(wsPath);
      if (!wsAllowed && state.scope === "workspace") state.scope = "global";

      scopeGroup.innerHTML =
        '<label class="radio-card ' + (state.scope === "global" ? "selected" : "") + '">' +
          '<input type="radio" name="scope" value="global" ' + (state.scope === "global" ? "checked" : "") + ' />' +
          '<div><strong>全局（默认推荐）</strong><span>' + escapeHtml(globalPath) + '</span></div>' +
        '</label>' +
        '<label class="radio-card ' + (state.scope === "workspace" ? "selected" : "") + (wsAllowed ? "" : " disabled") + '">' +
          '<input type="radio" name="scope" value="workspace" ' + (state.scope === "workspace" ? "checked" : "") + (wsAllowed ? "" : " disabled") + ' />' +
          '<div><strong>当前项目（同名优先）</strong><span>' + escapeHtml(wsPath || "未指定项目工作区或工作区为 $HOME") + '</span></div>' +
        '</label>';

      scopeGroup.querySelectorAll('input[name="scope"]').forEach((el) => {
        el.addEventListener("change", () => {
          state.scope = el.value;
          renderScopeAndActivePack();
        });
      });

      const selectable = Object.values(state.packs).filter((p) => p.configure || p.already_configured);
      const list = selectable.length ? selectable : Object.values(state.packs);
      if (!list.some((p) => p.pack_id === state.activePack) && list.length > 0) {
        state.activePack = list[0].pack_id;
      }
      const curPackObj = list.find((p) => p.pack_id === state.activePack) || list[0];
      const curTag = curPackObj ? (curPackObj.configure ? "已启用" : (curPackObj.already_configured ? "已配置" : "出厂模板")) : "";
      document.getElementById("activePackBtnText").textContent = curPackObj
        ? (curPackObj.pack_id + "（" + (curPackObj.title || curPackObj.pack_id) + "｜" + curTag + "）")
        : "未选择";

      const activeBtn = document.getElementById("activePackBtn");
      activeBtn.onclick = () => {
        openSingleMenu({
          key: "active_pack",
          anchorEl: activeBtn,
          title: "选择默认激活策略",
          currentValue: state.activePack,
          minWidth: 280,
          options: list.map((p) => ({
            value: p.pack_id,
            label: p.pack_id + "（" + (p.title || p.pack_id) + "）",
            sub: (p.configure ? "已启用" : (p.already_configured ? "已配置" : "出厂模板")) + (p.description ? (" · " + p.description) : "")
          })),
          onSelect: (val) => {
            state.activePack = val;
            renderScopeAndActivePack();
            renderTabs();
          }
        });
      };
    }

    function renderTabs() {
      const wrap = document.getElementById("packTabs");
      const tabsHtml = Object.values(state.packs).map((p) => {
        const active = p.pack_id === state.currentTab;
        const statusPill = p.configure
          ? '<span class="pill ok">已启用</span>'
          : (p.already_configured
              ? '<span class="pill">已配置</span>'
              : (p.is_preset_template ? '<span class="pill amber">出厂模板</span>' : '<span class="pill">未启用</span>'));
        const defPill = p.pack_id === state.activePack ? '<span class="pill primary">默认激活</span>' : "";
        return '<button type="button" class="tab-btn ' + (active ? "active" : "") + '" data-pack="' + escapeHtml(p.pack_id) + '">' +
          '<span>' + escapeHtml(p.pack_id) + '</span>' + statusPill + defPill +
        '</button>';
      }).join("");

      wrap.innerHTML = tabsHtml + '<button type="button" class="tab-btn add-pack" id="addCustomPackBtn">+ 新建自定义策略</button>';

      wrap.querySelectorAll("[data-pack]").forEach((btn) => {
        btn.addEventListener("click", () => {
          closeFloatingMenu();
          state.currentTab = btn.dataset.pack;
          renderTabs();
          renderPackPanel();
        });
      });
      document.getElementById("addCustomPackBtn").onclick = openNewPackModal;
    }

    function renderSkillsCellHtml(r, rIdx, isSecretary) {
      const chips = r.default_skills.map((sk) =>
        '<span class="skill-pill" title="' + escapeHtml(sk) + '">' +
          '<span>' + escapeHtml(sk) + '</span>' +
          '<button type="button" aria-label="移除 ' + escapeHtml(sk) + '" data-remove-skill="' + rIdx + ':' + escapeHtml(sk) + '">×</button>' +
        '</span>'
      ).join("");
      const btnText = r.default_skills.length > 0 ? "+ 管理" : (isSecretary ? "默认无" : "+ 选择");
      return '<div class="skills-box">' +
        chips +
        '<button type="button" class="btn btn-sm" data-open-skills="' + rIdx + '">' + btnText + '</button>' +
      '</div>';
    }

    function updateSkillsCellDom(panel, p, rIdx) {
      const slot = panel.querySelector('[data-skills-slot="' + rIdx + '"]');
      if (!slot) return;
      const r = p.roles[rIdx];
      slot.innerHTML = renderSkillsCellHtml(r, rIdx, r.role === "secretary");
      bindSkillsCellEvents(panel, p, rIdx);
    }

    function bindSkillsCellEvents(panel, p, rIdx) {
      const slot = panel.querySelector('[data-skills-slot="' + rIdx + '"]');
      if (!slot) return;
      const r = p.roles[rIdx];
      const isSecretary = r.role === "secretary";
      const localSkills = state.loaded.local_skills || [];
      const allowedSkills = isSecretary
        ? localSkills.filter((s) => s === "orca-team" || s === "orca-team-setup")
        : localSkills;

      slot.querySelectorAll("[data-remove-skill]").forEach((btn) => {
        btn.onclick = () => {
          const idx = btn.dataset.removeSkill.indexOf(":");
          const sk = btn.dataset.removeSkill.slice(idx + 1);
          r.default_skills = r.default_skills.filter((x) => x !== sk);
          updateSkillsCellDom(panel, p, rIdx);
        };
      });
      const openBtn = slot.querySelector("[data-open-skills]");
      if (openBtn) {
        openBtn.onclick = () => {
          openSkillMultiMenu({
            key: "skills:" + p.pack_id + ":" + rIdx,
            anchorEl: openBtn,
            roleObj: r,
            allowedSkills,
            isSecretary,
            onChange: () => updateSkillsCellDom(panel, p, rIdx)
          });
        };
      }
    }

    function openModelPickerFor(panel, p, rIdx, cIdx, anchorEl) {
      const cand = p.roles[rIdx].candidates[cIdx];
      const agentId = String(cand.agent || "").trim();
      const models = state.modelsCache[agentId] || [];
      const options = [
        { value: "", label: "留空（沿用 CLI 默认）", sub: "不强制传 --model", mono: false },
        ...models.map((m) => ({ value: m, label: m, sub: agentId + " 可选模型", mono: true }))
      ];
      openSingleMenu({
        key: "model:" + p.pack_id + ":" + rIdx + ":" + cIdx,
        anchorEl,
        title: agentId ? (agentId + " 模型列表") : "模型列表",
        currentValue: cand.model || "",
        searchable: true,
        searchPlaceholder: "搜索模型 ID...",
        minWidth: 260,
        options,
        onSelect: (val) => {
          cand.model = val || null;
          if (getAgentCap(cand.agent)?.effortInModelSuffix) {
            cand.effort = null;
            syncSuffixEffortButton(panel, rIdx, cIdx, cand);
          }
          const inp = panel.querySelector('[data-cand-input="' + rIdx + ':' + cIdx + ':model"]');
          if (inp) inp.value = cand.model || "";
        }
      });
    }

    async function fetchAndOpenModels(panel, p, rIdx, cIdx, btnEl) {
      const cand = p.roles[rIdx].candidates[cIdx];
      const agentId = String(cand.agent || "").trim();
      if (!agentId) {
        showToast("请先填写或选择一个 Agent", "error");
        return;
      }
      const prevText = btnEl.textContent;
      btnEl.disabled = true;
      btnEl.textContent = "查询中...";
      try {
        const res = await apiFetch("/api/models?agent=" + encodeURIComponent(agentId));
        const list = Array.isArray(res.models) ? res.models : [];
        state.modelsCache[agentId] = list;
        btnEl.disabled = false;
        btnEl.textContent = prevText;
        const comboAnchor = panel.querySelector('[data-model-combo="' + rIdx + ':' + cIdx + '"]') || btnEl;
        if (list.length === 0) {
          showToast("Orca 返回 " + agentId + " 暂无可选模型，留空将沿用 CLI 默认。", "info");
        } else {
          showToast("已加载 " + agentId + " 的 " + list.length + " 个可选模型", "ok");
          openModelPickerFor(panel, p, rIdx, cIdx, comboAnchor);
        }
      } catch (err) {
        btnEl.disabled = false;
        btnEl.textContent = prevText;
        showToast("查询模型失败：" + err.message, "error");
      }
    }

    function renderPackPanel({ preserveScroll = true } = {}) {
      const savedScrollY = preserveScroll ? window.scrollY : 0;
      closeFloatingMenu();

      const p = state.packs[state.currentTab];
      const panel = document.getElementById("packPanel");
      if (!p) { panel.innerHTML = ""; return; }

      const installedSet = getInstalledAgentSet();
      const orchHasText = Boolean(String(p.orchestration_md || "").trim());

      let html = '<div class="pack-controls">' +
        '<div class="pack-controls-grid">' +
          '<div>' +
            '<label class="check-label">' +
              '<input type="checkbox" id="packConfigureToggle" ' + (p.configure ? "checked" : "") + ' />' +
              '<span>启用 <code>' + escapeHtml(p.pack_id) + '</code>（' + escapeHtml(p.title || "") + '）</span>' +
            '</label>' +
            '<div class="hint" style="margin-top:4px;">' + escapeHtml(p.description || "") + '</div>' +
          '</div>' +
          '<div>' +
            '<label class="check-label">' +
              '<input type="checkbox" id="packFreshToggle" ' + (p.fresh_worker_per_task ? "checked" : "") + ' />' +
              '<span>不复用执行 Agent（<code>fresh_worker_per_task</code>）</span>' +
            '</label>' +
            '<div class="hint" style="margin-top:4px;">开启后每个小步任务都会新开 Agent，从而保证会话干净的上下文。</div>' +
          '</div>' +
          '<div>' +
            '<label class="check-label">' +
              '<input type="checkbox" id="packKickoffToggle" ' + (p.require_kickoff_confirmation !== false ? "checked" : "") + ' />' +
              '<span>开工前需确认会话分工表（<code>require_kickoff_confirmation</code>）</span>' +
            '</label>' +
            '<div class="hint" style="margin-top:4px;">开启后每轮首次开窗前须先向用户出表确认角色与模型绑定。</div>' +
          '</div>' +
          '<div>' +
            '<label class="check-label">' +
              '<input type="checkbox" id="packMultiPmToggle" ' + (p.allow_multi_pm ? "checked" : "") + ' />' +
              '<span>允许多任务并行 PM（<code>allow_multi_pm</code>）</span>' +
            '</label>' +
            '<div class="hint" style="margin-top:4px;">开启后 1 位秘书可在主控工作区同时开多个独立任务 PM（同任务主/副 PM 始终视为 1 个 PM 组）。</div>' +
          '</div>' +
          '<div class="field-stack">' +
            '<label>临时 Orca Worktree 模式（<code>task_worktree.mode</code>）</label>' +
            '<button type="button" class="picker-btn" id="packWorktreeModeBtn">' +
              '<span class="picker-btn-text">' + escapeHtml(
                (p.task_worktree?.mode || "ask") === "ask" ? "ask（默认：开工确认表必问，动态选择）"
                : p.task_worktree?.mode === "off" ? "off（默认留在当前工作区，可单次指定新开）"
                : "auto（默认从基线新开临时工作区，可单次关闭）"
              ) + '</span>' +
              '<span class="picker-btn-arrow"><span class="caret-icon"></span></span>' +
            '</button>' +
          '</div>' +
          '<div class="field-stack">' +
            '<label>默认基线分支（<code>task_worktree.base_branch</code>，可选）</label>' +
            '<input type="text" class="control-input" id="packBaseBranchInput" placeholder="如 dev（留空则开工时填写）" value="' + escapeHtml(p.task_worktree?.base_branch || "") + '" />' +
          '</div>' +
        '</div>' +
        '<div class="pack-meta-row">' +
          '<div class="field-stack"><label>策略名称</label>' +
            '<input type="text" class="control-input sans" id="packTitleInput" value="' + escapeHtml(p.title || "") + '" /></div>' +
          '<div class="field-stack"><label>策略简介 / 设计意图</label>' +
            '<input type="text" class="control-input sans" id="packDescInput" value="' + escapeHtml(p.description || "") + '" /></div>' +
          '<div class="pack-toolbar">' +
            '<button type="button" class="btn btn-soft" id="editOrchMdBtn">编辑总流程 orchestration.md' + (orchHasText ? "" : "（待补全）") + '</button>' +
            '<button type="button" class="btn" id="addRoleBtn">+ 新增角色</button>' +
            (p.is_custom ? '<button type="button" class="btn btn-danger" id="delCustomPackBtn">删除此策略</button>' : '') +
          '</div>' +
        '</div>' +
      '</div>';

      html += '<div class="roles-shell">' +
        '<div class="roles-head">' +
          '<div>身份</div><div>默认状态</div><div>Agent</div><div>模型</div><div>思考等级</div><div>载体</div><div>默认启用 Skill</div>' +
        '</div>';

      p.roles.forEach((r, rIdx) => {
        const cands = r.candidates.length ? r.candidates : [{ candidate_id: getDefaultAgentId(), agent: getDefaultAgentId(), model: null, effort: null, surface: null }];
        r.candidates = cands;
        const isSecretary = r.role === "secretary";
        const hasRoleMd = Boolean(String(r.role_md || "").trim());

        html += '<div class="role-group">';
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

          const desc = r.primary_deputy_mode
            ? (isPrimary
                ? escapeHtml(r.summary) + "；最少1主0副，可以多副，主角色接管副角色统一汇总报告"
                : escapeHtml(r.title || r.role) + "（副角色）：独立协作与提交意见，由主角色接管并统一汇总报告")
            : escapeHtml(r.summary);

          html += '<div class="role-row ' + (r.primary_deputy_mode && !isPrimary ? "deputy-row" : "") + '">';
          html += '<div class="role-grid">';

          // 1. 身份
          html += '<div class="cell cell-role">' +
            '<div class="cell-label">身份</div>' +
            '<span class="role-tag ' + (r.primary_deputy_mode ? (isPrimary ? "primary" : "deputy") : "") + '">' + escapeHtml(displayRole) + '</span>' +
            '<div class="role-actions">';
          if (r.primary_deputy_mode && isPrimary) {
            html += '<button type="button" class="btn btn-sm" data-add-deputy="' + rIdx + '">+ 添加副角色</button>';
          }
          if (r.primary_deputy_mode && !isPrimary) {
            html += '<button type="button" class="btn btn-sm" data-promote="' + rIdx + ':' + cIdx + '">设为(主)</button>';
            html += '<button type="button" class="btn btn-sm btn-danger" data-del-deputy="' + rIdx + ':' + cIdx + '">删除</button>';
          }
          html += '</div></div>';

          // 2. 默认状态
          html += '<div class="cell"><div class="cell-label">默认状态</div>';
          if (isSecretary) {
            html += '<div class="muted-cell"><span class="pill">当前会话</span></div>';
          } else if (isPrimary) {
            html += '<button type="button" class="picker-btn" data-pick-state="' + rIdx + '">' +
              '<span class="picker-btn-text">' + escapeHtml(roleStateLabel(r)) + '</span>' +
              '<span class="picker-btn-arrow"><span class="caret-icon"></span></span>' +
            '</button>';
          } else {
            html += '<div class="muted-cell">跟随主角色</div>';
          }
          html += '</div>';

          // 3. Agent
          html += '<div class="cell"><div class="cell-label">Agent</div>' +
            '<div class="combo-wrap" data-agent-combo="' + rIdx + ':' + cIdx + '">' +
              '<input type="text" value="' + escapeHtml(c.agent || "") + '" placeholder="如 codex" autocomplete="off" spellcheck="false" data-cand-input="' + rIdx + ':' + cIdx + ':agent" />' +
              '<button type="button" class="combo-caret" title="从本机已装 Agent 中选择" data-pick-agent="' + rIdx + ':' + cIdx + '"><span class="caret-icon"></span></button>' +
            '</div>' +
            '<div data-agent-warn="' + rIdx + ':' + cIdx + '">' +
              (unknownAgent ? '<div class="agent-warn">未识别 Agent，保存后由模型核对</div>' :
                (notInstalled ? '<div class="agent-warn">本机未检测到已装此 Agent</div>' : '')) +
            '</div>' +
          '</div>';

          // 4. 模型
          html += '<div class="cell cell-model" data-model-cell="' + rIdx + ':' + cIdx + '"><div class="cell-label">模型</div>' +
            '<div class="inline-group">' +
              '<div class="combo-wrap' + (modelDisabled ? " disabled" : "") + '" data-model-combo="' + rIdx + ':' + cIdx + '">' +
                '<input type="text" value="' + escapeHtml(c.model || "") + '" placeholder="' + (modelDisabled ? "不支持指定模型" : "留空 = CLI 默认") + '"' + (modelDisabled ? " disabled" : "") + ' autocomplete="off" spellcheck="false" data-cand-input="' + rIdx + ':' + cIdx + ':model" />' +
                (modelDisabled ? "" : '<button type="button" class="combo-caret" title="展开模型列表" data-pick-model="' + rIdx + ':' + cIdx + '"><span class="caret-icon"></span></button>') +
              '</div>' +
              (modelDisabled ? "" : '<button type="button" class="btn btn-field" title="按需从本机 Orca 查询该 Agent 真实可选模型" data-fetch-models="' + rIdx + ':' + cIdx + '">查模型</button>') +
            '</div>' +
          '</div>';

          // 5. 思考等级
          const isSuffixEffort = Boolean(cap?.effortInModelSuffix);
          const suffixEffortVal = isSuffixEffort ? extractEffortSuffix(c.model) : "";
          html += '<div class="cell" data-effort-cell="' + rIdx + ':' + cIdx + '"><div class="cell-label">思考等级</div>';
          if (effortDisabled) {
            html += '<button type="button" class="picker-btn" disabled><span class="picker-btn-text">不支持</span><span class="picker-btn-arrow"><span class="caret-icon"></span></span></button>';
          } else if (isSuffixEffort) {
            html += '<button type="button" class="picker-btn" title="Antigravity 思考等级拼在模型后缀，落盘时 effort 留空" data-pick-effort="' + rIdx + ':' + cIdx + '">' +
              '<span class="picker-btn-text">' + escapeHtml(suffixEffortVal ? ("后缀: " + suffixEffortVal) : "随模型后缀") + '</span>' +
              '<span class="picker-btn-arrow"><span class="caret-icon"></span></span>' +
            '</button>';
          } else if (effortLevels && effortLevels.length > 0) {
            html += '<button type="button" class="picker-btn" data-pick-effort="' + rIdx + ':' + cIdx + '">' +
              '<span class="picker-btn-text">' + escapeHtml(c.effort || "默认") + '</span>' +
              '<span class="picker-btn-arrow"><span class="caret-icon"></span></span>' +
            '</button>';
          } else {
            html += '<input type="text" class="control-input" value="' + escapeHtml(c.effort || "") + '" placeholder="默认" autocomplete="off" spellcheck="false" data-cand-input="' + rIdx + ':' + cIdx + ':effort" />';
          }
          html += '</div>';

          // 6. 载体
          html += '<div class="cell"><div class="cell-label">载体</div>' +
            '<button type="button" class="picker-btn" data-pick-surface="' + rIdx + ':' + cIdx + '">' +
              '<span class="picker-btn-text">' + escapeHtml(surfaceLabel(c.surface)) + '</span>' +
              '<span class="picker-btn-arrow"><span class="caret-icon"></span></span>' +
            '</button>' +
          '</div>';

          // 7. 默认启用 Skill
          html += '<div class="cell cell-skills"><div class="cell-label">默认启用 Skill</div>';
          if (isPrimary) {
            html += '<div data-skills-slot="' + rIdx + '">' + renderSkillsCellHtml(r, rIdx, isSecretary) + '</div>';
          } else {
            html += '<div class="muted-cell">共用本岗位 Skill</div>';
          }
          html += '</div>';

          html += '</div>'; // .role-grid

          // Sub-bar: full description + per-role governance & MD editor controls (primary row only)
          html += '<div class="role-desc">' +
            '<div class="role-desc-left"><span class="role-desc-tag">说明：</span><span>' + desc + '</span></div>';
          if (isPrimary) {
            html += '<div class="role-desc-actions">';
            if (!isSecretary) {
              html += '<button type="button" class="btn btn-sm" data-pick-writemode="' + rIdx + '">' + escapeHtml(writeModeLabel(r.write_claim_mode || "none")) + '</button>';
              html += '<button type="button" class="btn btn-sm" data-toggle-pd="' + rIdx + '">' + (r.primary_deputy_mode ? "主副: 开" : "主副: 关") + '</button>';
            }
            html += '<button type="button" class="btn btn-sm btn-soft" data-edit-role-md="' + rIdx + '">编辑职责 MD' + (hasRoleMd ? "" : "（待补全）") + '</button>';
            if (p.roles.length > 1) {
              html += '<button type="button" class="btn btn-sm btn-danger" data-del-role="' + rIdx + '">删角色</button>';
            }
            html += '</div>';
          }
          html += '</div>';
          html += '</div>'; // .role-row
        });
        html += '</div>'; // .role-group
      });

      html += '</div>'; // .roles-shell
      panel.innerHTML = html;

      // Wire top pack controls
      document.getElementById("packConfigureToggle").onchange = (e) => {
        p.configure = e.target.checked;
        renderScopeAndActivePack();
        renderTabs();
      };
      document.getElementById("packFreshToggle").onchange = (e) => { p.fresh_worker_per_task = e.target.checked; };
      document.getElementById("packKickoffToggle").onchange = (e) => { p.require_kickoff_confirmation = e.target.checked; };
      document.getElementById("packMultiPmToggle").onchange = (e) => { p.allow_multi_pm = e.target.checked; };
      document.getElementById("packWorktreeModeBtn").onclick = (e) => {
        const btn = e.currentTarget;
        const modeLabels = {
          ask: "ask（默认：开工确认表必问，动态选择）",
          off: "off（默认留在当前工作区，可单次指定新开）",
          auto: "auto（默认从基线新开临时工作区，可单次关闭）"
        };
        openSingleMenu({
          key: "twmode:" + p.pack_id,
          anchorEl: btn,
          title: "选择任务临时 Orca Worktree 模式",
          currentValue: p.task_worktree?.mode || "ask",
          minWidth: 280,
          options: [
            { value: "ask", label: "ask（开工必问，推荐）", sub: "开工确认表必带 Worktree 选择题，按轮次或按任务动态决定" },
            { value: "off", label: "off（默认当前工作区）", sub: "默认留在主控工作区，单任务可随时指定新开" },
            { value: "auto", label: "auto（默认新开临时工作区）", sub: "默认从基线分支懒创建临时 Orca Worktree，单任务可关闭" }
          ],
          onSelect: (val) => {
            p.task_worktree = { ...(p.task_worktree || { mode: "ask", base_branch: null }), mode: val };
            const span = btn.querySelector(".picker-btn-text");
            if (span) span.textContent = modeLabels[val] || val;
          }
        });
      };
      document.getElementById("packBaseBranchInput").oninput = (e) => {
        const val = e.target.value.trim();
        p.task_worktree = { ...(p.task_worktree || { mode: "ask", base_branch: null }), base_branch: val || null };
      };
      document.getElementById("packTitleInput").oninput = (e) => { p.title = e.target.value; };
      document.getElementById("packDescInput").oninput = (e) => { p.description = e.target.value; };
      document.getElementById("editOrchMdBtn").onclick = () => {
        openMdDrawer({
          title: "编辑总流程文档：" + p.pack_id + "/orchestration.md",
          subtitle: "定义角色入场顺序、是否设秘书、开窗软约定、阶段与交付规则",
          initialValue: p.orchestration_md || "",
          placeholder: "# " + (p.title || p.pack_id) + "\\n\\n写清本策略的协作流程（也可只写要点，交由 Agent 补全后审阅）...",
          onSave: (val) => {
            p.orchestration_md = val;
            renderPackPanel();
            showToast("已更新 " + p.pack_id + "/orchestration.md 到草稿", "ok");
          }
        });
      };
      document.getElementById("addRoleBtn").onclick = () => openAddRoleModal(p);
      const delPackBtn = document.getElementById("delCustomPackBtn");
      if (delPackBtn) {
        delPackBtn.onclick = () => {
          delete state.packs[p.pack_id];
          const remaining = Object.keys(state.packs);
          state.currentTab = remaining[0] || "";
          if (state.activePack === p.pack_id) state.activePack = remaining[0] || "";
          renderScopeAndActivePack();
          renderTabs();
          renderPackPanel({ preserveScroll: false });
          showToast("已移除自定义策略 " + p.pack_id, "info");
        };
      }

      // Wire per-role actions (write mode, primary-deputy toggle, role MD drawer, delete role)
      panel.querySelectorAll("[data-pick-writemode]").forEach((btn) => {
        btn.onclick = () => {
          const rIdx = Number(btn.dataset.pickWritemode);
          const r = p.roles[rIdx];
          openSingleMenu({
            key: "wm:" + p.pack_id + ":" + rIdx,
            anchorEl: btn,
            title: "选择 " + r.role + " 的写单签发权限",
            currentValue: r.write_claim_mode || "none",
            minWidth: 220,
            options: [
              { value: "none", label: "只读 / 不签发写单", sub: "仅可接单或只读协作，不可自行签发写单" },
              { value: "design_artifacts", label: "仅设计产物", sub: "可签发 docs/specs/tickets 等设计路径写单" },
              { value: "all", label: "全部代码（实施签发者）", sub: "可签发和释放项目实施写单" }
            ],
            onSelect: (val) => {
              r.write_claim_mode = val;
              btn.textContent = writeModeLabel(val);
            }
          });
        };
      });
      panel.querySelectorAll("[data-toggle-pd]").forEach((btn) => {
        btn.onclick = () => {
          const r = p.roles[Number(btn.dataset.togglePd)];
          r.primary_deputy_mode = !r.primary_deputy_mode;
          if (!r.primary_deputy_mode && r.candidates.length > 1) {
            r.candidates = [r.candidates[0]];
          }
          renderPackPanel();
        };
      });
      panel.querySelectorAll("[data-edit-role-md]").forEach((btn) => {
        btn.onclick = () => {
          const rIdx = Number(btn.dataset.editRoleMd);
          const r = p.roles[rIdx];
          openMdDrawer({
            title: "编辑岗位职责：" + p.pack_id + "/roles/" + r.role + ".md",
            subtitle: "定义该角色的具体职责、协作红线、输入输出与交接要求",
            initialValue: r.role_md || "",
            extraMetaHtml:
              '<div class="grid-2">' +
                '<div class="field-stack"><label>岗位名称</label><input type="text" class="control-input sans" id="drawerRoleTitle" value="' + escapeHtml(r.title || r.role) + '" /></div>' +
                '<div class="field-stack"><label>表格说明列简述</label><input type="text" class="control-input sans" id="drawerRoleSummary" value="' + escapeHtml(r.summary || "") + '" /></div>' +
              '</div>',
            placeholder: "# " + (r.title || r.role) + "\\n\\n描述该角色的职责、产出与红线（也可留空或写要点，提交后由 Agent 代写并交你审核）...",
            onSave: (val, bd) => {
              r.role_md = val;
              const tEl = bd.querySelector("#drawerRoleTitle");
              const sEl = bd.querySelector("#drawerRoleSummary");
              if (tEl && tEl.value.trim()) r.title = tEl.value.trim();
              if (sEl && sEl.value.trim()) r.summary = sEl.value.trim();
              renderPackPanel();
              showToast("已更新 roles/" + r.role + ".md 到草稿", "ok");
            }
          });
        };
      });
      panel.querySelectorAll("[data-del-role]").forEach((btn) => {
        btn.onclick = () => {
          const rIdx = Number(btn.dataset.delRole);
          if (p.roles.length <= 1) return;
          const removed = p.roles.splice(rIdx, 1)[0];
          renderPackPanel();
          showToast("已从草稿移除角色 " + (removed?.role || ""), "info");
        };
      });

      // Wire primary/deputy actions
      panel.querySelectorAll("[data-add-deputy]").forEach((btn) => {
        btn.onclick = () => {
          const r = p.roles[Number(btn.dataset.addDeputy)];
          const used = new Set(r.candidates.map((c) => c.candidate_id));
          let n = 1;
          while (used.has("deputy_" + n)) n++;
          const baseAgent = r.candidates[0]?.agent || getDefaultAgentId();
          r.candidates.push({ candidate_id: "deputy_" + n, agent: baseAgent, model: null, effort: null, surface: null });
          renderPackPanel();
        };
      });
      panel.querySelectorAll("[data-del-deputy]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.delDeputy.split(":").map(Number);
          const r = p.roles[rIdx];
          if (r.candidates.length > 1) { r.candidates.splice(cIdx, 1); renderPackPanel(); }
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

      // Wire state, agent, model, effort, surface, skill pickers
      panel.querySelectorAll("[data-pick-state]").forEach((btn) => {
        btn.onclick = () => {
          const rIdx = Number(btn.dataset.pickState);
          const r = p.roles[rIdx];
          const curVal = !r.enabled ? "disabled" : (r.default_active ? "default_active" : "on_demand");
          openSingleMenu({
            key: "state:" + p.pack_id + ":" + rIdx,
            anchorEl: btn,
            currentValue: curVal,
            minWidth: 170,
            options: [
              { value: "default_active", label: "默认激活", sub: "开工时默认拉起" },
              { value: "on_demand", label: "按需启用", sub: "需要时再拉起" },
              { value: "disabled", label: "已禁用", sub: "本策略不启用" }
            ],
            onSelect: (val) => {
              if (val === "disabled") { r.enabled = false; r.default_active = false; }
              else if (val === "default_active") { r.enabled = true; r.default_active = true; }
              else { r.enabled = true; r.default_active = false; }
              btn.querySelector(".picker-btn-text").textContent = roleStateLabel(r);
            }
          });
        };
      });

      panel.querySelectorAll("[data-pick-agent]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.pickAgent.split(":").map(Number);
          const cand = p.roles[rIdx].candidates[cIdx];
          const comboAnchor = panel.querySelector('[data-agent-combo="' + rIdx + ':' + cIdx + '"]') || btn;
          openSingleMenu({
            key: "agent:" + p.pack_id + ":" + rIdx + ":" + cIdx,
            anchorEl: comboAnchor,
            title: "选择本机已装 Agent",
            currentValue: cand.agent || "",
            minWidth: 230,
            options: getAgentOptions(),
            onSelect: (val) => {
              const changed = cand.agent !== val;
              cand.agent = val;
              if (changed) {
                const cap = getAgentCap(val);
                if (cap && cap.launchModel === "none") { cand.model = null; cand.effort = null; }
                else if (cap && cap.effortInModelSuffix) {
                  if (cand.model && cand.effort && !extractEffortSuffix(cand.model)) {
                    cand.model = applyEffortSuffixToModel(cand.model, cand.effort);
                  }
                  cand.effort = null;
                }
                else if (cap && Array.isArray(cap.effortLevels) && cap.effortLevels.length === 0) { cand.effort = null; }
                renderPackPanel();
              }
            }
          });
        };
      });

      panel.querySelectorAll("[data-cand-input]").forEach((inp) => {
        const [rIdxStr, cIdxStr, field] = inp.dataset.candInput.split(":");
        const rIdx = Number(rIdxStr);
        const cIdx = Number(cIdxStr);
        const cand = p.roles[rIdx].candidates[cIdx];
        let prevAgent = cand.agent;

        inp.addEventListener("input", () => {
          const val = inp.value.trim();
          if (field === "agent") {
            cand.agent = val;
            const warnEl = panel.querySelector('[data-agent-warn="' + rIdx + ':' + cIdx + '"]');
            if (warnEl) {
              const cap = getAgentCap(val);
              const unk = val && !cap;
              const uninst = val && cap && installedSet && !installedSet.has(val);
              warnEl.innerHTML = unk
                ? '<div class="agent-warn">未识别 Agent，保存后由模型核对</div>'
                : (uninst ? '<div class="agent-warn">本机未检测到已装此 Agent</div>' : "");
            }
          } else if (field === "model") {
            cand.model = val || null;
            if (getAgentCap(cand.agent)?.effortInModelSuffix) {
              cand.effort = null;
              syncSuffixEffortButton(panel, rIdx, cIdx, cand);
            }
          } else if (field === "effort") {
            cand.effort = val || null;
          }
        });

        if (field === "agent") {
          inp.addEventListener("blur", () => {
            const val = inp.value.trim();
            if (val !== prevAgent) {
              const oldCap = getAgentCap(prevAgent);
              const newCap = getAgentCap(val);
              prevAgent = val;
              const oldModelOff = Boolean(oldCap && oldCap.launchModel === "none");
              const newModelOff = Boolean(newCap && newCap.launchModel === "none");
              const oldEffSig = Array.isArray(oldCap?.effortLevels) ? oldCap.effortLevels.join(",") : "*";
              const newEffSig = Array.isArray(newCap?.effortLevels) ? newCap.effortLevels.join(",") : "*";
              if (newModelOff) { cand.model = null; cand.effort = null; }
              else if (newCap && Array.isArray(newCap.effortLevels) && newCap.effortLevels.length === 0) { cand.effort = null; }
              if (oldModelOff !== newModelOff || oldEffSig !== newEffSig) {
                setTimeout(() => { if (!floatState.open) renderPackPanel(); }, 150);
              }
            }
          });
        }
      });

      panel.querySelectorAll("[data-pick-model]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.pickModel.split(":").map(Number);
          const cand = p.roles[rIdx].candidates[cIdx];
          const agentId = String(cand.agent || "").trim();
          const comboAnchor = panel.querySelector('[data-model-combo="' + rIdx + ':' + cIdx + '"]') || btn;
          if (!state.modelsCache[agentId]) {
            const fetchBtn = panel.querySelector('[data-fetch-models="' + rIdx + ':' + cIdx + '"]');
            if (fetchBtn) { fetchAndOpenModels(panel, p, rIdx, cIdx, fetchBtn); return; }
          }
          openModelPickerFor(panel, p, rIdx, cIdx, comboAnchor);
        };
      });
      panel.querySelectorAll("[data-fetch-models]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.fetchModels.split(":").map(Number);
          fetchAndOpenModels(panel, p, rIdx, cIdx, btn);
        };
      });

      panel.querySelectorAll("[data-pick-effort]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.pickEffort.split(":").map(Number);
          const cand = p.roles[rIdx].candidates[cIdx];
          const cap = getAgentCap(cand.agent);
          const levels = Array.isArray(cap?.effortLevels) ? cap.effortLevels : [];
          if (cap?.effortInModelSuffix) {
            const curSuffix = extractEffortSuffix(cand.model);
            const opts = [
              { value: "", label: "不带后缀", sub: "移除模型末尾等级后缀（effort 始终留空）" },
              ...levels.map((lv) => ({ value: lv, label: lv, sub: "自动拼到模型末尾，如 -"+lv+"（effort 留空）", mono: true }))
            ];
            openSingleMenu({
              key: "effort:" + p.pack_id + ":" + rIdx + ":" + cIdx,
              anchorEl: btn,
              title: "Antigravity 思考等级（拼入模型后缀）",
              currentValue: curSuffix,
              minWidth: 230,
              options: opts,
              onSelect: (val) => {
                if (val && !String(cand.model || "").trim()) {
                  showToast("请先选择或填写 Antigravity 模型，再追加思考等级后缀", "error");
                  return;
                }
                if (String(cand.model || "").trim()) {
                  cand.model = applyEffortSuffixToModel(cand.model, val);
                  const modelInp = panel.querySelector('[data-cand-input="' + rIdx + ':' + cIdx + ':model"]');
                  if (modelInp) modelInp.value = cand.model || "";
                }
                cand.effort = null;
                syncSuffixEffortButton(panel, rIdx, cIdx, cand);
                if (val && cand.model) {
                  showToast("已将思考等级拼入模型后缀：" + cand.model + "（effort 保持为空）", "ok");
                }
              }
            });
            return;
          }
          const opts = [
            { value: "", label: "默认", sub: "沿用 CLI/模型默认" },
            ...levels.map((lv) => ({ value: lv, label: lv, mono: true }))
          ];
          if (cand.effort && !levels.includes(cand.effort)) {
            opts.push({ value: cand.effort, label: cand.effort, sub: "当前自定义值", mono: true });
          }
          openSingleMenu({
            key: "effort:" + p.pack_id + ":" + rIdx + ":" + cIdx,
            anchorEl: btn,
            currentValue: cand.effort || "",
            minWidth: 150,
            options: opts,
            onSelect: (val) => {
              cand.effort = val || null;
              btn.querySelector(".picker-btn-text").textContent = cand.effort || "默认";
            }
          });
        };
      });

      panel.querySelectorAll("[data-pick-surface]").forEach((btn) => {
        btn.onclick = () => {
          const [rIdx, cIdx] = btn.dataset.pickSurface.split(":").map(Number);
          const cand = p.roles[rIdx].candidates[cIdx];
          openSingleMenu({
            key: "surface:" + p.pack_id + ":" + rIdx + ":" + cIdx,
            anchorEl: btn,
            currentValue: cand.surface || "",
            minWidth: 180,
            options: [
              { value: "", label: "跟随 Orca", sub: "按 Orca 默认模式启动" },
              { value: "chat", label: "chat", sub: "Orca 原生聊天界面", mono: true },
              { value: "terminal", label: "terminal", sub: "Orca 终端 CLI", mono: true }
            ],
            onSelect: (val) => {
              cand.surface = val || null;
              btn.querySelector(".picker-btn-text").textContent = surfaceLabel(cand.surface);
            }
          });
        };
      });

      p.roles.forEach((_, rIdx) => bindSkillsCellEvents(panel, p, rIdx));
      if (preserveScroll) window.scrollTo(0, savedScrollY);
    }

    function showDone({ cancelled, draftFile, validation }) {
      closeFloatingMenu();
      closeMdDrawer();
      closeModal();
      state.closed = true;
      document.getElementById("appWrap").style.display = "none";
      document.getElementById("footerBar").style.display = "none";
      const overlay = document.getElementById("doneOverlay");
      overlay.className = "done-overlay visible" + (cancelled ? " cancelled" : "");
      if (cancelled) {
        overlay.innerHTML =
          "<h2>已取消本次配置</h2>" +
          "<p style='color:var(--muted);'>未写入任何正式策略，临时本地服务端口已自动关闭。你可以直接关闭此标签页。</p>";
        return;
      }
      const warnCount = (validation?.errors?.length || 0) + (validation?.warnings?.length || 0);
      const issueHtml = warnCount > 0
        ? "<p style='color:var(--amber);'>预检标记了 " + warnCount + " 条待核对或待 Agent 补全项（会话内 Agent 读取草稿后会补全/核对并交你审核后再发布）：</p>" +
          "<ul>" +
          [...(validation.errors || []), ...(validation.warnings || [])]
            .map((item) => "<li style='font-size:12px;margin:3px 0;'>" + escapeHtml(item.message) + "</li>").join("") +
          "</ul>"
        : "<p style='color:var(--green);'>基础格式预检通过，等待会话内 Agent 复核并正式发布到 <code>.agents/orca-team/orchestrations/</code>。</p>";
      overlay.innerHTML =
        "<h2>草稿已暂存，临时服务端口已自动关闭</h2>" +
        issueHtml +
        "<p style='color:var(--muted);'>草稿文件位置：</p>" +
        "<pre>" + escapeHtml(draftFile) + "</pre>" +
        "<p>请回到 Agent 会话回复：<strong>「已填好，请检验并发布」</strong>，随后可关闭此标签页。</p>";
    }

    function tickTimer() {
      const badge = document.getElementById("timerBadge");
      if (state.closed) return;
      if (!state.expiresAt) {
        badge.textContent = "无倒计时 · 手动提交或取消后关闭";
        return;
      }
      const remain = Math.max(0, Math.floor((state.expiresAt - Date.now()) / 1000));
      const mm = String(Math.floor(remain / 60)).padStart(2, "0");
      const ss = String(remain % 60).padStart(2, "0");
      badge.textContent = "自动关闭：" + mm + ":" + ss;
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
          is_preset_template: Boolean(p.is_preset_template),
          is_custom: Boolean(p.is_custom),
          configure: Boolean(p.configure_selected),
          fresh_worker_per_task: Boolean(p.fresh_worker_per_task),
          require_kickoff_confirmation: p.require_kickoff_confirmation !== false,
          allow_multi_pm: Boolean(p.allow_multi_pm),
          task_worktree: {
            mode: String(p.task_worktree?.mode || "ask"),
            base_branch: p.task_worktree?.base_branch ? String(p.task_worktree.base_branch).trim() : null
          },
          orchestration_md: p.orchestration_md || "",
          roles: (p.roles || []).map((r) => ({
            role: r.role,
            title: r.title,
            summary: r.summary,
            primary_deputy_mode: Boolean(r.primary_deputy_mode),
            write_claim_mode: r.write_claim_mode || "none",
            user_facing: Boolean(r.user_facing),
            enabled: r.enabled !== false,
            default_active: Boolean(r.default_active),
            default_skills: [...(r.default_skills || [])],
            role_md: r.role_md || "",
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

      const hint = document.getElementById("installedAgentsHint");
      if (Array.isArray(data.installed_agents) && data.installed_agents.length > 0) {
        hint.textContent = "本机 Orca 已装 Agent：" + data.installed_agents.map((a) => a.id).join("、");
      } else {
        hint.textContent = "未连接 Orca 宿主，仍可直接选择官方 Agent ID；保存草稿后由会话内 Agent 核对。";
      }

      document.getElementById("draftPathNote").textContent = "临时草稿：" + (data.draft_file || "");

      renderScopeAndActivePack();
      renderTabs();
      renderPackPanel({ preserveScroll: false });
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
            box.className = "issues visible ok-box";
            box.innerHTML = "<strong>预检通过，未发现错误或拼写警告。</strong>";
            showToast("预检通过，无错误", "ok");
          } else {
            window.scrollTo({ top: 0, behavior: "smooth" });
          }
        } catch (err) {
          showToast("预检失败：" + err.message, "error");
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
          showToast("保存草稿失败：" + err.message, "error");
          btn.disabled = false;
          btn.textContent = "暂存草稿并关闭服务";
        }
      };

      document.getElementById("cancelBtn").onclick = async () => {
        try { await apiFetch("/api/cancel", { method: "POST" }); } catch { /* ignore */ }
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
