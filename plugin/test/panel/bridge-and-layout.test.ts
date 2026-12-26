import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOrcaBridge } from '../../panel/bridge.js';
import { mountPanelToDom } from '../../panel/panel.js';

const PANEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../panel');

function createFakeDomEnv() {
  const rootListeners = new Map();
  const docListeners = new Map();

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
      for (const fn of [...(rootListeners.get(type) ?? [])]) {
        fn(event);
      }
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
      for (const fn of [...(docListeners.get(type) ?? [])]) {
        fn(event);
      }
    },
    listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  return { root, doc };
}

function makeTarget(attrs, containers = []) {
  const containerSet = new Set(Array.isArray(containers) ? containers : (containers ? ['.ws-select-wrap'] : []));
  return {
    closest(selector) {
      if (selector === '[data-action]' && attrs['data-action']) {
        return {
          dataset: Object.fromEntries(
            Object.entries(attrs).map(([key, value]) => [
              key.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()),
              value,
            ]),
          ),
          getAttribute(name) {
            return attrs[name] ?? null;
          },
        };
      }
      if (containerSet.has(selector)) {
        return {};
      }
      return null;
    },
  };
}

test('createOrcaBridge wraps Orca frame API request, chat.state push, theme event, and disposables', async () => {
  const calls = [];
  let stateCb = null;
  let themeCb = null;
  let stateDisposed = false;
  let themeDisposed = false;

  const fakeOrca = {
    plugin: {
      async request(...args) {
        calls.push(args);
        return { ok: true };
      },
      on(event, handler) {
        assert.equal(event, 'chat.state');
        stateCb = handler;
        return {
          dispose() {
            stateDisposed = true;
          },
        };
      },
    },
    on(event, handler) {
      assert.equal(event, 'theme');
      themeCb = handler;
      return {
        dispose() {
          themeDisposed = true;
        },
      };
    },
  };

  const bridge = createOrcaBridge(fakeOrca);
  const receivedStates = [];
  const receivedThemes = [];
  const unsubState = bridge.onState((snap) => receivedStates.push(snap));
  const unsubTheme = bridge.onTheme((theme) => receivedThemes.push(theme));

  const res = await bridge.request('chat.snapshot', { forceRefresh: true });
  assert.deepEqual(res, { ok: true });
  // Without options: preserves 2-argument call for mock compatibility
  assert.deepEqual(calls[0], ['chat.snapshot', { forceRefresh: true }]);
  assert.equal(calls[0].length, 2);

  // With options: forwards 3rd argument (e.g. timeoutMs) to window.orca.plugin.request
  const resWithOpts = await bridge.request('chat.sendMention', { chatroomId: 'ws-1' }, { timeoutMs: 45_000 });
  assert.deepEqual(resWithOpts, { ok: true });
  assert.deepEqual(calls[1], ['chat.sendMention', { chatroomId: 'ws-1' }, { timeoutMs: 45_000 }]);
  assert.equal(calls[1].length, 3);

  stateCb({ schemaVersion: 1 });
  themeCb({ colorScheme: 'light' });
  assert.deepEqual(receivedStates, [{ schemaVersion: 1 }]);
  assert.deepEqual(receivedThemes, [{ colorScheme: 'light' }]);

  unsubState();
  unsubTheme();
  assert.equal(stateDisposed, true);
  assert.equal(themeDisposed, true);
});

test('createOrcaBridge fails cleanly when Orca frame bridge is unavailable', async () => {
  const bridge = createOrcaBridge(undefined);
  await assert.rejects(() => bridge.request('chat.snapshot', {}), /Orca/);
  const unsub = bridge.onState(() => {});
  assert.equal(typeof unsub, 'function');
  unsub();
});

test('mountPanelToDom renders HTML, handles delegated clicks, Escape close, visibility updates, and cleans up on destroy', async () => {
  const { root, doc } = createFakeDomEnv();
  const requests = [];
  const stateListeners = new Set();
  const themeListeners = new Set();

  const snapshot = {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/opt/orca/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T05:30:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-1',
    mainWorkspaceName: 'alpha',
    selectedWorkspaceId: 'ws-1',
    groups: [
      {
        projectId: 'p1',
        projectName: 'alpha-repo',
        workspaces: [
          {
            id: 'ws-1',
            name: 'alpha',
            path: '/repo/alpha',
            branch: 'main',
            kind: 'worktree',
            projectId: 'p1',
            projectName: 'alpha-repo',
            hostId: 'local',
            status: 'working',
            isMainFocused: true,
            activeAgentCount: 1,
            unreadCount: 0,
          },
          {
            id: 'ws-2',
            name: 'alpha-wt',
            path: '/repo/alpha-wt',
            branch: 'feat/ui',
            kind: 'worktree',
            projectId: 'p1',
            projectName: 'alpha-repo',
            hostId: 'local',
            status: 'idle',
            isMainFocused: false,
            activeAgentCount: 0,
            unreadCount: 0,
          },
        ],
      },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T05:30:00.000Z',
    warning: null,
  };

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (name === 'chat.snapshot') return structuredClone(snapshot);
      if (name === 'chat.selectWorkspace') {
        return { ok: true, selectedWorkspaceId: input.workspaceId, previewMode: false, mainWindowSwitched: true };
      }
      if (name === 'chat.markRead') {
        return { ok: true, chatroomId: input.chatroomId, unreadCount: 0 };
      }
      if (name === 'chat.setPanelVisible') {
        return { visible: Boolean(input?.visible) };
      }
      throw new Error(`Unexpected request: ${name}`);
    },
    onState(fn) {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    onTheme(fn) {
      themeListeners.add(fn);
      return () => themeListeners.delete(fn);
    },
  };

  const mounted = mountPanelToDom({ root, bridge, doc });
  await mounted.ready;

  assert.match(root.innerHTML, /data-variant="B"/);
  assert.match(root.innerHTML, /alpha/);

  // Click trigger opens dropdown
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-dropdown' }, true) });
  assert.match(root.innerHTML, /data-region="workspace-menu"/);

  // Escape closes dropdown
  doc.emit('keydown', { key: 'Escape' });
  assert.doesNotMatch(root.innerHTML, /data-region="workspace-menu"/);

  // Outside click closes dropdown
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-dropdown' }, true) });
  assert.match(root.innerHTML, /data-region="workspace-menu"/);
  root.emit('click', { target: makeTarget({}, false) });
  assert.doesNotMatch(root.innerHTML, /data-region="workspace-menu"/);

  // Reopen dropdown and click workspace item
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-dropdown' }, true) });
  root.emit('click', {
    target: makeTarget({ 'data-action': 'select-workspace', 'data-workspace-id': 'ws-2' }, true),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(requests.some((r) => r.name === 'chat.selectWorkspace' && r.input.workspaceId === 'ws-2'));
  assert.match(root.innerHTML, /class="ws-trigger-name mono">alpha-wt</);

  // Visibility change notifies worker for poll backoff
  doc.visibilityState = 'hidden';
  doc.emit('visibilitychange', {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => r.name === 'chat.setPanelVisible' && r.input.visible === false));

  // Theme event updates data-tc-theme on documentElement
  for (const fn of themeListeners) fn({ colorScheme: 'light' });
  assert.equal(doc.documentElement.dataset.tcTheme, 'light');

  // Destroy removes listeners
  mounted.destroy();
  assert.equal(root.listenerCount('click'), 0);
  assert.equal(doc.listenerCount('keydown'), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  assert.equal(stateListeners.size, 0);
});

test('panel HTML and CSS are strictly offline, bind Orca --orca-* tokens, and enforce 280px zero-overflow layout', () => {
  const htmlPath = path.join(PANEL_DIR, 'index.html');
  const cssPath = path.join(PANEL_DIR, 'styles.css');
  const mainPath = path.join(PANEL_DIR, 'main.js');

  assert.ok(fs.existsSync(htmlPath), 'plugin/panel/index.html must exist');
  assert.ok(fs.existsSync(cssPath), 'plugin/panel/styles.css must exist');
  assert.ok(fs.existsSync(mainPath), 'plugin/panel/main.js must exist');

  const html = fs.readFileSync(htmlPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');

  // Zero external network dependencies
  assert.doesNotMatch(html, /https?:\/\/|src="\/\/|href="\/\//i);
  assert.doesNotMatch(css, /https?:\/\/|@import\s+url/i);

  // Every relative href/src in index.html exists in plugin/panel/
  const assetRefs = [...html.matchAll(/(?:href|src)="(\.[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetRefs.includes('./styles.css'), 'index.html must link ./styles.css');
  assert.ok(assetRefs.includes('./main.js'), 'index.html must load ./main.js');
  for (const ref of assetRefs) {
    assert.ok(fs.existsSync(path.resolve(PANEL_DIR, ref)), `Referenced local asset missing: ${ref}`);
  }

  // Zero fake sample data in static HTML
  assert.doesNotMatch(html, /billing-api|backend-01|pm-main|示例工作区/);

  // Native Orca theme variables bound
  for (const token of [
    '--orca-background',
    '--orca-foreground',
    '--orca-card',
    '--orca-popover',
    '--orca-primary',
    '--orca-secondary',
    '--orca-muted',
    '--orca-muted-foreground',
    '--orca-accent',
    '--orca-destructive',
    '--orca-border',
    '--orca-ring',
    '--orca-font-sans',
    '--orca-font-mono',
  ]) {
    assert.ok(css.includes(token), `styles.css must bind Orca theme token ${token}`);
  }

  // Light and dark fallback theme handling
  assert.match(css, /html\.light/);
  assert.match(css, /prefers-color-scheme:\s*light/);

  // 280px–420px narrow right-sidebar zero horizontal overflow constraints
  assert.match(css, /box-sizing:\s*border-box/);
  assert.match(css, /overflow-x:\s*hidden/);
  assert.match(css, /min-width:\s*0/);
  assert.match(css, /text-overflow:\s*ellipsis/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /@media\s*\(max-width:\s*3\d\dpx\)/);
  assert.match(css, /--tc-avatar-size:\s*32px/);

  // Variant B pixel avatars (2px four-state stroke, pixelated rendering, retired grayscale) & floating org tree styles
  assert.match(css, /image-rendering:\s*pixelated/);
  assert.match(css, /\.px-avatar-btn\.state-working/);
  assert.match(css, /\.px-avatar-btn\.state-blocked/);
  assert.match(css, /\.px-avatar-btn\.state-done/);
  assert.match(css, /\.px-avatar-btn\.state-idle/);
  assert.match(css, /\.px-avatar-btn\.state-retired[\s\S]*?grayscale/);
  assert.match(css, /\.overlay-org-panel/);
  assert.match(css, /\.wt-filter-row/);
  assert.match(css, /\.ws-sublist/);
  assert.match(css, /\.member-hover-card/);
  assert.match(css, /\.tc-strip-slot\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*30;[^}]*overflow:\s*visible;/);
  assert.match(css, /\.member-hover-card\s*\{[^}]*position:\s*absolute;[^}]*top:\s*100%;[^}]*left:\s*6px;[^}]*right:\s*6px;[^}]*z-index:\s*40;[^}]*margin-top:\s*0;/);
  assert.match(css, /\.filter-row-sub\s*\{[^}]*flex-wrap:\s*wrap;[^}]*row-gap:\s*4px;/);
  assert.match(css, /\.filter-member-select\s*\{[^}]*flex:\s*1 1 110px;[^}]*min-width:\s*96px;/);
  assert.match(css, /\.env-box/);
  assert.match(css, /\.msg-text\.is-clamped[\s\S]*?-webkit-line-clamp:\s*6/);
  assert.match(css, /\.delivery-badge/);
  assert.match(css, /\.unassigned-banner/);
  assert.match(css, /\.timeline-load-more-btn/);
  assert.match(css, /\.tc-filter-bar/);
  assert.match(css, /\.filter-search-input/);
  assert.match(css, /\.filter-member-select/);
  assert.match(css, /\.unread-dot/);
  assert.match(css, /\.tc-composer/);
  assert.match(css, /\.mention-popover/);
  assert.match(css, /\.composer-reply-bar/);
  assert.match(css, /\.composer-target-chip/);
  assert.match(css, /\.composer-alert/);
  assert.match(css, /\.msg-deferred-note/);

  // Zero external URLs or fake sample data across all panel JS/HTML/CSS assets
  for (const file of fs.readdirSync(PANEL_DIR)) {
    if (!/\.(?:js|css|html)$/.test(file)) continue;
    const content = fs.readFileSync(path.join(PANEL_DIR, file), 'utf8');
    assert.doesNotMatch(content, /https?:\/\//i, `${file} must not contain external URLs`);
    assert.doesNotMatch(content, /billing-api|scratch-chat|示例工作区/, `${file} must not embed prototype fake data`);
  }
});

test('mountPanelToDom closes floating org overlay on Escape and outside click, and delegates sub-worktree and filter pill clicks', async () => {
  const { root, doc } = createFakeDomEnv();
  const requests = [];
  const snapshot = {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/opt/orca/orca',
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
    activeChatroom: {
      id: 'ws-home',
      name: 'orca-team',
      path: '/repo/orca-team',
      branch: 'main',
      kind: 'worktree',
      projectId: 'p1',
      projectName: 'orca-team',
      hostId: 'local',
      status: 'working',
      isMainFocused: true,
      activeAgentCount: 2,
      activeMemberCount: 2,
      unreadCount: 0,
      isOrcaTeam: true,
      packId: 'mattpocock',
      childWorktrees: [
        {
          id: 'ws-home',
          legacyWorktreeId: null,
          name: 'orca-team',
          branch: 'main',
          shortBranch: 'main',
          path: '/repo/orca-team',
          kind: 'worktree',
          isHome: true,
          status: 'working',
          activeAgentCount: 1,
          isMainFocused: true,
        },
        {
          id: 'ws-child',
          legacyWorktreeId: null,
          name: 'orca-team-wt',
          branch: 'feat/s02',
          shortBranch: 'feat/s02',
          path: '/repo/orca-team-wt',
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
          workspaceId: 'ws-child',
          worktreeShortName: 'feat/s02',
          displayName: 'fe-01',
          mentionHandle: 'feat/s02-fe-01',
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
      ],
    },
    groups: [{ projectId: 'p1', projectName: 'Stella', workspaces: [{ id: 'ws-codebase', name: 'codebase', kind: 'worktree', projectId: 'p1', projectName: 'Stella', unreadCount: 0, activeAgentCount: 1, isMainFocused: true }] }],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:00:00.000Z',
    warning: null,
  };
  snapshot.groups = [{ projectId: 'p1', projectName: 'orca-team', workspaces: [snapshot.activeChatroom] }];

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (name === 'chat.snapshot') return structuredClone(snapshot);
      if (name === 'chat.selectWorkspace') {
        return { ok: true, selectedWorkspaceId: input.workspaceId, previewMode: false, mainWindowSwitched: true };
      }
      if (name === 'chat.setWorktreeFilter') {
        return { selectedWorktreeId: input.worktreeId ?? null };
      }
      if (name === 'chat.setPanelVisible') {
        return { visible: Boolean(input.visible) };
      }
      throw new Error(`Unexpected request: ${name}`);
    },
    onState() {
      return () => {};
    },
    onTheme() {
      return () => {};
    },
  };

  const mounted = mountPanelToDom({ root, bridge, doc });
  await mounted.ready;

  // Toggle org overlay open
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-org-tree' }, ['.strip-expand-btn']) });
  assert.match(root.innerHTML, /data-region="org-overlay"/);

  // Escape closes org overlay
  doc.emit('keydown', { key: 'Escape' });
  assert.doesNotMatch(root.innerHTML, /data-region="org-overlay"/);

  // Reopen org overlay and verify outside click closes it
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-org-tree' }, ['.strip-expand-btn']) });
  assert.match(root.innerHTML, /data-region="org-overlay"/);
  root.emit('click', { target: makeTarget({}, []) });
  assert.doesNotMatch(root.innerHTML, /data-region="org-overlay"/);

  // Click indented sub-worktree inside dropdown delegates filterWorktreeId
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-dropdown' }, ['.ws-select-wrap']) });
  root.emit('click', {
    target: makeTarget(
      { 'data-action': 'select-worktree', 'data-workspace-id': 'ws-home', 'data-worktree-id': 'ws-child' },
      ['.ws-select-wrap'],
    ),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => (
    r.name === 'chat.selectWorkspace'
      && r.input.workspaceId === 'ws-home'
      && r.input.filterWorktreeId === 'ws-child'
  )));

  // Click worktree filter pill delegates chat.setWorktreeFilter
  root.emit('click', {
    target: makeTarget({ 'data-action': 'set-worktree-filter', 'data-worktree-id': '' }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => r.name === 'chat.setWorktreeFilter' && r.input.worktreeId === null));

  mounted.destroy();
});

test('mountPanelToDom delegates envelope toggle, body expand, copy prompt, load-more, message avatar focus, and unassigned menu selection', async () => {
  const { root, doc } = createFakeDomEnv();
  const requests = [];
  const copied = [];
  const longBody = Array.from({ length: 8 }, (_, idx) => `提示词第 ${idx + 1} 行`).join('\n');

  const snapshot = {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/opt/orca/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T06:15:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-home',
    selectedWorktreeId: null,
    mailboxLimit: 100,
    mailboxHasMore: true,
    mailboxCappedAtMax: false,
    viewingUnassigned: false,
    unassignedCount: 2,
    messages: [
      {
        id: 'msg_dom_01',
        threadId: 'msg_dom_01',
        type: 'question',
        subject: 'DOM 委派测试',
        body: longBody,
        rawBody: longBody,
        envelope: {
          format: 'packet-v1',
          kind: 'dispatch',
          packetId: 'pkt_dom_01',
          taskId: 'team-chat',
          activeSkills: ['tdd'],
          phase: null,
          writesStopped: null,
          inReplyToPacket: null,
          claimedFrom: null,
          claimedTo: null,
          rawEnvelope: 'schema: orca-team/packet/v1\npacket_id: pkt_dom_01',
        },
        sender: {
          handle: 'term_pm',
          endpointId: 'term_pm',
          memberId: 'mem_pm',
          gen: 1,
          kind: 'terminal',
          workspaceId: 'ws-home',
          worktreeShortName: 'main',
          displayName: 'pm-01',
          mentionHandle: 'main-pm-01',
          agentCli: 'codex',
          model: 'gpt-6.1-sol',
          modelFamily: 'gpt',
          state: 'working',
          isRetired: false,
        },
        recipient: {
          handle: 'term_fe',
          endpointId: 'term_fe',
          memberId: 'mem_fe',
          gen: 1,
          kind: 'terminal',
          workspaceId: 'ws-home',
          worktreeShortName: 'main',
          displayName: 'fe-01',
          mentionHandle: 'main-fe-01',
          agentCli: 'antigravity',
          model: 'gemini-4-neon-xhigh',
          modelFamily: 'gemini',
          state: 'blocked',
          isRetired: false,
        },
        chatroomId: 'ws-home',
        worktreeIds: ['ws-home'],
        createdAt: '2026-12-12T06:15:00Z',
        deliveredAt: '2026-12-12T06:15:01Z',
        read: false,
        pointerEnterPending: 0,
        deliveryState: 'delivered',
      },
    ],
    activeChatroom: {
      id: 'ws-home',
      name: 'orca-team',
      path: '/repo/orca-team',
      branch: 'main',
      kind: 'worktree',
      projectId: 'p1',
      projectName: 'orca-team',
      hostId: 'local',
      status: 'working',
      isMainFocused: true,
      activeAgentCount: 2,
      activeMemberCount: 2,
      unreadCount: 0,
      isOrcaTeam: true,
      packId: 'mattpocock',
      members: [],
    },
    groups: [{ projectId: 'p1', projectName: 'Stella', workspaces: [{ id: 'ws-codebase', name: 'codebase', kind: 'worktree', projectId: 'p1', projectName: 'Stella', unreadCount: 0, activeAgentCount: 1, isMainFocused: true }] }],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:15:00.000Z',
    warning: null,
  };
  snapshot.groups = [{ projectId: 'p1', projectName: 'orca-team', workspaces: [snapshot.activeChatroom] }];

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (name === 'chat.snapshot') return structuredClone(snapshot);
      if (name === 'chat.setPanelVisible') return { visible: Boolean(input?.visible) };
      if (name === 'chat.loadMore') {
        const next = structuredClone(snapshot);
        next.mailboxLimit = 200;
        next.mailboxHasMore = false;
        return { mailboxLimit: 200, mailboxHasMore: false, mailboxCappedAtMax: false, snapshot: next };
      }
      if (name === 'chat.focusMember') {
        return { ok: true, focused: true, degraded: false, kind: 'terminal', workspaceId: input.workspaceId, exitedPreviewMode: false, toast: 'DOM 聚焦成功' };
      }
      if (name === 'chat.selectWorkspace') {
        return { ok: true, selectedWorkspaceId: input.workspaceId, previewMode: false, mainWindowSwitched: false };
      }
      throw new Error(`Unexpected request: ${name}`);
    },
    onState() {
      return () => {};
    },
    onTheme() {
      return () => {};
    },
  };

  const mounted = mountPanelToDom({
    root,
    bridge,
    doc,
    clipboard: {
      async writeText(text) {
        copied.push(text);
      },
    },
  });
  await mounted.ready;

  // Toggle envelope via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-envelope', 'data-message-id': 'msg_dom_01' }) });
  assert.match(root.innerHTML, /data-region="raw-envelope"/);

  // Expand long body via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'toggle-body', 'data-message-id': 'msg_dom_01' }) });
  assert.match(root.innerHTML, /提示词第 8 行/);

  // Copy member hierarchy ID via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'copy-message', 'data-message-id': 'msg_dom_01' }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(copied, ['orca-team/pm-01']);
  assert.match(root.innerHTML, /已复制 ✓/);

  // Load more via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'load-more' }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => r.name === 'chat.loadMore' && r.input.step === 100));

  // Focus sender avatar via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'focus-member', 'data-endpoint-id': 'term_pm', 'data-workspace-id': 'ws-home' }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => r.name === 'chat.focusMember' && r.input.endpointId === 'term_pm'));

  // Select unassigned read-only entry via delegated click
  root.emit('click', { target: makeTarget({ 'data-action': 'select-workspace', 'data-workspace-id': '__unassigned__' }, ['.ws-select-wrap']) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(requests.some((r) => r.name === 'chat.selectWorkspace' && r.input.workspaceId === '__unassigned__'));
  assert.match(root.innerHTML, /只读 · 未归属消息/);

  mounted.destroy();
});

test('mountPanelToDom default clipboard falls back to synchronous execCommand copy when iframe Clipboard.writeText is denied', async () => {
  const { root, doc } = createFakeDomEnv();
  const execCopied = [];
  let createdTextarea = null;
  doc.body = {
    appendChild(el) { createdTextarea = el; },
    removeChild() {},
  };
  doc.createElement = (tag) => {
    if (tag === 'textarea') {
      return {
        value: '',
        tabIndex: 0,
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
        remove() {},
      };
    }
    return { innerHTML: '', firstElementChild: null };
  };
  doc.execCommand = (cmd) => {
    if (cmd === 'copy' && createdTextarea) {
      execCopied.push(createdTextarea.value);
      return true;
    }
    return false;
  };

  const snapshot = {
    schemaVersion: 1,
    cli: { status: 'ready', cliPath: '/opt/orca/orca', version: '1.4.290', source: 'probe', checkedAt: '2026-12-12T06:00:00.000Z' },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-codebase',
    mainWorkspaceName: 'codebase',
    selectedWorkspaceId: 'ws-codebase',
    selectedWorktreeId: null,
    activeChatroom: {
      id: 'ws-codebase',
      name: 'codebase',
      path: '/repo/codebase',
      branch: 'codebase',
      kind: 'worktree',
      projectId: 'p1',
      projectName: 'Stella',
      hostId: 'local',
      status: 'working',
      isMainFocused: true,
      activeAgentCount: 1,
      activeMemberCount: 1,
      unreadCount: 0,
      isOrcaTeam: true,
      childWorktrees: [
        { id: 'ws-codebase', name: 'codebase', branch: 'codebase', shortBranch: 'codebase', isHome: true, kind: 'worktree', status: 'active', activeAgentCount: 0, isMainFocused: false },
        { id: 'ws-wf04', name: 'wf04-public-cloud-chart', branch: 'orca-team/wf04-public-cloud-chart', shortBranch: 'wf04-public-cloud-chart', isHome: false, kind: 'worktree', status: 'working', activeAgentCount: 1, isMainFocused: true },
      ],
      members: [],
    },
    mailboxLimit: 100,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    viewingUnassigned: false,
    unassignedCount: 0,
    messages: [
      {
        id: 'msg_copy_fallback',
        threadId: 'msg_copy_fallback',
        type: 'status',
        subject: '测试复制降级',
        body: '正文内容',
        rawBody: '正文内容',
        envelope: null,
        sender: {
          handle: 'term_grill',
          endpointId: 'term_grill',
          memberId: 'mem_grill',
          gen: 1,
          kind: 'terminal',
          workspaceId: 'ws-wf04',
          worktreeShortName: 'wf04-public-cloud-chart',
          displayName: 'grill-wf04-public-cloud-chart',
          mentionHandle: '@grill-wf04-public-cloud-chart',
          agentCli: 'antigravity',
          model: 'gemini-4-carbon-high',
          modelFamily: 'gemini',
          role: 'grill',
          roleTier: 'lead',
          state: 'working',
          isRetired: false,
        },
        recipient: {
          handle: 'user:team-chat',
          endpointId: null,
          memberId: null,
          gen: null,
          kind: 'user',
          workspaceId: null,
          worktreeShortName: null,
          displayName: '用户（Team Chat）',
          mentionHandle: '@用户（Team Chat）',
          agentCli: null,
          model: null,
          modelFamily: 'default',
          state: 'idle',
          isRetired: false,
        },
        chatroomId: 'ws-codebase',
        chatroomIds: ['ws-codebase'],
        worktreeIds: ['ws-wf04'],
        createdAt: '2026-12-26T10:00:00Z',
        deliveredAt: '2026-12-26T10:00:01Z',
        read: true,
        pointerEnterPending: 0,
        deliveryState: 'read',
      },
    ],
    groups: [{ projectId: 'p1', projectName: 'Stella', workspaces: [{ id: 'ws-codebase', name: 'codebase', kind: 'worktree', projectId: 'p1', projectName: 'Stella', unreadCount: 0, activeAgentCount: 1, isMainFocused: true }] }],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-26T10:00:00.000Z',
    warning: null,
  };

  const bridge = {
    async request(name) {
      if (name === 'chat.snapshot') return structuredClone(snapshot);
      if (name === 'chat.markRead') return { ok: true, chatroomId: 'ws-codebase', unreadCount: 0 };
      if (name === 'chat.setPanelVisible') return { visible: true };
      return { ok: true };
    },
    onState() { return () => {}; },
    onTheme() { return () => {}; },
  };

  const mounted = mountPanelToDom({ root, bridge, doc });
  await mounted.ready;

  const makeTarget = (attrs) => ({
    dataset: {},
    getAttribute(k) { return attrs[k] ?? null; },
    closest(sel) {
      if (sel === '[data-action]' && attrs['data-action']) return this;
      return null;
    },
  });

  root.emit('click', { target: makeTarget({ 'data-action': 'copy-message', 'data-message-id': 'msg_copy_fallback' }) });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(execCopied, ['codebase/wf04-public-cloud-chart/grill-wf04-public-cloud-chart']);
  assert.doesNotMatch(root.innerHTML, /复制失败/);
  assert.match(root.innerHTML, /已复制 ✓/);

  mounted.destroy();
});
