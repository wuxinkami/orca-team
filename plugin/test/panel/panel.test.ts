import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel } from '../../panel/panel.js';

function createFakeBridge(initialSnapshot, handlers = {}) {
  const requests = [];
  const stateListeners = new Set();
  const themeListeners = new Set();

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (handlers[name]) {
        return await handlers[name](input, requests);
      }
      if (name === 'chat.snapshot') {
        return structuredClone(initialSnapshot);
      }
      if (name === 'chat.markRead') {
        return { ok: true, chatroomId: input.chatroomId, unreadCount: 0 };
      }
      throw new Error(`Unexpected bridge request: ${name}`);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onTheme(listener) {
      themeListeners.add(listener);
      return () => themeListeners.delete(listener);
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
    emitTheme(theme) {
      for (const listener of [...themeListeners]) {
        listener(theme);
      }
    },
    listenerCount() {
      return stateListeners.size;
    },
  };
}

function makeReadySnapshot(overrides = {}) {
  return {
    cli: {
      status: 'ready',
      cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
      version: '1.4.290',
      source: 'probe',
      errorCode: null,
      errorMessage: null,
      remediationHint: null,
    },
    previewMode: false,
    mainWorkspaceId: 'ws-main',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-main',
    groups: [
      {
        projectId: 'proj-orca',
        projectName: 'orca-team',
        workspaces: [
          {
            id: 'ws-main',
            name: 'orca-team',
            path: '/repo/orca-team',
            branch: 'refs/heads/main',
            kind: 'worktree',
            projectId: 'proj-orca',
            projectName: 'orca-team',
            status: 'working',
            isMainFocused: true,
            activeAgentCount: 3,
            unreadCount: 0,
          },
          {
            id: 'ws-feat',
            name: 'orca-team-s01',
            path: '/repo/orca-team-s01',
            branch: 'feat/team-chat-s01',
            kind: 'worktree',
            projectId: 'proj-orca',
            projectName: 'orca-team',
            status: 'blocked',
            isMainFocused: false,
            activeAgentCount: 2,
            unreadCount: 4,
          },
        ],
      },
      {
        projectId: 'proj-docs',
        projectName: 'docs-site',
        workspaces: [
          {
            id: 'ws-docs',
            name: 'docs-site',
            path: '/repo/docs-site',
            branch: null,
            kind: 'folder',
            projectId: 'proj-docs',
            projectName: 'docs-site',
            status: 'inactive',
            isMainFocused: false,
            activeAgentCount: 0,
            unreadCount: 1,
          },
        ],
      },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: 1734000000000,
    warning: null,
    ...overrides,
  };
}

test('initial mount requests chat.snapshot and renders workspaces grouped by repository with zero fake data', async () => {
  const harness = createFakeBridge(makeReadySnapshot());
  const panel = createTeamChatPanel({ bridge: harness.bridge });

  await panel.mount();
  await panel.dispatch({ type: 'toggle-dropdown' });

  const html = panel.getHtml();

  assert.deepEqual(harness.requests, [{ name: 'chat.snapshot', input: {} }]);
  // Group headers
  assert.match(html, /orca-team/);
  assert.match(html, /docs-site/);
  // Selected workspace, cleaned branch (refs/heads/ stripped), online count, main-window indicator, unread count
  assert.match(html, /orca-team-s01/);
  assert.match(html, /main/);
  assert.doesNotMatch(html, /refs\/heads\/main/);
  assert.match(html, /feat\/team-chat-s01/);
  assert.match(html, /3\s*在线/);
  assert.match(html, /2\s*在线/);
  assert.match(html, /主窗/);
  assert.match(html, /data-unread-count="4"/);
  assert.match(html, /文件夹/);

  panel.destroy();
  assert.equal(harness.listenerCount(), 0);
});

test('empty workspace snapshot renders honest empty state without fabricated workspaces or messages', async () => {
  const emptySnapshot = makeReadySnapshot({
    mainWorkspaceId: null,
    mainWorkspaceName: null,
    selectedWorkspaceId: null,
    groups: [],
  });
  const harness = createFakeBridge(emptySnapshot);
  const panel = createTeamChatPanel({ bridge: harness.bridge });

  await panel.mount();
  const html = panel.getHtml();

  assert.match(html, /暂无工作区/);
  assert.match(html, /未发现.*工作区/);
  assert.doesNotMatch(html, /billing-api|backend-01|pm-main|示例/);

  panel.destroy();
});

test('selecting a workspace calls chat.selectWorkspace, closes dropdown, and updates main-window sync state', async () => {
  const harness = createFakeBridge(makeReadySnapshot(), {
    'chat.selectWorkspace': async ({ workspaceId }) => ({
      ok: true,
      selectedWorkspaceId: workspaceId,
      previewMode: false,
      mainWindowSwitched: true,
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  await panel.dispatch({ type: 'toggle-dropdown' });
  assert.equal(panel.getState().dropdownOpen, true);

  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-feat' });

  assert.deepEqual(harness.requests.slice(1), [
    { name: 'chat.selectWorkspace', input: { workspaceId: 'ws-feat' } },
    { name: 'chat.markRead', input: { chatroomId: 'ws-feat' } },
  ]);
  assert.equal(panel.getState().dropdownOpen, false);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-feat');
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-feat');

  const html = panel.getHtml();
  assert.match(html, /class="ws-trigger-name mono">orca-team-s01</);
  assert.match(html, /feat\/team-chat-s01/);
  // Default linked mode should NOT show preview banner
  assert.doesNotMatch(html, /data-region="preview-banner"/);

  panel.destroy();
});

test('failed workspace switch shows honest dismissible error notice and keeps previous state intact', async () => {
  const harness = createFakeBridge(makeReadySnapshot(), {
    'chat.selectWorkspace': async () => ({
      ok: false,
      selectedWorkspaceId: 'ws-main',
      previewMode: false,
      mainWindowSwitched: false,
      error: 'workspace.open denied by host',
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });

  const html = panel.getHtml();
  assert.match(html, /workspace\.open denied by host/);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-main');

  await panel.dispatch({ type: 'dismiss-notice' });
  assert.doesNotMatch(panel.getHtml(), /workspace\.open denied by host/);

  panel.destroy();
});

test('rapid workspace switches discard out-of-order stale responses', async () => {
  const pending = [];
  const harness = createFakeBridge(makeReadySnapshot(), {
    'chat.selectWorkspace': ({ workspaceId }) => new Promise((resolve) => {
      pending.push({ workspaceId, resolve });
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const p1 = panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-feat' });
  const p2 = panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });

  assert.equal(pending.length, 2);
  // Resolve second request first, then first (stale) request
  pending[1].resolve({
    ok: true,
    selectedWorkspaceId: 'ws-docs',
    previewMode: false,
    mainWindowSwitched: true,
  });
  await p2;

  pending[0].resolve({
    ok: true,
    selectedWorkspaceId: 'ws-feat',
    previewMode: false,
    mainWindowSwitched: true,
  });
  await p1;

  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');
  assert.match(panel.getHtml(), /class="ws-trigger-name mono">docs-site</);

  panel.destroy();
});

test('preview mode toggle and switching to another workspace shows main-window banner and supports one-click sync', async () => {
  const harness = createFakeBridge(makeReadySnapshot(), {
    'chat.setPreviewMode': async ({ enabled }) => ({
      previewMode: enabled,
      mainWorkspaceId: 'ws-main',
      mainWorkspaceName: 'orca-team',
    }),
    'chat.selectWorkspace': async ({ workspaceId }) => ({
      ok: true,
      selectedWorkspaceId: workspaceId,
      previewMode: true,
      mainWindowSwitched: false,
    }),
    'chat.switchMainToSelected': async () => ({
      ok: true,
      switchedWorkspaceId: 'ws-docs',
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Enable preview mode
  await panel.dispatch({ type: 'toggle-preview' });
  assert.deepEqual(harness.requests[1], { name: 'chat.setPreviewMode', input: { enabled: true } });
  assert.equal(panel.getState().snapshot.previewMode, true);
  assert.equal(panel.getState().notice, null, 'toggling preview mode on must not set an error notice');
  assert.doesNotMatch(panel.getHtml(), /data-region="notice"/);
  // Still viewing main workspace -> no divergence banner yet
  assert.doesNotMatch(panel.getHtml(), /data-region="preview-banner"/);

  // Switch sidebar to ws-docs while main stays on ws-main
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  const previewHtml = panel.getHtml();
  assert.match(previewHtml, /data-region="preview-banner"/);
  assert.match(previewHtml, /仅预览\s*·\s*主窗在[\s\S]*orca-team/);
  assert.match(previewHtml, /data-action="switch-main-to-selected"/);
  assert.match(previewHtml, /切主窗/);

  // Click "切主窗" -> calls chat.switchMainToSelected and hides divergence banner
  await panel.dispatch({ type: 'switch-main-to-selected' });
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.switchMainToSelected', input: {} });
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-docs');
  assert.doesNotMatch(panel.getHtml(), /data-region="preview-banner"/);

  // Disable preview mode
  await panel.dispatch({ type: 'toggle-preview' });
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.setPreviewMode', input: { enabled: false } });
  assert.equal(panel.getState().snapshot.previewMode, false);
  assert.equal(panel.getState().notice, null, 'toggling preview mode off must not set an error notice');
  assert.doesNotMatch(panel.getHtml(), /data-region="notice"/);

  panel.destroy();
});

test('failed switchMainToSelected keeps preview banner visible and reports error honestly', async () => {
  const harness = createFakeBridge(
    makeReadySnapshot({
      previewMode: true,
      mainWorkspaceId: 'ws-main',
      mainWorkspaceName: 'orca-team',
      selectedWorkspaceId: 'ws-feat',
    }),
    {
      'chat.switchMainToSelected': async () => ({
        ok: false,
        switchedWorkspaceId: null,
        error: 'desktop window not available',
      }),
    },
  );
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  assert.match(panel.getHtml(), /data-region="preview-banner"/);
  await panel.dispatch({ type: 'switch-main-to-selected' });

  const html = panel.getHtml();
  assert.match(html, /data-region="preview-banner"/);
  assert.match(html, /desktop window not available/);

  panel.destroy();
});

test('truncated and stale snapshots render a non-blocking warning strip that refreshes on request', async () => {
  const truncatedSnapshot = makeReadySnapshot({
    truncated: { workspaces: true, projects: true, status: true },
    stale: true,
    warning: 'roster.json parse failed; showing cached snapshot',
  });
  const freshSnapshot = makeReadySnapshot();
  let snapshotCall = 0;

  const harness = createFakeBridge(truncatedSnapshot, {
    'chat.snapshot': async () => {
      snapshotCall += 1;
      return snapshotCall === 1 ? structuredClone(truncatedSnapshot) : structuredClone(freshSnapshot);
    },
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const warnHtml = panel.getHtml();
  assert.match(warnHtml, /data-region="data-warning"/);
  assert.match(warnHtml, /工作区列表已截断/);
  assert.match(warnHtml, /项目列表已截断/);
  assert.match(warnHtml, /工作区状态已截断/);
  assert.match(warnHtml, /快照已过期/);
  assert.match(warnHtml, /roster\.json parse failed; showing cached snapshot/);
  // Non-blocking: workspace trigger & main view remain visible
  assert.match(warnHtml, /data-action="toggle-dropdown"/);
  assert.match(warnHtml, /data-region="chat-feed"/);

  await panel.dispatch({ type: 'refresh-snapshot' });
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.snapshot', input: { forceRefresh: true } });
  assert.doesNotMatch(panel.getHtml(), /data-region="data-warning"/);

  panel.destroy();
});

test('live chat.state push updates view immediately and escapes untrusted HTML strings', async () => {
  const harness = createFakeBridge(makeReadySnapshot());
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  let renderEvents = 0;
  panel.subscribe(() => {
    renderEvents += 1;
  });

  await panel.mount();
  const beforeRequests = harness.requests.length;

  harness.emitState(
    makeReadySnapshot({
      selectedWorkspaceId: 'ws-xss',
      mainWorkspaceId: 'ws-xss',
      mainWorkspaceName: '<img src=x onerror=alert(1)>',
      warning: '<script>evil()</script>',
      groups: [
        {
          projectId: 'proj-xss',
          projectName: '<b>repo</b>',
          workspaces: [
            {
              id: 'ws-xss',
              name: '<img src=x onerror=alert(1)>',
              path: '/tmp/<bad>',
              branch: 'refs/heads/fix/<tag>',
              kind: 'worktree',
              projectId: 'proj-xss',
              projectName: '<b>repo</b>',
              status: { state: 'working' },
              isMainFocused: true,
              activeAgentCount: 1,
              unreadCount: 0,
            },
          ],
        },
      ],
    }),
  );

  assert.equal(harness.requests.length, beforeRequests);
  assert.ok(renderEvents > 0);
  const html = panel.getHtml();
  assert.doesNotMatch(html, /<script>evil\(\)<\/script>/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);

  panel.destroy();
});

test('CLI error state displays cause, probed path, orcaCliPath setup guide, and recovers on recheck', async () => {
  const errorSnapshot = makeReadySnapshot({
    cli: {
      status: 'error',
      cliPath: '/usr/bin/orca',
      version: null,
      source: 'probe',
      errorCode: 'CLI_INVALID_BINARY',
      errorMessage: 'Detected binary is not Orca IDE CLI',
      remediationHint: 'Point orcaCliPath to ~/.config/orca/linux-orca-cli-shim/orca',
    },
  });
  const readySnapshot = makeReadySnapshot();
  let recheckAttempts = 0;

  const harness = createFakeBridge(errorSnapshot, {
    'chat.snapshot': async ({ forceRefresh }) => structuredClone(forceRefresh ? readySnapshot : errorSnapshot),
    'chat.recheckCli': async () => {
      recheckAttempts += 1;
      if (recheckAttempts === 1) {
        return {
          status: 'error',
          cliPath: null,
          version: null,
          source: null,
          errorCode: 'CLI_NOT_FOUND',
          errorMessage: 'Orca CLI executable not found',
          remediationHint: null,
        };
      }
      return {
        status: 'ready',
        cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
        version: '1.4.290',
        source: 'setting',
        errorCode: null,
        errorMessage: null,
        remediationHint: null,
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const errHtml1 = panel.getHtml();
  assert.match(errHtml1, /data-region="cli-error"/);
  assert.match(errHtml1, /CLI_INVALID_BINARY/);
  assert.match(errHtml1, /Detected binary is not Orca IDE CLI/);
  assert.match(errHtml1, /\/usr\/bin\/orca/);
  assert.match(errHtml1, /orcaCliPath/);
  assert.match(errHtml1, /Orca 设置/);
  assert.match(errHtml1, /Point orcaCliPath to ~\/\.config\/orca\/linux-orca-cli-shim\/orca/);
  assert.match(errHtml1, /data-action="recheck-cli"/);
  assert.match(errHtml1, /重新检测/);
  // Top workspace header remains usable even when CLI check failed
  assert.match(errHtml1, /data-action="toggle-dropdown"/);

  // First recheck still fails -> updates displayed error and path fallback
  await panel.dispatch({ type: 'recheck-cli' });
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.recheckCli', input: {} });
  const errHtml2 = panel.getHtml();
  assert.match(errHtml2, /CLI_NOT_FOUND/);
  assert.match(errHtml2, /未探测到/);

  // Second recheck succeeds -> transitions to ready and triggers forceRefresh snapshot
  await panel.dispatch({ type: 'recheck-cli' });
  assert.deepEqual(harness.requests.slice(-2), [
    { name: 'chat.recheckCli', input: {} },
    { name: 'chat.snapshot', input: { forceRefresh: true } },
  ]);
  const readyHtml = panel.getHtml();
  assert.doesNotMatch(readyHtml, /data-region="cli-error"/);
  assert.match(readyHtml, /Orca CLI 1\.4\.290/);

  panel.destroy();
});

test('CLI checking state displays honest checking status rather than ready state', async () => {
  const checkingSnapshot = makeReadySnapshot({
    cli: {
      status: 'checking',
      cliPath: null,
      version: null,
      source: null,
      errorCode: null,
      errorMessage: null,
      remediationHint: null,
    },
  });
  const harness = createFakeBridge(checkingSnapshot);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  assert.match(html, /data-region="cli-checking"/);
  assert.match(html, /正在检测 Orca CLI/);
  assert.doesNotMatch(html, /Orca CLI 已就绪/);

  panel.destroy();
});

test('intermediate checking chat.state push during chat.snapshot does not discard the resolved ready snapshot', async () => {
  const readySnapshot = makeReadySnapshot({ lastRefreshedAt: '2026-12-12T05:40:00.000Z' });
  let resolveSnapshot;
  const harness = createFakeBridge(readySnapshot, {
    'chat.snapshot': () => new Promise((resolve) => {
      resolveSnapshot = resolve;
    }),
  });
  const panel = createTeamChatPanel({ bridge: harness.bridge });

  const mountPromise = panel.mount();
  // Worker emits intermediate checking push before chat.snapshot finishes
  harness.emitState(
    makeReadySnapshot({
      cli: {
        status: 'checking',
        cliPath: null,
        version: null,
        source: 'none',
        checkedAt: null,
      },
      groups: [],
      stale: true,
      lastRefreshedAt: null,
    }),
  );
  assert.match(panel.getHtml(), /data-region="cli-checking"/);

  // Even if final chat.state post were dropped, resolved chat.snapshot must land
  resolveSnapshot(structuredClone(readySnapshot));
  await mountPromise;

  const html = panel.getHtml();
  assert.doesNotMatch(html, /data-region="cli-checking"/);
  assert.match(html, /Orca CLI 1\.4\.290/);
  assert.match(html, /orca-team/);

  panel.destroy();
});

test('lightweight chat.state refresh_required invalidation never overwrites snapshot, ignores stale revisions, and coalesces in-flight refreshes', async () => {
  const rev5 = makeReadySnapshot({ stateRevision: 5, lastRefreshedAt: '2026-12-12T06:00:00.000Z' });
  const rev6 = makeReadySnapshot({
    stateRevision: 6,
    lastRefreshedAt: '2026-12-12T06:01:00.000Z',
    selectedWorkspaceId: 'ws-feat',
  });
  const rev8 = makeReadySnapshot({
    stateRevision: 8,
    lastRefreshedAt: '2026-12-12T06:02:00.000Z',
    selectedWorkspaceId: 'ws-docs',
  });

  let callCount = 0;
  let resolveSecond = null;
  let resolveThird = null;

  const harness = createFakeBridge(rev5, {
    'chat.snapshot': () => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(structuredClone(rev5));
      if (callCount === 2) {
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveThird = resolve;
      });
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();
  assert.equal(callCount, 1);
  assert.equal(panel.getState().snapshot.stateRevision, 5);

  // Stale / equal refresh_required invalidation must be ignored without corrupting snapshot or fetching
  harness.emitState({
    schemaVersion: 1,
    delta: 'refresh_required',
    stateRevision: 5,
    lastRefreshedAt: '2026-12-12T06:00:00.000Z',
  });
  harness.emitState({
    schemaVersion: 1,
    delta: 'refresh_required',
    stateRevision: 4,
    lastRefreshedAt: '2026-12-12T05:59:00.000Z',
  });
  assert.equal(callCount, 1);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-main');
  assert.equal(panel.getState().snapshot.delta, undefined);

  // Newer refresh_required (rev 6) triggers an immediate lightweight chat.snapshot ({})
  harness.emitState({
    schemaVersion: 1,
    delta: 'refresh_required',
    stateRevision: 6,
    lastRefreshedAt: '2026-12-12T06:01:00.000Z',
  });
  assert.equal(callCount, 2);
  assert.deepEqual(harness.requests.at(-1), { name: 'chat.snapshot', input: {} });
  // Snapshot remains intact while refresh is in flight
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-main');

  // Multiple newer invalidations (rev 7, rev 8) while rev 6 fetch is in flight MUST coalesce (no concurrent 3rd fetch yet)
  harness.emitState({
    schemaVersion: 1,
    delta: 'refresh_required',
    stateRevision: 7,
    lastRefreshedAt: '2026-12-12T06:01:30.000Z',
  });
  harness.emitState({
    schemaVersion: 1,
    delta: 'refresh_required',
    stateRevision: 8,
    lastRefreshedAt: '2026-12-12T06:02:00.000Z',
  });
  assert.equal(callCount, 2, 'concurrent invalidations must coalesce until in-flight snapshot finishes');

  // Resolve in-flight snapshot with rev 6 -> still older than pending rev 8 -> fires ONE coalesced follow-up chat.snapshot
  resolveSecond(structuredClone(rev6));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(panel.getState().snapshot.stateRevision, 6);
  assert.equal(callCount, 3, 'pending newer invalidation must trigger exactly one follow-up fetch');

  // Resolve follow-up with rev 8 -> satisfies pending revision, no further fetch
  resolveThird(structuredClone(rev8));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(panel.getState().snapshot.stateRevision, 8);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');
  assert.equal(callCount, 3);

  panel.destroy();
});
