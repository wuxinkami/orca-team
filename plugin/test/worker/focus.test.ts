import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { fakeClock, mockHost, readyCli } from './host-fixture.ts';
import { basicRoster, discoveryFixture, homeWorkspace } from './discovery-fixture.ts';

function focusFixture(missing: string[] = []) {
  const host = mockHost({ missing });
  host.respond('workspace.list', { workspaces: [
    { id: 'home', name: 'Home', hostId: 'local', kind: 'folder' },
    { id: 'feature', name: 'Feature', hostId: 'local', kind: 'folder' },
  ], truncated: false });
  host.respond('workspace.readContext', { workspaceId: 'home', displayName: 'Home' });
  host.respond('terminal.list', ({ workspaceId }: any) => ({ terminals: workspaceId === 'feature'
    ? [{ id: 'term_dev', title: '后端' }, { id: 'term_latest', title: '前端' }] : [], truncated: false }));
  host.respond('agents.list', ({ workspaceId }: any) => ({ agents: workspaceId === 'feature' ? [
    { kind: 'terminal', terminalId: 'term_dev', sessionId: 'provider-dev', agent: 'codex', state: 'working' },
    { kind: 'chat', sessionId: 'provider-chat', title: '规划 Chat', agent: 'claude', state: 'done' },
  ] : [] }));
  host.respond('terminal.focus', { focused: true });
  const worker = startTeamChatWorker(host.orca, { clock: fakeClock(), cli: { runProcess: async (file, args) => args[0] === 'agent'
    ? JSON.stringify({ ok: true, result: { agents: [
      { kind: 'terminal', terminalId: 'term_dev', orcaSessionId: 'dev-session', worktreeId: 'feature', hostId: 'local', agent: 'codex', state: 'working' },
      { kind: 'chat', orcaSessionId: 'chat-session', worktreeId: 'feature', hostId: 'local', title: '规划 Chat', agent: 'claude', state: 'done' },
    ] } }) : readyCli(file, args) } });
  return { host, worker };
}

test('an explicit avatar click exits preview, persists it and focuses the terminal by its stable ID', async () => {
  const { host, worker } = focusFixture();
  try {
    await host.request('chat.snapshot');
    await host.request('chat.setPreviewMode', { enabled: true });
    const result = await host.request('chat.focusMember', { endpointId: 'orca_session_id:dev-session' });
    assert.deepEqual(result, { ok: true, focused: true, degraded: false, kind: 'terminal', workspaceId: 'feature', exitedPreviewMode: true, toast: null });
    assert.deepEqual(host.calls.filter(call => call.method === 'terminal.focus').map(call => call.params), [{ terminalId: 'term_dev' }]);
    const snapshot = await host.request('chat.snapshot');
    assert.equal(snapshot.previewMode, false);
    assert.equal(snapshot.mainWorkspaceId, 'feature');
    assert.equal(snapshot.selectedWorkspaceId, 'feature');
    worker.dispose();
    const restarted = startTeamChatWorker(host.orca, { clock: fakeClock(), cli: { runProcess: readyCli } });
    try { assert.equal((await host.request('chat.snapshot')).previewMode, false); }
    finally { restarted.dispose(); }
  } finally { worker.dispose(); }
});

test('native Chat avatars open their workspace with a manual tab hint and never resume an agent', async () => {
  const { host, worker } = focusFixture();
  try {
    await host.request('chat.snapshot');
    const result = await host.request('chat.focusMember', { endpointId: 'orca_session_id:chat-session' });
    assert.deepEqual(result, { ok: true, focused: false, degraded: true, kind: 'chat', workspaceId: 'feature', exitedPreviewMode: false,
      chatTabHint: '规划 Chat', toast: '已切换到所属工作区，请手动点击 Chat 标签「规划 Chat」' });
    assert.deepEqual(host.calls.filter(call => ['workspace.open', 'terminal.focus', 'agent.resume'].includes(call.method)), [
      { method: 'workspace.open', params: { workspaceId: 'feature' } },
    ]);
  } finally { worker.dispose(); }
});

test('a rejected, closed or superseded host focus never reports a successful move', async () => {
  for (const outcome of [{ focused: false }, new Error('pane closed')]) {
    const { host, worker } = focusFixture();
    try {
      await host.request('chat.snapshot');
      host.respond('terminal.focus', outcome);
      const result = await host.request('chat.focusMember', { endpointId: 'term_dev' });
      assert.equal(result.ok, false);
      assert.equal(result.focused, false);
      assert.match(result.toast, /聚焦未移动|关闭/);
      assert.equal((await host.request('chat.snapshot')).mainWorkspaceId, 'home');
      const count = host.calls.length;
      const missing = await host.request('chat.focusMember', { endpointId: 'term_closed', workspaceId: 'feature' });
      assert.equal(missing.errorCode, 'member_unavailable');
      assert.match(missing.toast, /关闭|无法定位/);
      assert.equal(host.calls.length, count);
    } finally { worker.dispose(); }
  }
});

test('quick avatar clicks discard older in-flight results and navigate only to the latest target', async () => {
  const { host, worker } = focusFixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await host.request('chat.snapshot');
    host.respond('terminal.focus', async ({ terminalId }: any) => {
      if (terminalId === 'term_dev') { entered(); await gate; }
      return { focused: true };
    });
    const first = host.request('chat.focusMember', { endpointId: 'term_dev' });
    await started;
    const skipped = host.request('chat.focusMember', { endpointId: 'orca_session_id:chat-session' });
    const latest = host.request('chat.focusMember', { endpointId: 'term_latest' });
    release();
    assert.equal((await first).superseded, true);
    assert.equal((await skipped).superseded, true);
    assert.equal((await latest).focused, true);
    assert.deepEqual(host.calls.filter(call => call.method === 'terminal.focus').map(call => call.params), [
      { terminalId: 'term_dev' }, { terminalId: 'term_latest' },
    ]);
    assert.equal(host.calls.some(call => call.method === 'workspace.open'), false);
    assert.equal((await host.request('chat.snapshot')).mainWorkspaceId, 'feature');
  } finally { release?.(); worker.dispose(); }
});

test('older hosts without terminal.focus return an actionable hint without attempting unsupported navigation', async () => {
  const { host, worker } = focusFixture(['terminal.focus']);
  try {
    await host.request('chat.snapshot');
    const result = await host.request('chat.focusMember', { endpointId: 'term_dev' });
    assert.equal(result.errorCode, 'focus_unsupported');
    assert.equal(result.focused, false);
    assert.match(result.toast, /不支持|手动选择/);
    assert.equal(host.calls.some(call => ['terminal.focus', 'workspace.open', 'agent.resume'].includes(call.method)), false);
  } finally { worker.dispose(); }
});

test('Chat workspace failures remain honest and never claim a successful workspace switch', async () => {
  for (const outcome of [{ opened: false }, new Error('workspace closed')]) {
    const { host, worker } = focusFixture();
    try {
      await host.request('chat.snapshot');
      host.respond('workspace.open', outcome);
      const result = await host.request('chat.focusMember', { endpointId: 'orca_session_id:chat-session' });
      assert.equal(result.ok, false);
      assert.equal(result.focused, false);
      assert.equal(result.degraded, true);
      assert.ok(result.toast);
      assert.equal((await host.request('chat.snapshot')).mainWorkspaceId, 'home');
      assert.equal(host.calls.some(call => call.method === 'agent.resume'), false);
    } finally { worker.dispose(); }
  }
});

test('a retained active roster row cannot focus a terminal absent from the latest live endpoints', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_gone' }, { id: 'term_live' }], truncated: false });
  f.host.respond('terminal.focus', { focused: true });
  await f.write('ws_app/roster.json', { ...basicRoster, members: { gone: { member_id: 'gone', status: 'active',
    terminal_handle: 'term_gone', worktree_address: homeWorkspace.id } } });
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    await f.host.request('chat.snapshot');
    f.host.respond('terminal.list', { terminals: [{ id: 'term_live' }], truncated: false });
    await f.host.request('chat.snapshot', { forceRefresh: true });
    const result = await f.host.request('chat.focusMember', { endpointId: 'term_gone' });
    assert.equal(result.ok, false);
    assert.equal(result.focused, false);
    assert.equal(result.errorCode, 'member_unavailable');
    assert.equal(f.host.calls.some(call => call.method === 'terminal.focus'), false);
    assert.equal((await f.host.request('chat.focusMember', { endpointId: 'term_live' })).focused, true);
  } finally { worker.dispose(); await f.cleanup(); }
});
