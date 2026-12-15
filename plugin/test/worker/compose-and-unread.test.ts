import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { basicRoster, childCli, childWorkspace, discoveryFixture, homeCli, homeWorkspace } from './discovery-fixture.ts';
import { fakeClock } from './host-fixture.ts';

const message = (id: string, extra: Record<string, unknown> = {}) => ({
  id, from_handle: 'term_home', to_handle: 'user:team-chat', type: 'question', subject: '消息', body: '正文',
  created_at: '2026-12-12T01:00:00Z', delivered_at: null, read: 0, pointer_enter_pending: 0, ...extra,
});

async function composeFixture() {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({ terminals: [{
    id: workspaceId === homeWorkspace.id ? 'term_home' : 'term_child', title: '后端', connected: true,
  }], truncated: false }));
  f.cliData.worktree = { worktrees: [homeCli, childCli] };
  const calls: string[][] = [];
  const sentBodies: string[] = [];
  let sendReply: unknown = { ok: true, result: { messageId: 'sent-1' } };
  let inboxFailure: Error | null = null;
  const runProcess = async (file: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === 'orchestration' && args[1] === 'inbox' && inboxFailure) throw inboxFailure;
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const body = await readFile(args[args.indexOf('--body-file') + 1], 'utf8');
      sentBodies.push(body);
      if (sendReply instanceof Error) throw sendReply;
      const inbox = f.cliData.orchestration as { messages: unknown[] };
      inbox.messages.push(message('sent-1', { from_handle: 'user:team-chat', to_handle: args[3], body }));
      return JSON.stringify(sendReply);
    }
    return f.runProcess(file, args);
  };
  const clock = fakeClock();
  const start = () => startTeamChatWorker(f.host.orca, { clock, cli: { runProcess }, runtime: { homeDir: f.homeDir } });
  let worker = start();
  return { ...f, calls, sentBodies, clock,
    setSendReply(reply: unknown) { sendReply = reply; },
    failInbox(error: Error) { inboxFailure = error; },
    restart() { worker.dispose(); worker = start(); },
    async close() { worker.dispose(); await f.cleanup(); },
  };
}

const unread = (snapshot: any, roomId: string) => snapshot.groups.flatMap((group: any) => group.workspaces).find((room: any) => room.id === roomId).unreadCount;

test('local unread watermarks baseline history, survive restart and clear through markRead without consuming native mail', async () => {
  const f = await composeFixture();
  try {
    const old = [message('old-home'), message('old-child', { from_handle: 'term_child' })];
    f.cliData.orchestration = { messages: old };
    const initial = await f.host.request('chat.snapshot');
    assert.equal(unread(initial, childWorkspace.id), 0);
    await f.host.request('chat.setPanelVisible', { visible: false });
    f.cliData.orchestration = { messages: [...old,
      message('new-home', { created_at: '2026-12-12T02:00:00Z', read: 1 }),
      message('new-child', { from_handle: 'term_child', created_at: '2026-12-12T02:00:00Z' }),
      message('own-child', { from_handle: 'user:team-chat', to_handle: 'term_child', created_at: '2026-12-12T03:00:00Z' }),
    ] };
    const hidden = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(unread(hidden, homeWorkspace.id), 1);
    assert.equal(unread(hidden, childWorkspace.id), 1);
    f.restart();
    const restored = await f.host.request('chat.snapshot');
    assert.equal(unread(restored, homeWorkspace.id), 0);
    assert.equal(unread(restored, childWorkspace.id), 1);
    const marked = await f.host.request('chat.markRead', { chatroomId: childWorkspace.id });
    assert.equal(marked.ok, true);
    assert.equal(marked.unreadCount, 0);
    assert.equal(unread(marked.snapshot, childWorkspace.id), 0);
    assert.deepEqual(f.host.posts.at(-1)?.payload, marked.snapshot);
    f.restart();
    assert.equal(unread(await f.host.request('chat.snapshot'), childWorkspace.id), 0);
    assert.equal(f.calls.some(args => args[0] === 'orchestration' && ['check', 'reply'].includes(args[1])), false);
    assert.equal(f.host.calls.some(call => /unread|markRead|sendText/.test(call.method)), false);
  } finally { await f.close(); }
});

test('a quoted single-member prompt is sent as the user and appears in the refreshed room snapshot', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    const result = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', subject: '请复核', body: '请核对下一步\n保留第二行',
      quote: { messageId: 'history-1', senderMention: '@main-项目经理', excerpt: '原始问题\n需要确认的接口' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.messageId, 'sent-1');
    assert.equal(result.targetMentionHandle, '@main-后端');
    assert.deepEqual(f.sentBodies, ['> 引用 @main-项目经理：原始问题 需要确认的接口\n\n请核对下一步\n保留第二行']);
    assert.equal(result.snapshot.messages.find((item: any) => item.id === 'sent-1').sender.handle, 'user:team-chat');
    assert.equal(unread(result.snapshot, homeWorkspace.id), 0);
    assert.equal(f.calls.filter(args => args[1] === 'send').length, 1);
    assert.equal(f.calls.some(args => args[0] === 'orchestration' && ['check', 'reply'].includes(args[1])), false);
  } finally { await f.close(); }
});

test('only an explicit host hold receipt marks a send deferred and native read reconciliation clears it permanently', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    f.setSendReply({ ok: true, result: { message: { id: 'sent-1' }, warnings: [{ code: 'recipient_delivery_held', message: 'delivery is held' }] } });
    const sent = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '请稍后处理' });
    assert.equal(sent.deliveryHeld, true);
    assert.equal(sent.snapshot.messages.find((item: any) => item.id === 'sent-1').deliveryState, 'deferred_held');
    f.cliData.orchestration = { messages: [{ id: 'sent-1', read: 1 }] };
    const read = await f.host.request('chat.snapshot', { forceRefresh: true });
    assert.equal(read.messages[0].deliveryState, 'read');
    f.cliData.orchestration = { messages: [{ id: 'sent-1', read: 0, pointer_enter_pending: 0 }] };
    assert.equal((await f.host.request('chat.snapshot', { forceRefresh: true })).messages[0].deliveryState, 'queued');
    assert.equal(f.calls.filter(args => args[1] === 'send').length, 1);
  } finally { await f.close(); }
});

test('send guards reject broadcasts, empty drafts, foreign rooms and newly closed targets without sending', async () => {
  const f = await composeFixture();
  const draft = { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '请处理' };
  try {
    await f.host.request('chat.snapshot');
    for (const input of [
      { ...draft, targetEndpointId: '@all' }, { ...draft, targetEndpointId: '@全员' },
      { ...draft, body: '  @all please act' }, { ...draft, body: '\n@全员 请处理' },
    ]) {
      const result = await f.host.request('chat.sendMention', input);
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, 'broadcast_forbidden');
      assert.match(result.errorMessage, /一期安全限制/);
    }
    assert.equal((await f.host.request('chat.sendMention', { ...draft, body: ' \n' })).errorCode, 'invalid_body');
    const foreign = await f.host.request('chat.sendMention', { ...draft, targetEndpointId: 'term_child' });
    assert.equal(foreign.errorCode, 'target_not_found');
    assert.equal(foreign.fallbackAction.canFocusTarget, false);
    f.host.respond('terminal.list', { terminals: [], truncated: false });
    const closed = await f.host.request('chat.sendMention', draft);
    assert.equal(closed.errorCode, 'target_inactive');
    assert.equal(closed.fallbackAction.canCopyDraft, true);
    assert.equal(closed.fallbackAction.canFocusTarget, false);
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('marking a specific message read preserves later unread messages sharing its timestamp', async () => {
  const f = await composeFixture();
  try {
    f.cliData.orchestration = { messages: [message('baseline', { from_handle: 'term_child' })] };
    await f.host.request('chat.snapshot');
    await f.host.request('chat.setPanelVisible', { visible: false });
    f.cliData.orchestration = { messages: [
      message('tie-1', { from_handle: 'term_child', created_at: '2026-12-12T02:00:00Z' }),
      message('tie-2', { from_handle: 'term_child', created_at: '2026-12-12T02:00:00Z' }),
    ] };
    assert.equal(unread(await f.host.request('chat.snapshot', { forceRefresh: true }), childWorkspace.id), 2);
    const partial = await f.host.request('chat.markRead', { chatroomId: childWorkspace.id, lastReadMessageId: 'tie-1' });
    assert.equal(partial.unreadCount, 1);
    f.restart();
    assert.equal(unread(await f.host.request('chat.snapshot'), childWorkspace.id), 1);
    await f.host.request('chat.setPreviewMode', { enabled: true });
    await f.host.request('chat.selectWorkspace', { workspaceId: childWorkspace.id });
    assert.equal(unread(await f.host.request('chat.snapshot'), childWorkspace.id), 0);
    assert.equal(f.host.calls.some(call => call.method === 'workspace.open'), false);
  } finally { await f.close(); }
});

test('fresh endpoint checks reject retired, missing and replaced roster members even when their handle is reused', async () => {
  const f = await composeFixture();
  const roster = (gen: number, status = 'active') => ({ ...basicRoster,
    seats: { backend: { seat_id: 'backend', current_member_id: `backend-${gen}`, display_name: '后端' } },
    members: { backend: { member_id: `backend-${gen}`, seat_id: 'backend', gen, role: 'backend', agent: 'codex',
      terminal_handle: 'term_home', orca_session_id: `session-${gen}`, worktree_id: 'legacy-home', status } },
  });
  const draft = { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '请继续' };
  try {
    await f.write('ws_app/roster.json', roster(1));
    f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'session-1', worktreeId: 'legacy-home', hostId: 'local' }] };
    await f.host.request('chat.snapshot');
    await f.write('ws_app/roster.json', roster(2));
    f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'session-2', worktreeId: 'legacy-home', hostId: 'local' }] };
    const replaced = await f.host.request('chat.sendMention', draft);
    assert.equal(replaced.errorCode, 'target_inactive');
    assert.equal(replaced.fallbackAction.canFocusTarget, true);
    await f.write('ws_app/roster.json', roster(2, 'retired'));
    const retired = await f.host.request('chat.sendMention', draft);
    assert.equal(retired.errorCode, 'target_inactive');
    assert.equal(retired.fallbackAction.canFocusTarget, false);
    await f.write('ws_app/roster.json', roster(2));
    f.host.respond('terminal.list', { terminals: [], truncated: false });
    f.cliData.agent = { agents: [] };
    assert.equal((await f.host.request('chat.sendMention', draft)).errorCode, 'target_inactive');
    await f.write('ws_app/roster.json', roster(2, 'retired'));
    assert.equal((await f.host.request('chat.sendMention', draft)).errorCode, 'target_inactive');
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('host refusals and unavailable CLI preserve a copyable draft with focus fallback and never auto-resend', async () => {
  for (const code of ['send_failed', 'surface_rejected', 'cli_not_ready']) {
    const f = await composeFixture();
    const draft = Object.freeze({ chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '保留这份草稿\n第二行' });
    try {
      await f.host.request('chat.snapshot');
      if (code === 'cli_not_ready') f.host.changeSetting('orcaCliPath', 'orca');
      else f.setSendReply({ ok: false, error: { code, message: '宿主拒绝这次发送。' } });
      const result = await f.host.request('chat.sendMention', draft);
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, code);
      assert.ok(result.errorMessage);
      assert.deepEqual(result.fallbackAction, { canCopyDraft: true, canFocusTarget: true, targetEndpointId: 'term_home', workspaceId: homeWorkspace.id });
      await f.clock.advance(30_000);
      assert.equal(f.calls.filter(args => args[1] === 'send').length, code === 'cli_not_ready' ? 0 : 1);
      assert.equal(draft.body, '保留这份草稿\n第二行');
    } finally { await f.close(); }
  }
});

test('revealing the selected room immediately clears its local badge and publishes the read state', async () => {
  const f = await composeFixture();
  try {
    f.cliData.orchestration = { messages: [message('baseline')] };
    await f.host.request('chat.snapshot');
    await f.host.request('chat.setPanelVisible', { visible: false });
    f.cliData.orchestration = { messages: [message('new', { created_at: '2026-12-12T02:00:00Z' })] };
    assert.equal(unread(await f.host.request('chat.snapshot', { forceRefresh: true }), homeWorkspace.id), 1);
    await f.host.request('chat.setPanelVisible', { visible: true });
    assert.equal(unread(await f.host.request('chat.snapshot'), homeWorkspace.id), 0);
    assert.equal(unread(f.host.posts.at(-1)!.payload, homeWorkspace.id), 0);
  } finally { await f.close(); }
});

test('a reused terminal with a different live session cannot receive an old roster member draft', async () => {
  const f = await composeFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster,
      members: { old: { member_id: 'old', gen: 1, agent: 'codex', status: 'active', terminal_handle: 'term_home', orca_session_id: 'old-session', worktree_id: 'legacy-home' } },
    });
    f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'old-session', worktreeId: 'legacy-home', hostId: 'local' }] };
    await f.host.request('chat.snapshot');
    f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'new-session', worktreeId: 'legacy-home', hostId: 'local' }] };
    const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '仅发给原会话' });
    assert.equal(result.errorCode, 'target_inactive');
    assert.equal(result.fallbackAction.canFocusTarget, false);
    const focus = await f.host.request('chat.focusMember', { endpointId: 'term_home', workspaceId: homeWorkspace.id });
    assert.equal(focus.errorCode, 'member_unavailable');
    assert.equal(f.host.calls.some(call => call.method === 'terminal.focus'), false);
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('an unread host-delivered message clears an explicit held receipt without inventing a hold from pointer flags', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    f.setSendReply({ ok: true, result: { messageId: 'sent-1', deliveryHeld: true } });
    const sent = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '请处理' });
    assert.equal(sent.snapshot.messages[0].deliveryState, 'deferred_held');
    f.cliData.orchestration = { messages: [{ id: 'sent-1', delivered_at: '2026-12-12T01:00:01Z' }] };
    assert.equal((await f.host.request('chat.snapshot', { forceRefresh: true })).messages[0].deliveryState, 'delivered');
    f.cliData.orchestration = { messages: [{ id: 'sent-1', delivered_at: null, pointer_enter_pending: 2 }] };
    assert.equal((await f.host.request('chat.snapshot', { forceRefresh: true })).messages[0].deliveryState, 'waking');
  } finally { await f.close(); }
});

test('a stale team roster cannot authorize a send using retained display metadata', async () => {
  const f = await composeFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster,
      members: { old: { member_id: 'old', gen: 1, agent: 'codex', status: 'active', terminal_handle: 'term_home', worktree_id: 'legacy-home' } },
    });
    await f.host.request('chat.snapshot');
    await f.write('ws_app/roster.json', '{broken JSON');
    const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '待名册核验后发送' });
    assert.equal(result.errorCode, 'target_inactive');
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('real Host provider sessions never replace Orca sessions resolved from CLI pane keys', async () => {
  const f = await composeFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster, members: { backend: {
      member_id: 'backend', gen: 1, role: 'backend', status: 'active', terminal_handle: 'term_home',
      orca_session_id: 'orca-session', worktree_id: 'legacy-home',
    } } });
    f.cliData.terminal = { terminals: [{ handle: 'term_home', worktreeId: 'legacy-home', executionHostId: 'local',
      tabId: 'tab', leafId: 'backend', connected: true, orphaned: false }] };
    f.cliData.agent = { agents: [{ kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local',
      paneKey: 'tab:backend', orcaSessionId: 'orca-session', state: 'working' }] };
    f.host.respond('agents.list', ({ workspaceId }: any) => ({ agents: workspaceId === homeWorkspace.id
      ? [{ kind: 'terminal', terminalId: 'term_home', sessionId: 'provider-session', state: 'working' }] : [] }));
    const initial = await f.host.request('chat.snapshot');
    assert.equal(initial.activeChatroom.members.find((m: any) => m.endpointId === 'term_home').orcaSessionId, 'orca-session');
    const sent = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '请核验真实终端' });
    assert.equal(sent.ok, true);
    assert.equal(sent.messageId, 'sent-1');
    assert.equal(f.sentBodies.length, 1);
  } finally { await f.close(); }
});

test('selection credentials reject every changed field even after the replacement is already cached', async () => {
  const f = await composeFixture();
  try {
    await f.write('ws_app/roster.json', { ...basicRoster, members: { backend: {
      member_id: 'backend-2', gen: 2, status: 'active', terminal_handle: 'term_home',
      orca_session_id: 'session-2', worktree_id: 'legacy-home',
    } } });
    f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'session-2', worktreeId: 'legacy-home', hostId: 'local' }] };
    await f.host.request('chat.snapshot');
    const current = { expectedMemberId: 'backend-2', expectedGen: 2, expectedOrcaSessionId: 'session-2' };
    for (const credentials of [
      { ...current, expectedMemberId: 'backend-1' }, { ...current, expectedGen: 1 },
      { ...current, expectedOrcaSessionId: 'session-1' }, { ...current, expectedMemberId: null },
      { ...current, expectedGen: null }, { ...current, expectedOrcaSessionId: null },
    ]) {
      const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home',
        body: 'sensitive draft never logged', ...credentials });
      assert.equal(result.errorCode, 'target_inactive');
      assert.equal(result.fallbackAction.canFocusTarget, true);
    }
    assert.equal(f.sentBodies.length, 0);
    assert.ok(f.host.logs.some(line => line.includes('reason=credential_mismatch')));
    assert.equal(f.host.logs.some(line => line.includes('sensitive draft')), false);
    const sent = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '当前代成员', ...current });
    assert.equal(sent.ok, true);
  } finally { await f.close(); }
});

test('wire room summaries omit member arrays while navigation and cross-room message indexing retain them', async () => {
  const f = await composeFixture();
  try {
    f.cliData.orchestration = { messages: [message('child-history', { from_handle: 'term_child' })] };
    const state = await f.host.request('chat.snapshot');
    assert.equal(state.groups.flatMap((g: any) => g.workspaces).every((room: any) => !Object.hasOwn(room, 'members')), true);
    assert.equal(state.activeChatroom.members[0].endpointId, 'term_home');
    assert.equal(state.groups.flatMap((g: any) => g.workspaces).find((room: any) => room.id === childWorkspace.id).activeMemberCount, 1);
    await f.host.request('chat.setPreviewMode', { enabled: true });
    await f.host.request('chat.selectWorkspace', { workspaceId: childWorkspace.id });
    const selected = await f.host.request('chat.snapshot');
    assert.equal(selected.activeChatroom.members[0].endpointId, 'term_child');
    assert.equal(selected.messages[0].sender.workspaceId, childWorkspace.id);
    assert.equal(selected.messages[0].id, 'child-history');
  } finally { await f.close(); }
});

test('an initialized send verifies only the target room with two CLI reads before delivery and one inbox read after', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    f.calls.length = 0;
    f.host.calls.length = 0;
    const sent = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '轻量核验' });
    assert.equal(sent.ok, true);
    assert.deepEqual(f.calls.map(args => args.slice(0, 2)), [
      ['terminal', 'list'], ['agent', 'list'], ['orchestration', 'send'], ['orchestration', 'inbox'],
    ]);
    assert.deepEqual(f.host.calls.filter(call => call.method === 'agents.list').map(call => call.params), [{ workspaceId: homeWorkspace.id }]);
  } finally { await f.close(); }
});

test('broadcast mentions are blocked at punctuation and whitespace boundaries without blocking ordinary phrases', async () => {
  const f = await composeFixture();
  const draft = { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home' };
  try {
    await f.host.request('chat.snapshot');
    for (const body of ['请通知 @all 处理', '请通知，@全员！', '（@ALL）', '请说：@all。']) {
      const result = await f.host.request('chat.sendMention', { ...draft, body });
      assert.equal(result.errorCode, 'broadcast_forbidden', body);
    }
    assert.equal(f.sentBodies.length, 0);
    for (const body of ['@all-tests 请继续', 'foo@all.com', '请联系 @alice']) {
      assert.equal((await f.host.request('chat.sendMention', { ...draft, body })).ok, true, body);
    }
    assert.equal((await f.host.request('chat.sendMention', { ...draft, targetEndpointId: '@alice', body: '请继续' })).errorCode, 'broadcast_forbidden');
  } finally { await f.close(); }
});

test('credential parameters reject invalid types and explicit null credentials allow a matching unmanaged endpoint', async () => {
  const f = await composeFixture();
  const draft = { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '凭据校验' };
  try {
    for (const credentials of [{ expectedMemberId: 3 }, { expectedOrcaSessionId: [] }, { expectedGen: '1' },
      { expectedGen: true }, { expectedGen: 0 }, { expectedGen: 1.5 }, { expectedGen: Infinity }]) {
      await assert.rejects(f.host.request('chat.sendMention', { ...draft, ...credentials }), { code: 'invalid_params' });
    }
    assert.equal(f.calls.length, 0);
    const sent = await f.host.request('chat.sendMention', { ...draft, expectedMemberId: null, expectedGen: null, expectedOrcaSessionId: null });
    assert.equal(sent.ok, true);
    assert.equal(sent.messageId, 'sent-1');
    assert.equal(f.sentBodies.length, 1);
  } finally { await f.close(); }
});

test('successful delivery retains its real receipt when the post-send inbox fails and never resends', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    f.setSendReply({ ok: true, result: { messageId: 'sent-1', deliveryHeld: true } });
    f.failInbox(Object.assign(new Error('inbox timed out'), { killed: true }));
    const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home', body: '只投递一次' });
    assert.equal(result.ok, true);
    assert.equal(result.messageId, 'sent-1');
    assert.equal(result.deliveryHeld, true);
    assert.ok(result.warnings.some((warning: string) => /已发送.*无需重复发送/.test(warning)));
    assert.equal(result.errorCode, undefined);
    await f.clock.advance(30_000);
    assert.equal(f.calls.filter(args => args[1] === 'send').length, 1);
  } finally { await f.close(); }
});

test('a native Chat with stale selection credentials still offers an honest workspace focus fallback', async () => {
  const f = await composeFixture();
  try {
    f.cliData.agent = { agents: [{ kind: 'chat', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'chat-session' }] };
    await f.host.request('chat.snapshot');
    const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id,
      targetEndpointId: 'orca_session_id:chat-session', expectedOrcaSessionId: 'old-chat-session', body: '保留草稿' });
    assert.equal(result.errorCode, 'target_inactive');
    assert.equal(result.fallbackAction.canFocusTarget, true);
    assert.equal(result.fallbackAction.workspaceId, homeWorkspace.id);
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('a Chat whose child workspace disappears during refresh has no focus fallback through its former room', async () => {
  const f = await composeFixture();
  try {
    f.cliData.worktree = { worktrees: [homeCli, { ...childCli, parentWorktreeId: homeCli.id }] };
    f.cliData.agent = { agents: [{ kind: 'chat', worktreeId: childCli.id, hostId: 'local', orcaSessionId: 'child-chat' }] };
    const initial = await f.host.request('chat.snapshot');
    assert.ok(initial.activeChatroom.members.some((member: any) => member.endpointId === 'orca_session_id:child-chat'));
    f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
    const refreshing = f.host.request('chat.snapshot', { forceRefresh: true });
    const sending = f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id,
      targetEndpointId: 'orca_session_id:child-chat', body: '保留消失工作区的草稿' });
    await refreshing;
    const result = await sending;
    assert.equal(result.errorCode, 'target_inactive');
    assert.equal(result.fallbackAction.canFocusTarget, false);
    assert.equal(result.fallbackAction.canCopyDraft, true);
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('a removed room offers no focus fallback even when its former target stays live in an aggregate room', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    await f.write('ws_app/roster.json', { ...basicRoster,
      managed_worktrees: { child: { worktree_id: childCli.id, host_id: 'local' } },
    });
    for (const credentials of [{}, { expectedMemberId: null, expectedGen: null, expectedOrcaSessionId: null }]) {
      const result = await f.host.request('chat.sendMention', { chatroomId: childWorkspace.id,
        targetEndpointId: 'term_child', body: '原房间已经移除', ...credentials });
      assert.equal(result.errorCode, 'expectedGen' in credentials ? 'target_inactive' : 'target_not_found');
      assert.equal(result.fallbackAction.canFocusTarget, false);
      assert.equal(result.fallbackAction.canCopyDraft, true);
    }
    const state = await f.host.request('chat.snapshot');
    assert.deepEqual(state.groups.flatMap((group: any) => group.workspaces).map((room: any) => room.id), [homeWorkspace.id]);
    assert.ok(state.activeChatroom.members.some((member: any) => member.endpointId === 'term_child' && !member.isRetired));
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});

test('a selected member removed by a background refresh is still rejected as inactive with no send', async () => {
  const f = await composeFixture();
  try {
    await f.host.request('chat.snapshot');
    f.host.respond('terminal.list', { terminals: [], truncated: false });
    await f.host.request('chat.snapshot', { forceRefresh: true });
    const result = await f.host.request('chat.sendMention', { chatroomId: homeWorkspace.id, targetEndpointId: 'term_home',
      expectedMemberId: null, expectedGen: null, expectedOrcaSessionId: null, body: '原选择已经关闭' });
    assert.equal(result.errorCode, 'target_inactive');
    assert.equal(result.fallbackAction.canFocusTarget, false);
    assert.equal(f.sentBodies.length, 0);
  } finally { await f.close(); }
});
