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

test('snapshots exceeding 1 MiB compact redundant rawBody and trim oldest tail to fit Orca RPC budget', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_home' }], truncated: false });

  // Stage 1 case: ~1.3 MiB uncompressed (body + rawBody duplication), fits without dropping messages once rawBody is deduplicated.
  f.cliData.orchestration = {
    messages: Array.from({ length: 80 }, (_, idx) => ({
      id: `stage1-${String(idx).padStart(3, '0')}`,
      from_handle: 'term_home',
      to_handle: 'user:team-chat',
      body: `schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_${idx}\n\n${'调度指令详情'.repeat(450)}`,
      created_at: `2026-12-12T01:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`,
    })),
  };

  const worker = startTeamChatWorker(f.host.orca, {
    clock: fakeClock(),
    runtime: { homeDir: f.homeDir },
    cli: { runProcess: f.runProcess },
  });
  try {
    const stage1 = await f.host.request('chat.snapshot');
    const stage1Bytes = Buffer.byteLength(JSON.stringify(stage1), 'utf8');
    assert.ok(stage1Bytes <= 900 * 1024, `expected <= 900 KiB, got ${stage1Bytes}`);
    assert.equal(stage1.messages?.length, 80);
    assert.equal(stage1.messages?.[0]?.rawBody, '');
    assert.ok((stage1.messages?.[0]?.body.length ?? 0) > 2000);
    assert.ok(stage1.messages?.[0]?.envelope?.rawEnvelope.includes('pkt_0'));

    // Stage 4 case: >2.5 MiB even after rawBody deduplication — trims oldest messages while preserving the newest tail.
    f.cliData.orchestration = {
      messages: Array.from({ length: 100 }, (_, idx) => ({
        id: `stage4-${String(idx).padStart(3, '0')}`,
        from_handle: 'term_home',
        to_handle: 'user:team-chat',
        body: `消息序号#${idx}：` + '超长派工上下文正文'.repeat(1600),
        created_at: `2026-12-12T02:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`,
      })),
    };
    const stage4 = await f.host.request('chat.snapshot', { forceRefresh: true });
    const stage4Bytes = Buffer.byteLength(JSON.stringify(stage4), 'utf8');
    assert.ok(stage4Bytes <= 900 * 1024, `expected <= 900 KiB, got ${stage4Bytes}`);
    assert.ok((stage4.messages?.length ?? 0) > 10 && (stage4.messages?.length ?? 0) < 100);
    assert.equal(stage4.messages?.at(-1)?.id, 'stage4-099');
    assert.equal(stage4.mailboxCappedAtMax, true);
    assert.equal(stage4.mailboxHasMore, false);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});
