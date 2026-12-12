import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { childWorkspace, discoveryFixture, homeWorkspace } from './discovery-fixture.ts';
import { fakeClock } from './host-fixture.ts';

test('oversized UTF-8 state publishes a bounded invalidation and memory snapshots need no CLI reads', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_home' }], truncated: false });
  f.cliData.orchestration = { messages: Array.from({ length: 40 }, (_, id) => ({ id: `large-${id}`,
    from_handle: 'term_home', to_handle: 'user:team-chat', body: '正文'.repeat(1500), created_at: '2026-12-12T01:00:00Z' })) };
  const calls: string[][] = [];
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), runtime: { homeDir: f.homeDir },
    cli: { runProcess: async (file, args) => { calls.push([...args]); return f.runProcess(file, args); } } });
  try {
    const snapshot = await f.host.request('chat.snapshot');
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > 200 * 1024);
    const notification = f.host.posts.at(-1)!.payload;
    assert.equal(notification.delta, 'refresh_required');
    assert.deepEqual(notification, { schemaVersion: 1, delta: 'refresh_required',
      stateRevision: snapshot.stateRevision, lastRefreshedAt: snapshot.lastRefreshedAt });
    assert.ok(Buffer.byteLength(JSON.stringify(notification), 'utf8') < 256);
    const count = calls.length;
    assert.deepEqual(await f.host.request('chat.snapshot', { forceRefresh: false }), snapshot);
    assert.equal(calls.length, count);
    assert.ok(f.host.posts.every(post => Buffer.byteLength(JSON.stringify(post.payload), 'utf8') <= 200 * 1024));
  } finally { worker.dispose(); await f.cleanup(); }
});

test('state revisions advance on refresh, navigation and read changes while memory reads retain their version', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), runtime: { homeDir: f.homeDir }, cli: { runProcess: f.runProcess } });
  try {
    let previous = (await f.host.request('chat.snapshot')).stateRevision;
    assert.equal(typeof previous, 'number');
    for (const [name, input] of [
      ['chat.setPreviewMode', { enabled: true }], ['chat.selectWorkspace', { workspaceId: childWorkspace.id }],
      ['chat.markRead', { chatroomId: childWorkspace.id }], ['chat.snapshot', { forceRefresh: true }],
    ] as const) {
      await f.host.request(name, input);
      const current = await f.host.request('chat.snapshot', { forceRefresh: false });
      assert.ok(current.stateRevision > previous, name);
      assert.equal(f.host.posts.at(-1)!.payload.stateRevision, current.stateRevision);
      assert.equal((await f.host.request('chat.snapshot')).stateRevision, current.stateRevision);
      previous = current.stateRevision;
    }
  } finally { worker.dispose(); await f.cleanup(); }
});
