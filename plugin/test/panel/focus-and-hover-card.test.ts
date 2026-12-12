import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel, mountPanelToDom } from '../../panel/panel.js';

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

function makeFocusSnapshot(overrides = {}) {
  const chatroom = {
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
    activeAgentCount: 3,
    activeMemberCount: 3,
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
        id: 'ws-feat',
        legacyWorktreeId: 'legacy::feat',
        name: 'orca-team-feat',
        branch: 'refs/heads/feat/s03',
        shortBranch: 'feat/s03',
        path: '/repo/orca-team-feat',
        kind: 'worktree',
        isHome: false,
        status: 'blocked',
        activeAgentCount: 1,
        isMainFocused: false,
      },
    ],
    members: [
      {
        endpointId: 'term_pm',
        memberId: 'mem_pm',
        seatId: 'seat_pm',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_pm',
        orcaSessionId: 'sess_pm',
        paneKey: 'pane_pm',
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
      },
      {
        endpointId: 'term_fe',
        memberId: 'mem_fe',
        seatId: 'seat_fe',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_fe',
        orcaSessionId: 'sess_fe',
        paneKey: 'pane_fe',
        workspaceId: 'ws-feat',
        worktreeShortName: 'feat/s03',
        displayName: 'frontend-02',
        mentionHandle: 'feat/s03-frontend-02',
        agentCli: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        effort: null,
        modelFamily: 'gemini',
        role: 'frontend',
        roleTier: null,
        orgLayer: 'execution',
        state: 'blocked',
        isRetired: false,
        isUnmanaged: false,
      },
      {
        endpointId: 'orca_session_id:chat_01',
        memberId: null,
        seatId: null,
        gen: null,
        kind: 'chat',
        terminalId: null,
        orcaSessionId: 'chat_01',
        paneKey: 'pane_chat_01',
        workspaceId: 'ws-home',
        worktreeShortName: 'main',
        displayName: 'claude-chat-tab',
        mentionHandle: 'main-claude-chat-tab',
        agentCli: 'claude',
        model: 'claude-sonnet-4.6',
        effort: null,
        modelFamily: 'claude',
        role: null,
        roleTier: null,
        orgLayer: 'unmanaged',
        state: 'idle',
        isRetired: false,
        isUnmanaged: true,
      },
    ],
  };

  return {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T06:20:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-home',
    selectedWorktreeId: null,
    activeChatroom: chatroom,
    mailboxLimit: 100,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    viewingUnassigned: false,
    unassignedCount: 0,
    messages: [],
    groups: [
      {
        projectId: 'proj-orca',
        projectName: 'orca-team',
        workspaces: [chatroom],
      },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:20:00.000Z',
    warning: null,
    ...overrides,
  };
}

test('hovering or focusing a persistent strip avatar shows mini identity card with full details, focus trigger, and @ hook', async () => {
  const harness = createFakeBridge(makeFocusSnapshot());
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Closed initially
  assert.doesNotMatch(panel.getHtml(), /data-region="member-hover-card"/);

  // Show hover card for frontend member
  await panel.dispatch({ type: 'show-hover-card', endpointId: 'term_fe' });
  const html = panel.getHtml();

  assert.match(html, /data-region="member-hover-card"/);
  // Hover card MUST be anchored inside .tc-strip-slot (not .tc-body-anchor) to avoid crossing .tc-filter-bar dead zone
  const stripSection = html.match(/<section[^>]*data-region="member-strip"[\s\S]*?<\/section>/)?.[0] ?? '';
  const bodySection = html.match(/<main[^>]*data-region="chat-feed"[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.match(stripSection, /data-region="member-hover-card"/, 'hover card must render inside tc-strip-slot');
  assert.doesNotMatch(bodySection, /data-region="member-hover-card"/, 'hover card must not render inside tc-body-anchor');
  assert.match(html, /@feat\/s03-frontend-02/);
  assert.match(html, /feat\/s03/);
  assert.match(html, /\/repo\/orca-team-feat/);
  assert.match(html, /Antigravity/);
  assert.match(html, /gemini-4-neon-xhigh/);
  assert.doesNotMatch(html, /写单|badge-write|env-chip-write/);
  // Focus action hook and pre-reserved Ticket 05 quick @ hook
  assert.match(html, /data-action="focus-member"[^>]*data-endpoint-id="term_fe"/);
  assert.match(html, /data-action="mention-member"[^>]*data-endpoint-id="term_fe"[^>]*data-mention-handle="@feat\/s03-frontend-02"/);

  // Hiding clears the card
  await panel.dispatch({ type: 'hide-hover-card' });
  assert.doesNotMatch(panel.getHtml(), /data-region="member-hover-card"/);

  panel.destroy();
});

test('clicking a CLI member avatar or org-tree row directly calls chat.focusMember, exits Preview Mode on exitedPreviewMode, and shows feedback toast', async () => {
  const snap = makeFocusSnapshot({
    previewMode: true,
    mainWorkspaceId: 'ws-other',
    mainWorkspaceName: 'other-repo',
  });
  const harness = createFakeBridge(snap, {
    'chat.focusMember': async ({ endpointId, workspaceId }) => ({
      ok: true,
      focused: true,
      degraded: false,
      kind: 'terminal',
      workspaceId,
      exitedPreviewMode: true,
      toast: `已聚焦终端 ${endpointId}`,
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Org-tree rows expose direct focus-member click hook as well as avatars
  await panel.dispatch({ type: 'toggle-org-tree' });
  const orgHtml = panel.getHtml();
  assert.match(orgHtml, /class="org-node[^"]*"[^>]*data-action="focus-member"[^>]*data-endpoint-id="term_fe"/);

  // Preview banner is shown before focus click
  assert.match(orgHtml, /data-region="preview-banner"/);

  // Clicking member directly focuses without any secondary confirmation dialog
  await panel.dispatch({ type: 'focus-member', endpointId: 'term_fe', workspaceId: 'ws-feat' });

  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.focusMember',
    input: { endpointId: 'term_fe', workspaceId: 'ws-feat' },
  });
  assert.equal(panel.getState().orgTreeOpen, false);
  assert.equal(panel.getState().snapshot.previewMode, false);
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-feat');

  const html = panel.getHtml();
  assert.doesNotMatch(html, /data-region="preview-banner"/);
  assert.match(html, /data-region="notice"/);
  assert.match(html, /已聚焦终端 term_fe/);

  panel.destroy();
});

test('clicking a native Chat member shows honest degraded toast with chatTabHint, and focused:false / errors never fail silently', async () => {
  let callIndex = 0;
  const harness = createFakeBridge(makeFocusSnapshot(), {
    'chat.focusMember': async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          ok: true,
          focused: false,
          degraded: true,
          kind: 'chat',
          workspaceId: 'ws-home',
          exitedPreviewMode: false,
          chatTabHint: 'claude-chat-tab',
          toast: '已打开工作区，原生 Chat 面板不支持自动聚焦',
        };
      }
      if (callIndex === 2) {
        return {
          ok: true,
          focused: false,
          degraded: false,
          kind: 'terminal',
          workspaceId: 'ws-feat',
          exitedPreviewMode: false,
          toast: '目标终端面板已关闭，无法聚焦',
          errorCode: 'TERMINAL_CLOSED',
        };
      }
      throw new Error('host bridge unavailable');
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // 1. Native Chat member degradation
  await panel.dispatch({
    type: 'focus-member',
    endpointId: 'orca_session_id:chat_01',
    workspaceId: 'ws-home',
  });
  const degradedHtml = panel.getHtml();
  assert.match(degradedHtml, /data-region="notice"/);
  assert.match(degradedHtml, /data-notice-tone="warn"/);
  assert.match(degradedHtml, /data-notice-kind="focus-degraded"/);
  assert.match(degradedHtml, /原生 Chat 面板不支持自动聚焦/);
  assert.match(degradedHtml, /claude-chat-tab/);
  assert.match(degradedHtml, /data-action="dismiss-notice"/);

  // 2. focused: false never silently succeeds
  await panel.dispatch({
    type: 'focus-member',
    endpointId: 'term_fe',
    workspaceId: 'ws-feat',
  });
  const unfocusedHtml = panel.getHtml();
  assert.match(unfocusedHtml, /data-notice-kind="focus-failed"/);
  assert.match(unfocusedHtml, /目标终端面板已关闭，无法聚焦/);

  // 3. Bridge failure shows honest dismissible error notice
  await panel.dispatch({
    type: 'focus-member',
    endpointId: 'term_pm',
    workspaceId: 'ws-home',
  });
  const errHtml = panel.getHtml();
  assert.match(errHtml, /data-notice-tone="error"/);
  assert.match(errHtml, /host bridge unavailable/);

  await panel.dispatch({ type: 'dismiss-notice' });
  assert.doesNotMatch(panel.getHtml(), /data-region="notice"/);

  panel.destroy();
});

test('rapid consecutive avatar clicks discard out-of-order stale receipts and ignore superseded:true responses', async () => {
  const pending = [];
  const harness = createFakeBridge(makeFocusSnapshot({ previewMode: true, mainWorkspaceId: 'ws-other' }), {
    'chat.focusMember': ({ endpointId, workspaceId }) => new Promise((resolve) => {
      pending.push({ endpointId, workspaceId, resolve });
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const p1 = panel.dispatch({ type: 'focus-member', endpointId: 'term_pm', workspaceId: 'ws-home' });
  const p2 = panel.dispatch({ type: 'focus-member', endpointId: 'term_fe', workspaceId: 'ws-feat' });
  assert.equal(pending.length, 2);

  // Newer click resolves first
  pending[1].resolve({
    ok: true,
    focused: true,
    degraded: false,
    kind: 'terminal',
    workspaceId: 'ws-feat',
    exitedPreviewMode: true,
    toast: '最新点击：已聚焦 frontend-02',
  });
  await p2;

  // Older click resolves later with failure — MUST NOT overwrite newer toast
  pending[0].resolve({
    ok: false,
    focused: false,
    degraded: false,
    kind: 'terminal',
    workspaceId: 'ws-home',
    exitedPreviewMode: false,
    toast: '过期失败：pm-01 聚焦失败',
  });
  await p1;

  assert.match(panel.getHtml(), /最新点击：已聚焦 frontend-02/);
  assert.doesNotMatch(panel.getHtml(), /过期失败/);

  // Even a single call returning superseded: true from worker must not overwrite current toast
  const p3 = panel.dispatch({ type: 'focus-member', endpointId: 'term_pm', workspaceId: 'ws-home' });
  assert.equal(pending.length, 3);
  pending[2].resolve({
    ok: true,
    focused: false,
    degraded: false,
    kind: 'terminal',
    workspaceId: 'ws-home',
    exitedPreviewMode: false,
    superseded: true,
    toast: '被淘汰的后端回执',
  });
  await p3;

  assert.match(panel.getHtml(), /最新点击：已聚焦 frontend-02/);
  assert.doesNotMatch(panel.getHtml(), /被淘汰的后端回执/);

  panel.destroy();
});

test('mountPanelToDom opens hover identity card on strip mouseover/focusin, keeps it open when entering card, and closes on leave/Escape', async () => {
  const rootListeners = new Map();
  const docListeners = new Map();
  const scheduled = new Map();
  let nextTimerId = 1;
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

  const root = {
    innerHTML: '',
    addEventListener(type, fn) {
      if (!rootListeners.has(type)) rootListeners.set(type, new Set());
      rootListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      rootListeners.get(type)?.delete(fn);
    },
    emit(type, event) {
      for (const fn of [...(rootListeners.get(type) ?? [])]) fn(event);
    },
    listenerCount(type) {
      return rootListeners.get(type)?.size ?? 0;
    },
  };
  const doc = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type, event) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
  };

  function makeEl(attrs = {}, matches = []) {
    const matchSet = new Set(matches);
    const el = {
      dataset: Object.fromEntries(
        Object.entries(attrs).map(([k, v]) => [
          k.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()),
          v,
        ]),
      ),
      getAttribute(name) {
        return attrs[name] ?? null;
      },
      closest(selector) {
        if (matchSet.has(selector)) return el;
        if (selector === '[data-action]' && attrs['data-action']) return el;
        return null;
      },
    };
    return el;
  }

  const harness = createFakeBridge(makeFocusSnapshot(), {
    'chat.setPanelVisible': async ({ visible }) => ({ visible }),
    'chat.focusMember': async ({ endpointId, workspaceId }) => ({
      ok: true,
      focused: true,
      degraded: false,
      kind: 'terminal',
      workspaceId,
      exitedPreviewMode: false,
      toast: `聚焦成功 ${endpointId}`,
    }),
  });

  const mounted = mountPanelToDom({ root, bridge: harness.bridge, doc, clock: fakeClock });
  await mounted.ready;

  // Hovering a strip avatar opens the mini identity card
  const stripBtn = makeEl(
    { 'data-avatar-surface': 'strip', 'data-endpoint-id': 'term_fe', 'data-workspace-id': 'ws-feat', 'data-action': 'focus-member' },
    ['[data-avatar-surface="strip"]', '.strip-item'],
  );
  root.emit('mouseover', { target: stripBtn });
  assert.match(root.innerHTML, /data-region="member-hover-card"/);
  assert.match(root.innerHTML, /@feat\/s03-frontend-02/);

  // Moving pointer from strip avatar to hover card cancels hide timer and keeps card open
  const hoverCardEl = makeEl({ 'data-region': 'member-hover-card' }, ['.member-hover-card']);
  root.emit('mouseout', { target: stripBtn, relatedTarget: hoverCardEl });
  assert.match(root.innerHTML, /data-region="member-hover-card"/);

  // Leaving hover card to outside area schedules hide timer -> firing hides card
  const outsideEl = makeEl({}, []);
  root.emit('mouseout', { target: hoverCardEl, relatedTarget: outsideEl });
  const hoverTimers = [...scheduled.entries()].filter(([, entry]) => entry.delay < 1000);
  assert.equal(hoverTimers.length, 1);
  hoverTimers[0][1].fn();
  assert.doesNotMatch(root.innerHTML, /data-region="member-hover-card"/);

  // Keyboard focusin on strip avatar also opens mini identity card; Escape closes it
  root.emit('focusin', { target: stripBtn });
  assert.match(root.innerHTML, /data-region="member-hover-card"/);
  doc.emit('keydown', { key: 'Escape' });
  assert.doesNotMatch(root.innerHTML, /data-region="member-hover-card"/);

  // Clicking strip avatar dispatches chat.focusMember directly
  root.emit('click', { target: stripBtn });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(harness.requests.some((r) => r.name === 'chat.focusMember' && r.input.endpointId === 'term_fe'));
  assert.match(root.innerHTML, /聚焦成功 term_fe/);

  mounted.destroy();
  assert.equal(root.listenerCount('mouseover'), 0);
  assert.equal(root.listenerCount('mouseout'), 0);
  assert.equal(root.listenerCount('focusin'), 0);
  assert.equal(root.listenerCount('focusout'), 0);
});

test('chat workspace open failure (ok:false, degraded:true) shows error toast without false tab hint, and silent CLI success (toast:null) clears prior notice', async () => {
  let step = 0;
  const harness = createFakeBridge(makeFocusSnapshot(), {
    'chat.focusMember': async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: false,
          focused: false,
          degraded: true,
          kind: 'chat',
          workspaceId: 'ws-home',
          exitedPreviewMode: false,
          chatTabHint: 'claude-chat-tab',
          errorCode: 'workspace_not_opened',
          toast: '所属工作区未能打开，请刷新后重试。',
        };
      }
      return {
        ok: true,
        focused: true,
        degraded: false,
        kind: 'terminal',
        workspaceId: 'ws-home',
        exitedPreviewMode: false,
        toast: null,
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  await panel.dispatch({ type: 'focus-member', endpointId: 'orca_session_id:chat_01', workspaceId: 'ws-home' });
  const failHtml = panel.getHtml();
  assert.match(failHtml, /data-notice-tone="error"/);
  assert.match(failHtml, /data-notice-kind="focus-failed"/);
  assert.match(failHtml, /所属工作区未能打开，请刷新后重试。/);
  assert.doesNotMatch(failHtml, /请手动点击 Chat 标签/);

  // Subsequent silent CLI focus success clears the previous error toast cleanly
  await panel.dispatch({ type: 'focus-member', endpointId: 'term_pm', workspaceId: 'ws-home' });
  assert.doesNotMatch(panel.getHtml(), /data-region="notice"/);

  panel.destroy();
});

test('chat.focusMember decouples exitedPreviewMode from mainWorkspaceId and never mutates mainWorkspaceId on failure', async () => {
  const initialSnap = makeFocusSnapshot({
    previewMode: true,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
  });
  // Simulate slim groups where groups[].workspaces[] omits members while activeChatroom keeps them
  initialSnap.groups[0].workspaces[0] = { ...initialSnap.groups[0].workspaces[0] };
  delete initialSnap.groups[0].workspaces[0].members;

  let step = 0;
  const harness = createFakeBridge(initialSnap, {
    'chat.focusMember': async () => {
      step += 1;
      if (step === 1) {
        // Focus fails (ok: false) even though preview mode exited -> must NOT move mainWorkspaceId
        return {
          ok: false,
          focused: false,
          degraded: false,
          kind: 'terminal',
          workspaceId: 'ws-feat',
          exitedPreviewMode: true,
          errorCode: 'focus_not_moved',
          toast: '聚焦未移动：终端已退出',
        };
      }
      if (step === 2) {
        // Chat workspace open failed (ok: false, degraded: true, exitedPreviewMode: true) -> must NOT move mainWorkspaceId
        return {
          ok: false,
          focused: false,
          degraded: true,
          kind: 'chat',
          workspaceId: 'ws-feat',
          exitedPreviewMode: true,
          errorCode: 'workspace_not_opened',
          toast: '所属工作区未能打开',
        };
      }
      if (step === 3) {
        // ok: true but focused: false & degraded: false -> must NOT move mainWorkspaceId
        return {
          ok: true,
          focused: false,
          degraded: false,
          kind: 'terminal',
          workspaceId: 'ws-feat',
          exitedPreviewMode: false,
          toast: '终端未响应聚焦',
        };
      }
      // Step 4: Native Chat degraded open succeeded (ok: true, degraded: true) -> SHOULD move mainWorkspaceId & keep activeChatroom.members
      return {
        ok: true,
        focused: false,
        degraded: true,
        kind: 'chat',
        workspaceId: 'ws-feat',
        exitedPreviewMode: false,
        chatTabHint: 'claude-chat-tab',
        toast: '已切换到所属工作区，请手动点击 Chat 标签「claude-chat-tab」',
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // 1. Failed terminal focus with exitedPreviewMode: true -> exits preview only, preserves mainWorkspaceId
  await panel.dispatch({ type: 'focus-member', endpointId: 'term_fe', workspaceId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.previewMode, false);
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-home');

  // 2. Failed chat workspace open with degraded: true, ok: false -> preserves mainWorkspaceId
  await panel.dispatch({ type: 'focus-member', endpointId: 'orca_session_id:chat_01', workspaceId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-home');

  // 3. Unfocused non-degraded receipt -> preserves mainWorkspaceId
  await panel.dispatch({ type: 'focus-member', endpointId: 'term_fe', workspaceId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-home');

  // 4. Successful degraded Chat open -> moves mainWorkspaceId to ws-feat AND preserves activeChatroom.members
  await panel.dispatch({ type: 'focus-member', endpointId: 'orca_session_id:chat_01', workspaceId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-feat');
  assert.ok(Array.isArray(panel.getState().snapshot.activeChatroom?.members), 'updateMainWorkspaceFlags must preserve activeChatroom.members');

  panel.destroy();
});
