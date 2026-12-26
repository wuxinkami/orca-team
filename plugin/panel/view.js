/**
 * Pure HTML renderer for Team Chat right-sidebar panel (Variant B).
 * Zero fake data, zero external assets, strict HTML escaping.
 */

import {
  normalizeAvatarState,
  renderAvatarSpriteDefs,
  renderPixelAvatarUse,
  resolveMemberAvatarFamily,
} from './avatars.js';
import { renderComposer } from './composer.js';
import {
  cleanWorkspaceLabel,
  formatMemberChineseIdentity,
  formatMemberFullHierarchyId,
  formatMemberStripCaption,
  getWorktreeShortLabel as resolveWorktreeShortLabel,
  resolveMemberRuntimeMeta,
  resolveMemberWorkspaceLabel,
  sanitizeMentionHandle,
} from './identity.js';
import {
  filterTimelineMessages,
  getFilterableMembers,
  isViewingUnassigned,
  renderChatTimeline,
  renderSingleMessageHtml,
  UNASSIGNED_CHATROOM_ID,
} from './messages.js';

const CLI_META = {
  claude: { code: 'CL', label: 'Claude Code', cls: 'badge-cli-claude' },
  'claude-code': { code: 'CL', label: 'Claude Code', cls: 'badge-cli-claude' },
  codex: { code: 'CX', label: 'Codex', cls: 'badge-cli-codex' },
  antigravity: { code: 'AG', label: 'Antigravity', cls: 'badge-cli-antigravity' },
  agy: { code: 'AG', label: 'Antigravity', cls: 'badge-cli-antigravity' },
  hermes: { code: 'HM', label: 'Hermes', cls: 'badge-cli-hermes' },
  opencode: { code: 'OC', label: 'OpenCode', cls: 'badge-cli-opencode' },
  gemini: { code: 'GM', label: 'Gemini CLI', cls: 'badge-cli-antigravity' },
  'gemini-cli': { code: 'GM', label: 'Gemini CLI', cls: 'badge-cli-antigravity' },
  qwen: { code: 'QW', label: 'Qwen Code', cls: 'badge-cli-hermes' },
  'qwen-code': { code: 'QW', label: 'Qwen Code', cls: 'badge-cli-hermes' },
};

const STATE_LABELS = {
  working: '工作中',
  blocked: '等待/阻塞',
  done: '已完成',
  idle: '待命',
  retired: '已退场',
};

function getCliMeta(agentCli) {
  const raw = typeof agentCli === 'string' ? agentCli.trim() : '';
  const key = raw.toLowerCase();
  if (key && Object.hasOwn(CLI_META, key)) {
    return CLI_META[key];
  }
  const letters = raw.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase();
  return {
    code: letters || 'AI',
    label: raw || 'Agent',
    cls: 'badge-cli-default',
  };
}

function isMemberRetired(member) {
  if (!member) return false;
  return Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
}

function formatMentionHandle(member, chatroom = null) {
  return sanitizeMentionHandle(member, chatroom);
}

function getScopedMembers(chatroom, selectedWorktreeId) {
  const all = Array.isArray(chatroom?.members) ? chatroom.members.filter(Boolean) : [];
  const scoped = selectedWorktreeId
    ? all.filter((m) => m.workspaceId === selectedWorktreeId)
    : all;
  const active = [];
  const retired = [];
  for (const member of scoped) {
    if (isMemberRetired(member)) {
      retired.push(member);
    } else {
      active.push(member);
    }
  }
  return { all, scoped, active, retired };
}

function buildMemberTooltip(member, familyInfo, avatarState, cliMeta, chatroom = null, selectedWorktreeId = null) {
  const cnIdentity = formatMemberChineseIdentity(member, chatroom, selectedWorktreeId);
  const fullId = formatMemberFullHierarchyId(member, chatroom);
  const runtimeMeta = resolveMemberRuntimeMeta(member);
  const stateLabel = avatarState.retired ? STATE_LABELS.retired : (STATE_LABELS[avatarState.state] || STATE_LABELS.idle);
  const parts = [
    cnIdentity,
    fullId,
    `${familyInfo.label} (${stateLabel})`,
    cliMeta.label,
  ];
  if (runtimeMeta.modelId) parts.push(runtimeMeta.modelId);
  if (runtimeMeta.effort) parts.push(`思考:${runtimeMeta.effort}`);
  return parts.join(' · ');
}

function renderMemberAvatarButton(member, { showCliBadge = false, surface = 'strip', usedAvatars = null, chatroom = null, selectedWorktreeId = null } = {}) {
  const familyInfo = resolveMemberAvatarFamily(member);
  const avatarState = normalizeAvatarState(member.state, isMemberRetired(member));
  const cliMeta = getCliMeta(member.agentCli);
  const svg = renderPixelAvatarUse(familyInfo.family, avatarState.state, usedAvatars);
  const tooltip = buildMemberTooltip(member, familyInfo, avatarState, cliMeta, chatroom, selectedWorktreeId);
  const stateClass = avatarState.retired ? 'state-retired' : `state-${avatarState.state}`;
  const cliBadgeHtml = showCliBadge
    ? `<span class="strip-cli-badge ${cliMeta.cls} mono" aria-hidden="true">${escapeHtml(cliMeta.code)}</span>`
    : '';

  return `
    <span class="px-avatar-wrap">
      <button
        type="button"
        class="px-avatar-btn ${stateClass}"
        data-action="focus-member"
        data-avatar-surface="${escapeHtml(surface)}"
        data-endpoint-id="${escapeHtml(member.endpointId || '')}"
        data-member-id="${escapeHtml(member.memberId || '')}"
        data-member-kind="${escapeHtml(member.kind || 'terminal')}"
        data-workspace-id="${escapeHtml(member.workspaceId || '')}"
        data-model-family="${escapeHtml(familyInfo.family)}"
        data-member-state="${escapeHtml(avatarState.retired ? 'retired' : avatarState.state)}"
        title="${escapeHtml(tooltip)}"
        aria-label="${escapeHtml(tooltip)}"
      >${svg}</button>
      ${cliBadgeHtml}
    </span>
  `;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatBranchName(branch) {
  if (!branch || typeof branch !== 'string') return '';
  return cleanWorkspaceLabel(branch);
}

export function truncateLabel(text, maxLen = 16) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const chars = [...raw];
  if (chars.length <= maxLen) return raw;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

export function getWorktreeShortLabel(wt) {
  return resolveWorktreeShortLabel(wt);
}

export function resolveActiveChatroom(snapshot) {
  if (!snapshot || isViewingUnassigned(snapshot)) return null;
  const fromGroups = findWorkspaceById(snapshot, snapshot.selectedWorkspaceId);
  if (snapshot.activeChatroom && (!snapshot.selectedWorkspaceId || snapshot.activeChatroom.id === snapshot.selectedWorkspaceId)) {
    return snapshot.activeChatroom;
  }
  return fromGroups || snapshot.activeChatroom || null;
}

export function getChildWorktreesForMenu(ws) {
  if (!ws || !Array.isArray(ws.childWorktrees)) return [];
  return ws.childWorktrees.filter((wt) => wt && wt.id && !wt.isHome && wt.id !== ws.id);
}

export function getWorktreeFilterOptions(chatroom) {
  if (!chatroom || !Array.isArray(chatroom.childWorktrees) || chatroom.childWorktrees.length === 0) {
    return [];
  }
  const seen = new Set();
  const options = [];
  let hasHome = false;

  for (const wt of chatroom.childWorktrees) {
    if (!wt || !wt.id || seen.has(wt.id)) continue;
    seen.add(wt.id);
    if (wt.isHome || wt.id === chatroom.id) hasHome = true;
    options.push(wt);
  }

  if (!hasHome) {
    options.unshift({
      id: chatroom.id,
      name: chatroom.name,
      branch: chatroom.branch,
      shortBranch: formatBranchName(chatroom.branch) || chatroom.name,
      path: chatroom.path,
      kind: chatroom.kind,
      isHome: true,
      status: chatroom.status,
      ...(Number.isFinite(chatroom.activeMemberCount) ? { activeMemberCount: chatroom.activeMemberCount } : {}),
      activeAgentCount: chatroom.activeAgentCount ?? 0,
      isMainFocused: chatroom.isMainFocused,
    });
  }

  options.sort((a, b) => {
    const aHome = Boolean(a.isHome || a.id === chatroom.id);
    const bHome = Boolean(b.isHome || b.id === chatroom.id);
    if (aHome !== bHome) return aHome ? -1 : 1;
    return 0;
  });

  return options.length >= 2 ? options : [];
}

export function normalizeStatusTone(status) {
  const raw = typeof status === 'string'
    ? status
    : (status && typeof status === 'object' && typeof status.state === 'string' ? status.state : '');
  const lowered = raw.toLowerCase();
  if (lowered === 'working' || lowered === 'active') return 'working';
  if (lowered === 'blocked' || lowered === 'waiting' || lowered === 'permission') return 'blocked';
  if (lowered === 'done') return 'done';
  return 'idle';
}

export function findWorkspaceById(snapshot, workspaceId) {
  if (!snapshot || !workspaceId || !Array.isArray(snapshot.groups)) return null;
  for (const group of snapshot.groups) {
    if (!group || !Array.isArray(group.workspaces)) continue;
    const found = group.workspaces.find((ws) => ws && ws.id === workspaceId);
    if (found) return found;
  }
  return null;
}

export function flattenWorkspaces(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.groups)) return [];
  const list = [];
  for (const group of snapshot.groups) {
    if (!group || !Array.isArray(group.workspaces)) continue;
    for (const ws of group.workspaces) {
      if (ws) list.push(ws);
    }
  }
  return list;
}

function renderChevronSvg(expanded) {
  return expanded
    ? '<svg class="tc-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    : '<svg class="tc-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function renderRefreshSvg() {
  return '<svg class="tc-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.4-3.46M13 3v3h-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function renderUnassignedMenuItem(snapshot) {
  const unassignedCount = Number.isFinite(snapshot?.unassignedCount)
    ? Math.max(0, snapshot.unassignedCount)
    : 0;
  const isSelected = isViewingUnassigned(snapshot);
  const countPill = unassignedCount > 0
    ? `<span class="tc-pill tc-pill-warn mono" data-unassigned-count="${unassignedCount}">${unassignedCount}</span>`
    : '<span class="ws-menu-agents mono" data-unassigned-count="0">0</span>';

  return `
    <div class="ws-menu-footer" data-region="unassigned-menu-entry">
      <button
        type="button"
        class="ws-menu-item ws-menu-unassigned ${isSelected ? 'is-selected' : ''} ${unassignedCount > 0 ? 'has-unassigned' : ''}"
        role="menuitemradio"
        aria-checked="${isSelected ? 'true' : 'false'}"
        data-action="select-workspace"
        data-workspace-id="${UNASSIGNED_CHATROOM_ID}"
        title="独立只读视图：查看无法归属到当前活跃工作区的历史孤儿消息"
      >
        <span class="ws-menu-row-top">
          <span class="ws-menu-name-wrap">
            <span class="ws-menu-name">未归属消息 (${unassignedCount})</span>
          </span>
          <span class="ws-menu-badges">
            <span class="tc-pill tc-pill-readonly">只读</span>
            ${countPill}
          </span>
        </span>
        <span class="ws-menu-row-sub">
          <span class="ws-menu-branch">历史孤儿消息 · 不混入业务聊天室</span>
        </span>
      </button>
    </div>
  `;
}

function renderWorkspaceMenu(snapshot, selectedId) {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  const totalWorkspaces = flattenWorkspaces(snapshot).length;
  const selectedWorktreeId = snapshot?.selectedWorktreeId ?? null;
  const unassignedFooter = renderUnassignedMenuItem(snapshot);

  if (totalWorkspaces === 0) {
    return `
      <div class="ws-menu" role="menu" aria-label="工作区列表" data-region="workspace-menu">
        <div class="ws-menu-empty">当前未发现 Orca 工作区</div>
        ${unassignedFooter}
      </div>
    `;
  }

  const groupBlocks = groups
    .filter((group) => group && Array.isArray(group.workspaces) && group.workspaces.length > 0)
    .map((group) => {
      const groupTitle = group.projectName || '未分组工作区';
      const itemsHtml = group.workspaces.map((ws) => {
        const isSelectedRoom = ws.id === selectedId;
        const isParentSelected = isSelectedRoom && !selectedWorktreeId;
        const subWorktrees = getChildWorktreesForMenu(ws);
        const childHasMain = subWorktrees.some((wt) => Boolean(wt.isMainFocused || (snapshot.mainWorkspaceId && wt.id === snapshot.mainWorkspaceId)));
        const isMain = !childHasMain && Boolean(ws.isMainFocused || (snapshot.mainWorkspaceId && ws.id === snapshot.mainWorkspaceId));
        const branchText = formatBranchName(ws.branch);
        const locationLabel = branchText || (ws.kind === 'folder' ? '文件夹' : '工作树');
        const activeCount = Number.isFinite(ws.activeMemberCount)
          ? Math.max(0, ws.activeMemberCount)
          : (Number.isFinite(ws.activeAgentCount) ? Math.max(0, ws.activeAgentCount) : 0);
        const unreadCount = Number.isFinite(ws.unreadCount) ? Math.max(0, ws.unreadCount) : 0;
        const statusTone = normalizeStatusTone(ws.status);
        const totalWtCount = subWorktrees.length > 0 ? subWorktrees.length + 1 : 0;
        const teamBadge = ws.isOrcaTeam
          ? `<span class="tc-pill tc-pill-team">${escapeHtml(ws.packId || 'orca-team')}</span>`
          : (totalWtCount > 1 ? `<span class="tc-pill tc-pill-wt mono">${totalWtCount} wt</span>` : '');

        const subItemsHtml = subWorktrees.length > 0
          ? `<div class="ws-sublist" role="group" aria-label="${escapeHtml(ws.name)} 子工作树">${subWorktrees.map((wt) => {
              const wtFullBranch = getWorktreeShortLabel(wt);
              const wtDisplayBranch = truncateLabel(wtFullBranch, 16);
              const wtActiveCount = Number.isFinite(wt.activeMemberCount)
                ? Math.max(0, wt.activeMemberCount)
                : (Number.isFinite(wt.activeAgentCount) ? Math.max(0, wt.activeAgentCount) : 0);
              const wtIsSelected = isSelectedRoom && selectedWorktreeId === wt.id;
              const wtIsMain = Boolean(wt.isMainFocused || (snapshot.mainWorkspaceId && wt.id === snapshot.mainWorkspaceId));
              const wtTone = normalizeStatusTone(wt.status);
              const wtTitle = wt.path ? `${wtFullBranch} · ${wt.path}` : wtFullBranch;

              return `
                <button
                  type="button"
                  class="ws-menu-subitem ${wtIsSelected ? 'is-selected' : ''}"
                  role="menuitemradio"
                  aria-checked="${wtIsSelected ? 'true' : 'false'}"
                  data-action="select-worktree"
                  data-workspace-id="${escapeHtml(ws.id)}"
                  data-worktree-id="${escapeHtml(wt.id)}"
                  title="${escapeHtml(wtTitle)}"
                >
                  <span class="ws-subitem-left">
                    <span class="ws-subitem-branch-line" aria-hidden="true">└</span>
                    <span class="status-dot status-${wtTone}" aria-hidden="true"></span>
                    <span class="ws-subitem-name mono">${escapeHtml(wtDisplayBranch)}</span>
                  </span>
                  <span class="ws-menu-badges">
                    ${wtIsMain ? '<span class="tc-pill tc-pill-main" data-badge="main-window">主窗</span>' : ''}
                    <span class="ws-menu-agents mono">${wtActiveCount} 在线</span>
                  </span>
                </button>
              `;
            }).join('')}</div>`
          : '';

        return `
          <div class="ws-menu-entry">
            <button
              type="button"
              class="ws-menu-item ${isParentSelected ? 'is-selected' : ''} ${unreadCount > 0 ? 'has-unread' : ''}"
              role="menuitemradio"
              aria-checked="${isParentSelected ? 'true' : 'false'}"
              data-action="select-workspace"
              data-workspace-id="${escapeHtml(ws.id)}"
              title="${escapeHtml(ws.path || ws.name)}"
            >
              <span class="ws-menu-row-top">
                <span class="ws-menu-name-wrap">
                  <span class="status-dot status-${statusTone}" aria-hidden="true"></span>
                  <span class="ws-menu-name mono">${escapeHtml(ws.name)}</span>
                </span>
                <span class="ws-menu-badges">
                  ${teamBadge}
                  ${isMain ? '<span class="tc-pill tc-pill-main" data-badge="main-window">主窗</span>' : ''}
                  ${unreadCount > 0 ? `<span class="tc-pill tc-pill-unread mono" data-unread-count="${unreadCount}" title="${unreadCount} 条本地未读消息"><span class="unread-dot" aria-hidden="true"></span>${unreadCount}</span>` : ''}
                </span>
              </span>
              <span class="ws-menu-row-sub">
                <span class="ws-menu-branch mono">${escapeHtml(locationLabel)}</span>
                <span class="ws-menu-agents mono">${activeCount} 在线</span>
              </span>
            </button>
            ${subItemsHtml}
          </div>
        `;
      }).join('');

      return `
        <div class="ws-group" role="group" aria-label="${escapeHtml(groupTitle)}" data-project-id="${escapeHtml(group.projectId ?? '')}">
          <div class="ws-group-head">
            <span class="ws-group-name">${escapeHtml(groupTitle)}</span>
            <span class="ws-group-count mono">${group.workspaces.length}</span>
          </div>
          <div class="ws-group-list">${itemsHtml}</div>
        </div>
      `;
    })
    .join('');

  return `
    <div class="ws-menu" role="menu" aria-label="工作区列表" data-region="workspace-menu">
      ${groupBlocks}
      ${unassignedFooter}
    </div>
  `;
}

export function renderHeader(state) {
  const { snapshot, dropdownOpen, busy } = state;
  const workspaces = flattenWorkspaces(snapshot);
  const unassignedMode = isViewingUnassigned(snapshot);
  const selected = unassignedMode ? null : (findWorkspaceById(snapshot, snapshot?.selectedWorkspaceId) || null);
  const triggerName = unassignedMode
    ? '只读 · 未归属消息'
    : (selected
      ? selected.name
      : (workspaces.length > 0 ? '选择工作区' : '暂无工作区'));
  const triggerBranch = selected ? formatBranchName(selected.branch) : '';
  const totalOtherUnread = workspaces.reduce((sum, ws) => {
    if (selected && ws.id === selected.id) return sum;
    return sum + (Number.isFinite(ws.unreadCount) && ws.unreadCount > 0 ? ws.unreadCount : 0);
  }, 0);
  const previewMode = Boolean(snapshot?.previewMode);
  const mainInSelectedRoom = Boolean(
    selected
      && snapshot?.mainWorkspaceId
      && (selected.id === snapshot.mainWorkspaceId
        || (Array.isArray(selected.childWorktrees) && selected.childWorktrees.some((wt) => wt?.id === snapshot.mainWorkspaceId))),
  );
  const showPreviewBanner = Boolean(
    !unassignedMode
      && previewMode
      && snapshot?.selectedWorkspaceId
      && (snapshot?.selectedWorktreeId
        ? snapshot.selectedWorktreeId !== snapshot.mainWorkspaceId
        : !mainInSelectedRoom),
  );
  const mainWs = findWorkspaceById(snapshot, snapshot?.mainWorkspaceId);
  const mainWsLabel = snapshot?.mainWorkspaceName || mainWs?.name || '未知工作区';
  const previewBannerHtml = showPreviewBanner
    ? `
      <div class="preview-banner" role="status" data-region="preview-banner">
        <span class="preview-banner-text">仅预览 · 主窗在 <strong class="mono">${escapeHtml(mainWsLabel)}</strong></span>
        <button
          type="button"
          class="preview-sync-btn"
          data-action="switch-main-to-selected"
          ${busy.switchMain ? 'disabled' : ''}
        >${busy.switchMain ? '切换中…' : '切主窗'}</button>
      </div>
    `
    : '';

  return `
    <header class="tc-header" data-region="header">
      <div class="tc-header-row">
        <div class="ws-select-wrap">
          <button
            type="button"
            class="ws-trigger"
            data-action="toggle-dropdown"
            aria-haspopup="menu"
            aria-expanded="${dropdownOpen ? 'true' : 'false'}"
            title="${escapeHtml(selected?.path || triggerName)}"
          >
            <span class="ws-trigger-main">
              <span class="ws-trigger-name mono">${escapeHtml(triggerName)}</span>
              ${triggerBranch ? `<span class="ws-branch-chip mono">${escapeHtml(triggerBranch)}</span>` : ''}
              ${totalOtherUnread > 0 ? `<span class="tc-pill tc-pill-unread mono" data-total-other-unread="${totalOtherUnread}" title="其他聊天室有 ${totalOtherUnread} 条本地未读消息"><span class="unread-dot" aria-hidden="true"></span>${totalOtherUnread}</span>` : ''}
            </span>
            <span class="ws-trigger-caret">${renderChevronSvg(dropdownOpen)}</span>
          </button>
          ${dropdownOpen ? renderWorkspaceMenu(snapshot, selected?.id ?? null) : ''}
        </div>
        <button
          type="button"
          class="preview-toggle ${previewMode ? 'is-active' : ''}"
          data-action="toggle-preview"
          aria-pressed="${previewMode ? 'true' : 'false'}"
          ${busy.preview ? 'disabled' : ''}
          title="开启后切换聊天室仅预览，不联动切换 Orca 主窗口"
        >
          <span>${previewMode ? '仅预览' : '联动主窗'}</span>
        </button>
        <button
          type="button"
          class="tc-icon-btn"
          data-action="refresh-snapshot"
          aria-label="刷新工作区状态"
          title="刷新工作区状态"
          ${busy.refresh ? 'disabled' : ''}
        >
          ${renderRefreshSvg()}
        </button>
      </div>
      ${previewBannerHtml}
    </header>
  `;
}

export function renderWorktreeFilterBar(state) {
  const { snapshot } = state;
  const chatroom = resolveActiveChatroom(snapshot);
  const worktrees = getWorktreeFilterOptions(chatroom);
  if (worktrees.length < 2) return '';

  const selectedWtId = snapshot?.selectedWorktreeId ?? null;
  const members = Array.isArray(chatroom?.members) ? chatroom.members : [];
  const activeMembers = members.filter((m) => m && !m.isRetired && m.state !== 'retired' && m.orgLayer !== 'retired');
  const hasMemberList = Array.isArray(chatroom?.members);
  const totalCount = hasMemberList
    ? activeMembers.length
    : (Number.isFinite(chatroom?.activeMemberCount)
      ? Math.max(0, chatroom.activeMemberCount)
      : (Number.isFinite(chatroom?.activeAgentCount) ? Math.max(0, chatroom.activeAgentCount) : 0));

  const pills = [
    `<button
      type="button"
      class="wt-pill ${!selectedWtId ? 'is-active' : ''}"
      role="tab"
      aria-selected="${!selectedWtId ? 'true' : 'false'}"
      data-action="set-worktree-filter"
      data-worktree-id=""
      title="查看当前聊天室全部工作树"
    ><span>全部</span><span class="wt-pill-count mono">${totalCount}</span></button>`,
  ];

  for (const wt of worktrees) {
    const fullLabel = getWorktreeShortLabel(wt);
    const shortLabel = truncateLabel(fullLabel, 16);
    const isActive = selectedWtId === wt.id;
    const count = hasMemberList
      ? activeMembers.filter((m) => m.workspaceId === wt.id).length
      : (Number.isFinite(wt.activeMemberCount)
        ? Math.max(0, wt.activeMemberCount)
        : (Number.isFinite(wt.activeAgentCount) ? Math.max(0, wt.activeAgentCount) : 0));

    pills.push(
      `<button
        type="button"
        class="wt-pill mono ${isActive ? 'is-active' : ''}"
        role="tab"
        aria-selected="${isActive ? 'true' : 'false'}"
        data-action="set-worktree-filter"
        data-worktree-id="${escapeHtml(wt.id)}"
        title="${escapeHtml(fullLabel)}"
      ><span>${escapeHtml(shortLabel)}</span><span class="wt-pill-count">${count}</span></button>`,
    );
  }

  return `<div class="wt-filter-row" role="tablist" aria-label="按工作树筛选" data-region="worktree-filters">${pills.join('')}</div>`;
}

export function renderMemberStripSlot(state, usedAvatars = null) {
  const { snapshot, orgTreeOpen } = state;
  if (isViewingUnassigned(snapshot)) return '';
  const chatroom = resolveActiveChatroom(snapshot);
  const selectedWtId = snapshot?.selectedWorktreeId ?? null;
  const { all, active, retired } = getScopedMembers(chatroom, selectedWtId);
  const allActiveCount = Array.isArray(chatroom?.members)
    ? all.filter((m) => !isMemberRetired(m)).length
    : (Number.isFinite(chatroom?.activeMemberCount)
      ? Math.max(0, chatroom.activeMemberCount)
      : (Number.isFinite(chatroom?.activeAgentCount) ? Math.max(0, chatroom.activeAgentCount) : 0));
  const blockedCount = Array.isArray(chatroom?.members)
    ? active.filter((m) => normalizeAvatarState(m.state, false).state === 'blocked').length
    : (Number.isFinite(chatroom?.blockedCount) ? Math.max(0, chatroom.blockedCount) : 0);

  let stripContentHtml = '';
  if (!chatroom) {
    stripContentHtml = '<span class="strip-slot-text">等待工作区与成员接入</span>';
  } else if (active.length === 0) {
    const emptyText = selectedWtId
      ? '当前分支筛选下暂无活跃成员'
      : (retired.length > 0 ? '当前聊天室暂无活跃成员（展开架构查看历史成员）' : '当前聊天室暂无活跃成员');
    stripContentHtml = `<span class="strip-slot-text">${emptyText}</span>`;
  } else {
    const items = [];
    let lastWorkspaceId = null;
    for (const member of active) {
      if (lastWorkspaceId !== null && lastWorkspaceId !== member.workspaceId) {
        items.push('<span class="strip-sep" aria-hidden="true"></span>');
      }
      lastWorkspaceId = member.workspaceId;
      const shortName = formatMemberStripCaption(member, chatroom);
      const cnIdentity = formatMemberChineseIdentity(member, chatroom, selectedWtId);
      const fullId = formatMemberFullHierarchyId(member, chatroom);
      items.push(`
        <div class="strip-item" data-strip-member="${escapeHtml(member.endpointId || '')}">
          ${renderMemberAvatarButton(member, { showCliBadge: true, surface: 'strip', usedAvatars, chatroom, selectedWorktreeId: selectedWtId })}
          <span class="strip-item-cap" title="${escapeHtml(`${cnIdentity} · ${fullId}`)}">${escapeHtml(shortName)}</span>
        </div>
      `);
    }
    stripContentHtml = `<div class="strip-avatars" aria-label="常驻四态像素头像条">${items.join('')}</div>`;
  }

  const expandDisabled = !chatroom;
  const displayCount = Array.isArray(chatroom?.members) ? active.length : allActiveCount;

  return `
    <section class="tc-strip-slot" data-region="member-strip" aria-label="成员像素头像条">
      <div class="strip-slot-main">
        ${stripContentHtml}
      </div>
      <button
        type="button"
        class="strip-expand-btn ${orgTreeOpen ? 'is-active' : ''}"
        data-action="toggle-org-tree"
        aria-expanded="${orgTreeOpen ? 'true' : 'false'}"
        aria-controls="tc-org-overlay"
        ${expandDisabled ? 'disabled aria-disabled="true"' : ''}
        title="${orgTreeOpen ? '收起完整组织架构树' : '展开完整组织架构树'}"
      >
        <span class="strip-expand-top">
          <span>架构</span>
          ${blockedCount > 0 ? `<span class="status-dot status-blocked" title="${blockedCount} 名成员等待/阻塞"></span>` : ''}
        </span>
        <span class="mono">${displayCount} ${orgTreeOpen ? '▴' : '▾'}</span>
      </button>
      ${renderHoverIdentityCard(state, usedAvatars)}
    </section>
  `;
}

const CLI_SOURCE_LABELS = {
  setting: '插件设置',
  env: '环境变量',
  probe: '自动探测',
};

function renderCliErrorCard(cli, busy) {
  const probedPath = cli?.cliPath ? cli.cliPath : '未探测到可用可执行文件';
  const errorMessage = cli?.errorMessage || '未能通过 --version 与 status --json 核验 Orca CLI。';
  const mappedSource = cli?.source && cli.source !== 'none'
    ? (CLI_SOURCE_LABELS[cli.source] || cli.source)
    : '';
  const sourceLabel = mappedSource ? `（来源：${mappedSource}）` : '';

  return `
    <div class="tc-feed-scroll">
      <div class="tc-state-card tc-state-error" role="alert" data-region="cli-error">
        <div class="tc-state-head">
          <span class="tc-state-title">Orca CLI 未就绪</span>
          ${cli?.errorCode ? `<span class="tc-pill tc-pill-error mono">${escapeHtml(cli.errorCode)}</span>` : ''}
        </div>
        <p class="tc-state-desc">${escapeHtml(errorMessage)}</p>
        <dl class="tc-kv-list">
          <div class="tc-kv-row">
            <dt>已探测路径</dt>
            <dd class="mono tc-path-val">${escapeHtml(probedPath)}${escapeHtml(sourceLabel)}</dd>
          </div>
          ${cli?.remediationHint ? `
            <div class="tc-kv-row">
              <dt>排查建议</dt>
              <dd class="tc-path-val">${escapeHtml(cli.remediationHint)}</dd>
            </div>
          ` : ''}
        </dl>
        <div class="tc-guide-box">
          <div class="tc-guide-title">配置指引</div>
          <p class="tc-state-desc">请打开 <strong>Orca 设置 → 插件 → Team Chat</strong>，将 <code class="mono">orcaCliPath</code> 设置为本机真实 Orca CLI 可执行文件的绝对路径（Linux 请避免指向 GNOME 屏幕阅读器裸 <code class="mono">orca</code>），保存后点击下方按钮重新检测。</p>
        </div>
        <div class="tc-state-actions">
          <button
            type="button"
            class="tc-btn tc-btn-primary"
            data-action="recheck-cli"
            ${busy.recheckCli ? 'disabled' : ''}
          >${busy.recheckCli ? '检测中…' : '重新检测'}</button>
        </div>
      </div>
    </div>
  `;
}

const URGENCY_RANK = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
};

function compareMembersByUrgency(a, b) {
  const aState = normalizeAvatarState(a?.state, isMemberRetired(a)).state;
  const bState = normalizeAvatarState(b?.state, isMemberRetired(b)).state;
  const rankDiff = (URGENCY_RANK[aState] ?? 3) - (URGENCY_RANK[bState] ?? 3);
  if (rankDiff !== 0) return rankDiff;
  return formatMentionHandle(a).localeCompare(formatMentionHandle(b));
}

function formatRoleBadge(member) {
  const role = typeof member?.role === 'string' ? member.role.trim() : '';
  const tier = typeof member?.roleTier === 'string' ? member.roleTier.trim() : '';
  if (!role) return '';
  if (tier === 'lead') return `${role} · 主`;
  if (tier === 'deputy') return `${role} · 副`;
  return tier ? `${role} · ${tier}` : role;
}

function resolveWorktreeLabel(chatroom, workspaceId, fallbackShortName = '') {
  return resolveMemberWorkspaceLabel(chatroom, workspaceId, fallbackShortName) || workspaceId || '工作树';
}

function groupMembersByWorktree(chatroom, members) {
  const orderMap = new Map();
  if (chatroom?.id) orderMap.set(chatroom.id, 0);
  if (Array.isArray(chatroom?.childWorktrees)) {
    chatroom.childWorktrees.forEach((wt, idx) => {
      if (wt?.id && !orderMap.has(wt.id)) {
        orderMap.set(wt.id, wt.isHome ? 0 : idx + 1);
      }
    });
  }

  const bucketMap = new Map();
  for (const member of members) {
    const wtId = member.workspaceId || chatroom?.id || 'default';
    if (!bucketMap.has(wtId)) {
      bucketMap.set(wtId, {
        worktreeId: wtId,
        fullLabel: resolveWorktreeLabel(chatroom, wtId, member.worktreeShortName),
        members: [],
      });
    }
    bucketMap.get(wtId).members.push(member);
  }

  return [...bucketMap.values()].sort((a, b) => {
    const aOrd = orderMap.has(a.worktreeId) ? orderMap.get(a.worktreeId) : 999;
    const bOrd = orderMap.has(b.worktreeId) ? orderMap.get(b.worktreeId) : 999;
    if (aOrd !== bOrd) return aOrd - bOrd;
    return a.fullLabel.localeCompare(b.fullLabel);
  });
}

function renderOrgMemberRow(member, { chatroom = null, selectedWorktreeId = null, isOrcaTeam, usedAvatars = null }) {
  void isOrcaTeam;
  const familyInfo = resolveMemberAvatarFamily(member);
  const avatarState = normalizeAvatarState(member.state, isMemberRetired(member));
  const cliMeta = getCliMeta(member.agentCli);
  const cnIdentity = formatMemberChineseIdentity(member, chatroom, selectedWorktreeId);
  const fullId = formatMemberFullHierarchyId(member, chatroom);
  const runtimeMeta = resolveMemberRuntimeMeta(member);
  const handle = formatMentionHandle(member, chatroom);
  const roleText = formatRoleBadge(member);
  const modelText = runtimeMeta.modelId || '未上报模型';
  const effortBadge = runtimeMeta.effort
    ? `<span class="badge badge-effort mono">思考:${escapeHtml(runtimeMeta.effort)}</span>`
    : '';
  const stateKey = avatarState.retired ? 'retired' : avatarState.state;
  const stateLabel = STATE_LABELS[stateKey] || STATE_LABELS.idle;
  const genBadge = Number.isInteger(member.gen) && (avatarState.retired || member.gen > 1)
    ? `<span class="badge badge-gen mono">第 ${member.gen} 代</span>`
    : '';
  const surfaceBadge = member.kind === 'chat'
    ? '<span class="badge badge-surface-chat">Chat</span>'
    : '';

  return `
    <div
      class="org-node ${avatarState.retired ? 'is-retired' : ''}"
      data-action="focus-member"
      data-endpoint-id="${escapeHtml(member.endpointId || '')}"
      data-workspace-id="${escapeHtml(member.workspaceId || '')}"
      data-org-member="${escapeHtml(member.endpointId || '')}"
    >
      ${renderMemberAvatarButton(member, { showCliBadge: false, surface: 'org-tree', usedAvatars, chatroom, selectedWorktreeId })}
      <div class="org-node-body">
        <div class="org-node-top">
          <span class="org-node-handle" title="${escapeHtml(`${cnIdentity} · ${fullId}`)}">${escapeHtml(cnIdentity)}</span>
          <span class="org-node-top-badges">
            ${roleText ? `<span class="org-node-role">${escapeHtml(roleText)}</span>` : ''}
            ${genBadge}
            ${!avatarState.retired ? `<button type="button" class="org-quick-btn mono" data-action="mention-member" data-endpoint-id="${escapeHtml(member.endpointId || '')}" data-mention-handle="${escapeHtml(handle)}" title="快捷 ${escapeHtml(cnIdentity)}">@</button>` : ''}
          </span>
        </div>
        <div class="org-node-subid mono" title="${escapeHtml(fullId)}">${escapeHtml(fullId)}</div>
        <div class="org-node-meta">
          <span class="badge ${cliMeta.cls} mono" title="Agent CLI: ${escapeHtml(cliMeta.label)}">${escapeHtml(cliMeta.label)}</span>
          <span class="org-model-text mono" title="${escapeHtml(modelText)} → ${escapeHtml(familyInfo.label)}">${escapeHtml(modelText)}</span>
          ${effortBadge}
          <span class="badge badge-state-${stateKey}">${escapeHtml(stateLabel)}</span>
          ${surfaceBadge}
        </div>
      </div>
    </div>
  `;
}

function renderOrgTreeContent(chatroom, selectedWorktreeId, retiredSectionOpen, usedAvatars = null) {
  const { active, retired } = getScopedMembers(chatroom, selectedWorktreeId);

  if (active.length === 0 && retired.length === 0) {
    const emptyMsg = selectedWorktreeId
      ? '当前工作树筛选下暂无成员。'
      : '当前聊天室暂无成员。';
    return `<div class="org-empty">${emptyMsg}</div>`;
  }

  const sections = [];

  if (chatroom.isOrcaTeam) {
    const control = [];
    const management = [];
    const execution = [];
    const unmanaged = [];

    for (const member of active) {
      if (member.orgLayer === 'control') {
        control.push(member);
      } else if (member.orgLayer === 'management') {
        management.push(member);
      } else if (member.orgLayer === 'unmanaged' || member.isUnmanaged) {
        unmanaged.push(member);
      } else {
        execution.push(member);
      }
    }

    if (control.length > 0) {
      sections.push(`
        <section class="org-tier" data-layer-group="control">
          <div class="org-tier-head">
            <span class="org-tier-title">控制与访谈层</span>
            <span class="org-tier-count mono">${control.length}</span>
          </div>
          <div class="org-tier-list root-tier">
            ${control.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: true, usedAvatars })).join('')}
          </div>
        </section>
      `);
    }

    if (management.length > 0) {
      sections.push(`
        <section class="org-tier" data-layer-group="management">
          <div class="org-tier-head">
            <span class="org-tier-title">管理层（PM）</span>
            <span class="org-tier-count mono">${management.length}</span>
          </div>
          <div class="org-tier-list root-tier">
            ${management.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: true, usedAvatars })).join('')}
          </div>
        </section>
      `);
    }

    if (execution.length > 0) {
      const execGroups = groupMembersByWorktree(chatroom, execution);
      const groupHtml = execGroups.map((group) => {
        const shortBranch = truncateLabel(group.fullLabel, 16);
        return `
          <div class="org-subtier" data-layer-group="execution" data-worktree-group="${escapeHtml(group.worktreeId)}">
            <div class="org-subtier-head">
              <span class="org-tier-branch mono" title="${escapeHtml(group.fullLabel)}">${escapeHtml(shortBranch)}</span>
              <span class="org-tier-count mono">${group.members.length}</span>
            </div>
            <div class="org-tier-list">
              ${group.members.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: true, usedAvatars })).join('')}
            </div>
          </div>
        `;
      }).join('');

      sections.push(`
        <section class="org-tier" data-layer-group="execution">
          <div class="org-tier-head">
            <span class="org-tier-title">执行与验收层</span>
            <span class="org-tier-count mono">${execution.length}</span>
          </div>
          ${groupHtml}
        </section>
      `);
    }

    if (unmanaged.length > 0) {
      sections.push(`
        <section class="org-tier" data-layer-group="unmanaged">
          <div class="org-tier-head">
            <span class="org-tier-title">未编入手开成员</span>
            <span class="org-tier-count mono">${unmanaged.length}</span>
          </div>
          <div class="org-tier-list">
            ${unmanaged.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: true, usedAvatars })).join('')}
          </div>
        </section>
      `);
    }
  } else if (active.length > 0) {
    const groups = groupMembersByWorktree(chatroom, active);
    for (const group of groups) {
      const sorted = [...group.members].sort(compareMembersByUrgency);
      const shortBranch = truncateLabel(group.fullLabel, 16);
      sections.push(`
        <section class="org-tier" data-worktree-group="${escapeHtml(group.worktreeId)}">
          <div class="org-tier-head">
            <span class="org-tier-branch mono" title="${escapeHtml(group.fullLabel)}">${escapeHtml(shortBranch)}</span>
            <span class="org-tier-count mono">${sorted.length}</span>
          </div>
          <div class="org-tier-list root-tier">
            ${sorted.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: false, usedAvatars })).join('')}
          </div>
        </section>
      `);
    }
  }

  if (retired.length > 0) {
    sections.push(`
      <section class="org-retired-section" data-region="retired-members">
        <button
          type="button"
          class="org-retired-toggle"
          data-action="toggle-retired-section"
          aria-expanded="${retiredSectionOpen ? 'true' : 'false'}"
        >
          <span>已退场 / 历史成员 (${retired.length})</span>
          <span class="mono">${retiredSectionOpen ? '▴' : '▾'}</span>
        </button>
        ${retiredSectionOpen
          ? `<div class="org-tier-list org-retired-list">${retired.map((m) => renderOrgMemberRow(m, { chatroom, selectedWorktreeId, isOrcaTeam: Boolean(chatroom.isOrcaTeam), usedAvatars })).join('')}</div>`
          : ''}
      </section>
    `);
  }

  return `<div class="org-tree">${sections.join('')}</div>`;
}

export function renderOrgOverlay(state, usedAvatars = null) {
  if (!state.orgTreeOpen) return '';
  const chatroom = resolveActiveChatroom(state.snapshot);
  if (!chatroom) return '';

  const selectedWtId = state.snapshot?.selectedWorktreeId ?? null;
  const { active } = getScopedMembers(chatroom, selectedWtId);
  const modeLabel = chatroom.isOrcaTeam
    ? (chatroom.packId ? `orca-team · ${chatroom.packId}` : 'orca-team')
    : '工作区成员';
  const scopeBranch = selectedWtId
    ? truncateLabel(resolveWorktreeLabel(chatroom, selectedWtId), 16)
    : '全部';

  return `
    <div id="tc-org-overlay" class="overlay-org-panel" role="dialog" aria-label="完整组织架构树" data-region="org-overlay">
      <div class="overlay-org-head">
        <div class="overlay-org-title-wrap">
          <strong class="overlay-org-title mono">${escapeHtml(chatroom.name)}</strong>
          <span class="overlay-org-sub">${escapeHtml(modeLabel)} · ${escapeHtml(scopeBranch)} · ${active.length} 活跃</span>
        </div>
        <button type="button" class="overlay-org-close" data-action="close-org-tree" aria-label="收起组织架构树">收起 ▴</button>
      </div>
      <div class="overlay-org-scroll">
        ${renderOrgTreeContent(chatroom, selectedWtId, Boolean(state.retiredSectionOpen), usedAvatars)}
      </div>
    </div>
  `;
}

function resolveMemberWorktreePath(chatroom, member) {
  if (!member) return null;
  if (Array.isArray(chatroom?.childWorktrees)) {
    const matched = chatroom.childWorktrees.find((wt) => wt && wt.id === member.workspaceId);
    if (matched?.path) return matched.path;
  }
  if (chatroom && (!member.workspaceId || chatroom.id === member.workspaceId) && chatroom.path) {
    return chatroom.path;
  }
  return null;
}

export function renderHoverIdentityCard(state, usedAvatars = null) {
  if (state.orgTreeOpen || state.dropdownOpen || !state.hoveredMemberEndpointId) return '';
  const chatroom = resolveActiveChatroom(state.snapshot);
  if (!chatroom || !Array.isArray(chatroom.members)) return '';

  const member = chatroom.members.find((item) => item && item.endpointId === state.hoveredMemberEndpointId);
  if (!member) return '';

  const selectedWtId = state.snapshot?.selectedWorktreeId ?? null;
  const familyInfo = resolveMemberAvatarFamily(member);
  const avatarState = normalizeAvatarState(member.state, isMemberRetired(member));
  const cliMeta = getCliMeta(member.agentCli);
  const cnIdentity = formatMemberChineseIdentity(member, chatroom, selectedWtId);
  const fullId = formatMemberFullHierarchyId(member, chatroom);
  const runtimeMeta = resolveMemberRuntimeMeta(member);
  const handle = formatMentionHandle(member, chatroom);
  const roleText = formatRoleBadge(member);
  const branchLabel = resolveWorktreeLabel(chatroom, member.workspaceId, member.worktreeShortName);
  const wtPath = resolveMemberWorktreePath(chatroom, member);
  const modelText = runtimeMeta.modelId || '未上报模型';
  const effortBadge = runtimeMeta.effort
    ? `<span class="badge badge-effort mono">思考:${escapeHtml(runtimeMeta.effort)}</span>`
    : '';
  const stateKey = avatarState.retired ? 'retired' : avatarState.state;
  const stateLabel = STATE_LABELS[stateKey] || STATE_LABELS.idle;
  const surfaceBadge = member.kind === 'chat'
    ? '<span class="badge badge-surface-chat">Chat</span>'
    : '';
  const focusLabel = member.kind === 'chat' ? '打开工作区' : '聚焦面板';
  const isHoverCopied = state.copiedMessageId === `hover:${member.endpointId}`;

  return `
    <div
      class="member-hover-card"
      role="dialog"
      aria-label="成员身份详情"
      data-region="member-hover-card"
      data-endpoint-id="${escapeHtml(member.endpointId || '')}"
    >
      <div class="hover-card-head">
        <div class="hover-card-identity">
          ${renderMemberAvatarButton(member, { showCliBadge: false, surface: 'hover-card', usedAvatars, chatroom, selectedWorktreeId: selectedWtId })}
          <div class="hover-card-titles">
            <div class="hover-card-handle" title="${escapeHtml(cnIdentity)}">${escapeHtml(cnIdentity)}</div>
            <div class="hover-card-sub">
              ${roleText ? `<span>${escapeHtml(roleText)}</span><span aria-hidden="true">·</span>` : ''}
              <span class="mono" title="${escapeHtml(branchLabel)}">${escapeHtml(branchLabel)}</span>
            </div>
            <div class="hover-card-subid mono" title="${escapeHtml(fullId)}">${escapeHtml(fullId)}</div>
          </div>
        </div>
        <button
          type="button"
          class="tc-dismiss-btn"
          data-action="close-hover-card"
          aria-label="关闭身份卡"
          title="关闭"
        >×</button>
      </div>
      ${wtPath ? `<div class="hover-card-path mono" title="${escapeHtml(wtPath)}">${escapeHtml(wtPath)}</div>` : ''}
      <div class="hover-card-meta">
        <span class="badge ${cliMeta.cls} mono">${escapeHtml(cliMeta.code)} ${escapeHtml(cliMeta.label)}</span>
        <span class="badge badge-state-${stateKey}">${escapeHtml(stateLabel)}</span>
        <span class="badge badge-model mono" title="${escapeHtml(modelText)} → ${escapeHtml(familyInfo.label)}">${escapeHtml(modelText)} · ${escapeHtml(familyInfo.label)}</span>
        ${effortBadge}
        ${surfaceBadge}
      </div>
      <div class="hover-card-actions">
        <button
          type="button"
          class="hover-action-btn hover-action-primary"
          data-action="focus-member"
          data-endpoint-id="${escapeHtml(member.endpointId || '')}"
          data-workspace-id="${escapeHtml(member.workspaceId || '')}"
        >${focusLabel}</button>
        <button
          type="button"
          class="hover-action-btn mono ${isHoverCopied ? 'is-copied' : ''}"
          data-action="copy-member-id"
          data-endpoint-id="${escapeHtml(member.endpointId || '')}"
          data-copy-id="${escapeHtml(fullId)}"
          title="复制标识 ID：${escapeHtml(fullId)}"
        >${isHoverCopied ? '已复制 ✓' : '复制ID'}</button>
        <button
          type="button"
          class="hover-action-btn mono"
          data-action="mention-member"
          data-endpoint-id="${escapeHtml(member.endpointId || '')}"
          data-mention-handle="${escapeHtml(handle)}"
          title="快捷 @${escapeHtml(cnIdentity)}"
        >@TA</button>
      </div>
    </div>
  `;
}

export function renderMainBody(state, { filteredResult = null, usedAvatars = null } = {}) {
  const { snapshot, loading, loadError, busy } = state;
  const orgOverlayHtml = renderOrgOverlay(state, usedAvatars);

  if (loading && !snapshot) {
    return `
      <main class="tc-body-anchor" data-region="chat-feed">
        <div class="tc-state-card" role="status">
          <div class="tc-state-title">正在连接 Team Chat Worker…</div>
          <p class="tc-state-desc">正在读取 Orca 工作区与 CLI 健康状态。</p>
        </div>
      </main>
    `;
  }

  if (loadError && !snapshot) {
    return `
      <main class="tc-body-anchor" data-region="chat-feed">
        <div class="tc-state-card tc-state-error" role="alert">
          <div class="tc-state-title">无法获取工作区快照</div>
          <p class="tc-state-desc">${escapeHtml(loadError)}</p>
          <div class="tc-state-actions">
            <button type="button" class="tc-btn tc-btn-primary" data-action="refresh-snapshot">重试</button>
          </div>
        </div>
      </main>
    `;
  }

  if (snapshot?.cli?.status === 'error') {
    return `
      <main class="tc-body-anchor" data-region="chat-feed">
        ${orgOverlayHtml}
        ${renderCliErrorCard(snapshot.cli, busy)}
      </main>
    `;
  }

  if (snapshot?.cli?.status === 'checking') {
    return `
      <main class="tc-body-anchor" data-region="chat-feed">
        ${orgOverlayHtml}
        <div class="tc-feed-scroll">
          <div class="tc-state-card" role="status" data-region="cli-checking">
            <div class="tc-state-title">正在检测 Orca CLI…</div>
            <p class="tc-state-desc">正在探测并核验本机 Orca CLI 可执行文件与运行状态。</p>
          </div>
        </div>
      </main>
    `;
  }

  const workspaces = flattenWorkspaces(snapshot);
  const selected = resolveActiveChatroom(snapshot);
  const unassignedMode = isViewingUnassigned(snapshot);

  if (workspaces.length === 0 && !unassignedMode) {
    return `
      <main class="tc-body-anchor" data-region="chat-feed">
        <div class="tc-feed-scroll">
          <div class="tc-state-card" data-empty-kind="no-workspaces">
            <div class="tc-state-title">当前未发现 Orca 工作区</div>
            <p class="tc-state-desc">在 Orca 中打开或创建工作区后，此处将按仓库分组显示可切换的聊天室。</p>
            <div class="tc-state-actions">
              <button type="button" class="tc-btn tc-btn-secondary" data-action="refresh-snapshot">刷新列表</button>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  return `
    <main class="tc-body-anchor" data-region="chat-feed">
      ${orgOverlayHtml}
      ${renderChatTimeline(state, { activeChatroom: selected, formatBranchName, filteredResult, usedAvatars })}
    </main>
  `;
}

export function renderComposerSlot(state, usedAvatars = null) {
  const activeChatroom = resolveActiveChatroom(state?.snapshot);
  return renderComposer(state, { activeChatroom, usedAvatars });
}

function collectDataWarnings(snapshot) {
  if (!snapshot) return [];
  const warnings = [];
  if (snapshot.truncated?.workspaces) {
    warnings.push('工作区列表已截断，仅展示部分工作区');
  }
  if (snapshot.truncated?.projects) {
    warnings.push('项目列表已截断，部分仓库分组可能未完整显示');
  }
  if (snapshot.truncated?.status) {
    warnings.push('工作区状态已截断，部分在线状态可能不完整');
  }
  if (snapshot.stale) {
    warnings.push('快照已过期，当前显示上次有效数据');
  }
  if (typeof snapshot.warning === 'string' && snapshot.warning.trim()) {
    warnings.push(snapshot.warning.trim());
  }
  return warnings;
}

export function renderBanners(state) {
  const { snapshot, notice, busy } = state;
  const parts = [];
  const activeChatroom = resolveActiveChatroom(snapshot);

  const dataWarnings = collectDataWarnings(snapshot);
  if (dataWarnings.length > 0) {
    parts.push(`
      <div class="tc-banner tc-banner-warn" role="status" data-region="data-warning">
        <div class="tc-banner-text">${dataWarnings.map((item) => escapeHtml(item)).join(' · ')}</div>
        <button
          type="button"
          class="tc-banner-action"
          data-action="refresh-snapshot"
          ${busy.refresh ? 'disabled' : ''}
        >${busy.refresh ? '刷新中…' : '刷新'}</button>
      </div>
    `);
  }

  if (activeChatroom?.runtimeStale === true) {
    parts.push(`
      <div class="tc-banner tc-banner-warn tc-banner-subtle" role="status" data-region="runtime-stale" data-runtime-stale="true">
        <div class="tc-banner-text">团队元数据过期（已保留上次有效快照）</div>
        <button
          type="button"
          class="tc-banner-action"
          data-action="refresh-snapshot"
          ${busy.refresh ? 'disabled' : ''}
        >${busy.refresh ? '刷新中…' : '刷新'}</button>
      </div>
    `);
  }

  if (notice && notice.text) {
    const toneClass = notice.tone === 'error'
      ? 'tc-banner-error'
      : (notice.tone === 'done' ? 'tc-banner-done' : 'tc-banner-warn');
    const role = notice.tone === 'error' ? 'alert' : 'status';
    const noticeKindAttr = notice.kind ? ` data-notice-kind="${escapeHtml(notice.kind)}"` : '';
    parts.push(`
      <div class="tc-banner ${toneClass}" role="${role}" data-region="notice" data-notice-tone="${escapeHtml(notice.tone || 'warn')}"${noticeKindAttr}>
        <span class="tc-banner-text">${escapeHtml(notice.text)}</span>
        <button type="button" class="tc-dismiss-btn" data-action="dismiss-notice" aria-label="关闭提示" title="关闭提示">×</button>
      </div>
    `);
  }

  return `<div class="tc-banners" data-region="banners">${parts.join('')}</div>`;
}

export function renderMessageFilterBar(state, filteredResult = null) {
  const { snapshot, filters } = state;
  if (!snapshot || snapshot.cli?.status !== 'ready') return '';
  const unassignedMode = isViewingUnassigned(snapshot);
  const chatroom = resolveActiveChatroom(snapshot);
  if (!unassignedMode && !chatroom) return '';

  const filtered = filteredResult ?? filterTimelineMessages(snapshot, { activeChatroom: chatroom, filters });
  const keyword = typeof filters?.keyword === 'string' ? filters.keyword : '';
  const memberEndpointId = typeof filters?.memberEndpointId === 'string' && filters.memberEndpointId ? filters.memberEndpointId : '';
  const importantOnly = Boolean(filters?.importantOnly);
  const selectedWtId = unassignedMode ? null : (snapshot.selectedWorktreeId ?? null);
  const memberOptions = getFilterableMembers(chatroom, filtered.roomMessages, selectedWtId, memberEndpointId || null);

  const memberSelectHtml = memberOptions.length > 0
    ? `
      <select
        class="filter-member-select mono"
        data-filter-select="member"
        aria-label="按成员筛选消息"
      >
        <option value="">全部成员</option>
        ${memberOptions.map((opt) => (
          `<option value="${escapeHtml(opt.value)}" ${opt.value === memberEndpointId ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
        )).join('')}
      </select>
    `
    : '';

  const countLabel = filtered.hasActiveFilters
    ? `命中 ${filtered.matchedCount}/${filtered.totalCount}`
    : `共 ${filtered.totalCount} 条`;
  const activeUnread = !unassignedMode && Number.isFinite(chatroom?.unreadCount)
    ? Math.max(0, chatroom.unreadCount)
    : 0;

  return `
    <section class="tc-filter-bar" data-region="message-filters" aria-label="消息组合筛选栏">
      <div class="filter-row-main">
        <input
          type="search"
          class="filter-search-input"
          data-filter-input="keyword"
          value="${escapeHtml(keyword)}"
          placeholder="搜索成员 / 主题 / 正文…"
          aria-label="关键词搜索消息"
          autocomplete="off"
          spellcheck="false"
        />
        <button
          type="button"
          class="filter-toggle-btn ${importantOnly ? 'is-active' : ''}"
          data-action="toggle-important-filter"
          aria-pressed="${importantOnly ? 'true' : 'false'}"
          title="开启后隐藏纯 status 心跳，仅保留重要消息与结构化派工/回执"
        >仅看重要</button>
      </div>
      <div class="filter-row-sub">
        ${memberSelectHtml}
        <span
          class="filter-count mono"
          data-region="filter-count"
          data-matched-count="${filtered.matchedCount}"
          data-total-count="${filtered.totalCount}"
        >${escapeHtml(countLabel)}</span>
        ${activeUnread > 0
          ? `<button type="button" class="filter-mark-read-btn" data-action="mark-read" data-chatroom-id="${escapeHtml(chatroom.id)}" title="将当前聊天室标记为已读（仅更新插件本地水位）">标为已读 (${activeUnread})</button>`
          : ''}
        ${filtered.hasActiveFilters
          ? '<button type="button" class="filter-clear-btn" data-action="clear-filters" title="清除全部筛选条件">清除筛选</button>'
          : ''}
      </div>
    </section>
  `;
}

export function renderSingleMessage(state, messageId, usedAvatars = null) {
  const activeChatroom = resolveActiveChatroom(state?.snapshot);
  return renderSingleMessageHtml(state, messageId, { activeChatroom, usedAvatars });
}

export { renderAvatarSpriteDefs };

export function renderTeamChatView(state) {
  const usedAvatars = new Set();
  const snapshot = state?.snapshot;
  const unassignedMode = isViewingUnassigned(snapshot);
  const activeChatroom = resolveActiveChatroom(snapshot);
  const filteredResult = snapshot && snapshot.cli?.status === 'ready' && (unassignedMode || activeChatroom)
    ? filterTimelineMessages(snapshot, { activeChatroom, filters: state.filters })
    : null;

  const headerHtml = renderHeader(state);
  const worktreeFilterHtml = renderWorktreeFilterBar(state);
  const bannersHtml = renderBanners(state);
  const memberStripHtml = renderMemberStripSlot(state, usedAvatars);
  const filterBarHtml = renderMessageFilterBar(state, filteredResult);
  const mainBodyHtml = renderMainBody(state, { filteredResult, usedAvatars });
  const composerHtml = renderComposerSlot(state, usedAvatars);
  const spriteHtml = renderAvatarSpriteDefs(usedAvatars);

  return `
    <section class="tc-pane" data-variant="B" data-panel="team-chat">
      ${spriteHtml}
      ${headerHtml}
      ${worktreeFilterHtml}
      ${bannersHtml}
      ${memberStripHtml}
      ${filterBarHtml}
      ${mainBodyHtml}
      ${composerHtml}
    </section>
  `;
}
