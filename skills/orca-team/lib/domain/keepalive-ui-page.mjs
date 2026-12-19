// Self-contained Orca Team Local Management Web UI (no external CDNs, no fake data).
// Provides three primary views: (1) Teams & Members, (2) Cache Keepalive, (3) Maintenance & Logs.
// Communicates solely with the embedded loopback daemon API via same-origin CSRF token.

export function renderKeepaliveUiHtml({ csrfToken }) {
  const safeTokenJson = JSON.stringify(String(csrfToken || ""));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Orca Team 本地管理台</title>
  <style>
    :root {
      --bg: #0f1117;
      --panel: #161a23;
      --panel-2: #1c2230;
      --panel-3: #22293a;
      --border: #2a3245;
      --border-strong: #3d4a66;
      --text: #e8edf7;
      --muted: #adb8ce;
      --muted-2: #92a0bc;
      --accent: #3164df;
      --accent-hover: #4274eb;
      --accent-text: #8bb0ff;
      --accent-soft: rgba(91, 140, 255, 0.16);
      --cyan: #5cc8ff;
      --cyan-bg: rgba(56, 189, 248, 0.14);
      --green: #42ce7d;
      --green-bg: rgba(56, 193, 114, 0.14);
      --amber: #f7ba54;
      --amber-bg: rgba(245, 176, 65, 0.16);
      --red: #ff8e8e;
      --red-solid: #c83737;
      --red-solid-hover: #dc4242;
      --red-bg: rgba(241, 106, 106, 0.16);
      --radius: 10px;
      --shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(91, 140, 255, 0.16);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { min-height: 100%; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.5;
      overflow-x: hidden;
    }
    code, .mono { font-family: var(--mono); font-size: 12px; }
    ::placeholder { color: var(--muted-2); opacity: 1; }
    .nums { font-variant-numeric: tabular-nums; }
    .wrap {
      max-width: 1380px;
      margin: 0 auto;
      padding: 16px 20px 64px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 12px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand h1 {
      margin: 0;
      font-size: 17px;
      font-weight: 600;
      letter-spacing: 0.2px;
    }
    .nav-tabs {
      display: flex;
      align-items: center;
      gap: 4px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
      overflow-x: auto;
    }
    .nav-tab {
      position: relative;
      border: none;
      border-bottom: 2px solid transparent;
      border-radius: 6px 6px 0 0;
      background: transparent;
      color: var(--muted);
      padding: 9px 14px 10px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: color 0.14s ease, background 0.14s ease, border-color 0.14s ease;
    }
    .nav-tab:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.03);
      border-color: transparent;
    }
    .nav-tab.active {
      color: var(--text);
      font-weight: 600;
      border-bottom-color: var(--accent-text);
      background: rgba(91, 140, 255, 0.08);
    }
    .tab-badge {
      font-family: var(--mono);
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--muted);
    }
    .tab-badge.ok { background: var(--green-bg); color: var(--green); }
    .tab-badge.warn { background: var(--amber-bg); color: var(--amber); }
    .tab-badge.err { background: var(--red-bg); color: var(--red); }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
      white-space: nowrap;
    }
    .pill.ok { color: var(--green); background: var(--green-bg); border-color: rgba(56, 193, 114, 0.3); }
    .pill.warn { color: var(--amber); background: var(--amber-bg); border-color: rgba(245, 176, 65, 0.35); }
    .pill.err { color: var(--red); background: var(--red-bg); border-color: rgba(241, 106, 106, 0.35); }
    .pill.accent { color: var(--accent-text); background: var(--accent-soft); border-color: rgba(91, 140, 255, 0.35); }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.06);
      font-size: 11.5px;
      color: var(--muted);
      white-space: nowrap;
    }
    .chip.accent { color: var(--accent-text); background: var(--accent-soft); }
    .chip.ok { color: var(--green); background: var(--green-bg); }
    .chip.warn { color: var(--amber); background: var(--amber-bg); }
    .chip.err { color: var(--red); background: var(--red-bg); }
    .chip.cyan { color: var(--cyan); background: var(--cyan-bg); }
    .chip-btn {
      border: none;
      padding: 2px 8px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.06);
      font-size: 11.5px;
      color: var(--muted);
      cursor: pointer;
    }
    .chip-btn:hover { background: rgba(255, 255, 255, 0.11); color: var(--text); }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
      background: var(--muted-2);
      flex-shrink: 0;
    }
    .dot.green { background: var(--green); }
    .dot.amber { background: var(--amber); }
    .dot.red { background: var(--red); }
    .dot.blue { background: var(--accent-text); }
    .dot.cyan { background: var(--cyan); }
    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    button {
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      padding: 6px 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
      white-space: nowrap;
    }
    button:hover:not(:disabled) { background: var(--panel-3); border-color: var(--border-strong); }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--accent-text);
      outline-offset: 1px;
    }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
    button.warn-btn { background: var(--amber-bg); border-color: rgba(245, 176, 65, 0.45); color: var(--amber); }
    button.warn-btn:hover:not(:disabled) { background: rgba(245, 176, 65, 0.24); }
    button.danger-btn { background: var(--red-bg); border-color: rgba(241, 106, 106, 0.45); color: #ffb3b3; }
    button.danger-btn:hover:not(:disabled) { background: rgba(241, 106, 106, 0.24); }
    button.danger-solid { background: var(--red-solid); border-color: var(--red-solid); color: #fff; }
    button.danger-solid:hover:not(:disabled) { background: var(--red-solid-hover); border-color: var(--red-solid-hover); }
    button.cyan-btn { background: var(--cyan-bg); border-color: rgba(56, 189, 248, 0.4); color: var(--cyan); }
    button.cyan-btn:hover:not(:disabled) { background: rgba(56, 189, 248, 0.22); }
    button.ghost { background: transparent; border-color: transparent; color: var(--muted); padding: 4px 8px; }
    button.ghost:hover:not(:disabled) { color: var(--text); background: var(--panel-2); border-color: var(--border); }
    button.sm { padding: 4px 9px; font-size: 12px; }

    .banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-radius: var(--radius);
      margin-bottom: 14px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .banner.warn { background: var(--amber-bg); border-color: rgba(245, 176, 65, 0.4); color: #ffd78c; }
    .banner.err { background: var(--red-bg); border-color: rgba(241, 106, 106, 0.4); color: #ffb3b3; }

    .view-panel { display: none; }
    .view-panel.active { display: block; }

    .summary-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 6px 2px 14px;
      border-bottom: 1px solid rgba(42, 50, 69, 0.65);
      margin-bottom: 18px;
      flex-wrap: wrap;
    }
    .metric-group {
      display: flex;
      align-items: center;
      gap: 26px;
      flex-wrap: wrap;
    }
    .metric {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .metric-label { font-size: 11px; color: var(--muted); }
    .metric-val { font-size: 16px; font-weight: 600; color: var(--text); }
    .metric-val.warn-text { color: var(--amber); }
    .metric-val.ok-text { color: var(--green); }
    .metric-sub { font-size: 11px; color: var(--muted-2); font-weight: 400; margin-left: 4px; }
    .policy-summary {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--muted);
    }

    .section { margin-bottom: 22px; }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .section-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 14px;
      font-weight: 600;
      color: var(--text);
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }
    .card.active-focus { border-color: rgba(56, 193, 114, 0.35); }
    .card.paused-focus { border-color: rgba(245, 176, 65, 0.4); }
    .card.ghost-card { border-color: rgba(241, 106, 106, 0.34); }

    .table-wrap { width: 100%; overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 720px;
    }
    th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      color: var(--muted);
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.015);
      white-space: nowrap;
    }
    td {
      padding: 9px 12px;
      border-bottom: 1px solid rgba(42, 50, 69, 0.52);
      vertical-align: middle;
    }
    tr:last-child td { border-bottom: none; }
    tr.dimmed td { background: rgba(11, 13, 18, 0.28); }
    tr.dimmed .member-name { color: var(--muted); }
    tr:hover td { background: rgba(255, 255, 255, 0.02); }

    .subgroup {
      border-top: 1px solid rgba(42, 50, 69, 0.65);
    }
    .subgroup:first-child { border-top: none; }
    .subgroup-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 14px;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
      background: rgba(255, 255, 255, 0.02);
    }
    .subgroup.online .subgroup-head { border-left: 3px solid var(--green); }
    .subgroup.zombie .subgroup-head { border-left: 3px solid var(--amber); background: rgba(245, 176, 65, 0.05); color: #f6cb78; }
    .subgroup.unmanaged .subgroup-head { border-left: 3px solid var(--cyan); background: rgba(56, 189, 248, 0.05); color: #8ad8ff; }

    .member-cell { display: flex; flex-direction: column; gap: 2px; }
    .member-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .member-name { font-weight: 600; color: var(--text); }
    .role-tag {
      font-family: var(--mono);
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.07);
      color: var(--muted);
    }
    .role-tag.router { color: #bdd0ff; background: var(--accent-soft); }
    .role-tag.pm { color: #8fe8b3; background: var(--green-bg); }
    .sub-line { font-size: 11.5px; color: var(--muted-2); }
    .title-clip {
      max-width: 340px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      display: inline-block;
      vertical-align: bottom;
    }

    .status-cell {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      white-space: nowrap;
    }
    .progress-wrap { display: flex; flex-direction: column; gap: 4px; min-width: 132px; }
    .progress-bar {
      width: 100%;
      height: 5px;
      border-radius: 99px;
      background: var(--panel-3);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      background: var(--accent);
      border-radius: 99px;
      transition: width 0.25s ease;
    }
    .progress-fill.soon { background: var(--amber); }
    .progress-fill.due { background: var(--green); }

    .row-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      justify-content: flex-end;
      flex-wrap: nowrap;
    }
    .min-input-wrap {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 2px 6px;
    }
    .min-input-wrap input {
      width: 46px;
      border: none;
      background: transparent;
      color: var(--text);
      font-family: var(--mono);
      font-size: 12px;
      text-align: right;
      padding: 2px 0;
    }
    .min-input-wrap input:focus { outline: none; }
    .min-input-wrap span { font-size: 11px; color: var(--muted-2); }

    /* Accessible CSS switch */
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      cursor: pointer;
      user-select: none;
      gap: 6px;
    }
    .switch input { position: absolute; opacity: 0; width: 0; height: 0; }
    .switch-track {
      width: 34px;
      height: 19px;
      border-radius: 999px;
      background: var(--panel-3);
      border: 1px solid var(--border-strong);
      position: relative;
      transition: background 0.16s ease, border-color 0.16s ease;
      flex-shrink: 0;
    }
    .switch-track::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 13px;
      height: 13px;
      border-radius: 50%;
      background: var(--muted);
      transition: transform 0.16s ease, background 0.16s ease;
    }
    .switch input:checked + .switch-track {
      background: rgba(56, 193, 114, 0.25);
      border-color: var(--green);
    }
    .switch input:checked + .switch-track::after {
      transform: translateX(15px);
      background: var(--green);
    }
    .switch input:disabled + .switch-track { opacity: 0.45; cursor: not-allowed; }
    .switch-label { font-size: 12px; color: var(--muted); }

    .filter-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .search-input {
      background: var(--panel);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 7px;
      padding: 6px 10px;
      font-size: 12px;
      width: 240px;
    }
    .filter-btn.active {
      background: var(--accent-soft);
      border-color: rgba(91, 140, 255, 0.45);
      color: var(--accent-text);
    }

    .team-list { display: flex; flex-direction: column; gap: 14px; }
    .team-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .team-id { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .team-repo { font-size: 12px; color: var(--muted-2); font-weight: 500; }
    .team-name { font-size: 14px; font-weight: 600; color: var(--text); }
    .team-path {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted-2);
      max-width: 440px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .fed-strip {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding: 8px 14px;
      background: rgba(255, 255, 255, 0.015);
      border-bottom: 1px solid rgba(42, 50, 69, 0.65);
    }

    .ghost-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      border-bottom: 1px solid rgba(42, 50, 69, 0.55);
      flex-wrap: wrap;
    }
    .ghost-row:last-child { border-bottom: none; }

    .empty { padding: 24px 16px; text-align: center; color: var(--muted); }
    .empty p { margin: 4px 0 12px; font-size: 12px; color: var(--muted-2); }

    .log-pre {
      margin: 0;
      padding: 12px 14px;
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.55;
      color: var(--muted);
      background: #0b0d12;
      max-height: 360px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
      background: var(--panel-2);
    }

    /* Slide-over Settings Drawer & Modals */
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(5, 7, 11, 0.66);
      z-index: 90;
      display: none;
    }
    .backdrop.open { display: block; }
    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(560px, 100vw);
      background: var(--panel);
      border-left: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
      z-index: 100;
      display: none;
      flex-direction: column;
    }
    .drawer.open { display: flex; }
    .drawer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
    }
    .drawer-head h2 { margin: 0; font-size: 15px; font-weight: 600; }
    .drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .drawer-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 18px;
      border-top: 1px solid var(--border);
      background: var(--panel-2);
    }
    .field { display: flex; flex-direction: column; gap: 6px; }
    .field label { font-size: 12px; font-weight: 600; color: var(--text); }
    .field-hint { font-size: 11px; color: var(--muted-2); }
    .field input[type="text"], .field input[type="number"], .field select, .field textarea {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 7px;
      color: var(--text);
      padding: 7px 10px;
      font-family: inherit;
      font-size: 12.5px;
      width: 100%;
    }
    .field textarea { min-height: 68px; resize: vertical; line-height: 1.45; }
    .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .agent-rows { display: flex; flex-direction: column; gap: 8px; }
    .agent-row {
      display: grid;
      grid-template-columns: minmax(110px, 1fr) auto 86px auto;
      gap: 8px;
      align-items: center;
      padding: 8px 10px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .seg {
      display: inline-flex;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 2px;
      gap: 2px;
    }
    .seg button {
      border: none;
      background: transparent;
      padding: 3px 7px;
      font-size: 11px;
      border-radius: 4px;
      color: var(--muted);
    }
    .seg button.active { background: var(--panel-3); color: var(--text); }
    .seg button.active.on { background: var(--green-bg); color: var(--green); }
    .seg button.active.off { background: var(--red-bg); color: var(--red); }
    .seg button.active.inh { background: var(--accent-soft); color: var(--accent-text); }

    .modal {
      position: fixed;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: min(500px, 94vw);
      max-height: 86vh;
      overflow-y: auto;
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      box-shadow: var(--shadow);
      z-index: 110;
      display: none;
      padding: 18px;
    }
    .modal.open { display: block; }
    .modal h3 { margin: 0 0 6px; font-size: 15px; }
    .modal p { margin: 0 0 12px; font-size: 12.5px; color: var(--muted); line-height: 1.55; }
    .modal-box {
      padding: 10px 12px;
      border-radius: 8px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      margin-bottom: 12px;
      font-size: 12px;
    }
    .modal-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 12px;
      max-height: 260px;
      overflow-y: auto;
    }
    .radio-card {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 9px 11px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      cursor: pointer;
    }
    .radio-card:hover { border-color: var(--border-strong); }
    .radio-card.selected { border-color: var(--accent-text); background: rgba(91, 140, 255, 0.11); }
    .radio-card input { margin-top: 3px; }
    .task-list {
      margin: 6px 0 0;
      padding-left: 18px;
      color: var(--muted);
      font-size: 12px;
    }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }

    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      max-width: 440px;
      padding: 10px 14px;
      border-radius: 8px;
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
      font-size: 12.5px;
      color: var(--text);
      z-index: 120;
      opacity: 0;
      transform: translateY(8px);
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .toast.ok { border-color: rgba(56, 193, 114, 0.5); }
    .toast.err { border-color: rgba(241, 106, 106, 0.55); color: #ffb3b3; }

    @media (max-width: 720px) {
      .wrap { padding: 12px; }
      .grid-2 { grid-template-columns: 1fr; }
      .agent-row { grid-template-columns: 1fr; }
      .search-input { width: 100%; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <h1>Orca Team 本地管理台</h1>
        <span id="hostBadge" class="pill"><span class="dot"></span>检测 Orca…</span>
        <span id="daemonBadge" class="pill"><span class="dot"></span>后台加载中…</span>
        <span id="updatedBadge" class="pill mono">--</span>
      </div>
      <div class="actions">
        <button id="pauseBtn" type="button">暂停全局保活</button>
        <button id="configBtn" type="button" class="primary">保活规则设置</button>
        <button id="refreshBtn" type="button">刷新</button>
      </div>
    </header>

    <nav class="nav-tabs" role="tablist" aria-label="管理台视图">
      <button id="tab-teams" type="button" class="nav-tab active" role="tab" aria-selected="true" data-tab="teams">
        团队与成员 <span id="tabTeamsBadge" class="tab-badge nums">0</span>
      </button>
      <button id="tab-keepalive" type="button" class="nav-tab" role="tab" aria-selected="false" data-tab="keepalive">
        缓存保活 <span id="tabKeepaliveBadge" class="tab-badge nums">0</span>
      </button>
      <button id="tab-maintenance" type="button" class="nav-tab" role="tab" aria-selected="false" data-tab="maintenance">
        维护与日志 <span id="tabMaintBadge" class="tab-badge nums">0</span>
      </button>
    </nav>

    <div id="banners"></div>

    <!-- VIEW 1: Teams & Members (default) -->
    <main id="view-teams" class="view-panel active" role="tabpanel" aria-labelledby="tab-teams">
      <section class="summary-strip" aria-label="团队与实时状态摘要">
        <div class="metric-group">
          <div class="metric">
            <span class="metric-label">活跃团队</span>
            <span class="metric-val nums" id="mActiveTeams">-</span>
          </div>
          <div class="metric">
            <span class="metric-label">在线成员 / 手开窗口</span>
            <span class="metric-val ok-text nums" id="mOnlineSessions">-</span>
          </div>
          <div class="metric">
            <span class="metric-label">失联僵尸待清理</span>
            <span class="metric-val nums" id="mZombies">-</span>
          </div>
          <div class="metric">
            <span class="metric-label">正在保活</span>
            <span class="metric-val nums" id="mKeepaliveTop">-</span>
          </div>
        </div>
        <div class="filter-bar">
          <input id="teamSearchInput" class="search-input" type="search" placeholder="筛选团队、仓库、岗位、会话名…" />
          <button type="button" class="filter-btn active" data-team-filter="all">全部团队</button>
          <button type="button" class="filter-btn" data-team-filter="online">有在线窗口</button>
          <button type="button" class="filter-btn" data-team-filter="zombies">有失联待清</button>
          <button type="button" class="filter-btn" data-team-filter="unmanaged">有手开未编入</button>
        </div>
      </section>

      <section class="section" aria-label="活跃 Orca Team 团队">
        <div class="team-list" id="teamsManageContainer"></div>
      </section>

      <section id="ghostTeamsSection" class="section" style="display:none;" aria-label="幽灵团队（Orca 工作区已删除）">
        <div class="section-head">
          <div class="section-title">
            <span class="dot red"></span>
            <span>幽灵团队（Orca 工作区已删除）</span>
            <span class="pill err nums" id="ghostCountPill">0</span>
          </div>
          <span class="sub-line">这些目录在 Orca 中已不存在；清理仅删除 runtime 残留与保活状态，永久保留 session/ 历史日志</span>
        </div>
        <div class="card ghost-card" id="ghostTeamsContainer"></div>
      </section>

      <section id="otherWorkspacesSection" class="section" aria-label="其他普通 Orca 工作区">
        <div class="section-head">
          <div class="section-title">
            <span class="dot cyan"></span>
            <span>其他普通 Orca 工作区（未建立团队）</span>
            <span class="pill nums" id="otherActivePill">0</span>
          </div>
          <label class="switch" title="默认仅显示当前有活跃 Agent 窗口的普通工作区">
            <input id="showIdleWorkspacesToggle" type="checkbox" />
            <span class="switch-track"></span>
            <span class="switch-label" id="showIdleLabel">显示无活跃窗口的工作区</span>
          </label>
        </div>
        <div id="otherWorkspacesContainer"></div>
      </section>
    </main>

    <!-- VIEW 2: Cache Keepalive -->
    <main id="view-keepalive" class="view-panel" role="tabpanel" aria-labelledby="tab-keepalive">
      <section class="summary-strip" aria-label="保活状态摘要">
        <div class="metric-group">
          <div class="metric">
            <span class="metric-label">正在保活</span>
            <span class="metric-val nums" id="mKeepalive">-</span>
          </div>
          <div class="metric">
            <span class="metric-label">累计保活 Ping</span>
            <span class="metric-val nums" id="mPings">-</span>
          </div>
        </div>
        <div class="policy-summary" id="policySummary"></div>
      </section>

      <section class="section" aria-label="正在保活的成员">
        <div class="section-head">
          <div class="section-title">
            <span class="dot green" id="activeDot"></span>
            <span>正在保活的成员</span>
            <span class="pill nums" id="activeCountPill">0</span>
          </div>
          <div class="actions">
            <span class="sub-line">仅统计 Orca 中存在的活跃团队（已排除幽灵团队）</span>
            <button id="tickBtn" type="button" class="sm">立即巡检一次</button>
          </div>
        </div>
        <div class="card active-focus" id="activeCard">
          <div id="activeContainer"></div>
        </div>
      </section>

      <section class="section" aria-label="按团队保活策略覆盖">
        <div class="section-head">
          <div class="section-title">
            <span>按团队与成员保活策略</span>
            <span class="pill nums" id="kaTeamsCountPill">0</span>
          </div>
          <div class="filter-bar">
            <input id="kaSearchInput" class="search-input" type="search" placeholder="筛选团队、成员名、角色、工具…" />
            <button type="button" class="filter-btn active" data-ka-filter="all">全部</button>
            <button type="button" class="filter-btn" data-ka-filter="live">仅在线</button>
            <button type="button" class="filter-btn" data-ka-filter="active">保活中</button>
            <button type="button" class="filter-btn" data-ka-filter="overridden">有动态覆盖</button>
          </div>
        </div>
        <div class="team-list" id="kaTeamsContainer"></div>
      </section>
    </main>

    <!-- VIEW 3: Maintenance & Logs -->
    <main id="view-maintenance" class="view-panel" role="tabpanel" aria-labelledby="tab-maintenance">
      <section class="section" aria-label="失效任务工作树链接">
        <div class="section-head">
          <div class="section-title">
            <span class="dot amber"></span>
            <span>失效工作树链接（worktree-links.json）</span>
            <span class="pill nums" id="staleLinksPill">0</span>
          </div>
          <div class="actions">
            <span class="sub-line">仅清理链接索引，绝不删除任何本地 Git 工作树</span>
            <button id="pruneLinksBtn" type="button" class="warn-btn sm" disabled>一键清理失效链接</button>
          </div>
        </div>
        <div class="card" id="staleLinksContainer"></div>
      </section>

      <section class="section" aria-label="幽灵团队残留维护">
        <div class="section-head">
          <div class="section-title">
            <span class="dot red"></span>
            <span>幽灵团队残留目录</span>
            <span class="pill nums" id="maintGhostPill">0</span>
          </div>
        </div>
        <div class="card" id="maintGhostContainer"></div>
      </section>

      <section class="section" aria-label="后台进程与运行日志">
        <div class="section-head">
          <div class="section-title">
            <span>后台守护进程与操作日志</span>
            <span class="sub-line mono" id="logPathHint"></span>
          </div>
          <div class="actions">
            <button id="maintTickBtn" type="button" class="sm">立即巡检</button>
            <button id="maintRefreshBtn" type="button" class="sm">刷新日志</button>
          </div>
        </div>
        <div class="card">
          <div class="meta-grid" id="daemonMetaGrid"></div>
          <pre class="log-pre" id="logPre"></pre>
        </div>
      </section>
    </main>
  </div>

  <div id="backdrop" class="backdrop"></div>

  <!-- Global Keepalive Settings Drawer -->
  <aside id="configDrawer" class="drawer" aria-label="全局保活规则设置">
    <div class="drawer-head">
      <h2>全局保活规则设置</h2>
      <button id="closeDrawerBtn" type="button" class="ghost">关闭</button>
    </div>
    <div class="drawer-body">
      <div class="sub-line mono" id="configFilePath">~/.agents/orca-team/config.json</div>
      <div id="drawerError" class="banner err" style="display:none;margin-bottom:0;"></div>

      <div class="grid-2">
        <div class="field">
          <label for="cfgDefaultMinutes">全局默认间隔（分钟）</label>
          <input id="cfgDefaultMinutes" type="number" min="0" step="1" />
          <span class="field-hint">设为 0 表示关闭全局保活，仅单独配置的 Agent 生效</span>
        </div>
        <div class="field">
          <label for="cfgRoles">默认监控岗位（逗号分隔）</label>
          <input id="cfgRoles" type="text" placeholder="router, pm 或 *" />
          <span class="field-hint">默认 router, pm；填 * 表示全部岗位</span>
        </div>
      </div>

      <div class="field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <label>单 Agent 工具规则（优先级 &gt; 全局）</label>
          <div style="display:flex;gap:6px;align-items:center;">
            <input id="newAgentId" type="text" placeholder="工具名如 cursor" style="width:130px;padding:4px 8px;font-size:12px;" />
            <button id="addAgentBtn" type="button" class="sm">+ 添加工具</button>
          </div>
        </div>
        <span class="field-hint">覆盖：按指定分钟触发；继承(-1)：跟随全局默认分钟；关闭(0)：禁用该工具保活</span>
        <div id="agentRows" class="agent-rows"></div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label for="cfgPollSec">巡检周期（秒）</label>
          <input id="cfgPollSec" type="number" min="5" max="3600" step="1" />
        </div>
        <div class="field">
          <label for="cfgMaxPings">连续保活上限（次）</label>
          <input id="cfgMaxPings" type="number" min="0" step="1" />
          <span class="field-hint">0 表示不限；成员恢复真实工作后自动清零</span>
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label for="cfgUiPort">管理台监听端口（127.0.0.1）</label>
          <input id="cfgUiPort" type="number" min="0" max="65535" step="1" />
          <span class="field-hint">默认 18790；修改端口需重启守护进程生效</span>
        </div>
        <div class="field">
          <label for="cfgSubject">原生邮件主题</label>
          <input id="cfgSubject" type="text" />
        </div>
      </div>

      <div class="field">
        <label for="cfgPrompt">Ping 提示正文</label>
        <textarea id="cfgPrompt"></textarea>
      </div>
    </div>
    <div class="drawer-foot">
      <span class="sub-line">保存后会立即写入 config.json 并热生效</span>
      <div style="display:flex;gap:8px;">
        <button id="cancelDrawerBtn" type="button">取消</button>
        <button id="saveConfigBtn" type="button" class="primary">保存配置</button>
      </div>
    </div>
  </aside>

  <!-- Minutes Prompt Modal (Keepalive) -->
  <div id="minutesModal" class="modal" role="dialog" aria-modal="true" aria-label="设置单成员保活间隔">
    <h3 id="modalTitle">临时开启单成员保活</h3>
    <p id="modalDesc">该成员所属工具与全局默认当前均为 0（关闭），请指定保活间隔（分钟）：</p>
    <div class="field">
      <label for="modalMinutesInput">空闲触发间隔（分钟）</label>
      <input id="modalMinutesInput" type="number" min="1" step="1" value="55" />
    </div>
    <div class="modal-actions">
      <button id="modalCancelBtn" type="button">取消</button>
      <button id="modalConfirmBtn" type="button" class="primary">确认开启</button>
    </div>
  </div>

  <!-- Reclaim Offline Seat / Router Modal -->
  <div id="reclaimModal" class="modal" role="dialog" aria-modal="true" aria-label="认领回原席位">
    <h3>将在线窗口认领回失联席位</h3>
    <p>用于手动 <code>--resume</code> 或重启后终端句柄变化：保留原席位 ID、任务归属与保活个性化覆盖，且保护该手开窗口不被强关。</p>
    <div id="reclaimError" class="banner err" style="display:none;margin-bottom:10px;"></div>
    <div id="reclaimSessionInfo" class="modal-box"></div>
    <div class="field">
      <label>选择要接回的失联席位 / Router</label>
      <div id="reclaimChoices" class="modal-list"></div>
    </div>
    <div class="modal-actions">
      <button id="reclaimCancelBtn" type="button">取消</button>
      <button id="reclaimConfirmBtn" type="button" class="primary">确认认领回该席位</button>
    </div>
  </div>

  <!-- Join New Role / Bind Router Modal -->
  <div id="joinModal" class="modal" role="dialog" aria-modal="true" aria-label="编入团队岗位">
    <h3>将在线窗口编入团队岗位</h3>
    <p>以 <code>origin: joined</code> 方式安全编入团队，绝不会关闭你的现有窗口。</p>
    <div id="joinError" class="banner err" style="display:none;margin-bottom:10px;"></div>
    <div id="joinSessionInfo" class="modal-box"></div>
    <div class="field" style="margin-bottom:10px;">
      <label for="joinRoleSelect">目标岗位</label>
      <select id="joinRoleSelect"></select>
    </div>
    <div class="grid-2">
      <div class="field">
        <label for="joinTaskInput">关联任务 ID（可选）</label>
        <input id="joinTaskInput" type="text" placeholder="例如 t01 或留空" />
      </div>
      <div class="field">
        <label for="joinNameInput">显示名称（可选）</label>
        <input id="joinNameInput" type="text" placeholder="留空自动编号" />
      </div>
    </div>
    <div class="modal-actions">
      <button id="joinCancelBtn" type="button">取消</button>
      <button id="joinConfirmBtn" type="button" class="primary">确认编入团队</button>
    </div>
  </div>

  <!-- Generic Confirmation Modal (Ghost Cleanup, Unfinished Tasks, Logical Leave) -->
  <div id="confirmModal" class="modal" role="dialog" aria-modal="true" aria-label="操作确认">
    <h3 id="confirmTitle">确认操作</h3>
    <p id="confirmDesc"></p>
    <div id="confirmError" class="banner err" style="display:none;margin-bottom:10px;"></div>
    <div id="confirmDetail" class="modal-box" style="display:none;"></div>
    <div class="modal-actions">
      <button id="confirmCancelBtn" type="button">取消</button>
      <button id="confirmOkBtn" type="button" class="danger-solid">确认执行</button>
    </div>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script>
    const CSRF_TOKEN = ${safeTokenJson};
    const KNOWN_AGENTS = ["antigravity", "claude", "codex", "cursor", "opencode", "pi"];

    let currentSnapshot = null;
    let activeTab = "teams";
    let teamFilter = "all";
    let teamSearchQuery = "";
    let kaFilter = "all";
    let kaSearchQuery = "";
    let showIdleWorkspaces = false;
    const expandedFederated = new Set();

    let drawerOpen = false;
    let activeModal = null;
    let draftAgents = [];
    let pendingEnableTarget = null;
    let pendingReclaimCtx = null;
    let pendingJoinCtx = null;
    let pendingConfirmAction = null;
    let busyAction = false;
    let toastTimer = null;

    const $ = (id) => document.getElementById(id);

    function esc(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function showToast(msg, kind = "ok") {
      const el = $("toast");
      el.textContent = msg;
      el.className = "toast show " + kind;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.className = "toast"; }, 3400);
    }

    async function api(method, url, body = null) {
      const opts = {
        method,
        headers: { "X-Orca-Keepalive-Token": CSRF_TOKEN }
      };
      if (body !== null) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(url, opts);
      const data = await res.json().catch(() => ({ ok: false, error: { code: "ERR_BAD_JSON", message: "服务端返回非 JSON" } }));
      if (!res.ok || data.ok === false) {
        const code = data?.error?.code || ("ERR_HTTP_" + res.status);
        if (res.status === 403 && code === "ERR_FORBIDDEN_TOKEN") {
          showToast("后台服务已重启更新，正在自动重新加载页面…", "err");
          setTimeout(() => window.location.reload(), 550);
        }
        const err = new Error(data?.error?.message || ("请求失败 (" + res.status + ")"));
        err.code = code;
        err.details = data?.error?.details || null;
        throw err;
      }
      return data;
    }

    function fmtMinutes(min) {
      if (min == null || !Number.isFinite(min)) return "-";
      if (min < 1) return Math.round(min * 60) + "s";
      if (min < 60) return (Math.round(min * 10) / 10) + "m";
      const h = Math.floor(min / 60);
      const m = Math.round(min % 60);
      return h + "h " + m + "m";
    }

    function fmtClock(iso) {
      if (!iso) return "--";
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "--";
      return d.toLocaleTimeString([], { hour12: false });
    }

    function shortAddr(addr) {
      if (!addr) return "-";
      if (addr.length <= 26) return addr;
      return addr.slice(0, 14) + "…" + addr.slice(-8);
    }

    function liveStatusBadge(status) {
      switch (status) {
        case "working": return { dot: "blue", label: "工作中" };
        case "done": return { dot: "green", label: "空闲待命" };
        case "blocked": return { dot: "amber", label: "等待确认" };
        case "waiting": return { dot: "amber", label: "等待中" };
        case "sleeping": return { dot: "amber", label: "休眠中" };
        case "mismatch": return { dot: "red", label: "句柄/会话已漂移" };
        case "offline": return { dot: "red", label: "窗口已关闭" };
        default: return { dot: "", label: status || "未知" };
      }
    }

    function isWorkingStale(m) {
      if (m.live_status !== "working" || m.idle_minutes == null) return false;
      const staleThreshold = m.effective_minutes > 0 ? m.effective_minutes : 55;
      return m.idle_minutes >= staleThreshold;
    }

    function formatActivityHtml(m) {
      if (m.idle_minutes == null) return "刚同步";
      if (m.live_status === "working") {
        if (isWorkingStale(m)) {
          return '<span style="color:var(--amber);">状态停滞 ' + esc(fmtMinutes(m.idle_minutes)) + '</span>';
        }
        return m.idle_minutes < 1 ? "实时活跃" : ("最近活动 " + esc(fmtMinutes(m.idle_minutes)) + "前");
      }
      if (m.live_status === "blocked" || m.live_status === "waiting") {
        return "等待处理 " + esc(fmtMinutes(m.idle_minutes));
      }
      return "空闲 " + esc(fmtMinutes(m.idle_minutes));
    }

    function zombieReasonLabel(reason, rosterStatus) {
      if (rosterStatus === "unverified") return "核验失联 (unverified)";
      switch (reason) {
        case "terminal_not_live": return "终端窗口已关闭";
        case "terminal_sleeping": return "终端休眠";
        case "chat_not_live": return "聊天会话已离线";
        case "incarnation_mismatch": return "重启后 PTY 变更";
        case "session_mismatch": return "窗口会话已切换";
        default: return reason || "已失联";
      }
    }

    function policySourceLabel(source) {
      switch (source) {
        case "agent": return "工具覆盖";
        case "global": return "全局默认";
        case "global_inherited": return "继承全局";
        case "member_override": return "单成员自定义";
        case "member_enabled": return "单成员强制开";
        case "member_minutes_override": return "单成员分钟";
        case "member_disabled": return "单成员关闭";
        case "workspace_disabled": return "团队已关闭";
        case "agent_disabled": return "工具关闭(0)";
        case "global_disabled": return "全局未开启";
        case "role_not_monitored": return "非默认岗位";
        case "handoff_in_progress": return "交接中暂停";
        case "missing_minutes": return "缺少间隔";
        default: return source || "-";
      }
    }

    function switchTab(tab) {
      activeTab = tab;
      document.querySelectorAll(".nav-tab").forEach((btn) => {
        const isOn = btn.dataset.tab === tab;
        btn.classList.toggle("active", isOn);
        btn.setAttribute("aria-selected", isOn ? "true" : "false");
      });
      document.querySelectorAll(".view-panel").forEach((panel) => {
        panel.classList.toggle("active", panel.id === "view-" + tab);
      });
    }

    function showModalElement(modalId) {
      drawerOpen = false;
      activeModal = modalId;
      $("configDrawer").classList.remove("open");
      document.querySelectorAll(".modal").forEach((m) => m.classList.remove("open"));
      $("backdrop").classList.add("open");
      $(modalId).classList.add("open");
    }

    function closeAllOverlays() {
      drawerOpen = false;
      activeModal = null;
      pendingEnableTarget = null;
      pendingReclaimCtx = null;
      pendingJoinCtx = null;
      pendingConfirmAction = null;
      $("backdrop").classList.remove("open");
      $("configDrawer").classList.remove("open");
      document.querySelectorAll(".modal").forEach((m) => m.classList.remove("open"));
    }

    function renderSnapshot(snap) {
      currentSnapshot = snap;
      const sum = snap.summary || {};

      // Topbar badges
      const hostEl = $("hostBadge");
      if (snap.host?.reachable) {
        hostEl.className = "pill ok";
        hostEl.innerHTML = '<span class="dot green"></span>' +
          (snap.host.worktree_ps_reachable ? "Orca 双源核验正常" : "Orca 宿主在线");
      } else {
        hostEl.className = "pill err";
        hostEl.innerHTML = '<span class="dot red"></span>Orca 宿主不可达';
      }

      const daemonEl = $("daemonBadge");
      if (snap.overrides?.paused) {
        daemonEl.className = "pill warn";
        daemonEl.innerHTML = '<span class="dot amber"></span>保活已全局暂停';
      } else if (snap.daemon?.running) {
        daemonEl.className = "pill ok";
        daemonEl.innerHTML = '<span class="dot green"></span>后台运行中 · PID ' + esc(snap.daemon.pid);
      } else {
        daemonEl.className = "pill";
        daemonEl.innerHTML = '<span class="dot"></span>单页服务';
      }
      $("updatedBadge").textContent = "同步 " + fmtClock(snap.generated_at);

      // Pause button
      const pauseBtn = $("pauseBtn");
      if (snap.overrides?.paused) {
        pauseBtn.textContent = "恢复全局保活";
        pauseBtn.className = "warn-btn";
      } else {
        pauseBtn.textContent = "暂停全局保活";
        pauseBtn.className = "";
      }

      // Tab badges
      const tbTeams = $("tabTeamsBadge");
      tbTeams.textContent = String(sum.active_team_count ?? 0);
      tbTeams.className = "tab-badge nums" + ((sum.zombie_member_count || 0) > 0 ? " warn" : (sum.online_member_count ? " ok" : ""));

      const tbKa = $("tabKeepaliveBadge");
      tbKa.textContent = snap.overrides?.paused ? "暂停" : String(sum.live_keepalive_count ?? 0);
      tbKa.className = "tab-badge nums" + (snap.overrides?.paused ? " warn" : ((sum.live_keepalive_count || 0) > 0 ? " ok" : ""));

      const maintAlerts = (sum.ghost_team_count || 0) + (sum.stale_worktree_link_count || 0);
      const tbMaint = $("tabMaintBadge");
      tbMaint.textContent = String(maintAlerts);
      tbMaint.className = "tab-badge nums" + (maintAlerts > 0 ? " err" : "");

      // Banners
      const banners = [];
      if (snap.overrides?.paused) {
        banners.push(
          '<div class="banner warn">' +
            '<span><strong>全局保活已暂停：</strong>所有定时保活 Ping 已暂挂；团队管理、清理与认领功能仍可正常使用。</span>' +
            '<button type="button" class="warn-btn sm" data-action="resume-global">立即恢复保活</button>' +
          '</div>'
        );
      }
      if (!snap.host?.reachable) {
        banners.push(
          '<div class="banner err">' +
            '<span><strong>无法连接 Orca 宿主：</strong>' + esc(snap.host?.error || "请确认 Orca Desktop 正在运行") + '。为防止误判，已自动锁定幽灵清理与失联清理。</span>' +
          '</div>'
        );
      }
      if (snap.team_errors?.length) {
        banners.push(
          '<div class="banner warn">' +
            '<span>有 ' + snap.team_errors.length + ' 个工作区配置或名册存在异常：' + esc(snap.team_errors[0].message) + '</span>' +
          '</div>'
        );
      }
      $("banners").innerHTML = banners.join("");

      renderTeamsView(snap);
      renderKeepaliveView(snap);
      renderMaintenanceView(snap);
    }

    function renderTeamsView(snap) {
      const sum = snap.summary || {};
      $("mActiveTeams").innerHTML = esc(sum.active_team_count ?? 0) +
        ((sum.ghost_team_count || 0) > 0 ? '<span class="metric-sub">· ' + sum.ghost_team_count + ' 个幽灵残留</span>' : "");
      $("mOnlineSessions").innerHTML = esc(sum.online_member_count ?? 0) + ' 成员' +
        '<span class="metric-sub">· ' + esc(sum.unmanaged_session_count ?? 0) + ' 手开窗口</span>';
      const zombieEl = $("mZombies");
      zombieEl.className = "metric-val nums" + ((sum.zombie_member_count || 0) > 0 ? " warn-text" : "");
      zombieEl.innerHTML = esc(sum.zombie_member_count ?? 0) + '<span class="metric-sub">条失联记录</span>';
      $("mKeepaliveTop").innerHTML = esc(sum.live_keepalive_count ?? 0) +
        '<span class="metric-sub">/ ' + esc(sum.keepalive_active_count ?? 0) + ' 配置生效</span>';

      // Filter active teams
      const q = teamSearchQuery.trim().toLowerCase();
      const filteredTeams = (snap.teams || []).filter((t) => {
        if (teamFilter === "online" && (t.online_member_count + t.unmanaged_session_count) === 0) return false;
        if (teamFilter === "zombies" && t.zombie_member_count === 0) return false;
        if (teamFilter === "unmanaged" && t.unmanaged_session_count === 0) return false;
        if (!q) return true;
        const hay = [
          t.workspace_name, t.repo_name, t.branch, t.workspace_root, t.active_pack,
          ...(t.members || []).map((m) => [m.display_name, m.role, m.agent, m.address].join(" ")),
          ...(t.unmanaged_sessions || []).map((u) => [u.title, u.agent, u.address, u.worktree_name].join(" "))
        ].join(" ").toLowerCase();
        return hay.includes(q);
      });

      const container = $("teamsManageContainer");
      if (filteredTeams.length === 0) {
        container.innerHTML =
          '<div class="card"><div class="empty">' +
            '<strong>' + ((snap.teams || []).length ? "没有符合筛选条件的活跃团队" : "当前没有活跃的 Orca Team 工作区") + '</strong>' +
            '<p>在任意 Orca 工作区运行 router bind 或 member open 后，团队会自动出现在这里。</p>' +
          '</div></div>';
      } else {
        container.innerHTML = filteredTeams.map((team) => renderTeamManageCard(team)).join("");
      }

      // Ghost teams section
      const ghosts = snap.ghost_teams || [];
      $("ghostTeamsSection").style.display = ghosts.length > 0 ? "" : "none";
      $("ghostCountPill").textContent = String(ghosts.length);
      if (ghosts.length > 0) {
        $("ghostTeamsContainer").innerHTML = ghosts.map((g) => renderGhostRow(g)).join("");
      }

      // Other non-team Orca workspaces
      const otherActive = snap.other_active_workspaces || [];
      const otherIdle = snap.other_idle_workspaces || [];
      $("otherActivePill").textContent = String(otherActive.length);
      $("showIdleLabel").textContent = "显示 " + otherIdle.length + " 个无活跃窗口的普通工作区";
      $("showIdleWorkspacesToggle").checked = showIdleWorkspaces;

      const visibleOthers = showIdleWorkspaces ? [...otherActive, ...otherIdle] : otherActive;
      const otherEl = $("otherWorkspacesContainer");
      if (visibleOthers.length === 0) {
        otherEl.innerHTML =
          '<div class="card"><div class="empty" style="padding:16px;">' +
            '<span class="sub-line">' +
              (otherIdle.length > 0
                ? '当前没有含活跃 AI 窗口的普通工作区（已隐藏 ' + otherIdle.length + ' 个无活跃窗口的普通 Orca 工作区）。'
                : '当前所有 Orca 工作区均已归属团队或暂无普通工作区。') +
            '</span>' +
          '</div></div>';
      } else {
        otherEl.innerHTML =
          '<div class="card"><div class="table-wrap"><table>' +
            '<thead><tr><th>普通工作区</th><th>分支 / 路径</th><th>当前在线 AI 窗口</th></tr></thead>' +
            '<tbody>' +
            visibleOthers.map((w) => {
              const title = (w.repo_name && w.repo_name !== w.display_name ? '<span class="team-repo">' + esc(w.repo_name) + ' / </span>' : '') +
                '<span class="member-name">' + esc(w.display_name) + '</span>';
              const sessHtml = w.sessions?.length
                ? w.sessions.map((s) =>
                    '<span class="chip cyan">' + esc(s.agent || "agent") + ' · ' + esc(s.title || shortAddr(s.address)) + '</span>'
                  ).join(" ")
                : '<span class="sub-line">无运行中 AI 窗口</span>';
              return '<tr>' +
                '<td>' + title + (w.is_archived ? ' <span class="chip">已归档</span>' : '') + '</td>' +
                '<td><div class="member-cell">' +
                  (w.branch ? '<span class="mono">' + esc(w.branch) + '</span>' : '') +
                  '<span class="sub-line mono" title="' + esc(w.path || "") + '">' + esc(w.path || "-") + '</span>' +
                '</div></td>' +
                '<td>' + sessHtml + '</td>' +
              '</tr>';
            }).join("") +
            '</tbody></table></div></div>';
      }
    }

    function renderTeamManageCard(team) {
      const wsChecked = team.workspace_enabled ? "checked" : "";
      const repoPrefix = team.repo_name && team.repo_name !== team.workspace_name
        ? '<span class="team-repo">' + esc(team.repo_name) + ' /</span>'
        : "";
      const showBranch = team.branch && team.branch !== team.workspace_name;
      const fedCount = team.federated_worktrees?.length || 0;
      const fedExpanded = expandedFederated.has(team.workspace_key);

      const fedToggleHtml = fedCount > 0
        ? '<button type="button" class="chip-btn" data-action="toggle-fed" data-ws-key="' + esc(team.workspace_key) + '">' +
            '含 ' + fedCount + ' 个任务子工作树 ' + (fedExpanded ? '▴' : '▾') +
          '</button>'
        : "";

      const fedStripHtml = fedCount > 0 && fedExpanded
        ? '<div class="fed-strip">' +
            '<span class="sub-line">已聚合关联工作树：</span>' +
            team.federated_worktrees.map((f) =>
              '<span class="chip mono" title="' + esc(f.path || "") + '">' + esc(f.display_name) +
                (f.task_id ? ' (' + esc(f.task_id) + ')' : '') +
              '</span>'
            ).join("") +
          '</div>'
        : "";

      const cleanAllBtn = team.zombie_member_count > 0
        ? '<button type="button" class="warn-btn sm" data-action="retire-all-dead" data-ws-key="' + esc(team.workspace_key) + '">' +
            '一键清理本组失联 (' + team.zombie_member_count + ')' +
          '</button>'
        : "";

      const sections = [];

      // 1. Online team members
      if ((team.online_members || []).length > 0) {
        sections.push(
          '<div class="subgroup online">' +
            '<div class="subgroup-head">' +
              '<span>在线团队成员 (' + team.online_members.length + ')</span>' +
              '<span class="sub-line">退场仅解除名册身份，绝不关闭你的窗口</span>' +
            '</div>' +
            '<div class="table-wrap"><table>' +
              '<thead><tr><th>成员 / 岗位</th><th>工具 / 实时状态</th><th>缓存保活</th><th style="text-align:right;">操作</th></tr></thead>' +
              '<tbody>' +
              team.online_members.map((m) => renderOnlineMemberRow(team, m)).join("") +
              '</tbody></table></div>' +
          '</div>'
        );
      }

      // 2. Zombie / offline members
      if ((team.zombie_members || []).length > 0) {
        sections.push(
          '<div class="subgroup zombie">' +
            '<div class="subgroup-head">' +
              '<span>失联 / 僵尸成员 (' + team.zombie_members.length + ') — Orca 中窗口已退出或句柄变更</span>' +
              '<span class="sub-line">可单条清理，或用下方手开窗口「认领回席位」</span>' +
            '</div>' +
            '<div class="table-wrap"><table>' +
              '<thead><tr><th>失联成员 / 岗位</th><th>失联原因 / 原句柄</th><th>未完成任务</th><th style="text-align:right;">清理</th></tr></thead>' +
              '<tbody>' +
              team.zombie_members.map((m) => renderZombieMemberRow(team, m)).join("") +
              '</tbody></table></div>' +
          '</div>'
        );
      }

      // 3. Live unmanaged hand-opened sessions
      if ((team.unmanaged_sessions || []).length > 0) {
        sections.push(
          '<div class="subgroup unmanaged">' +
            '<div class="subgroup-head">' +
              '<span>在线手开窗口 (' + team.unmanaged_sessions.length + ') — 运行中但尚未编入团队</span>' +
              '<span class="sub-line">手动 --resume 恢复的会话可一键认领回失联席位</span>' +
            '</div>' +
            '<div class="table-wrap"><table>' +
              '<thead><tr><th>会话标题 / 句柄</th><th>工具 / 状态 / 工作树</th><th style="text-align:right;">快捷编入</th></tr></thead>' +
              '<tbody>' +
              team.unmanaged_sessions.map((u) => renderUnmanagedSessionRow(team, u)).join("") +
              '</tbody></table></div>' +
          '</div>'
        );
      }

      // Fallback when host unreachable (unverified_members)
      if ((team.unverified_members || []).length > 0) {
        sections.push(
          '<div class="subgroup">' +
            '<div class="subgroup-head"><span>名册成员（宿主暂不可达，未核验在线状态）</span></div>' +
            '<div class="table-wrap"><table><tbody>' +
            team.unverified_members.map((m) =>
              '<tr><td><span class="role-tag">' + esc(m.role) + '</span> <strong>' + esc(m.display_name) + '</strong></td>' +
              '<td class="mono sub-line">' + esc(m.address || "-") + '</td>' +
              '<td style="text-align:right;"><span class="sub-line">等待宿主恢复</span></td></tr>'
            ).join("") +
            '</tbody></table></div>' +
          '</div>'
        );
      }

      if (sections.length === 0) {
        sections.push('<div class="empty" style="padding:14px;"><span class="sub-line">本团队当前无在编成员或活跃手开窗口（名册已清空，可随时新开或编入成员）。</span></div>');
      }

      return '<div class="card">' +
        '<div class="team-header">' +
          '<div class="team-id">' +
            repoPrefix +
            '<span class="team-name">' + esc(team.workspace_name) + '</span>' +
            (team.active_pack ? '<span class="chip accent">' + esc(team.active_pack) + '</span>' : '') +
            (showBranch ? '<span class="chip mono">' + esc(team.branch) + '</span>' : '') +
            fedToggleHtml +
            '<span class="chip ' + (team.online_member_count > 0 ? 'ok' : '') + ' nums">' +
              team.online_member_count + ' 在线 · ' + team.unmanaged_session_count + ' 手开 · ' + team.zombie_member_count + ' 失联' +
            '</span>' +
            (team.workspace_root ? '<span class="team-path" title="' + esc(team.workspace_root) + '">' + esc(team.workspace_root) + '</span>' : '') +
          '</div>' +
          '<div class="actions">' +
            cleanAllBtn +
            '<label class="switch" title="开启或关闭整个团队工作区的缓存保活">' +
              '<input type="checkbox" ' + wsChecked + ' data-action="toggle-ws" data-ws-key="' + esc(team.workspace_key) + '" />' +
              '<span class="switch-track"></span>' +
              '<span class="switch-label">保活</span>' +
            '</label>' +
          '</div>' +
        '</div>' +
        fedStripHtml +
        sections.join("") +
      '</div>';
    }

    function renderOnlineMemberRow(team, m) {
      const st = liveStatusBadge(m.live_status);
      const workingStale = isWorkingStale(m);
      const roleCls = m.role === "router" ? "role-tag router" : (m.role === "pm" ? "role-tag pm" : "role-tag");
      const kaText = m.rule_active
        ? '<span class="chip ok nums">' + esc(m.effective_minutes) + 'm 保活</span>'
        : '<span class="sub-line">' + esc(policySourceLabel(m.policy_source)) + '</span>';
      const wtChip = !m.is_home_worktree && m.worktree_name
        ? '<span class="chip mono">' + esc(m.worktree_name) + '</span>'
        : '';
      const originChip = m.origin === "joined" ? '<span class="chip">手开保护</span>' : '';
      const taskChip = m.unfinished_tasks_count > 0
        ? '<span class="chip warn">未完成任务 ' + m.unfinished_tasks_count + '</span>'
        : '';
      const pingDisabled = m.live_status === "working" || m.live_status === "blocked" || m.live_status === "waiting" || m.in_handoff;

      return '<tr>' +
        '<td><div class="member-cell">' +
          '<div class="member-top">' +
            '<span class="' + roleCls + '">' + esc(m.role) + '</span>' +
            '<span class="member-name">' + esc(m.display_name) + '</span>' +
            (m.gen ? '<span class="sub-line mono">#g' + esc(m.gen) + '</span>' : '') +
            wtChip + originChip + taskChip +
          '</div>' +
          '<span class="sub-line mono" title="' + esc(m.address || "") + '">' + esc(shortAddr(m.address)) + '</span>' +
        '</div></td>' +
        '<td><div class="member-cell">' +
          '<span class="status-cell"><span class="dot ' + (workingStale ? "amber" : st.dot) + '"></span>' + esc(st.label) + '</span>' +
          '<span class="sub-line">' + esc(m.agent || "未知") + ' (' + esc(m.surface) + ')' + (m.model ? ' · ' + esc(m.model) : '') + '</span>' +
        '</div></td>' +
        '<td><div class="member-cell">' +
          '<div>' + kaText + '</div>' +
          '<span class="sub-line nums">' +
            formatActivityHtml(m) +
            ' · Ping ' + esc(m.total_pings || 0) + ' 次' +
          '</span>' +
        '</div></td>' +
        '<td><div class="row-controls">' +
          '<label class="switch" title="切换该成员缓存保活">' +
            '<input type="checkbox" ' + (m.rule_active ? "checked" : "") + ' ' +
              ((!team.workspace_enabled || m.in_handoff) ? "disabled" : "") + ' ' +
              'data-action="toggle-member" data-override-key="' + esc(m.override_key) + '" ' +
              'data-ws-key="' + esc(team.workspace_key) + '" data-member-id="' + esc(m.member_id || "") + '" ' +
              'data-eff-min="' + esc(m.effective_minutes || 0) + '" data-label="' + esc(team.workspace_name + " / " + m.display_name) + '" />' +
            '<span class="switch-track"></span>' +
          '</label>' +
          '<button type="button" class="sm" data-action="ping-now" data-ws-key="' + esc(team.workspace_key) + '" ' +
            'data-member-id="' + esc(m.member_id || "") + '" ' + (pingDisabled ? "disabled" : "") + '>Ping</button>' +
          '<button type="button" class="sm ghost" data-action="leave-member" data-ws-key="' + esc(team.workspace_key) + '" ' +
            'data-member-id="' + esc(m.member_id || "") + '" title="仅从团队名册逻辑退场，不关闭窗口">退场</button>' +
        '</div></td>' +
      '</tr>';
    }

    function renderZombieMemberRow(team, m) {
      const roleCls = m.role === "router" ? "role-tag router" : (m.role === "pm" ? "role-tag pm" : "role-tag");
      const wtChip = !m.is_home_worktree && m.worktree_name
        ? '<span class="chip mono">' + esc(m.worktree_name) + '</span>'
        : '';
      const taskHtml = m.unfinished_tasks_count > 0
        ? '<span class="chip warn">含 ' + m.unfinished_tasks_count + ' 项未完成任务</span>'
        : '<span class="sub-line">无未完成任务</span>';

      return '<tr>' +
        '<td><div class="member-cell">' +
          '<div class="member-top">' +
            '<span class="' + roleCls + '">' + esc(m.role) + '</span>' +
            '<span class="member-name">' + esc(m.display_name) + '</span>' +
            (m.gen ? '<span class="sub-line mono">#g' + esc(m.gen) + '</span>' : '') +
            wtChip +
          '</div>' +
          '<span class="sub-line">' + esc(m.agent || "未知") + ' (' + esc(m.surface) + ')</span>' +
        '</div></td>' +
        '<td><div class="member-cell">' +
          '<span class="status-cell"><span class="dot amber"></span>' + esc(zombieReasonLabel(m.live_reason, m.roster_status)) + '</span>' +
          '<span class="sub-line mono" title="' + esc(m.address || "") + '">' + esc(shortAddr(m.address)) + '</span>' +
        '</div></td>' +
        '<td>' + taskHtml + '</td>' +
        '<td><div class="row-controls">' +
          '<button type="button" class="warn-btn sm" data-action="retire-dead-one" ' +
            'data-ws-key="' + esc(team.workspace_key) + '" data-member-id="' + esc(m.member_id || "") + '">清理记录</button>' +
        '</div></td>' +
      '</tr>';
    }

    function renderUnmanagedSessionRow(team, u) {
      const st = liveStatusBadge(u.state);
      const wtChip = !u.is_home_worktree && u.worktree_name
        ? '<span class="chip mono">' + esc(u.worktree_name) + '</span>'
        : '';
      const canReclaim = (team.zombie_members || []).length > 0 && u.can_join !== false;
      const reclaimBtn = canReclaim
        ? '<button type="button" class="cyan-btn sm" data-action="open-reclaim" ' +
            'data-ws-key="' + esc(team.workspace_key) + '" data-addr="' + esc(u.address) + '">认领回席位</button>'
        : '';
      const joinBtn = '<button type="button" class="sm" data-action="open-join" ' +
        'data-ws-key="' + esc(team.workspace_key) + '" data-addr="' + esc(u.address) + '" ' +
        (u.can_join === false ? 'disabled title="Hermes Chat 暂不支持编入团队"' : '') + '>编入岗位</button>';

      return '<tr>' +
        '<td><div class="member-cell">' +
          '<div class="member-top">' +
            '<span class="member-name title-clip" title="' + esc(u.title || u.address) + '">' + esc(u.title || u.address) + '</span>' +
            (u.suggested_reclaim_member_id ? '<span class="chip cyan">可接回失联席位</span>' : '') +
          '</div>' +
          '<span class="sub-line mono" title="' + esc(u.address) + '">' + esc(shortAddr(u.address)) + '</span>' +
        '</div></td>' +
        '<td><div class="member-cell">' +
          '<span class="status-cell"><span class="dot ' + st.dot + '"></span>' + esc(st.label) + ' · ' + esc(u.agent || "agent") + ' (' + esc(u.surface) + ')</span>' +
          '<div class="member-top">' + wtChip + (u.model ? '<span class="sub-line">' + esc(u.model) + '</span>' : '') + '</div>' +
        '</div></td>' +
        '<td><div class="row-controls">' + reclaimBtn + joinBtn + '</div></td>' +
      '</tr>';
    }

    function renderGhostRow(g) {
      const rolesPreview = (g.members_preview || []).slice(0, 6).map((m) =>
        '<span class="role-tag">' + esc(m.role) + '</span>'
      ).join(" ");
      const moreCount = Math.max(0, (g.members_preview || []).length - 6);
      return '<div class="ghost-row">' +
        '<div class="member-cell">' +
          '<div class="member-top">' +
            '<span class="team-name">' + esc(g.workspace_name) + '</span>' +
            '<span class="chip err">工作区已在 Orca 删除</span>' +
            '<span class="chip nums">' + esc(g.stale_member_count) + ' 个残留成员</span>' +
            (g.linked_worktree_count > 0 ? '<span class="chip warn">' + esc(g.linked_worktree_count) + ' 条失效子链</span>' : '') +
            '<span class="chip">' + (g.disk_exists ? '磁盘目录仍在' : '磁盘目录已删') + '</span>' +
          '</div>' +
          '<span class="sub-line mono">' + esc(g.workspace_root || g.workspace_key) + '</span>' +
          (rolesPreview ? '<div class="member-top" style="margin-top:4px;">' + rolesPreview + (moreCount ? '<span class="sub-line">+' + moreCount + '</span>' : '') + '</div>' : '') +
        '</div>' +
        '<div class="actions">' +
          '<button type="button" class="danger-btn sm" data-action="cleanup-ghost" data-ws-key="' + esc(g.workspace_key) + '">清理残留记录</button>' +
        '</div>' +
      '</div>';
    }

    function renderKeepaliveView(snap) {
      const sum = snap.summary || {};
      $("mKeepalive").innerHTML = esc(sum.live_keepalive_count ?? 0) +
        '<span class="metric-sub">在线 / ' + esc(sum.keepalive_active_count ?? 0) + ' 已启用</span>';
      $("mPings").textContent = String(sum.total_pings ?? 0);

      const cfg = snap.config || {};
      const agentTags = Object.entries(cfg.agents || {}).map(([k, v]) => {
        const desc = v === 0 ? "关" : (v === -1 ? "继承" : v + "m");
        return '<span class="chip">' + esc(k) + ': ' + esc(desc) + '</span>';
      }).join("");
      $("policySummary").innerHTML =
        '<span class="chip accent">全局默认: ' + (cfg.default_minutes > 0 ? esc(cfg.default_minutes) + 'm' : '关闭(0)') + '</span>' +
        '<span class="chip">默认岗位: ' + esc((cfg.roles || []).join(", ")) + '</span>' +
        agentTags;

      const activeList = snap.active_keepalive_members || [];
      $("activeCountPill").textContent = String(activeList.length);
      const activeCard = $("activeCard");
      const activeDot = $("activeDot");
      if (snap.overrides?.paused) {
        activeCard.className = "card paused-focus";
        activeDot.className = "dot amber";
      } else {
        activeCard.className = "card active-focus";
        activeDot.className = "dot " + (activeList.length ? "green" : "");
      }

      if (activeList.length === 0) {
        $("activeContainer").innerHTML =
          '<div class="empty">' +
            '<strong>当前没有开启缓存保活的活跃团队成员</strong>' +
            '<p>你可以点击右上角「保活规则设置」配置全局或单 Agent 间隔（例如 Antigravity = 55 分钟），或在下方单独为某位在线成员开启保活。</p>' +
            '<button type="button" class="primary sm" data-action="open-config">立即设置保活规则</button>' +
          '</div>';
      } else {
        const rows = activeList.map((m) => {
          const st = liveStatusBadge(m.live_status);
          const workingStale = isWorkingStale(m);
          const isWorking = m.live_status === "working";
          const pct = (!isWorking && m.idle_minutes != null && m.effective_minutes > 0)
            ? Math.min(100, Math.round((m.idle_minutes / m.effective_minutes) * 100))
            : (workingStale ? 100 : 0);
          const barCls = workingStale ? "soon" : (pct >= 95 ? "due" : (pct >= 75 ? "soon" : ""));
          const roleCls = m.role === "router" ? "role-tag router" : (m.role === "pm" ? "role-tag pm" : "role-tag");
          const canPing = m.live === true && m.live_status !== "working" && m.live_status !== "blocked" && m.live_status !== "waiting";
          const hasOverride = Boolean(m.member_override);
          const progressTitleHtml = m.live !== true
            ? ('阈值 ' + esc(m.effective_minutes) + 'm')
            : (isWorking
                ? (formatActivityHtml(m) + ' · 阈值 ' + esc(m.effective_minutes) + 'm')
                : ('空闲 ' + esc(fmtMinutes(m.idle_minutes)) + ' / ' + esc(m.effective_minutes) + 'm'));
          const progressSubText = snap.overrides?.paused ? '全局已暂停'
            : (m.live !== true ? '未在线（跳过）'
              : (workingStale ? 'working 状态长时间无更新（请检查定时器或窗口）'
                : (isWorking ? '工作中不打断'
                  : (m.remaining_minutes === 0 ? '即将触发 Ping' : ('约 ' + fmtMinutes(m.remaining_minutes) + ' 后触发')))));
          return '<tr class="' + (m.live === false ? "dimmed" : "") + '">' +
            '<td><div class="member-cell">' +
              '<span class="member-name">' + esc(m.workspace_name) + '</span>' +
              '<span class="sub-line mono">' + esc(shortAddr(m.address)) + '</span>' +
            '</div></td>' +
            '<td><div class="member-cell">' +
              '<div class="member-top"><span class="' + roleCls + '">' + esc(m.role) + '</span><span class="member-name">' + esc(m.display_name) + '</span></div>' +
              '<span class="sub-line">' + esc(m.agent || "未知") + ' · ' + esc(m.surface) + '</span>' +
            '</div></td>' +
            '<td><span class="status-cell"><span class="dot ' + (workingStale ? "amber" : st.dot) + '"></span>' + esc(st.label) + '</span></td>' +
            '<td class="nums"><div class="progress-wrap">' +
              '<span>' + progressTitleHtml + '</span>' +
              '<div class="progress-bar"><div class="progress-fill ' + barCls + '" style="width:' + (m.live === true ? pct : 0) + '%"></div></div>' +
              '<span class="sub-line">' + esc(progressSubText) + '</span>' +
            '</div></td>' +
            '<td><div class="member-cell">' +
              '<span class="sub-line">' + esc(policySourceLabel(m.policy_source)) + '</span>' +
              '<span class="sub-line nums">已 Ping ' + esc(m.total_pings || 0) + ' 次' + (m.last_ping_sent_at ? ' · ' + fmtClock(m.last_ping_sent_at) : '') + '</span>' +
            '</div></td>' +
            '<td><div class="row-controls">' +
              '<div class="min-input-wrap" title="回车保存单成员自定义分钟">' +
                '<input type="number" min="1" step="1" class="nums" value="' + esc(m.member_override?.minutes ?? m.effective_minutes ?? "") + '" ' +
                  'data-action="set-minutes" data-override-key="' + esc(m.override_key) + '" aria-label="保活间隔分钟" />' +
                '<span>m</span>' +
              '</div>' +
              '<button type="button" class="sm" data-action="ping-now" data-ws-key="' + esc(m.workspace_key) + '" data-member-id="' + esc(m.member_id || "") + '" ' + (canPing ? "" : "disabled") + '>Ping</button>' +
              '<button type="button" class="sm" data-action="disable-member" data-override-key="' + esc(m.override_key) + '">关闭</button>' +
              (hasOverride ? '<button type="button" class="ghost sm" data-action="reset-member" data-override-key="' + esc(m.override_key) + '">重置</button>' : '') +
            '</div></td>' +
          '</tr>';
        }).join("");
        $("activeContainer").innerHTML =
          '<div class="table-wrap"><table>' +
            '<thead><tr><th>工作区</th><th>成员 / 工具</th><th>实时状态</th><th>空闲 / 倒计时</th><th>策略与记录</th><th style="text-align:right;">快捷操作</th></tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
          '</table></div>';
      }

      // Per-team keepalive matrix (active teams only)
      const q = kaSearchQuery.trim().toLowerCase();
      const filtered = (snap.teams || []).map((team) => {
        const members = (team.members || []).filter((m) => {
          if (kaFilter === "live" && m.live !== true) return false;
          if (kaFilter === "active" && !m.rule_active) return false;
          if (kaFilter === "overridden" && !m.member_override && !team.workspace_override) return false;
          if (!q) return true;
          const hay = [team.workspace_name, team.repo_name, m.display_name, m.role, m.agent, m.address].join(" ").toLowerCase();
          return hay.includes(q);
        });
        return { ...team, _filtered: members };
      }).filter((t) => t._filtered.length > 0);

      $("kaTeamsCountPill").textContent = String(filtered.length);
      if (filtered.length === 0) {
        $("kaTeamsContainer").innerHTML = '<div class="card"><div class="empty"><strong>没有匹配的团队或成员</strong></div></div>';
      } else {
        $("kaTeamsContainer").innerHTML = filtered.map((team) => {
          const wsChecked = team.workspace_enabled ? "checked" : "";
          const rows = team._filtered.map((m) => {
            const st = liveStatusBadge(m.live_status);
            const roleCls = m.role === "router" ? "role-tag router" : (m.role === "pm" ? "role-tag pm" : "role-tag");
            const canPing = m.live === true && m.live_status !== "working" && m.live_status !== "blocked" && m.live_status !== "waiting" && !m.in_handoff;
            const hasOverride = Boolean(m.member_override);
            return '<tr class="' + (m.live === false ? "dimmed" : "") + '">' +
              '<td><div class="member-cell">' +
                '<div class="member-top"><span class="' + roleCls + '">' + esc(m.role) + '</span><span class="member-name">' + esc(m.display_name) + '</span></div>' +
                '<span class="sub-line mono">' + esc(shortAddr(m.address)) + '</span>' +
              '</div></td>' +
              '<td><span>' + esc(m.agent || "未知") + '</span> <span class="sub-line">(' + esc(m.surface) + ')</span></td>' +
              '<td><span class="status-cell"><span class="dot ' + st.dot + '"></span>' + esc(st.label) + '</span></td>' +
              '<td class="nums">' + (m.effective_minutes > 0 ? esc(m.effective_minutes) + 'm' : '-') +
                (m.idle_minutes != null && m.live === true ? ' <span class="sub-line">(' + formatActivityHtml(m) + ')</span>' : '') + '</td>' +
              '<td><span class="sub-line">' + esc(policySourceLabel(m.policy_source)) + '</span></td>' +
              '<td><div class="row-controls">' +
                '<label class="switch">' +
                  '<input type="checkbox" ' + (m.rule_active ? "checked" : "") + ' ' +
                    ((!team.workspace_enabled || m.in_handoff) ? "disabled" : "") + ' ' +
                    'data-action="toggle-member" data-override-key="' + esc(m.override_key) + '" ' +
                    'data-ws-key="' + esc(team.workspace_key) + '" data-member-id="' + esc(m.member_id || "") + '" ' +
                    'data-eff-min="' + esc(m.effective_minutes || 0) + '" data-label="' + esc(team.workspace_name + " / " + m.display_name) + '" />' +
                  '<span class="switch-track"></span>' +
                '</label>' +
                '<div class="min-input-wrap">' +
                  '<input type="number" min="1" step="1" class="nums" placeholder="' + esc(m.effective_minutes || "继承") + '" ' +
                    'value="' + esc(m.member_override?.minutes ?? "") + '" data-action="set-minutes" data-override-key="' + esc(m.override_key) + '" ' +
                    ((!team.workspace_enabled || m.in_handoff) ? "disabled" : "") + ' aria-label="自定义分钟" />' +
                  '<span>m</span>' +
                '</div>' +
                (hasOverride ? '<button type="button" class="ghost sm" data-action="reset-member" data-override-key="' + esc(m.override_key) + '">重置</button>' : '') +
                '<button type="button" class="sm" data-action="ping-now" data-ws-key="' + esc(team.workspace_key) + '" data-member-id="' + esc(m.member_id || "") + '" ' + (canPing ? "" : "disabled") + '>Ping</button>' +
              '</div></td>' +
            '</tr>';
          }).join("");

          return '<div class="card">' +
            '<div class="team-header">' +
              '<div class="team-id">' +
                '<span class="team-name">' + esc(team.workspace_name) + '</span>' +
                '<span class="chip nums">' + team.live_member_count + ' 在线 · ' + team.keepalive_active_count + ' 保活</span>' +
              '</div>' +
              '<label class="switch">' +
                '<input type="checkbox" ' + wsChecked + ' data-action="toggle-ws" data-ws-key="' + esc(team.workspace_key) + '" />' +
                '<span class="switch-track"></span>' +
                '<span class="switch-label">工作区保活</span>' +
              '</label>' +
            '</div>' +
            '<div class="table-wrap"><table>' +
              '<thead><tr><th>成员</th><th>工具</th><th>状态</th><th>间隔</th><th>生效来源</th><th style="text-align:right;">动态覆盖</th></tr></thead>' +
              '<tbody>' + rows + '</tbody>' +
            '</table></div>' +
          '</div>';
        }).join("");
      }
    }

    function renderMaintenanceView(snap) {
      const links = snap.stale_worktree_links || [];
      $("staleLinksPill").textContent = String(links.length);
      $("pruneLinksBtn").disabled = links.length === 0 || !snap.host?.worktree_ps_reachable;

      if (links.length === 0) {
        $("staleLinksContainer").innerHTML =
          '<div class="empty" style="padding:18px;">' +
            '<span class="sub-line">' +
              (snap.host?.worktree_ps_reachable ? '当前 worktree-links.json 全部链接均指向有效工作区，无失效记录。' : '需要连接 Orca worktree ps 后才能核验失效工作树链接。') +
            '</span>' +
          '</div>';
      } else {
        $("staleLinksContainer").innerHTML =
          '<div class="table-wrap"><table>' +
            '<thead><tr><th>子工作树</th><th>所属主团队</th><th>任务 ID</th><th>失效原因</th></tr></thead>' +
            '<tbody>' +
            links.map((l) =>
              '<tr>' +
                '<td><div class="member-cell"><span class="member-name">' + esc(l.worktree_name) + '</span><span class="sub-line mono">' + esc(l.worktree_path || l.worktree_id) + '</span></div></td>' +
                '<td class="mono sub-line">' + esc(l.home_workspace_key || "-") + '</td>' +
                '<td class="mono">' + esc(l.task_id || "-") + '</td>' +
                '<td><span class="chip warn">' + esc(l.reason === "worktree_removed_from_orca" ? "工作树已在 Orca 删除" : "主团队目录缺失") + '</span></td>' +
              '</tr>'
            ).join("") +
            '</tbody></table></div>';
      }

      const ghosts = snap.ghost_teams || [];
      $("maintGhostPill").textContent = String(ghosts.length);
      $("maintGhostContainer").innerHTML = ghosts.length > 0
        ? ghosts.map((g) => renderGhostRow(g)).join("")
        : '<div class="empty" style="padding:18px;"><span class="sub-line">暂无幽灵团队残留目录。</span></div>';

      $("logPathHint").textContent = snap.daemon?.log_file || "";
      $("daemonMetaGrid").innerHTML =
        '<div class="metric"><span class="metric-label">守护进程</span><span class="mono">' +
          (snap.daemon?.running ? ('PID ' + esc(snap.daemon.pid) + ' · 端口 ' + esc(snap.daemon.ui_port || "-")) : '嵌入式单页模式') + '</span></div>' +
        '<div class="metric"><span class="metric-label">上次巡检</span><span class="mono">' + esc(fmtClock(snap.daemon?.last_tick_at)) + '</span></div>' +
        '<div class="metric"><span class="metric-label">全局配置文件</span><span class="mono sub-line" title="' + esc(snap.config?.config_file || "") + '">' + esc(snap.config?.config_file || "-") + '</span></div>' +
        '<div class="metric"><span class="metric-label">动态覆盖文件</span><span class="mono sub-line" title="' + esc(snap.overrides?.file || "") + '">' + esc(snap.overrides?.file || "-") + '</span></div>';

      const logs = snap.recent_logs || [];
      $("logPre").textContent = logs.length ? logs.join("\\n") : "（暂无后台运行日志）";
    }

    async function refreshSnapshot(force = true) {
      try {
        const res = await api("GET", "/api/snapshot" + (force ? "?refresh=1" : ""));
        renderSnapshot(res.snapshot);
      } catch (err) {
        showToast("刷新失败：" + err.message, "err");
      }
    }

    async function withAction(fn, { button = null, busyText = "执行中…", errorBoxId = null } = {}) {
      if (busyAction) return;
      busyAction = true;
      const prevText = button ? button.textContent : null;
      const errEl = errorBoxId ? $(errorBoxId) : null;
      if (errEl) errEl.style.display = "none";
      if (button) {
        button.disabled = true;
        button.textContent = busyText;
      }
      try {
        await fn();
      } catch (err) {
        const msg = err?.message || "操作失败";
        if (errEl) {
          errEl.textContent = msg;
          errEl.style.display = "block";
        }
        showToast(msg, "err");
      } finally {
        if (button) {
          button.disabled = false;
          if (prevText !== null) button.textContent = prevText;
        }
        busyAction = false;
      }
    }

    // --- Modals: Unfinished Tasks / Confirm / Reclaim / Join / Minutes ---

    function formatBlockedTasksHtml(blockedMembers) {
      if (!Array.isArray(blockedMembers) || blockedMembers.length === 0) return "";
      return blockedMembers.map((bm) => {
        const u = bm.unfinished_tasks || {};
        const items = [
          ...(u.packets || []).map((p) => '派工单 <code>' + esc(p.packet_id) + '</code>' + (p.task_id ? ' [' + esc(p.task_id) + ']' : '') + (p.subject ? '：' + esc(p.subject) : '')),
          ...(u.forwarded_tasks || []).map((f) => '转发任务 <code>' + esc(f.forward_id || "-") + '</code>：' + esc(f.subject)),
          ...(u.in_flight_ops || []).map((o) => '在途发送 <code>' + esc(o.op_id) + '</code>')
        ];
        return '<div style="margin-bottom:8px;"><strong>' + esc(bm.display_name || bm.member_id) + '</strong> (' + esc(bm.role) + ')' +
          '<ul class="task-list">' + items.map((li) => '<li>' + li + '</li>').join("") + '</ul></div>';
      }).join("");
    }

    function openConfirmModal({ title, desc, detailHtml = "", okLabel = "确认执行", okClass = "danger-solid", onConfirm }) {
      closeAllOverlays();
      $("confirmTitle").textContent = title;
      $("confirmDesc").textContent = desc;
      $("confirmError").style.display = "none";
      const det = $("confirmDetail");
      if (detailHtml) {
        det.innerHTML = detailHtml;
        det.style.display = "block";
      } else {
        det.innerHTML = "";
        det.style.display = "none";
      }
      const okBtn = $("confirmOkBtn");
      okBtn.disabled = false;
      okBtn.textContent = okLabel;
      okBtn.className = okClass;
      pendingConfirmAction = onConfirm;
      showModalElement("confirmModal");
    }

    async function runRetireDead(workspaceKey, memberIds, discardUnfinished = false) {
      try {
        const res = await api("POST", "/api/manage/retire-dead", {
          workspace_key: workspaceKey,
          member_ids: memberIds,
          discard_unfinished: discardUnfinished
        });
        closeAllOverlays();
        renderSnapshot(res.snapshot);
        showToast("已清理 " + (res.result?.retired_count || 0) + " 条失联记录");
      } catch (err) {
        if (err.code === "ERR_UNFINISHED_TASKS" && !discardUnfinished) {
          openConfirmModal({
            title: "失联成员仍关联未完成任务",
            desc: err.message + " 清理后会将其标记为已退役并审计记录，绝不触碰任何在线窗口。",
            detailHtml: formatBlockedTasksHtml(err.details?.blocked_members),
            okLabel: "确认放弃未完成任务并清理",
            okClass: "danger-solid",
            onConfirm: () => runRetireDead(workspaceKey, memberIds, true)
          });
          return;
        }
        throw err;
      }
    }

    async function runLeaveMember(workspaceKey, memberId, discardUnfinished = false) {
      try {
        const res = await api("POST", "/api/manage/leave-member", {
          workspace_key: workspaceKey,
          member_id: memberId,
          discard_unfinished: discardUnfinished
        });
        closeAllOverlays();
        renderSnapshot(res.snapshot);
        showToast("已逻辑退场（原窗口已完整保留）");
      } catch (err) {
        if (err.code === "ERR_UNFINISHED_TASKS" && !discardUnfinished) {
          openConfirmModal({
            title: "该在线成员仍有未完成任务",
            desc: err.message + " 退场仅解除团队名册身份，绝不关闭你的终端或聊天窗口。",
            detailHtml: formatBlockedTasksHtml(err.details?.blocked_members),
            okLabel: "确认放弃任务并逻辑退场",
            okClass: "warn-btn",
            onConfirm: () => runLeaveMember(workspaceKey, memberId, true)
          });
          return;
        }
        throw err;
      }
    }

    function openReclaimModal(workspaceKey, targetAddress) {
      const team = (currentSnapshot?.teams || []).find((t) => t.workspace_key === workspaceKey);
      const session = (team?.unmanaged_sessions || []).find((u) => u.address === targetAddress);
      if (!team || !session || !(team.zombie_members || []).length) return;

      closeAllOverlays();
      $("reclaimError").style.display = "none";
      pendingReclaimCtx = {
        workspaceKey,
        targetAddress,
        selectedMemberId: session.suggested_reclaim_member_id || team.zombie_members[0].member_id
      };

      $("reclaimSessionInfo").innerHTML =
        '<div><strong>在线手开窗口：</strong>' + esc(session.title || session.address) + '</div>' +
        '<div class="sub-line mono">' + esc(session.agent || "agent") + ' (' + esc(session.surface) + ') · ' + esc(session.address) +
        (session.worktree_name ? ' · ' + esc(session.worktree_name) : '') + '</div>';

      renderReclaimChoices(team, session);
      showModalElement("reclaimModal");
    }

    function renderReclaimChoices(team, session) {
      const box = $("reclaimChoices");
      box.innerHTML = (team.zombie_members || []).map((z) => {
        const isSel = pendingReclaimCtx?.selectedMemberId === z.member_id;
        const isSug = session.suggested_reclaim_member_id === z.member_id;
        return '<label class="radio-card ' + (isSel ? "selected" : "") + '">' +
          '<input type="radio" name="reclaimSeatChoice" value="' + esc(z.member_id) + '" ' + (isSel ? "checked" : "") + ' />' +
          '<div class="member-cell">' +
            '<div class="member-top">' +
              '<span class="role-tag ' + (z.role === "router" ? "router" : (z.role === "pm" ? "pm" : "")) + '">' + esc(z.role) + '</span>' +
              '<span class="member-name">' + esc(z.display_name) + '</span>' +
              (isSug ? '<span class="chip cyan">推荐匹配</span>' : '') +
              (z.unfinished_tasks_count > 0 ? '<span class="chip warn">保留 ' + z.unfinished_tasks_count + ' 项任务</span>' : '') +
            '</div>' +
            '<span class="sub-line mono">原句柄 ' + esc(shortAddr(z.address)) + ' · ' + esc(z.agent || "未知") + '</span>' +
          '</div>' +
        '</label>';
      }).join("");
    }

    function openJoinModal(workspaceKey, targetAddress) {
      const team = (currentSnapshot?.teams || []).find((t) => t.workspace_key === workspaceKey);
      const session = (team?.unmanaged_sessions || []).find((u) => u.address === targetAddress);
      if (!team || !session) return;

      closeAllOverlays();
      $("joinError").style.display = "none";
      pendingJoinCtx = { workspaceKey, targetAddress };
      $("joinSessionInfo").innerHTML =
        '<div><strong>在线手开窗口：</strong>' + esc(session.title || session.address) + '</div>' +
        '<div class="sub-line mono">' + esc(session.agent || "agent") + ' (' + esc(session.surface) + ') · ' + esc(session.address) +
        (session.worktree_name ? ' · ' + esc(session.worktree_name) : '') + '</div>';

      const opts = [];
      if (!team.has_live_router) {
        opts.push({ value: "router", label: "router（团队总控 / 调度）" });
      }
      for (const r of (team.available_roles || [])) {
        opts.push({ value: r.id, label: r.id + (r.title && r.title !== r.id ? "（" + r.title + "）" : "") });
      }
      $("joinRoleSelect").innerHTML = opts.map((o) => '<option value="' + esc(o.value) + '">' + esc(o.label) + '</option>').join("");
      $("joinTaskInput").value = session.task_id || "";
      $("joinNameInput").value = "";
      showModalElement("joinModal");
    }

    function openMinutesModal(target) {
      closeAllOverlays();
      pendingEnableTarget = target;
      $("modalTitle").textContent = "开启单成员保活 — " + target.label;
      $("modalDesc").textContent = "该成员当前全局默认与单工具阈值均为 0，请输入要为其单独设置的保活间隔（分钟）：";
      $("modalMinutesInput").value = "55";
      showModalElement("minutesModal");
      setTimeout(() => $("modalMinutesInput").focus(), 40);
    }

    // --- Global Keepalive Config Drawer ---
    function openDrawer() {
      if (!currentSnapshot) return;
      closeAllOverlays();
      const cfg = currentSnapshot.config || {};
      $("configFilePath").textContent = cfg.config_file || "~/.agents/orca-team/config.json";
      $("drawerError").style.display = "none";
      $("cfgDefaultMinutes").value = String(cfg.default_minutes ?? 0);
      $("cfgRoles").value = (cfg.roles || ["router", "pm"]).join(", ");
      $("cfgPollSec").value = String(cfg.poll_interval_seconds ?? 30);
      $("cfgMaxPings").value = String(cfg.max_consecutive_pings ?? 0);
      $("cfgUiPort").value = String(cfg.ui_port ?? 18790);
      $("cfgSubject").value = cfg.subject || "";
      $("cfgPrompt").value = cfg.prompt || "";

      const agentsMap = cfg.agents || {};
      const allIds = Array.from(new Set([...KNOWN_AGENTS, ...Object.keys(agentsMap)]));
      draftAgents = allIds.map((id) => {
        const raw = Object.hasOwn(agentsMap, id) ? agentsMap[id] : undefined;
        if (raw === undefined) return { id, mode: "unset", minutes: 55 };
        if (raw === -1) return { id, mode: "inherit", minutes: 55 };
        if (raw === 0) return { id, mode: "off", minutes: 55 };
        return { id, mode: "custom", minutes: raw };
      });
      renderDraftAgents();

      drawerOpen = true;
      $("backdrop").classList.add("open");
      $("configDrawer").classList.add("open");
    }

    function renderDraftAgents() {
      $("agentRows").innerHTML = draftAgents.map((a, idx) => {
        const isCustom = a.mode === "custom";
        const isOff = a.mode === "off";
        const isInherit = a.mode === "inherit" || a.mode === "unset";
        return '<div class="agent-row" data-agent-idx="' + idx + '">' +
          '<strong class="mono">' + esc(a.id) + '</strong>' +
          '<div class="seg" role="group" aria-label="' + esc(a.id) + ' 模式">' +
            '<button type="button" class="' + (isInherit ? "active inh" : "") + '" data-agent-mode="inherit" data-agent-idx="' + idx + '">继承</button>' +
            '<button type="button" class="' + (isOff ? "active off" : "") + '" data-agent-mode="off" data-agent-idx="' + idx + '">关闭</button>' +
            '<button type="button" class="' + (isCustom ? "active on" : "") + '" data-agent-mode="custom" data-agent-idx="' + idx + '">自定义</button>' +
          '</div>' +
          '<div class="min-input-wrap" style="opacity:' + (isCustom ? "1" : "0.45") + ';">' +
            '<input type="number" min="1" step="1" class="nums" value="' + (isCustom ? esc(a.minutes) : "") + '" ' +
              'placeholder="' + (isOff ? "已关" : "全局") + '" ' + (isCustom ? "" : "disabled") + ' data-agent-min="' + idx + '" />' +
            '<span>m</span>' +
          '</div>' +
          '<span class="sub-line mono">' + (isCustom ? (esc(a.minutes) + "m") : (isOff ? "0" : (a.mode === "inherit" ? "-1" : "默认"))) + '</span>' +
        '</div>';
      }).join("");
    }

    async function saveConfigFromDrawer() {
      const errBox = $("drawerError");
      errBox.style.display = "none";
      const defaultMinutes = Number($("cfgDefaultMinutes").value);
      const pollSec = Number($("cfgPollSec").value);
      const maxPings = Number($("cfgMaxPings").value);
      const uiPort = Number($("cfgUiPort").value);
      const roles = $("cfgRoles").value.split(",").map((s) => s.trim()).filter(Boolean);

      if (!Number.isFinite(defaultMinutes) || defaultMinutes < 0) {
        errBox.textContent = "全局默认间隔必须为 >= 0 的数字。";
        errBox.style.display = "block";
        return;
      }
      const agents = {};
      for (const a of draftAgents) {
        if (a.mode === "inherit") agents[a.id] = -1;
        else if (a.mode === "off") agents[a.id] = 0;
        else if (a.mode === "custom") {
          const v = Number(a.minutes);
          if (!Number.isFinite(v) || v <= 0) {
            errBox.textContent = "工具 " + a.id + " 的自定义分钟必须大于 0。";
            errBox.style.display = "block";
            return;
          }
          agents[a.id] = v;
        }
      }
      try {
        const res = await api("POST", "/api/config", {
          keepalive: {
            default_minutes: defaultMinutes,
            agents,
            roles: roles.length ? roles : ["router", "pm"],
            poll_interval_seconds: pollSec,
            max_consecutive_pings: maxPings,
            ui_port: uiPort,
            subject: $("cfgSubject").value.trim(),
            prompt: $("cfgPrompt").value.trim()
          }
        });
        closeAllOverlays();
        renderSnapshot(res.snapshot);
        showToast(res.restart_hint || "全局保活规则已保存并立即生效");
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = "block";
      }
    }

    // --- Event Wiring ---
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    $("refreshBtn").addEventListener("click", () => refreshSnapshot(true));
    $("maintRefreshBtn").addEventListener("click", () => refreshSnapshot(true));
    $("configBtn").addEventListener("click", openDrawer);
    $("closeDrawerBtn").addEventListener("click", closeAllOverlays);
    $("cancelDrawerBtn").addEventListener("click", closeAllOverlays);
    $("backdrop").addEventListener("click", closeAllOverlays);
    $("saveConfigBtn").addEventListener("click", () => withAction(saveConfigFromDrawer));

    $("pauseBtn").addEventListener("click", () => withAction(async () => {
      const nextPaused = !currentSnapshot?.overrides?.paused;
      const res = await api("POST", "/api/pause", { paused: nextPaused });
      renderSnapshot(res.snapshot);
      showToast(nextPaused ? "已暂停全局保活" : "已恢复全局保活");
    }));

    const runManualTick = () => withAction(async () => {
      const res = await api("POST", "/api/tick", {});
      renderSnapshot(res.snapshot);
      const n = res.tick?.pinged?.length || 0;
      showToast(n > 0 ? ("巡检完成，已发送 " + n + " 次保活 Ping") : "巡检完成，暂无成员达到触发阈值");
    });
    $("tickBtn").addEventListener("click", runManualTick);
    $("maintTickBtn").addEventListener("click", runManualTick);

    $("pruneLinksBtn").addEventListener("click", () => {
      const count = currentSnapshot?.stale_worktree_links?.length || 0;
      if (!count) return;
      openConfirmModal({
        title: "清理 " + count + " 条失效工作树链接",
        desc: "仅从 worktree-links.json 移除已不在 Orca 中存在的失效链接索引，绝不删除任何本地 Git 工作树或代码。",
        okLabel: "确认清理失效链接",
        okClass: "warn-btn",
        onConfirm: async () => {
          const res = await api("POST", "/api/manage/prune-worktree-links", {});
          closeAllOverlays();
          renderSnapshot(res.snapshot);
          showToast("已清理 " + (res.result?.pruned_count || 0) + " 条失效工作树链接");
        }
      });
    });

    $("teamSearchInput").addEventListener("input", (e) => {
      teamSearchQuery = e.target.value || "";
      if (currentSnapshot) renderTeamsView(currentSnapshot);
    });
    document.querySelectorAll("[data-team-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        teamFilter = btn.dataset.teamFilter;
        document.querySelectorAll("[data-team-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        if (currentSnapshot) renderTeamsView(currentSnapshot);
      });
    });
    $("showIdleWorkspacesToggle").addEventListener("change", (e) => {
      showIdleWorkspaces = e.target.checked;
      if (currentSnapshot) renderTeamsView(currentSnapshot);
    });

    $("kaSearchInput").addEventListener("input", (e) => {
      kaSearchQuery = e.target.value || "";
      if (currentSnapshot) renderKeepaliveView(currentSnapshot);
    });
    document.querySelectorAll("[data-ka-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        kaFilter = btn.dataset.kaFilter;
        document.querySelectorAll("[data-ka-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        if (currentSnapshot) renderKeepaliveView(currentSnapshot);
      });
    });

    $("addAgentBtn").addEventListener("click", () => {
      let id = $("newAgentId").value.trim().toLowerCase();
      if (!id) return;
      if (id === "agy") id = "antigravity";
      if (draftAgents.some((a) => a.id === id)) {
        showToast("工具 " + id + " 已在列表中", "err");
        return;
      }
      draftAgents.push({ id, mode: "custom", minutes: 55 });
      $("newAgentId").value = "";
      renderDraftAgents();
    });

    $("agentRows").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-agent-mode]");
      if (!btn) return;
      const idx = Number(btn.dataset.agentIdx);
      const mode = btn.dataset.agentMode;
      if (draftAgents[idx]) {
        draftAgents[idx].mode = mode;
        renderDraftAgents();
      }
    });
    $("agentRows").addEventListener("input", (e) => {
      const inp = e.target.closest("[data-agent-min]");
      if (!inp) return;
      const idx = Number(inp.dataset.agentMin);
      if (draftAgents[idx]) {
        draftAgents[idx].minutes = Number(inp.value);
      }
    });

    // Modal confirm handlers
    $("modalCancelBtn").addEventListener("click", closeAllOverlays);
    $("modalConfirmBtn").addEventListener("click", () => withAction(async () => {
      if (!pendingEnableTarget) return;
      const minutes = Number($("modalMinutesInput").value);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        showToast("请输入大于 0 的分钟数", "err");
        return;
      }
      const key = pendingEnableTarget.overrideKey;
      const res = await api("POST", "/api/override/member", { override_key: key, enabled: true, minutes });
      closeAllOverlays();
      renderSnapshot(res.snapshot);
      showToast("已为该成员开启 " + minutes + " 分钟保活");
    }, { button: $("modalConfirmBtn") }));

    $("reclaimChoices").addEventListener("change", (e) => {
      if (e.target.name === "reclaimSeatChoice" && pendingReclaimCtx) {
        pendingReclaimCtx.selectedMemberId = e.target.value;
        document.querySelectorAll("#reclaimChoices .radio-card").forEach((c) => {
          const inp = c.querySelector("input");
          c.classList.toggle("selected", Boolean(inp && inp.checked));
        });
      }
    });
    $("reclaimCancelBtn").addEventListener("click", closeAllOverlays);
    $("reclaimConfirmBtn").addEventListener("click", () => withAction(async () => {
      if (!pendingReclaimCtx?.selectedMemberId) return;
      const res = await api("POST", "/api/manage/reclaim", {
        workspace_key: pendingReclaimCtx.workspaceKey,
        target_address: pendingReclaimCtx.targetAddress,
        dead_member_id: pendingReclaimCtx.selectedMemberId
      });
      closeAllOverlays();
      renderSnapshot(res.snapshot);
      showToast(res.result?.is_router ? "已接回团队 Router 身份" : "已将窗口认领回原席位，任务与保活覆盖已保留");
    }, { button: $("reclaimConfirmBtn"), errorBoxId: "reclaimError" }));

    $("joinCancelBtn").addEventListener("click", closeAllOverlays);
    $("joinConfirmBtn").addEventListener("click", () => withAction(async () => {
      if (!pendingJoinCtx) return;
      const role = $("joinRoleSelect").value;
      const taskId = $("joinTaskInput").value.trim() || null;
      const displayName = $("joinNameInput").value.trim() || null;
      const res = await api("POST", "/api/manage/join", {
        workspace_key: pendingJoinCtx.workspaceKey,
        target_address: pendingJoinCtx.targetAddress,
        role,
        task_id: taskId,
        display_name: displayName
      });
      closeAllOverlays();
      renderSnapshot(res.snapshot);
      showToast("已安全编入岗位：" + role + "（窗口已保护）");
    }, { button: $("joinConfirmBtn"), errorBoxId: "joinError" }));

    $("confirmCancelBtn").addEventListener("click", closeAllOverlays);
    $("confirmOkBtn").addEventListener("click", () => {
      const fn = pendingConfirmAction;
      if (typeof fn === "function") {
        withAction(() => fn(), { button: $("confirmOkBtn"), errorBoxId: "confirmError" });
      }
    });

    // Delegated clicks across all 3 views
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el) return;
      const action = el.dataset.action;

      if (action === "open-config") { openDrawer(); return; }
      if (action === "toggle-fed") {
        const key = el.dataset.wsKey;
        if (expandedFederated.has(key)) expandedFederated.delete(key);
        else expandedFederated.add(key);
        if (currentSnapshot) renderTeamsView(currentSnapshot);
        return;
      }
      if (action === "resume-global") {
        withAction(async () => {
          const res = await api("POST", "/api/pause", { paused: false });
          renderSnapshot(res.snapshot);
          showToast("已恢复全局保活");
        });
        return;
      }
      if (action === "ping-now") {
        withAction(async () => {
          const res = await api("POST", "/api/ping-now", {
            workspace_key: el.dataset.wsKey,
            member_id: el.dataset.memberId
          });
          renderSnapshot(res.snapshot);
          showToast("已发送保活 Ping（" + (res.ping?.message_id || "ok") + "）");
        });
        return;
      }
      if (action === "disable-member") {
        withAction(async () => {
          const res = await api("POST", "/api/override/member", {
            override_key: el.dataset.overrideKey,
            enabled: false
          });
          renderSnapshot(res.snapshot);
          showToast("已关闭该成员保活");
        });
        return;
      }
      if (action === "reset-member") {
        withAction(async () => {
          const res = await api("POST", "/api/override/member", {
            override_key: el.dataset.overrideKey,
            reset: true
          });
          renderSnapshot(res.snapshot);
          showToast("已恢复继承全局/工具规则");
        });
        return;
      }
      if (action === "retire-dead-one") {
        const wsKey = el.dataset.wsKey;
        const memberId = el.dataset.memberId;
        withAction(() => runRetireDead(wsKey, [memberId], false));
        return;
      }
      if (action === "retire-all-dead") {
        const wsKey = el.dataset.wsKey;
        const team = (currentSnapshot?.teams || []).find((t) => t.workspace_key === wsKey);
        const ids = (team?.zombie_members || []).map((z) => z.member_id).filter(Boolean);
        if (!ids.length) return;
        withAction(() => runRetireDead(wsKey, ids, false));
        return;
      }
      if (action === "leave-member") {
        const wsKey = el.dataset.wsKey;
        const memberId = el.dataset.memberId;
        const team = (currentSnapshot?.teams || []).find((t) => t.workspace_key === wsKey);
        const mem = (team?.online_members || []).find((m) => m.member_id === memberId);
        openConfirmModal({
          title: "确认从团队逻辑退场",
          desc: "将「" + (mem?.display_name || memberId) + "」从团队名册中退出。此操作绝不会关闭你的 Orca 终端或聊天窗口，稍后可随时重新编入。",
          okLabel: "确认逻辑退场",
          okClass: "warn-btn",
          onConfirm: () => runLeaveMember(wsKey, memberId, false)
        });
        return;
      }
      if (action === "open-reclaim") {
        openReclaimModal(el.dataset.wsKey, el.dataset.addr);
        return;
      }
      if (action === "open-join") {
        openJoinModal(el.dataset.wsKey, el.dataset.addr);
        return;
      }
      if (action === "cleanup-ghost") {
        const wsKey = el.dataset.wsKey;
        const g = (currentSnapshot?.ghost_teams || []).find((x) => x.workspace_key === wsKey);
        openConfirmModal({
          title: "清理幽灵团队残留 — " + (g?.workspace_name || wsKey),
          desc: "将删除 ~/.agents/orca-team/runtime/" + wsKey + " 及关联的失效子工作树链接与保活覆盖。",
          detailHtml:
            '<div><strong>安全承诺：</strong>~/.agents/orca-team/session/ 下的所有历史会话 Markdown 日志将被<strong>完整保留</strong>。</div>' +
            '<div class="sub-line" style="margin-top:4px;">执行前会再次实时向 Orca 确认该工作区确实已不存在。</div>',
          okLabel: "确认清理残留目录",
          okClass: "danger-solid",
          onConfirm: async () => {
            const res = await api("POST", "/api/manage/cleanup-ghost-team", { workspace_key: wsKey });
            closeAllOverlays();
            renderSnapshot(res.snapshot);
            showToast("已清理幽灵团队「" + (res.result?.workspace_name || wsKey) + "」（历史日志已保留）");
          }
        });
      }
    });

    // Switch toggles & inline custom minutes
    document.addEventListener("change", (e) => {
      const el = e.target;
      const action = el.dataset?.action;
      if (!action) return;

      if (action === "toggle-ws") {
        const enabled = el.checked;
        const wsKey = el.dataset.wsKey;
        withAction(async () => {
          const res = await api("POST", "/api/override/workspace", { workspace_key: wsKey, enabled: enabled ? null : false });
          renderSnapshot(res.snapshot);
          showToast(enabled ? "已恢复该团队保活" : "已暂停该团队保活");
        });
        return;
      }
      if (action === "toggle-member") {
        const checked = el.checked;
        const overrideKey = el.dataset.overrideKey;
        const effMin = Number(el.dataset.effMin || 0);
        if (checked && effMin <= 0) {
          el.checked = false;
          openMinutesModal({ overrideKey, label: el.dataset.label || overrideKey });
          return;
        }
        withAction(async () => {
          const res = await api("POST", "/api/override/member", { override_key: overrideKey, enabled: checked });
          renderSnapshot(res.snapshot);
          showToast(checked ? "已开启该成员保活" : "已关闭该成员保活");
        });
        return;
      }
      if (action === "set-minutes") {
        const raw = el.value.trim();
        const overrideKey = el.dataset.overrideKey;
        if (raw === "") {
          withAction(async () => {
            const res = await api("POST", "/api/override/member", { override_key: overrideKey, minutes: null });
            renderSnapshot(res.snapshot);
            showToast("已清除单成员自定义分钟，恢复继承规则");
          });
          return;
        }
        const num = Number(raw);
        if (!Number.isFinite(num) || num <= 0) {
          showToast("分钟数必须大于 0", "err");
          if (currentSnapshot) renderKeepaliveView(currentSnapshot);
          return;
        }
        withAction(async () => {
          const res = await api("POST", "/api/override/member", { override_key: overrideKey, enabled: true, minutes: num });
          renderSnapshot(res.snapshot);
          showToast("已将该成员保活间隔调整为 " + num + " 分钟");
        });
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeAllOverlays();
    });

    refreshSnapshot(true);
    setInterval(() => {
      const ae = document.activeElement;
      const editing = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT");
      if (!drawerOpen && !activeModal && !editing && !busyAction) {
        refreshSnapshot(false);
      }
    }, 15000);
  </script>
</body>
</html>`;
}
