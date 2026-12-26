import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel } from '../../panel/panel.js';

function createFakeBridge(initialSnapshot, handlers = {}) {
  const requests = [];
  const stateListeners = new Set();

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (handlers[name]) {
        return await handlers[name](input, requests);
      }
      if (name === 'chat.snapshot') {
        return structuredClone(initialSnapshot);
      }
      if (name === 'chat.setWorktreeFilter') {
        return { selectedWorktreeId: input?.worktreeId ?? null };
      }
      if (name === 'chat.selectWorkspace') {
        return {
          ok: true,
          selectedWorkspaceId: input.workspaceId,
          previewMode: false,
          mainWindowSwitched: true,
        };
      }
      throw new Error(`Unexpected bridge request: ${name}`);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onTheme() {
      return () => {};
    },
  };

  return {
    bridge,
    requests,
    emitState(snapshot) {
      for (const listener of [...stateListeners]) {
        listener(structuredClone(snapshot));
      }
    },
  };
}

function makeMember(overrides = {}) {
  return {
    endpointId: 'term_default',
    memberId: 'mem_default',
    seatId: 'seat_default',
    gen: 1,
    kind: 'terminal',
    terminalId: 'term_default',
    orcaSessionId: 'sess_default',
    paneKey: 'pane_default',
    workspaceId: 'ws-home',
    worktreeShortName: 'main',
    displayName: 'pm-01',
    mentionHandle: 'main-pm-01',
    agentCli: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'max',
    modelFamily: 'gpt',
    role: 'pm',
    roleTier: 'lead',
    orgLayer: 'management',
    state: 'working',
    isRetired: false,
    isUnmanaged: false,
    ...overrides,
  };
}

function makeMultiWorktreeSnapshot(overrides = {}) {
  const longBranch = 'feat/very-long-subworktree-branch-name';
  const orcaTeamRoom = {
    id: 'ws-home',
    name: 'orca-team',
    path: '/repo/orca-team',
    branch: 'refs/heads/main',
    kind: 'worktree',
    projectId: 'proj-orca',
    projectName: 'orca-team',
    hostId: 'local',
    status: 'working',
    isMainFocused: true,
    activeAgentCount: 4,
    activeMemberCount: 4,
    blockedCount: 1,
    unreadCount: 0,
    isOrcaTeam: true,
    aggregationKind: 'orca-team',
    packId: 'mattpocock',
    runtimeStale: false,
    childWorktrees: [
      {
        id: 'ws-home',
        legacyWorktreeId: 'legacy::main',
        name: 'orca-team',
        branch: 'refs/heads/main',
        shortBranch: 'main',
        path: '/repo/orca-team',
        kind: 'worktree',
        isHome: true,
        status: 'working',
        activeAgentCount: 2,
        isMainFocused: true,
      },
      {
        id: 'ws-wt-feat',
        legacyWorktreeId: 'legacy::feat',
        name: 'very-long-subworktree-workspace-name',
        branch: `refs/heads/${longBranch}`,
        shortBranch: longBranch,
        path: '/repo/orca-team-feat',
        kind: 'worktree',
        isHome: false,
        status: 'blocked',
        activeAgentCount: 2,
        isMainFocused: false,
      },
    ],
    members: [
      makeMember({
        endpointId: 'term_sec',
        memberId: 'mem_sec',
        seatId: 'seat_sec',
        workspaceId: 'ws-home',
        worktreeShortName: 'main',
        displayName: 'router-01',
        mentionHandle: 'main-router-01',
        agentCli: 'claude',
        model: 'deepseek-v4.1-flash',
        modelFamily: 'deepseek',
        role: 'router',
        roleTier: null,
        orgLayer: 'control',
        state: 'idle',
      }),
      makeMember({
        endpointId: 'term_pm',
        memberId: 'mem_pm',
        seatId: 'seat_pm',
        workspaceId: 'ws-home',
        worktreeShortName: 'main',
        displayName: 'pm-01',
        mentionHandle: 'main-pm-01',
        agentCli: 'codex',
        model: 'gpt-6.1-sol',
        modelFamily: 'gpt',
        role: 'pm',
        roleTier: 'lead',
        orgLayer: 'management',
        state: 'working',
      }),
      makeMember({
        endpointId: 'term_fe',
        memberId: 'mem_fe',
        seatId: 'seat_fe',
        workspaceId: 'ws-wt-feat',
        worktreeShortName: longBranch,
        displayName: 'frontend-01',
        mentionHandle: `${longBranch}-frontend-01`,
        agentCli: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        modelFamily: 'gemini',
        role: 'frontend',
        roleTier: null,
        orgLayer: 'execution',
        state: 'blocked',
      }),
      makeMember({
        endpointId: 'term_be',
        memberId: 'mem_be',
        seatId: 'seat_be',
        workspaceId: 'ws-wt-feat',
        worktreeShortName: longBranch,
        displayName: 'backend-01',
        mentionHandle: `${longBranch}-backend-01`,
        agentCli: 'codex',
        model: 'gpt-6.1-sol',
        modelFamily: 'gpt',
        role: 'backend',
        roleTier: null,
        orgLayer: 'execution',
        state: 'working',
      }),
    ],
  };

  return {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T06:00:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-home',
    selectedWorktreeId: null,
    activeChatroom: orcaTeamRoom,
    groups: [
      {
        projectId: 'proj-orca',
        projectName: 'orca-team',
        workspaces: [orcaTeamRoom],
      },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:00:00.000Z',
    warning: null,
    ...overrides,
  };
}

test('workspace dropdown indents child worktrees under parent and selecting a child sends filterWorktreeId', async () => {
  const harness = createFakeBridge(makeMultiWorktreeSnapshot());
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  await panel.dispatch({ type: 'toggle-dropdown' });
  const menuHtml = panel.getHtml();

  // Indented child worktree rendered under parent, home worktree NOT duplicated as indented child
  assert.match(menuHtml, /data-action="select-worktree"/);
  assert.match(menuHtml, /data-workspace-id="ws-home"\s+data-worktree-id="ws-wt-feat"/);
  assert.doesNotMatch(menuHtml, /data-action="select-worktree"[^>]*data-worktree-id="ws-home"/);
  // Child shows Orca workspace name and active count
  assert.match(menuHtml, /title="[^"]*very-long-subworktree-workspace-name/);
  assert.match(menuHtml, /2\s*在线/);

  await panel.dispatch({
    type: 'select-worktree',
    workspaceId: 'ws-home',
    worktreeId: 'ws-wt-feat',
  });

  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.selectWorkspace',
    input: { workspaceId: 'ws-home', filterWorktreeId: 'ws-wt-feat' },
  });
  assert.equal(panel.getState().dropdownOpen, false);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-home');
  assert.equal(panel.getState().snapshot.selectedWorktreeId, 'ws-wt-feat');

  panel.destroy();
});

test('multi-worktree chatroom renders worktree filter pills truncated to 16 chars with full title and calls chat.setWorktreeFilter', async () => {
  const harness = createFakeBridge(makeMultiWorktreeSnapshot());
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  assert.match(html, /data-region="worktree-filters"/);
  assert.match(html, /data-action="set-worktree-filter"[^>]*data-worktree-id=""/);
  assert.match(html, /全部/);
  assert.match(html, /data-action="set-worktree-filter"[^>]*data-worktree-id="ws-home"/);
  assert.match(html, /data-action="set-worktree-filter"[^>]*data-worktree-id="ws-wt-feat"/);
  // Long workspace name truncated to <=16 chars (15 chars + ellipsis) with full name in title
  assert.match(html, /very-long-subwo…/);
  assert.match(html, /title="very-long-subworktree-workspace-name"/);

  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-wt-feat' });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.setWorktreeFilter',
    input: { worktreeId: 'ws-wt-feat' },
  });
  assert.equal(panel.getState().snapshot.selectedWorktreeId, 'ws-wt-feat');

  // Switch back to "全部" sends worktreeId: null
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: null });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.setWorktreeFilter',
    input: { worktreeId: null },
  });
  assert.equal(panel.getState().snapshot.selectedWorktreeId, null);

  panel.destroy();
});

test('activeChatroom.runtimeStale renders a gentle non-blocking staleness banner without hiding workspace controls', async () => {
  const base = makeMultiWorktreeSnapshot();
  base.activeChatroom.runtimeStale = true;
  base.groups[0].workspaces[0].runtimeStale = true;

  const harness = createFakeBridge(base);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  assert.match(html, /data-runtime-stale="true"/);
  assert.match(html, /团队元数据过期（已保留上次有效快照）/);
  // Non-blocking: header, filter bar, and member strip remain rendered
  assert.match(html, /data-action="toggle-dropdown"/);
  assert.match(html, /data-region="worktree-filters"/);
  assert.match(html, /data-region="member-strip"/);

  panel.destroy();
});

test('Variant B persistent pixel strip renders active members with CLI badges and endpoint hooks, hides retired members, and scopes with worktree filter', async () => {
  const snap = makeMultiWorktreeSnapshot();
  snap.activeChatroom.members.push(
    makeMember({
      endpointId: 'term_retired_fe',
      memberId: 'mem_fe_g0',
      seatId: 'seat_fe',
      gen: 0,
      workspaceId: 'ws-wt-feat',
      worktreeShortName: 'feat/very-long-subworktree-branch-name',
      displayName: 'frontend-01#g0',
      mentionHandle: 'feat/very-long-subworktree-branch-name-frontend-01#g0',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      role: 'frontend',
      orgLayer: 'retired',
      state: 'retired',
      isRetired: true,
    }),
  );

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const allHtml = panel.getHtml();
  const stripMatch = allHtml.match(/<section[^>]*data-region="member-strip"[\s\S]*?<\/section>/);
  assert.ok(stripMatch, 'member-strip section must exist');
  const stripHtml = stripMatch[0];

  // Active members appear with crispEdges pixel SVGs, status border classes, CLI badges, and data-endpoint-id hooks
  assert.match(stripHtml, /data-endpoint-id="term_sec"/);
  assert.match(stripHtml, /data-endpoint-id="term_pm"/);
  assert.match(stripHtml, /data-endpoint-id="term_fe"/);
  assert.match(stripHtml, /data-endpoint-id="term_be"/);
  assert.match(stripHtml, /state-working/);
  assert.match(stripHtml, /state-blocked/);
  assert.match(stripHtml, /state-idle/);
  assert.match(stripHtml, /class="px-avatar-img"/);
  assert.match(stripHtml, /class="strip-cli-badge[^"]*"[^>]*>CL</);
  assert.match(stripHtml, /class="strip-cli-badge[^"]*"[^>]*>CX</);
  assert.match(stripHtml, /class="strip-cli-badge[^"]*"[^>]*>AG</);
  assert.match(stripHtml, /title="[^"]*orca-team\/主PM[\s\S]*?orca-team\/pm-01/);
  // Retired member strictly hidden from persistent strip
  assert.doesNotMatch(stripHtml, /data-endpoint-id="term_retired_fe"/);
  // Org tree button is enabled and actionable
  assert.match(stripHtml, /data-action="toggle-org-tree"/);
  assert.doesNotMatch(stripHtml, /data-action="toggle-org-tree"[^>]*disabled/);

  // Filter to child worktree -> strip scopes immediately to only ws-wt-feat active members
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-wt-feat' });
  const filteredStrip = panel.getHtml().match(/<section[^>]*data-region="member-strip"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.match(filteredStrip, /data-endpoint-id="term_fe"/);
  assert.match(filteredStrip, /data-endpoint-id="term_be"/);
  assert.doesNotMatch(filteredStrip, /data-endpoint-id="term_sec"/);
  assert.doesNotMatch(filteredStrip, /data-endpoint-id="term_pm"/);
  assert.doesNotMatch(filteredStrip, /data-endpoint-id="term_retired_fe"/);

  panel.destroy();
});

test('Variant B persistent pixel strip renders honest empty state when active chatroom has zero active members', async () => {
  const snap = makeMultiWorktreeSnapshot();
  snap.activeChatroom.members = [];
  snap.activeChatroom.activeAgentCount = 0;
  snap.activeChatroom.activeMemberCount = 0;

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const stripHtml = panel.getHtml().match(/<section[^>]*data-region="member-strip"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.match(stripHtml, /暂无活跃成员/);
  assert.doesNotMatch(stripHtml, /data-endpoint-id=/);

  panel.destroy();
});

test('floating org tree renders orca-team fixed layers, execution worktree groups, member badges, and collapsible retired section', async () => {
  const snap = makeMultiWorktreeSnapshot();
  snap.activeChatroom.members.push(
    makeMember({
      endpointId: 'term_unmanaged',
      memberId: null,
      seatId: null,
      gen: null,
      kind: 'chat',
      workspaceId: 'ws-home',
      worktreeShortName: 'main',
      displayName: 'scratch-chat',
      mentionHandle: 'main-scratch-chat',
      agentCli: 'claude',
      model: 'claude-sonnet-4.6',
      modelFamily: 'claude',
      role: null,
      orgLayer: 'unmanaged',
      state: 'idle',
      isUnmanaged: true,
    }),
    makeMember({
      endpointId: 'term_retired_g1',
      memberId: 'mem_fe_g1',
      seatId: 'seat_fe',
      gen: 1,
      workspaceId: 'ws-wt-feat',
      worktreeShortName: 'feat/very-long-subworktree-branch-name',
      displayName: 'frontend-01#g1',
      mentionHandle: 'feat/very-long-subworktree-branch-name-frontend-01#g1',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      role: 'frontend',
      orgLayer: 'retired',
      state: 'retired',
      isRetired: true,
    }),
  );

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Closed by default
  assert.doesNotMatch(panel.getHtml(), /data-region="org-overlay"/);

  // Open floating org overlay
  await panel.dispatch({ type: 'toggle-org-tree' });
  const openHtml = panel.getHtml();
  const overlayMatch = openHtml.match(/<div[^>]*data-region="org-overlay"[\s\S]*?<\/div>\s*<div class="tc-feed-scroll"/);
  assert.ok(overlayMatch, 'org overlay must render inside tc-body-anchor above feed scroll');

  // Fixed four layers in strict order: control -> management -> execution -> unmanaged
  const controlIdx = openHtml.indexOf('控制与访谈层');
  const managementIdx = openHtml.indexOf('管理层（PM）');
  const executionIdx = openHtml.indexOf('执行与验收层');
  const unmanagedIdx = openHtml.indexOf('未编入手开成员');
  assert.ok(controlIdx > -1 && managementIdx > controlIdx && executionIdx > managementIdx && unmanagedIdx > executionIdx,
    'orca-team layers must appear in fixed order: control -> management -> execution -> unmanaged');

  // Member details: full @mentionHandle, CLI badge, model name, write-claim path badges, chat surface tag
  assert.match(openHtml, /@main-router-01/);
  assert.match(openHtml, /@main-pm-01/);
  assert.match(openHtml, /@feat\/very-long-subworktree-branch-name-frontend-01/);
  assert.match(openHtml, /@main-scratch-chat/);
  assert.match(openHtml, /deepseek-v4\.1-flash/);
  assert.match(openHtml, /gpt-6\.1-sol/);
  assert.match(openHtml, /gemini-4-neon-xhigh/);
  assert.doesNotMatch(openHtml, /写单|badge-write|env-chip-write/);
  assert.match(openHtml, /data-layer-group="execution"[^>]*data-worktree-group="ws-wt-feat"/);

  // Retired section is collapsed by default
  assert.match(openHtml, /已退场 \/ 历史成员 \(1\)/);
  assert.match(openHtml, /data-action="toggle-retired-section"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(openHtml, /data-endpoint-id="term_retired_g1"/);

  // Expand retired section -> shows historical generation and grayscale avatar class
  await panel.dispatch({ type: 'toggle-retired-section' });
  const expandedHtml = panel.getHtml();
  assert.match(expandedHtml, /data-action="toggle-retired-section"[^>]*aria-expanded="true"/);
  assert.match(expandedHtml, /data-endpoint-id="term_retired_g1"/);
  assert.match(expandedHtml, /state-retired/);
  assert.match(expandedHtml, /#g1|第 1 代/);

  // Close overlay via close-org-tree
  await panel.dispatch({ type: 'close-org-tree' });
  assert.doesNotMatch(panel.getHtml(), /data-region="org-overlay"/);

  panel.destroy();
});

test('plain non-orca-team workspace org tree groups by worktree/branch and sorts members blocked -> working -> done -> idle', async () => {
  const plainRoom = {
    id: 'ws-plain',
    name: 'docs-site',
    path: '/repo/docs-site',
    branch: 'main',
    kind: 'worktree',
    projectId: 'proj-docs',
    projectName: 'docs-site',
    hostId: 'local',
    status: 'blocked',
    isMainFocused: true,
    activeAgentCount: 4,
    activeMemberCount: 4,
    blockedCount: 1,
    unreadCount: 0,
    isOrcaTeam: false,
    aggregationKind: 'lineage',
    packId: null,
    childWorktrees: [
      {
        id: 'ws-plain',
        legacyWorktreeId: null,
        name: 'docs-site',
        branch: 'main',
        shortBranch: 'main',
        path: '/repo/docs-site',
        kind: 'worktree',
        isHome: true,
        status: 'blocked',
        activeAgentCount: 4,
        isMainFocused: true,
      },
      {
        id: 'ws-plain-child',
        legacyWorktreeId: null,
        name: 'docs-site-i18n',
        branch: 'feat/i18n',
        shortBranch: 'feat/i18n',
        path: '/repo/docs-site-i18n',
        kind: 'worktree',
        isHome: false,
        status: 'working',
        activeAgentCount: 1,
        isMainFocused: false,
      },
    ],
    members: [
      makeMember({
        endpointId: 'term_idle',
        workspaceId: 'ws-plain',
        worktreeShortName: 'main',
        displayName: 'idle-agent',
        mentionHandle: 'main-idle-agent',
        agentCli: 'opencode',
        model: null,
        modelFamily: 'default',
        role: null,
        orgLayer: 'unmanaged',
        state: 'idle',
        isUnmanaged: true,
      }),
      makeMember({
        endpointId: 'term_done',
        workspaceId: 'ws-plain',
        worktreeShortName: 'main',
        displayName: 'done-agent',
        mentionHandle: 'main-done-agent',
        agentCli: 'claude',
        model: 'claude-sonnet-4.6',
        modelFamily: 'claude',
        role: null,
        orgLayer: 'unmanaged',
        state: 'done',
        isUnmanaged: true,
      }),
      makeMember({
        endpointId: 'term_working',
        workspaceId: 'ws-plain',
        worktreeShortName: 'main',
        displayName: 'working-agent',
        mentionHandle: 'main-working-agent',
        agentCli: 'codex',
        model: 'gpt-6.1-sol',
        modelFamily: 'gpt',
        role: null,
        orgLayer: 'unmanaged',
        state: 'working',
        isUnmanaged: true,
      }),
      makeMember({
        endpointId: 'term_blocked',
        workspaceId: 'ws-plain',
        worktreeShortName: 'main',
        displayName: 'blocked-agent',
        mentionHandle: 'main-blocked-agent',
        agentCli: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        modelFamily: 'gemini',
        role: null,
        orgLayer: 'unmanaged',
        state: 'blocked',
        isUnmanaged: true,
      }),
      makeMember({
        endpointId: 'term_child_worker',
        workspaceId: 'ws-plain-child',
        worktreeShortName: 'feat/i18n',
        displayName: 'translator-01',
        mentionHandle: 'feat/i18n-translator-01',
        agentCli: 'claude',
        model: 'minimax-m1',
        modelFamily: 'minimax',
        role: null,
        orgLayer: 'unmanaged',
        state: 'working',
        isUnmanaged: true,
      }),
    ],
  };

  const snap = makeMultiWorktreeSnapshot({
    mainWorkspaceId: 'ws-plain',
    mainWorkspaceName: 'docs-site',
    selectedWorkspaceId: 'ws-plain',
    selectedWorktreeId: null,
    activeChatroom: plainRoom,
    groups: [{ projectId: 'proj-docs', projectName: 'docs-site', workspaces: [plainRoom] }],
  });

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();
  await panel.dispatch({ type: 'toggle-org-tree' });

  const html = panel.getHtml();
  // Plain workspace should NOT render orca-team fixed tier headings
  assert.doesNotMatch(html, /控制与访谈层/);
  assert.doesNotMatch(html, /管理层（PM）/);

  // Branch groups present
  assert.match(html, /data-worktree-group="ws-plain"/);
  assert.match(html, /data-worktree-group="ws-plain-child"/);

  // Within ws-plain group, urgency order must be blocked -> working -> done -> idle
  const overlayIdx = html.indexOf('data-region="org-overlay"');
  const overlaySlice = html.slice(overlayIdx);
  const blockedPos = overlaySlice.indexOf('@main-blocked-agent');
  const workingPos = overlaySlice.indexOf('@main-working-agent');
  const donePos = overlaySlice.indexOf('@main-done-agent');
  const idlePos = overlaySlice.indexOf('@main-idle-agent');
  assert.ok(blockedPos > -1 && workingPos > blockedPos && donePos > workingPos && idlePos > donePos,
    `expected blocked -> working -> done -> idle ordering, got ${[blockedPos, workingPos, donePos, idlePos].join(', ')}`);

  panel.destroy();
});

test('worktree filter scopes floating org tree and escapes untrusted member metadata', async () => {
  const snap = makeMultiWorktreeSnapshot();
  snap.activeChatroom.members.push(
    makeMember({
      endpointId: 'term_xss',
      workspaceId: 'ws-wt-feat',
      worktreeShortName: 'feat/<x>',
      displayName: '<img src=x onerror=alert(1)>',
      mentionHandle: 'feat/<x>-<img src=x onerror=alert(1)>',
      agentCli: 'codex',
      model: '<script>bad()</script>',
      modelFamily: 'gpt',
      role: 'backend',
      orgLayer: 'execution',
      state: 'working',
    }),
  );

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();
  await panel.dispatch({ type: 'toggle-org-tree' });
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-wt-feat' });

  const html = panel.getHtml();
  const overlaySlice = html.slice(html.indexOf('data-region="org-overlay"'));
  // Only ws-wt-feat members appear in filtered org overlay
  assert.match(overlaySlice, /data-endpoint-id="term_fe"/);
  assert.doesNotMatch(overlaySlice, /data-endpoint-id="term_pm"/);
  // XSS strings strictly escaped
  assert.doesNotMatch(overlaySlice, /<script>bad\(\)<\/script>/);
  assert.doesNotMatch(overlaySlice, /<img src=x/);
  assert.match(overlaySlice, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);

  panel.destroy();
});

test('panel runs low-frequency forceRefresh reconciliation after each completion while visible and pauses when hidden', async () => {
  let nextTimerId = 1;
  const scheduled = new Map();
  const fakeClock = {
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      scheduled.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
  };

  let resolveRefresh = null;
  let refreshCalls = 0;
  const snap = makeMultiWorktreeSnapshot({ pollIntervalSec: 6 });

  const harness = createFakeBridge(snap, {
    'chat.snapshot': (input) => {
      if (!input?.forceRefresh) {
        return structuredClone(snap);
      }
      refreshCalls += 1;
      return new Promise((resolve) => {
        resolveRefresh = () => resolve(structuredClone(snap));
      });
    },
  });

  const panel = createTeamChatPanel({
    bridge: harness.bridge,
    clock: fakeClock,
    reconcileIntervalMs: 12000,
  });

  await panel.mount();
  // One low-frequency reconcile timer scheduled after initial mount finishes
  assert.equal(scheduled.size, 1);
  const [firstId, firstEntry] = [...scheduled.entries()][0];
  assert.equal(firstEntry.delay, 12000);

  // Trigger reconcile timer: sends forceRefresh: true and does NOT schedule next timer until finished
  scheduled.delete(firstId);
  const inflight = firstEntry.fn();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.snapshot', input: { forceRefresh: true } });
  assert.equal(scheduled.size, 0, 'next reconcile timer must wait until in-flight refresh completes');

  // Complete in-flight refresh -> next reconcile timer is scheduled
  resolveRefresh();
  await inflight;
  assert.equal(scheduled.size, 1);

  // Hiding panel cancels timer and prevents background polling
  panel.setVisible(false);
  assert.equal(scheduled.size, 0, 'reconcile timer must pause when panel is hidden');

  // Becoming visible again triggers a catch-up forceRefresh and resumes timer after completion
  const resumeCallsBefore = refreshCalls;
  panel.setVisible(true);
  assert.equal(refreshCalls, resumeCallsBefore + 1);
  assert.equal(scheduled.size, 0);
  resolveRefresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(scheduled.size, 1);

  // Destroy clears active timer
  panel.destroy();
  assert.equal(scheduled.size, 0);
});

test('Spec-S4: worktree filter pills prefer activeMemberCount over activeAgentCount before members hydrate (including synthesized home worktree)', async () => {
  const snap = makeMultiWorktreeSnapshot();
  // Simulate unhydrated chatroom (members omitted) and differing activeMemberCount vs activeAgentCount
  delete snap.activeChatroom.members;
  snap.activeChatroom.activeMemberCount = 5;
  snap.activeChatroom.activeAgentCount = 2;
  // Omit home entry from childWorktrees so getWorktreeFilterOptions synthesizes it from chatroom
  snap.activeChatroom.childWorktrees = [
    {
      id: 'ws-wt-feat',
      legacyWorktreeId: 'legacy::feat',
      name: 'orca-team-feat',
      branch: 'refs/heads/feat/s06',
      shortBranch: 'feat/s06',
      path: '/repo/orca-team-feat',
      kind: 'worktree',
      isHome: false,
      status: 'blocked',
      activeMemberCount: 3,
      activeAgentCount: 1,
      isMainFocused: false,
    },
    {
      id: 'ws-wt-zero',
      legacyWorktreeId: 'legacy::zero',
      name: 'orca-team-zero',
      branch: 'refs/heads/feat/zero',
      shortBranch: 'feat/zero',
      path: '/repo/orca-team-zero',
      kind: 'worktree',
      isHome: false,
      status: 'idle',
      activeMemberCount: 0,
      activeAgentCount: 4,
      isMainFocused: false,
    },
    {
      id: 'ws-wt-fallback',
      legacyWorktreeId: 'legacy::fallback',
      name: 'orca-team-fallback',
      branch: 'refs/heads/feat/fallback',
      shortBranch: 'feat/fallback',
      path: '/repo/orca-team-fallback',
      kind: 'worktree',
      isHome: false,
      status: 'working',
      activeAgentCount: 2,
      isMainFocused: false,
    },
  ];
  snap.groups[0].workspaces[0] = snap.activeChatroom;

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  const filterRowMatch = html.match(/<div[^>]*data-region="worktree-filters"[\s\S]*?<\/div>/);
  assert.ok(filterRowMatch, 'worktree-filters row should render');
  const filterHtml = filterRowMatch[0];
  const extractPill = (wtId) => {
    const marker = `data-worktree-id="${wtId}"`;
    const start = filterHtml.indexOf(marker);
    assert.ok(start > -1, `expected pill for ${wtId}`);
    const end = filterHtml.indexOf('</button>', start);
    return filterHtml.slice(start, end);
  };

  // Total pill uses activeMemberCount (5)
  assert.match(extractPill(''), /<span>全部<\/span><span class="wt-pill-count mono">5<\/span>/);
  // Synthesized home worktree pill prefers chatroom.activeMemberCount (5) over activeAgentCount (2)
  assert.match(extractPill('ws-home'), /<span class="wt-pill-count">5<\/span>/);
  // Explicit child worktree prefers activeMemberCount (3) over activeAgentCount (1)
  assert.match(extractPill('ws-wt-feat'), /<span class="wt-pill-count">3<\/span>/);
  // Explicit zero activeMemberCount (0) is preserved instead of falling back to activeAgentCount (4)
  assert.match(extractPill('ws-wt-zero'), /<span class="wt-pill-count">0<\/span>/);
  // Omitted activeMemberCount falls back to activeAgentCount (2)
  assert.match(extractPill('ws-wt-fallback'), /<span class="wt-pill-count">2<\/span>/);

  panel.destroy();
});
