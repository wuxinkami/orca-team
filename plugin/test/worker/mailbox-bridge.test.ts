import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { basicRoster, childCli, childWorkspace, discoveryFixture, homeCli, homeWorkspace } from './discovery-fixture.ts';
import { fakeClock } from './host-fixture.ts';

const message = (id: string, extra: Record<string, unknown> = {}) => ({
  id, from_handle: 'term_pm', to_handle: 'term_dev', type: 'question', subject: '派工', body: '请核对接口',
  thread_id: null, created_at: '2026-12-12T01:00:00Z', delivered_at: null, read: 0, pointer_enter_pending: 0, ...extra,
});

async function mailboxFixture(inbox?: (limit: number) => unknown | Promise<unknown>) {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({ terminals: workspaceId === homeWorkspace.id
    ? [{ id: 'term_pm', title: '项目经理', paneKey: 'tab:pm' }]
    : [{ id: 'term_dev', title: '后端', paneKey: 'tab:dev' }], truncated: false }));
  f.host.respond('agents.list', ({ workspaceId }: any) => ({ agents: workspaceId === homeWorkspace.id
    ? [{ kind: 'terminal', terminalId: 'term_pm', sessionId: 'pm-session', agent: 'codex', state: 'working' }]
    : [{ kind: 'terminal', terminalId: 'term_dev', sessionId: 'dev-session', agent: 'claude', state: 'blocked' }] }));
  f.cliData.worktree = { worktrees: [homeCli, { ...childCli, parentWorktreeId: homeCli.id }] };
  f.cliData.agent = { agents: [
    { kind: 'terminal', terminalId: 'term_pm', orcaSessionId: 'pm-session', worktreeId: 'legacy-home', hostId: 'local', paneKey: 'tab:pm' },
    { kind: 'terminal', terminalId: 'term_dev', orcaSessionId: 'dev-session', worktreeId: 'legacy-child', hostId: 'local', paneKey: 'tab:dev' },
  ] };
  const clock = fakeClock();
  const worker = startTeamChatWorker(f.host.orca, { clock, cli: { runProcess: async (file, args) => args[0] === 'orchestration' && inbox
    ? JSON.stringify({ ok: true, result: await inbox(Number(args[4])) }) : f.runProcess(file, args) }, runtime: { homeDir: f.homeDir } });
  return { ...f, worker, clock, async close() { worker.dispose(); await f.cleanup(); } };
}

test('a room timeline reconciles duplicate message IDs, delivery changes and chronological cross-worktree messages', async () => {
  const f = await mailboxFixture();
  try {
    f.cliData.orchestration = { messages: [message('later', { created_at: '2026-12-12T02:00:00Z' }), message('first'), message('first')] };
    const initial = await f.host.request('chat.snapshot');
    assert.deepEqual(initial.messages.map((row: any) => row.id), ['first', 'later']);
    assert.equal(initial.messages[0].chatroomId, homeWorkspace.id);
    assert.deepEqual(initial.messages[0].worktreeIds, [homeWorkspace.id, childWorkspace.id]);
    assert.equal(initial.messages[0].sender.mentionHandle, '@main-项目经理');
    assert.equal(initial.messages[0].recipient.mentionHandle, '@feat/chat-后端');
    assert.equal(initial.messages[0].deliveryState, 'queued');
    f.cliData.orchestration = { messages: [message('first', { read: 1, delivered_at: '2026-12-12T01:00:01Z', pointer_enter_pending: 0 })] };
    const updated = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(updated.messages.length, 2);
    assert.equal(updated.messages[0].read, true);
    assert.equal(updated.messages[0].deliveredAt, '2026-12-12T01:00:01Z');
    assert.equal(updated.messages[0].deliveryState, 'read');
  } finally { await f.close(); }
});

test('user sends and agent replies join their agent room while orphans stay in a persistent read-only view', async () => {
  const f = await mailboxFixture();
  try {
    f.cliData.orchestration = { messages: [
      message('user-send', { from_handle: 'user:team-chat', to_handle: 'term_pm' }),
      message('agent-reply', { from_handle: 'term_dev', to_handle: 'user:team-chat' }),
      message('orphan', { from_handle: 'term_gone', to_handle: 'orca_session_id:gone' }),
    ] };
    const business = await f.host.request('chat.snapshot');
    assert.equal(business.messages.length, 2);
    assert.equal(business.unassignedCount, 1);
    assert.equal(business.messages.find((row: any) => row.id === 'user-send').sender.kind, 'user');
    const reply = business.messages.find((row: any) => row.id === 'agent-reply');
    assert.equal(reply.chatroomId, homeWorkspace.id);
    assert.equal(reply.recipient.displayName, '用户（Team Chat）');
    assert.equal(reply.recipient.mentionHandle, '@用户（Team Chat）');
    const selected = await f.host.request('chat.selectWorkspace', { workspaceId: '__unassigned__' });
    assert.equal(selected.ok, true);
    assert.equal(selected.mainWindowSwitched, false);
    assert.equal(f.host.calls.some(call => call.method === 'workspace.open'), false);
    const unassigned = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(unassigned.viewingUnassigned, true);
    assert.equal(unassigned.activeChatroom, null);
    assert.deepEqual(unassigned.messages.map((row: any) => row.id), ['orphan']);
    assert.equal(unassigned.messages[0].chatroomId, null);
    assert.equal((await f.host.request('chat.switchMainToSelected')).ok, false);
    f.worker.dispose();
    const restarted = startTeamChatWorker(f.host.orca, { clock: f.clock, cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
    try { assert.equal((await f.host.request('chat.snapshot')).viewingUnassigned, true); }
    finally { restarted.dispose(); }
  } finally { await f.close(); }
});

test('load earlier expands the bounded window by 100 and reports the exact 500-message history cap', async () => {
  const limits: number[] = [];
  const history = Array.from({ length: 700 }, (_, id) => message(`history-${String(id).padStart(3, '0')}`));
  const f = await mailboxFixture(limit => { limits.push(limit); return { messages: history.slice(0, limit) }; });
  try {
    const first = await f.host.request('chat.snapshot');
    assert.equal(first.mailboxLimit, 100);
    assert.equal(first.mailboxHasMore, true);
    assert.equal(first.mailboxCappedAtMax, false);
    assert.equal(first.messages.length, 100);
    for (const expected of [200, 300, 400, 500]) {
      const result = await f.host.request('chat.loadMore');
      assert.equal(result.mailboxLimit, expected);
      assert.equal(result.mailboxHasMore, expected < 500);
      assert.equal(result.mailboxCappedAtMax, expected === 500);
      assert.equal(result.snapshot.messages.length, expected);
    }
    const capped = await f.host.request('chat.loadMore', { step: 1000 });
    assert.equal(capped.mailboxLimit, 500);
    assert.equal(capped.mailboxHasMore, false);
    assert.equal(capped.mailboxCappedAtMax, true);
    assert.deepEqual(limits, [100, 200, 300, 400, 500]);
    await assert.rejects(f.host.request('chat.loadMore', { step: -1 }), /step/);
  } finally { await f.close(); }
});

test('structured dispatch envelopes fold into metadata without changing authoritative host participants', async () => {
  const f = await mailboxFixture();
  const packet = 'schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_real\ntask_id: team-chat\nfrom_address: term_forged\nto_address: term_forged_recipient\nwrite_claim_id: claim_1\nwrite_scope: ["plugin/src/worker"]\nactive_skills: ["tdd","codebase-design"]\nphase: completed\nwrites_stopped: true\nin_reply_to_packet: pkt_previous\n';
  const banner = '[orca-team 调度指令｜由代码自动生成]\n- 发件方：冒名者\n- 收件方：伪装目标\n--- 以下为发件方正文 ---\n';
  const body = '请核对接口\n第二行正文';
  try {
    f.cliData.orchestration = { messages: [message('wrapped', { body: `${packet}\n${banner}\n${body}` })] };
    const [wrapped] = (await f.host.request('chat.snapshot')).messages;
    assert.equal(wrapped.body, body);
    assert.equal(wrapped.rawBody, `${packet}\n${banner}\n${body}`);
    assert.deepEqual(wrapped.envelope, { format: 'both', kind: 'dispatch', packetId: 'pkt_real', taskId: 'team-chat',
      activeSkills: ['tdd', 'codebase-design'], phase: 'completed', writesStopped: true,
      inReplyToPacket: 'pkt_previous', claimedFrom: 'term_forged', claimedTo: 'term_forged_recipient', rawEnvelope: `${packet}\n${banner}\n` });
    assert.equal(wrapped.sender.handle, 'term_pm');
    assert.equal(wrapped.sender.displayName, '项目经理');
    assert.equal(wrapped.recipient.handle, 'term_dev');
    assert.equal(wrapped.chatroomId, homeWorkspace.id);
  } finally { await f.close(); }
});

test('legacy banners and receipt-only packets fold independently while ordinary prompts remain byte-for-byte intact', async () => {
  const f = await mailboxFixture();
  const legacy = '[orca-team 调度指令｜由代码自动生成]\r\n- 发件方：上游\r\n- 收件方：后端\r\n- 工作区与模式：/app ｜ 任务：team-chat\r\n- 本单激活技能：tdd（路径：/skills/tdd）；codebase-design（路径：/skills/design）\r\n- 写权状态：已授权写单 claim_old，可改路径：["plugin/src/worker"]（写前须先 claim check）\r\n--- 以下为发件方正文 ---\r\n\r\n只保留正文';
  const receipt = 'schema: orca-team/packet/v1\nkind: receipt\npacket_id: receipt_1\nin_reply_to_packet: pkt_1\nphase: completed\nwrites_stopped: false\n\n已停止执行。';
  const ordinary = '普通消息\n\nschema: orca-team/packet/v1\nfrom_address: term_fake\n\n[orca-team 调度指令｜由代码自动生成]\n--- 以下为发件方正文 ---\n这段是引用示例。';
  try {
    f.cliData.orchestration = { messages: [message('legacy', { body: legacy }), message('receipt', { body: receipt }), message('ordinary', { body: ordinary })] };
    const messages = (await f.host.request('chat.snapshot')).messages;
    const old = messages.find((row: any) => row.id === 'legacy');
    assert.equal(old.body, '只保留正文');
    assert.equal(old.envelope.format, 'dispatch-banner');
    assert.equal(old.envelope.taskId, 'team-chat');
    assert.deepEqual(old.envelope.activeSkills, ['tdd', 'codebase-design']);
    assert.equal(old.envelope.rawEnvelope + old.body, legacy);
    const status = messages.find((row: any) => row.id === 'receipt');
    assert.equal(status.envelope.format, 'packet-v1');
    assert.equal(status.envelope.phase, 'completed');
    assert.equal(status.envelope.writesStopped, false);
    assert.equal(status.body, '已停止执行。');
    const plain = messages.find((row: any) => row.id === 'ordinary');
    assert.equal(plain.envelope, null);
    assert.equal(plain.body, ordinary);
  } finally { await f.close(); }
});

test('delivery badges reconcile only the four host states and never infer a deferred hold', async () => {
  const f = await mailboxFixture();
  try {
    for (const [read, delivered, pointer, expected] of [
      [0, null, 0, 'queued'], [0, null, 1, 'waking'], [false, '2026-12-12T01:00:01Z', 2, 'waking'],
      [0, null, 3, 'waking'], [false, '2026-12-12T01:00:02Z', 0, 'delivered'], [true, null, 3, 'read'],
    ] as const) {
      f.cliData.orchestration = { messages: [message('state', { read, delivered_at: delivered, pointer_enter_pending: pointer })] };
      const [actual] = (await f.host.request('chat.snapshot', { forceRefresh: true })).messages;
      assert.equal(actual.deliveryState, expected);
      assert.equal(actual.pointerEnterPending, pointer);
      assert.notEqual(actual.deliveryState, 'deferred_held');
    }
  } finally { await f.close(); }
});

test('host camel-case endpoint aliases and pane/session fallbacks retain terminal kind and worktree filtering', async () => {
  const f = await mailboxFixture();
  try {
    f.cliData.orchestration = { messages: [
      { id: 'camel', fromHandle: 'orca_session_id:pm-session', toHandle: 'orca_session_id:dev-session', createdAt: '2026-12-12T01:00:00Z', body: 'camel', read: false, deliveredAt: null, pointerEnterPending: 2 },
      message('pane', { from_handle: 'unresolved', sender_pane_key: 'tab:dev', to_handle: 'term_missing' }),
      message('session', { from_handle: 'unresolved', orca_session_id: 'pm-session', to_handle: 'term_missing' }),
      message('home-only', { to_handle: 'user:team-chat' }),
      message('authoritative', { sender_pane_key: 'tab:dev', to_handle: 'user:team-chat' }),
    ] };
    const state = await f.host.request('chat.snapshot');
    const camel = state.messages.find((row: any) => row.id === 'camel');
    assert.equal(camel.sender.kind, 'terminal');
    assert.equal(camel.sender.endpointId, 'term_pm');
    assert.equal(camel.recipient.workspaceId, childWorkspace.id);
    assert.equal(camel.deliveryState, 'waking');
    assert.equal(state.messages.find((row: any) => row.id === 'pane').sender.endpointId, 'term_dev');
    assert.equal(state.messages.find((row: any) => row.id === 'session').sender.endpointId, 'term_pm');
    assert.equal(state.messages.find((row: any) => row.id === 'authoritative').sender.endpointId, 'term_pm');
    await f.host.request('chat.setWorktreeFilter', { worktreeId: childWorkspace.id });
    assert.deepEqual((await f.host.request('chat.snapshot')).messages.map((row: any) => row.id), ['camel', 'pane']);
    f.cliData.orchestration = { messages: [{ id: 'camel', pointer_enter_pending: 0, delivered_at: '2026-12-12T01:00:01Z' }] };
    const reconciled = (await f.host.request('chat.snapshot', { forceRefresh: true })).messages.find((row: any) => row.id === 'camel');
    assert.equal(reconciled.deliveryState, 'delivered');
  } finally { await f.close(); }
});

test('reconciliation accepts camel-case delivery changes after a snake-case host snapshot', async () => {
  const f = await mailboxFixture();
  try {
    f.cliData.orchestration = { messages: [message('same')] };
    await f.host.request('chat.snapshot');
    f.cliData.orchestration = { messages: [{ id: 'same', pointerEnterPending: 2, deliveredAt: '2026-12-12T01:00:01Z' }] };
    const [updated] = (await f.host.request('chat.snapshot', { forceRefresh: true })).messages;
    assert.equal(updated.pointerEnterPending, 2);
    assert.equal(updated.deliveryState, 'waking');
    f.cliData.orchestration = { messages: [{ id: 'same', pointerEnterPending: 0, deliveredAt: null }] };
    const [queued] = (await f.host.request('chat.snapshot', { forceRefresh: true })).messages;
    assert.equal(queued.deliveredAt, null);
    assert.equal(queued.deliveryState, 'queued');
  } finally { await f.close(); }
});

test('retired roster generations retain their old nickname, generation and model avatar in messages', async () => {
  const f = await mailboxFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster,
      managed_worktrees: { child: { worktree_id: 'legacy-child', host_id: 'local' } },
      seats: { backend: { seat_id: 'backend', current_member_id: 'new', display_name: '新后端' } },
      members: {
        old: { member_id: 'old', seat_id: 'backend', gen: 1, role: 'backend', agent: 'codex', model: 'gpt-6',
          display_name: '旧后端', terminal_handle: 'term_old', worktree_id: 'legacy-home', status: 'retired' },
        new: { member_id: 'new', seat_id: 'backend', gen: 2, role: 'backend', agent: 'claude', model: 'deepseek-v4.1',
          terminal_handle: 'term_dev', worktree_id: 'legacy-child', status: 'active' },
      },
    });
    f.cliData.orchestration = { messages: [message('historical', { from_handle: 'term_old' })] };
    const [history] = (await f.host.request('chat.snapshot')).messages;
    assert.equal(history.sender.memberId, 'old');
    assert.equal(history.sender.gen, 1);
    assert.equal(history.sender.displayName, '旧后端');
    assert.equal(history.sender.mentionHandle, '@main-旧后端#g1');
    assert.equal(history.sender.modelFamily, 'gpt');
    assert.equal(history.sender.isRetired, true);
    const focused = await f.host.request('chat.focusMember', { endpointId: 'term_old' });
    assert.equal(focused.focused, false);
    assert.equal(focused.errorCode, 'member_unavailable');
  } finally { await f.close(); }
});

test('mailbox polling is single-flight, waits after completion, backs off when hidden and stops on disposal', async () => {
  let calls = 0;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await mailboxFixture(async () => {
    if (++calls === 1) { entered(); await gate; }
    return { messages: [] };
  });
  try {
    const requests = Array.from({ length: 12 }, () => f.host.request('chat.snapshot', { forceRefresh: true }));
    await started;
    await f.clock.advance(20_000);
    assert.equal(calls, 1);
    release();
    const results = await Promise.all(requests);
    assert.deepEqual(results[0], results[11]);
    await f.clock.advance(14_999);
    assert.equal(calls, 1);
    await f.clock.advance(1);
    assert.equal(calls, 2);
    await f.host.request('chat.setPanelVisible', { visible: false });
    await f.clock.advance(74_999);
    assert.equal(calls, 2);
    await f.clock.advance(1);
    assert.equal(calls, 3);
    f.worker.dispose();
    await f.clock.advance(90_000);
    assert.equal(calls, 3);
  } finally { release?.(); await f.close(); }
});

test('load earlier during an in-flight poll expands that flight without overlapping or losing the larger window', async () => {
  let blocked = false;
  let active = 0;
  let peak = 0;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const limits: number[] = [];
  const f = await mailboxFixture(async limit => {
    peak = Math.max(peak, ++active);
    limits.push(limit);
    if (blocked) { blocked = false; entered(); await gate; }
    active--;
    return { messages: Array.from({ length: limit }, (_, id) => message(`row-${String(id).padStart(3, '0')}`)) };
  });
  try {
    await f.host.request('chat.snapshot');
    blocked = true;
    const poll = f.host.request('chat.snapshot', { forceRefresh: true });
    await started;
    const more = f.host.request('chat.loadMore');
    release();
    await poll;
    const expanded = await more;
    assert.equal(expanded.mailboxLimit, 200);
    assert.equal(expanded.snapshot.messages.length, 200);
    assert.equal(peak, 1);
    assert.equal(limits[0], 100);
    assert.equal(limits.at(-1), 200);
  } finally { release?.(); await f.close(); }
});

test('history-window flags use raw host row count and mailbox failures preserve the last valid timeline', async () => {
  let broken = false;
  const f = await mailboxFixture(() => broken ? { error: 'missing messages' } : { messages: Array.from({ length: 100 }, () => message('same')) });
  try {
    const initial = await f.host.request('chat.snapshot');
    assert.equal(initial.messages.length, 1);
    assert.equal(initial.mailboxHasMore, true);
    broken = true;
    const failed = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(failed.stale, true);
    assert.deepEqual(failed.messages, initial.messages);
    assert.match(failed.warning, /邮箱|消息/);
  } finally { await f.close(); }
});

test('without an active chatroom orphan messages remain hidden until the read-only orphan view is selected', async () => {
  const f = await mailboxFixture();
  try {
    f.host.respond('workspace.list', { workspaces: [], truncated: false });
    f.host.respond('workspace.readContext', null);
    f.cliData.orchestration = { messages: [message('orphan')] };
    const empty = await f.host.request('chat.snapshot');
    assert.equal(empty.selectedWorkspaceId, null);
    assert.equal(empty.unassignedCount, 1);
    assert.deepEqual(empty.messages, []);
    await f.host.request('chat.selectWorkspace', { workspaceId: '__unassigned__' });
    assert.equal((await f.host.request('chat.snapshot')).messages[0].id, 'orphan');
  } finally { await f.close(); }
});

test('a stale stable handle is not inherited by another member merely because its old pane key was reused', async () => {
  const f = await mailboxFixture();
  try {
    f.cliData.orchestration = { messages: [message('reminted', { from_handle: 'term_gone', sender_pane_key: 'tab:dev', to_handle: 'term_missing' })] };
    const business = await f.host.request('chat.snapshot');
    assert.deepEqual(business.messages, []);
    assert.equal(business.unassignedCount, 1);
    await f.host.request('chat.selectWorkspace', { workspaceId: '__unassigned__' });
    const [orphan] = (await f.host.request('chat.snapshot')).messages;
    assert.equal(orphan.sender.kind, 'unknown');
    assert.equal(orphan.sender.handle, 'term_gone');
  } finally { await f.close(); }
});

test('messages from retired members of closed managed worktrees remain in their team room', async () => {
  const f = await mailboxFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster,
      managed_worktrees: { gone: { worktree_id: 'legacy-gone', status: 'closed', host_id: 'local' } },
      members: { old: { member_id: 'old', gen: 1, status: 'retired', worktree_id: 'legacy-gone',
        worktree_branch: 'feat/finished', terminal_handle: 'term_closed', orca_session_id: 'closed-session' } },
    });
    f.cliData.orchestration = { messages: [message('closed-history', { from_handle: 'term_closed',
      from_orca_session_id: 'closed-session', to_handle: 'term_unknown' })] };
    const state = await f.host.request('chat.snapshot');
    assert.equal(state.unassignedCount, 0);
    assert.equal(state.messages[0].id, 'closed-history');
    assert.equal(state.messages[0].chatroomId, homeWorkspace.id);
    assert.equal(state.messages[0].sender.memberId, 'old');
    assert.equal(state.messages[0].sender.isRetired, true);
  } finally { await f.close(); }
});

test('cross-room mail is visible once in both verified rooms with independent local unread watermarks', async () => {
  const f = await mailboxFixture();
  const unread = (state: any, id: string) => state.groups.flatMap((g: any) => g.workspaces).find((room: any) => room.id === id).unreadCount;
  try {
    f.cliData.worktree = { worktrees: [homeCli, childCli] };
    await f.host.request('chat.snapshot');
    await f.host.request('chat.setPanelVisible', { visible: false });
    f.cliData.orchestration = { messages: [message('cross'), message('cross'),
      message('orphan-cross', { from_handle: 'term_unknown', to_handle: 'term_unknown2' })] };
    const home = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.deepEqual(home.messages.map((m: any) => m.id), ['cross']);
    assert.deepEqual(home.messages[0].chatroomIds, [homeWorkspace.id, childWorkspace.id]);
    assert.equal(home.messages[0].chatroomId, homeWorkspace.id);
    assert.equal(home.unassignedCount, 1);
    assert.equal(unread(home, homeWorkspace.id), 1);
    assert.equal(unread(home, childWorkspace.id), 1);
    const marked = await f.host.request('chat.markRead', { chatroomId: childWorkspace.id, lastReadMessageId: 'cross' });
    assert.equal(marked.ok, true);
    assert.equal(unread(marked.snapshot, childWorkspace.id), 0);
    assert.equal(unread(marked.snapshot, homeWorkspace.id), 1);
    await f.host.request('chat.setPreviewMode', { enabled: true });
    await f.host.request('chat.selectWorkspace', { workspaceId: childWorkspace.id });
    assert.deepEqual((await f.host.request('chat.snapshot')).messages.map((m: any) => m.id), ['cross']);
  } finally { await f.close(); }
});

test('explicit historical session aliases cannot inherit a replacement handle and recover archived generations', async () => {
  const f = await mailboxFixture();
  const roster = { ...basicRoster, members: { current: { member_id: 'current', gen: 2, status: 'active',
    worktree_id: 'legacy-home', terminal_handle: 'term_pm', orca_session_id: 'new-session' } } };
  try {
    await f.write('ws_app/roster.json', roster);
    f.cliData.orchestration = { messages: [
      message('from-conflict', { from_handle: 'term_pm', from_orca_session_id: 'old-session', to_handle: 'term_unknown' }),
      message('to-conflict', { from_handle: 'term_unknown', to_handle: 'term_pm', to_orca_session_id: 'old-session' }),
    ] };
    const unresolved = await f.host.request('chat.snapshot');
    assert.equal(unresolved.unassignedCount, 2);
    assert.equal(unresolved.messages.length, 0);
    await f.write('ws_app/roster.json', { ...roster, members: { ...roster.members,
      old: { member_id: 'old', gen: 1, status: 'retired', worktree_id: 'legacy-home',
        terminal_handle: 'term_archived', orca_session_id: 'old-session' },
    } });
    const resolved = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(resolved.unassignedCount, 0);
    assert.equal(resolved.messages.find((m: any) => m.id === 'from-conflict').sender.memberId, 'old');
    assert.equal(resolved.messages.find((m: any) => m.id === 'to-conflict').recipient.memberId, 'old');
    assert.equal(resolved.messages.every((m: any) => m.sender.memberId !== 'current' && m.recipient.memberId !== 'current'), true);
  } finally { await f.close(); }
});

test('loadMore after the inbox phase of an in-flight refresh fetches the expanded window before returning', async () => {
  let generation = 0;
  const limits: number[] = [];
  const f = await mailboxFixture(limit => {
    limits.push(limit);
    return { messages: Array.from({ length: limit }, (_, id) => message(`phase-${generation}-${id}`, {
      created_at: generation ? '2026-12-12T02:00:00Z' : '2026-12-12T01:00:00Z',
    })) };
  });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await f.host.request('chat.snapshot');
    const save = f.host.orca.storage.set;
    let block = true;
    f.host.orca.storage.set = async (key, value) => {
      if (key === 'readWatermarks' && block) { block = false; entered(); await gate; }
      await save(key, value);
    };
    generation = 1;
    const poll = f.host.request('chat.snapshot', { forceRefresh: true });
    await started;
    const more = f.host.request('chat.loadMore');
    release();
    await poll;
    const result = await more;
    assert.equal(result.mailboxLimit, 200);
    assert.equal(result.snapshot.messages.length, 200);
    assert.equal(limits.at(-1), 200);
  } finally { release?.(); await f.close(); }
});

test('reclaimed member previous_endpoints keep pre-reboot messages attributed to the same participant', async () => {
  const f = await mailboxFixture();
  const roster = {
    ...basicRoster,
    members: {
      mem_pm: {
        member_id: 'mem_pm',
        seat_id: 'seat_pm',
        role: 'pm',
        gen: 1,
        status: 'active',
        worktree_id: 'legacy-home',
        display_name: '项目经理',
        terminal_handle: 'term_pm',
        address: 'term_pm',
        orca_session_id: 'pm-session',
        previous_endpoints: [
          {
            address: 'term_pm_before_reboot',
            terminal_handle: 'term_pm_before_reboot',
            mail_sender_address: 'orca_session_id:pm-session-before-reboot',
            orca_session_id: 'pm-session-before-reboot',
          },
        ],
      },
    },
  };
  try {
    await f.write('ws_app/roster.json', roster);
    f.cliData.orchestration = {
      messages: [
        message('before-reboot', {
          from_handle: 'term_pm_before_reboot',
          from_orca_session_id: 'pm-session-before-reboot',
          to_handle: 'term_dev',
        }),
        message('after-reboot', {
          from_handle: 'term_pm',
          from_orca_session_id: 'pm-session',
          to_handle: 'term_dev',
          created_at: '2026-12-12T02:00:00Z',
        }),
      ],
    };
    const snapshot = await f.host.request('chat.snapshot');
    assert.equal(snapshot.unassignedCount, 0);
    assert.equal(snapshot.messages.length, 2);
    const before = snapshot.messages.find((m: any) => m.id === 'before-reboot');
    const after = snapshot.messages.find((m: any) => m.id === 'after-reboot');
    assert.equal(before.sender.memberId, 'mem_pm');
    assert.equal(after.sender.memberId, 'mem_pm');
    assert.equal(before.sender.mentionHandle, after.sender.mentionHandle);
    assert.equal(before.chatroomId, homeWorkspace.id);
    assert.equal(after.chatroomId, homeWorkspace.id);
  } finally { await f.close(); }
});
