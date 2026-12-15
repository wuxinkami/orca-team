import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { fakeClock, mockHost, readyCli } from './host-fixture.ts';

test('the bridge groups workspaces by Host repository ID and retains all truncation flags', async () => {
  const host = mockHost();
  host.respond('workspace.list', {
    workspaces: [
      { id: 'main', name: 'Main', projectId: 'repo-1', hostId: 'local', kind: 'worktree', path: '/code/app', branch: 'refs/heads/main', status: { state: 'working', unread: true } },
      { id: 'feature', name: 'Feature', projectId: 'repo-1', hostId: 'local', kind: 'worktree', path: '/code/feature', branch: 'feat/chat' },
      { id: 'remote', name: 'Remote', projectId: 'repo-1', hostId: 'ssh:box', kind: 'worktree', path: '/code/app', branch: 'main' },
    ], truncated: true, statusTruncated: true,
  });
  host.respond('project.list', { projects: [
    { id: 'repo-1', name: 'App', hostId: 'local' },
    { id: 'repo-1', name: 'Remote App', hostId: 'ssh:box' },
  ], truncated: true });
  host.respond('workspace.readContext', { workspaceId: 'main', displayName: 'Main', branch: 'main', terminals: [] });
  host.respond('agents.list', { agents: [{ state: 'working' }, { state: 'blocked' }, { state: 'done' }] });
  const worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
  try {
    const snapshot = await host.request('chat.snapshot');
    assert.equal(snapshot.schemaVersion, 1);
    assert.equal(snapshot.cli.status, 'ready');
    assert.equal(snapshot.mainWorkspaceId, 'main');
    assert.equal(snapshot.selectedWorkspaceId, 'main');
    assert.deepEqual(snapshot.truncated, { workspaces: true, projects: true, status: true });
    assert.deepEqual(snapshot.groups.map((group: any) => [group.projectName, group.workspaces.map((item: any) => item.id)]), [
      ['App', ['main', 'feature']], ['Remote App', ['remote']],
    ]);
    assert.equal(snapshot.groups[0].workspaces[0].activeAgentCount, 2);
    assert.equal(snapshot.groups[0].workspaces[0].unreadCount, 0);
    assert.equal(snapshot.groups[0].workspaces[0].isMainFocused, true);
    assert.deepEqual(host.calls.find(call => call.method === 'workspace.list')?.params, { includeStatus: true });
    assert.equal(host.posts.at(-1)?.event, 'chat.state');
    assert.deepEqual(host.posts.at(-1)?.payload, snapshot);
  } finally { worker.dispose(); }
});

test('an older in-flight refresh cannot undo a successful main-window navigation', async () => {
  const host = mockHost();
  host.respond('workspace.list', { workspaces: [
    { id: 'main', name: 'Main', kind: 'folder', hostId: 'local' },
    { id: 'other', name: 'Other', kind: 'folder', hostId: 'local' },
  ], truncated: false });
  host.respond('workspace.readContext', { workspaceId: 'main', displayName: 'Main' });
  const worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
  try {
    await host.request('chat.snapshot');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    host.respond('agents.list', async () => { entered(); await gate; return { agents: [] }; });
    const refresh = host.request('chat.snapshot', { forceRefresh: true });
    await started;
    assert.equal((await host.request('chat.selectWorkspace', { workspaceId: 'other' })).ok, true);
    release();
    const snapshot = await refresh;
    assert.equal(snapshot.mainWorkspaceId, 'other');
    assert.equal(snapshot.selectedWorkspaceId, 'other');
    assert.equal(snapshot.groups.flatMap((group: any) => group.workspaces).find((item: any) => item.id === 'other').isMainFocused, true);
  } finally { worker.dispose(); }
});

test('simultaneous snapshot requests share one refresh and event storms cannot starve a response', async () => {
  const host = mockHost();
  const clock = fakeClock();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  host.respond('workspace.list', async () => { await gate; return { workspaces: [], truncated: false }; });
  const worker = startTeamChatWorker(host.orca, { clock, cli: { runProcess: readyCli } });
  try {
    const requests = Array.from({ length: 20 }, () => host.request('chat.snapshot', { forceRefresh: true }));
    release();
    const replies = await Promise.all(requests);
    assert.equal(host.calls.filter(call => call.method === 'workspace.list').length, 1);
    assert.deepEqual(replies[0], replies[19]);
    let stormReads = 0;
    host.respond('workspace.list', async () => {
      if (++stormReads <= 5) await host.emit('agent.status.changed', {});
      return { workspaces: [], truncated: false };
    });
    await host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(stormReads, 2);
  } finally { worker.dispose(); }
});

test('a preview selection survives Worker restart and failed refreshes retain the last valid workspaces', async () => {
  const host = mockHost();
  host.respond('workspace.list', { workspaces: [
    { id: 'main', name: 'Main', kind: 'folder', hostId: 'local' },
    { id: 'other', name: 'Other', kind: 'folder', hostId: 'local' },
  ], truncated: false });
  host.respond('workspace.readContext', { workspaceId: 'main', displayName: 'Main' });
  let worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
  try {
    await host.request('chat.snapshot');
    await host.request('chat.setPreviewMode', { enabled: true });
    await host.request('chat.selectWorkspace', { workspaceId: 'other' });
    worker.dispose();
    worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
    const restored = await host.request('chat.snapshot');
    assert.equal(restored.previewMode, true);
    assert.equal(restored.selectedWorkspaceId, 'other');
    assert.equal(restored.mainWorkspaceId, 'main');
    host.respond('workspace.list', new Error('host temporarily unavailable'));
    const failed = await host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(failed.stale, true);
    assert.deepEqual(failed.groups, restored.groups);
    assert.equal(failed.lastRefreshedAt, restored.lastRefreshedAt);
    assert.match(failed.warning, /unavailable/);
  } finally { worker.dispose(); }
});

test('hosts without project.list retain workspace browsing with an honest incomplete-status warning', async () => {
  const host = mockHost({ minor: 6, missing: ['project.list'] });
  host.respond('project.list', new Error('unknown_method'));
  host.respond('workspace.list', { workspaces: [{ id: 'legacy', name: 'Legacy', projectId: 'repo-legacy', project: 'Older Orca', hostId: 'local', kind: 'folder' }], truncated: false });
  const worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
  try {
    const state = await host.request('chat.snapshot');
    assert.equal(state.groups[0]?.projectName, 'Older Orca');
    assert.deepEqual(host.calls.find(call => call.method === 'workspace.list')?.params, {});
    assert.equal(host.calls.some(call => call.method === 'project.list'), false);
    assert.equal(state.truncated.status, true);
    assert.ok(state.warning);
  } finally { worker.dispose(); }
});

test('polling waits after completion, backs off while hidden, and stops on deactivate', async () => {
  const host = mockHost();
  const clock = fakeClock();
  const worker = startTeamChatWorker(host.orca, { clock, cli: { runProcess: readyCli } });
  const refreshCount = () => host.calls.filter(call => call.method === 'workspace.list').length;
  try {
    await host.request('chat.snapshot');
    await clock.advance(14999);
    assert.equal(refreshCount(), 1);
    await clock.advance(1);
    assert.equal(refreshCount(), 2);
    assert.deepEqual(await host.request('chat.setPanelVisible', { visible: false }), { visible: false });
    await clock.advance(15000);
    assert.equal(refreshCount(), 2);
    await clock.advance(60000);
    assert.equal(refreshCount(), 3);
    await host.request('chat.setPanelVisible', { visible: true });
    await clock.advance(100);
    assert.equal(refreshCount(), 4);
    worker.dispose();
    await clock.advance(90000);
    assert.equal(refreshCount(), 4);
  } finally { worker.dispose(); }
});

test('workspace and settings event bursts are debounced and the latest CLI setting is reverified', async () => {
  const host = mockHost();
  const clock = fakeClock();
  const cliPaths: string[] = [];
  const worker = startTeamChatWorker(host.orca, { clock, cli: { runProcess: async (file, args) => {
    if (args[0] === '--version' || args[0] === 'status') cliPaths.push(file);
    return readyCli(file, args);
  } } });
  try {
    await host.request('chat.snapshot');
    for (let index = 0; index < 20; index++) await host.emit('workspace.changed', { context: null });
    await clock.advance(99);
    assert.equal(host.calls.filter(call => call.method === 'workspace.list').length, 1);
    await clock.advance(1);
    assert.equal(host.calls.filter(call => call.method === 'workspace.list').length, 2);
    host.changeSetting('orcaCliPath', '/custom/intermediate');
    host.changeSetting('orcaCliPath', '/custom/latest');
    host.changeSetting('pollIntervalSec', 12);
    await clock.advance(100);
    const snapshot = await host.request('chat.snapshot');
    assert.equal(snapshot.pollIntervalSec, 12);
    assert.equal(snapshot.cli.cliPath, '/custom/latest');
    assert.deepEqual(cliPaths, ['/custom/orca-ide', '/custom/orca-ide', '/custom/latest', '/custom/latest']);
    assert.equal(host.posts.at(-1)?.payload.cli.status, 'ready');
  } finally { worker.dispose(); }
});

test('Preview Mode selects locally; normal selection and the explicit main switch open the intended workspace', async () => {
  const host = mockHost();
  host.respond('workspace.list', { workspaces: [
    { id: 'main', name: 'Main', kind: 'folder', hostId: 'local' },
    { id: 'feature', name: 'Feature', kind: 'folder', hostId: 'local' },
  ], truncated: false });
  host.respond('workspace.readContext', { workspaceId: 'main', displayName: 'Main' });
  const worker = startTeamChatWorker(host.orca, { cli: { runProcess: readyCli } });
  try {
    await host.request('chat.snapshot');
    assert.deepEqual(await host.request('chat.setPreviewMode', { enabled: true }), { previewMode: true, mainWorkspaceId: 'main', mainWorkspaceName: 'Main' });
    assert.deepEqual(await host.request('chat.selectWorkspace', { workspaceId: 'feature' }), { ok: true, selectedWorkspaceId: 'feature', previewMode: true, mainWindowSwitched: false });
    assert.equal(host.calls.filter(call => call.method === 'workspace.open').length, 0);
    assert.equal((await host.request('chat.snapshot', { forceRefresh: true })).selectedWorkspaceId, 'feature');
    assert.deepEqual(await host.request('chat.switchMainToSelected'), { ok: true, switchedWorkspaceId: 'feature' });
    assert.equal((await host.request('chat.snapshot')).mainWorkspaceId, 'feature');
    await host.request('chat.setPreviewMode', { enabled: false });
    const selected = await host.request('chat.selectWorkspace', { workspaceId: 'main' });
    assert.equal(selected.mainWindowSwitched, true);
    assert.deepEqual(host.calls.filter(call => call.method === 'workspace.open').map(call => call.params), [
      { workspaceId: 'feature' }, { workspaceId: 'main' },
    ]);
  } finally { worker.dispose(); }
});
