import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { basicRoster, childCli, childWorkspace, discoveryFixture, homeCli, homeWorkspace } from './discovery-fixture.ts';

test('runtime links merge Host identity and legacy aliases into one team without crossing hosts', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace,
    { ...childWorkspace, id: 'identity:wt2:remote:child', hostId: 'ssh:box' }], truncated: false });
  f.host.respond('project.list', { projects: [{ id: 'repo-app', hostId: 'local', name: 'App' }], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: childWorkspace.id, displayName: 'Feature' });
  f.cliData.worktree = { worktrees: [homeCli, childCli, { ...childCli, hostId: 'ssh:box', identity: { key: 'wt2:remote:child' } }] };
  await f.write('ws_app/roster.json', basicRoster); // Older rosters have no managed_worktrees/tasks.
  await f.write('worktree-links.json', { links: {
    child: { worktree_id: 'legacy-child', worktree_address: childWorkspace.id, home_workspace_key: 'ws_app', home_worktree_id: 'legacy-home' },
  } });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const state = await f.host.request('chat.snapshot');
    assert.deepEqual(state.groups.map((g: any) => g.workspaces.map((w: any) => w.id)), [[homeWorkspace.id], ['identity:wt2:remote:child']]);
    const room = state.groups[0].workspaces[0];
    assert.equal(room.aggregationKind, 'orca-team');
    assert.equal(room.packId, 'mattpocock');
    assert.deepEqual(room.childWorktrees.map((w: any) => [w.id, w.legacyWorktreeId, w.shortBranch, w.isHome, w.isMainFocused]), [
      [homeWorkspace.id, 'legacy-home', 'main', true, false], [childWorkspace.id, 'legacy-child', 'feat/chat', false, true],
    ]);
    assert.equal(state.selectedWorkspaceId, homeWorkspace.id);
    assert.equal(state.activeChatroom.id, homeWorkspace.id);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('native parent/child lineage forms one room while unrelated worktrees retain their repository group', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace,
    { ...childWorkspace, id: 'manual', name: 'Manual', branch: 'fix/manual' }], truncated: false });
  f.cliData.worktree = { worktrees: [
    { ...homeCli, childWorktreeIds: ['legacy-child'] },
    { ...childCli, parentWorktreeId: 'legacy-home' },
    { id: 'manual', hostId: 'local', repoId: 'repo-app', projectId: 'another-durable-project' },
  ] };
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const state = await f.host.request('chat.snapshot');
    assert.equal(state.groups.length, 1);
    assert.equal(state.groups[0].projectId, 'repo-app');
    assert.deepEqual(state.groups[0].workspaces.map((room: any) => [room.id, room.aggregationKind]), [
      [homeWorkspace.id, 'lineage'], ['manual', 'standalone'],
    ]);
    assert.deepEqual(state.groups[0].workspaces[0].childWorktrees.map((w: any) => w.id), [homeWorkspace.id, childWorkspace.id]);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('member discovery preserves generation identities, fuses terminal sessions, and sorts team layers', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('agents.list', ({ workspaceId }: any) => ({ agents: workspaceId === homeWorkspace.id
    ? [{ terminalId: 'term_pm', agent: 'codex', state: 'working', sessionId: 'pm-session', title: 'Host PM' }]
    : [{ terminalId: 'term_dev', agent: 'claude', state: 'waiting', sessionId: 'dev-session' }] }));
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({ terminals: workspaceId === homeWorkspace.id
    ? [{ id: 'term_pm', title: 'Host PM' }, { id: 'term_sec', title: 'Router' }]
    : [{ id: 'term_dev', title: 'Developer' }, { id: 'term_loose', title: 'Scratch' }], truncated: false }));
  f.cliData.worktree = { worktrees: [homeCli, childCli] };
  f.cliData.terminal = { terminals: [
    { handle: 'term_pm', worktreeId: 'legacy-home', executionHostId: 'local', tabId: 'tab', leafId: 'pm', connected: true },
    { handle: 'term_sec', worktreeId: 'legacy-home', executionHostId: 'local', connected: true },
    { handle: 'term_dev', worktreeId: 'legacy-child', executionHostId: 'local', tabId: 'tab', leafId: 'dev', connected: true },
    { handle: 'term_loose', worktreeId: 'legacy-child', executionHostId: 'local', connected: true },
  ] };
  f.cliData.agent = { agents: [
    { kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'pm-session', paneKey: 'tab:pm', agent: 'codex', state: 'done' },
    { kind: 'terminal', worktreeId: 'legacy-child', hostId: 'local', orcaSessionId: 'dev-session', paneKey: 'tab:dev', agent: 'claude', state: 'working' },
    { kind: 'chat', worktreeId: 'legacy-child', hostId: 'local', orcaSessionId: 'chat-session', title: 'Planning Chat', agent: 'antigravity', state: 'done' },
  ] };
  await f.write('ws_app/roster.json', { ...basicRoster,
    managed_worktrees: { child: { worktree_id: 'legacy-child', host_id: 'local' } },
    seats: {
      pm: { seat_id: 'pm', current_member_id: 'pm2', display_name: '项目经理', seat_role_tier: 'lead' },
      dev: { seat_id: 'dev', current_member_id: 'dev1', display_name: '后端' },
    },
    members: {
      old: { member_id: 'pm1', seat_id: 'pm', gen: 1, role: 'pm', agent: 'codex', model: 'gpt-5', terminal_handle: 'term_old', worktree_id: 'legacy-home', status: 'retired' },
      pm: { member_id: 'pm2', seat_id: 'pm', gen: 2, role: 'pm', agent: 'codex', model: 'gpt-6', terminal_handle: 'term_pm', orca_session_id: 'pm-session', worktree_id: 'legacy-home', status: 'active' },
      dev: { member_id: 'dev1', seat_id: 'dev', gen: 1, role: 'backend', agent: 'claude', model: 'deepseek-v4.1-flash', effort: 'max', address: 'orca_session_id:dev-session', orca_session_id: 'dev-session', worktree_id: 'legacy-child', status: 'active', surface: 'terminal' },
      sec: { member_id: 'sec1', role: 'secretary', agent: 'claude', terminal_handle: 'term_sec', worktree_id: 'legacy-home', status: 'active' },
    },
  });
  await f.write('ws_app/write-claims.json', { claims: {
    active: { recipient_member_id: 'dev1', recipient_gen: 1, status: 'active', paths: ['plugin/src/worker'] },
    released: { recipient_member_id: 'pm1', status: 'released', paths: ['old/path'] },
  } });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const { activeChatroom: room } = await f.host.request('chat.snapshot');
    assert.deepEqual(room.members.map((m: any) => m.orgLayer), ['control', 'management', 'execution', 'unmanaged', 'unmanaged', 'retired']);
    assert.equal(room.members[0].role, 'router');
    assert.equal(room.members[0].mentionHandle, '@main-router');
    const pm = room.members.find((m: any) => m.memberId === 'pm2');
    assert.equal(pm.endpointId, 'term_pm');
    assert.equal(pm.state, 'working'); // Host status is fresher than CLI list status.
    assert.equal(pm.roleTier, 'lead');
    assert.equal(pm.mentionHandle, '@main-项目经理#g2');
    const dev = room.members.find((m: any) => m.memberId === 'dev1');
    assert.deepEqual([dev.endpointId, dev.kind, dev.state, dev.modelFamily, dev.mentionHandle], ['term_dev', 'terminal', 'blocked', 'deepseek', '@feat/chat-后端']);
    assert.equal(Object.hasOwn(dev, 'writeClaimScopes'), false);
    const chat = room.members.find((m: any) => m.endpointId === 'orca_session_id:chat-session');
    assert.equal(chat.kind, 'chat');
    assert.equal(chat.terminalId, null);
    assert.equal(chat.modelFamily, 'gemini');
    const old = room.members.find((m: any) => m.memberId === 'pm1');
    assert.deepEqual([old.state, old.model, old.mentionHandle], ['retired', 'gpt-5', '@main-项目经理#g1']);
    assert.equal(room.activeMemberCount, 5);
    assert.equal(room.blockedCount, 1);
    assert.equal(room.members.filter((m: any) => m.orcaSessionId === 'dev-session').length, 1);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('a child selection keeps the aggregate room, sets its filter, and navigates only outside preview mode', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.cliData.worktree = { worktrees: [homeCli, { ...childCli, lineage: { parentWorktreeId: 'legacy-home' } }] };
  let worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    await f.host.request('chat.snapshot');
    await f.host.request('chat.selectWorkspace', { workspaceId: homeWorkspace.id, filterWorktreeId: childWorkspace.id });
    let state = await f.host.request('chat.snapshot');
    assert.equal(state.selectedWorkspaceId, homeWorkspace.id);
    assert.equal(state.selectedWorktreeId, childWorkspace.id);
    assert.equal(state.mainWorkspaceId, childWorkspace.id);
    assert.equal(state.mainWorkspaceName, 'Feature');
    assert.deepEqual(f.host.calls.filter(c => c.method === 'workspace.open').map(c => c.params), [{ workspaceId: childWorkspace.id }]);
    assert.deepEqual(await f.host.request('chat.setWorktreeFilter', { worktreeId: null }), { selectedWorktreeId: null });
    assert.equal(f.host.calls.filter(c => c.method === 'workspace.open').length, 1);
    await f.host.request('chat.setPreviewMode', { enabled: true });
    await f.host.request('chat.selectWorkspace', { workspaceId: childWorkspace.id });
    state = await f.host.request('chat.snapshot');
    assert.equal(state.selectedWorkspaceId, homeWorkspace.id);
    assert.equal(state.selectedWorktreeId, childWorkspace.id);
    worker.dispose();
    worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
    state = await f.host.request('chat.snapshot');
    assert.equal(state.selectedWorktreeId, childWorkspace.id);
    await f.host.request('chat.switchMainToSelected');
    assert.deepEqual(f.host.calls.filter(c => c.method === 'workspace.open').at(-1)?.params, { workspaceId: childWorkspace.id });
    await assert.rejects(f.host.request('chat.setWorktreeFilter', { worktreeId: 'foreign' }), /工作树|worktree/i);
    await assert.rejects(f.host.request('chat.selectWorkspace', { workspaceId: homeWorkspace.id, filterWorktreeId: 42 }), /filterWorktreeId/);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('plain workspace members use stable endpoints, urgency ordering, model fallbacks, and offline retirement', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [{ ...homeWorkspace, branch: null }], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  f.cliData.agent = { agents: [
    { kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'idle', agent: 'codex', state: 'idle' },
    { kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'done', agent: 'claude', title: 'Done', state: 'done' },
    { kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'working', agent: 'gemini', title: 'Working', state: 'working' },
    { kind: 'chat', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'waiting', agent: 'qwen-code', title: 'Waiting', state: 'waiting' },
    { kind: 'terminal', worktreeId: 'legacy-home', hostId: 'local', orcaSessionId: 'offline', agent: 'kimi', state: 'offline' },
    { kind: 'chat', worktreeId: 'legacy-home', hostId: 'ssh:box', orcaSessionId: 'foreign', agent: 'grok', state: 'working' },
  ] };
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const room = (await f.host.request('chat.snapshot')).activeChatroom;
    assert.deepEqual(room.members.map((m: any) => [m.orcaSessionId, m.state, m.modelFamily]), [
      ['waiting', 'blocked', 'qwen'], ['working', 'working', 'gemini'], ['done', 'done', 'claude'], ['idle', 'idle', 'gpt'], ['offline', 'retired', 'kimi'],
    ]);
    assert.equal(room.members.find((m: any) => m.orcaSessionId === 'idle').mentionHandle, '@Home-codex-1');
    assert.equal(room.members.find((m: any) => m.orcaSessionId === 'idle').kind, 'terminal');
    assert.equal(room.activeMemberCount, 4);
    assert.equal(room.childWorktrees[0].activeMemberCount, 4);
    assert.equal(room.blockedCount, 1);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('exited terminals and agents retire in snapshots and no longer count as active members', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  f.cliData.terminal = { terminals: [
    { handle: 'term_cli_exited', worktreeId: homeCli.id, executionHostId: 'local', connected: true, state: 'exited' },
    { handle: 'term_exited', worktreeId: homeCli.id, executionHostId: 'local', connected: true },
  ] };
  f.host.respond('terminal.list', { terminals: [{ id: 'term_exited', connected: true, state: 'exited' }], truncated: false });
  f.host.respond('agents.list', { agents: [
    { kind: 'terminal', terminalId: 'term_cli_exited', state: 'working' },
    { kind: 'terminal', terminalId: 'term_exited', state: 'working' },
    { kind: 'terminal', terminalId: 'term_agent_exited', state: 'exited' },
    { kind: 'chat', orcaSessionId: 'chat-exited', state: 'exited' },
  ] });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const room = (await f.host.request('chat.snapshot')).activeChatroom;
    assert.equal(room.members.length, 4);
    for (const member of room.members) {
      assert.equal(member.state, 'retired');
      assert.equal(member.isRetired, true);
      assert.equal(member.orgLayer, 'retired');
      assert.equal((await f.host.request('chat.focusMember', { endpointId: member.endpointId })).errorCode, 'member_unavailable');
    }
    assert.equal(room.activeMemberCount, 0);
    assert.equal(room.childWorktrees[0].activeMemberCount, 0);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('orphaned and disconnected Host or CLI agents retire even when a terminal row still reports connected', async () => {
  for (const source of ['host', 'cli']) {
    const f = await discoveryFixture();
    const agents = [
      { kind: 'terminal', terminalId: 'term_orphaned', orcaSessionId: 'orphaned-terminal', state: 'working', connected: true, orphaned: true },
      { kind: 'chat', orcaSessionId: 'orphaned-chat', state: 'working', connected: true, orphaned: true },
      { kind: 'terminal', terminalId: 'term_disconnected', state: 'working', connected: false },
      { kind: 'chat', orcaSessionId: 'live-chat', state: 'working', connected: true, orphaned: false },
    ].map(agent => ({ ...agent, worktreeId: homeCli.id, hostId: 'local' }));
    f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
    f.host.respond('terminal.list', { terminals: [
      { id: 'term_orphaned', connected: true }, { id: 'term_disconnected', connected: true },
    ], truncated: false });
    f.cliData.worktree = { worktrees: [homeCli] };
    if (source === 'host') f.host.respond('agents.list', { agents });
    else f.cliData.agent = { agents };
    const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
    try {
      const room = (await f.host.request('chat.snapshot')).activeChatroom;
      assert.deepEqual(Object.fromEntries(room.members.map((member: any) => [member.endpointId, member.state])), {
        term_orphaned: 'retired', term_disconnected: 'retired',
        'orca_session_id:orphaned-chat': 'retired', 'orca_session_id:live-chat': 'working',
      }, source);
      assert.equal(room.activeMemberCount, 1, source);
      assert.equal(room.childWorktrees[0].activeMemberCount, 1, source);
    } finally { worker.dispose(); await f.cleanup(); }
  }
});

test('cross-worktree generation history retains its branch and does not resurrect a retired terminal', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli, childCli] };
  f.cliData.terminal = { terminals: [{ handle: 'term_old', worktreeId: 'legacy-home', executionHostId: 'local', connected: true }] };
  f.cliData.agent = { agents: [{ kind: 'terminal', orcaSessionId: 'old-session', worktreeId: 'legacy-home', hostId: 'local', terminalId: 'term_old', agent: 'codex', model: 'gpt-5', state: 'done' }] };
  await f.write('ws_app/roster.json', { ...basicRoster,
    managed_worktrees: { child: { worktree_id: 'legacy-child', host_id: 'local' } },
    seats: { backend: { seat_id: 'backend', current_member_id: 'new', display_name: '后端' } },
    members: {
      old: { member_id: 'old', seat_id: 'backend', gen: 1, role: 'backend', terminal_handle: 'term_old', orca_session_id: 'old-session', worktree_id: 'legacy-home', worktree_branch: 'refs/heads/previous', status: 'retired', agent: 'codex', model: 'gpt-5' },
      new: { member_id: 'new', seat_id: 'backend', gen: 2, role: 'backend', terminal_handle: 'term_new', worktree_id: 'legacy-child', status: 'active', agent: 'claude', model: 'deepseek-v4' },
    },
  });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const room = (await f.host.request('chat.snapshot')).activeChatroom;
    assert.equal(room.members.length, 2);
    assert.equal(room.members.find((m: any) => m.memberId === 'old').mentionHandle, '@previous-后端#g1');
    assert.equal(room.members.find((m: any) => m.memberId === 'new').mentionHandle, '@feat/chat-后端#g2');
    assert.equal(room.members.filter((m: any) => m.endpointId === 'term_old').length, 1);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('runtime addresses also teach legacy aliases when CLI worktree rows are missing', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [], truncated: true };
  f.cliData.agent = { agents: [{ kind: 'chat', worktreeId: 'legacy-child', hostId: 'local', orcaSessionId: 'child-chat', agent: 'gemini', title: 'Child Chat', state: 'working' }], truncated: true };
  f.cliData.terminal = { terminals: [], truncated: true };
  f.host.respond('terminal.list', { terminals: [], truncated: true });
  await f.write('ws_app/roster.json', basicRoster);
  await f.write('worktree-links.json', { links: { child: {
    worktree_id: 'legacy-child', worktree_address: childWorkspace.id,
    home_workspace_key: 'ws_app', home_worktree_id: 'legacy-home', home_worktree_address: homeWorkspace.id,
  } } });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const state = await f.host.request('chat.snapshot');
    const room = state.activeChatroom;
    assert.deepEqual(room.childWorktrees.map((w: any) => w.legacyWorktreeId), ['legacy-home', 'legacy-child']);
    assert.equal(room.members[0].endpointId, 'orca_session_id:child-chat');
    assert.equal(room.childWorktrees[1].activeAgentCount, 1);
    assert.deepEqual(state.truncated, { workspaces: true, projects: false, status: true });
  } finally { worker.dispose(); await f.cleanup(); }
});

test('closed managed worktrees keep retired members in the team history with their original IDs', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  await f.write('ws_app/roster.json', { ...basicRoster,
    managed_worktrees: { gone: { worktree_id: 'legacy-gone', address_worktree: 'identity:wt2:local:gone', branch: 'feat/finished', name: 'Finished', host_id: 'local', status: 'closed' } },
    seats: { done: { seat_id: 'done', display_name: '后端', current_member_id: null } },
    members: { old: { member_id: 'old', seat_id: 'done', gen: 1, role: 'backend', agent: 'claude', model: 'deepseek-v3',
      worktree_id: 'legacy-gone', worktree_address: 'identity:wt2:local:gone', worktree_branch: 'feat/finished', host_id: 'local', terminal_handle: 'term_closed', status: 'retired' } },
  });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const room = (await f.host.request('chat.snapshot')).activeChatroom;
    assert.equal(room.members.length, 1);
    assert.deepEqual([room.members[0].workspaceId, room.members[0].mentionHandle, room.members[0].modelFamily, room.members[0].state],
      ['identity:wt2:local:gone', '@feat/finished-后端', 'deepseek', 'retired']);
    assert.equal(room.activeMemberCount, 0);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('retired members with only a closed worktree address retain a JSON-safe name and message attribution', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  await f.write('ws_app/roster.json', { ...basicRoster, members: { old: {
    member_id: 'old', display_name: '后端', terminal_handle: 'term_closed_address', status: 'retired',
    worktree_address: 'id:identity:wt2:local:gone-address-only', host_id: 'local',
  } } });
  f.cliData.orchestration = { messages: [{ id: 'archived', from_handle: 'term_closed_address',
    to_handle: 'user:team-chat', body: '归档消息', created_at: '2026-12-12T01:00:00Z' }] };
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const snapshot = await f.host.request('chat.snapshot');
    const [member] = snapshot.activeChatroom.members;
    assert.equal(member.workspaceId, 'identity:wt2:local:gone-address-only');
    assert.equal(member.worktreeShortName, 'identity:wt2:local:gone-address-only');
    assert.equal(member.mentionHandle, '@identity:wt2:local:gone-address-only-后端');
    assert.equal(member.isRetired, true);
    assert.equal(snapshot.activeChatroom.activeMemberCount, 0);
    assert.equal(snapshot.messages[0].sender.worktreeShortName, 'identity:wt2:local:gone-address-only');
    assert.equal(snapshot.messages[0].sender.mentionHandle, '@identity:wt2:local:gone-address-only-后端');
  } finally { worker.dispose(); await f.cleanup(); }
});

test('Host provider session IDs cannot create Orca session aliases without CLI evidence', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_plain', title: 'Plain' }], truncated: false });
  f.host.respond('agents.list', { agents: [{ kind: 'terminal', terminalId: 'term_plain', sessionId: 'provider-only', state: 'working' }] });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const [member] = (await f.host.request('chat.snapshot')).activeChatroom.members;
    assert.equal(member.endpointId, 'term_plain');
    assert.equal(member.orcaSessionId, null);
    assert.equal(member.state, 'working');
  } finally { worker.dispose(); await f.cleanup(); }
});

test('local folder null hosts match local runtime identities without merging remote alias collisions', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [
    { ...homeWorkspace, hostId: null, kind: 'folder' },
    { ...homeWorkspace, id: 'remote-home', hostId: 'ssh:box', identity: { key: 'wt2:local:home' } },
  ], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id });
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({ terminals: [{ id: workspaceId === homeWorkspace.id ? 'term_local' : 'term_remote' }], truncated: false }));
  f.cliData.worktree = { worktrees: [homeCli] };
  await f.write('ws_app/roster.json', { ...basicRoster,
    managed_worktrees: { gone: { worktree_id: 'gone', host_id: 'local', status: 'closed' } },
    members: {
      local: { member_id: 'local', status: 'active', terminal_handle: 'term_local', worktree_id: 'legacy-home', host_id: 'local' },
      old: { member_id: 'old', status: 'retired', terminal_handle: 'term_old', worktree_id: 'gone', host_id: 'local' },
    },
  });
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const state = await f.host.request('chat.snapshot');
    assert.equal(state.activeChatroom.isOrcaTeam, true);
    assert.deepEqual(state.activeChatroom.members.map((m: any) => m.memberId), ['local', 'old']);
    assert.equal(state.groups.length, 2);
    await f.host.request('chat.setPreviewMode', { enabled: true });
    await f.host.request('chat.selectWorkspace', { workspaceId: 'remote-home' });
    const remote = (await f.host.request('chat.snapshot')).activeChatroom;
    assert.equal(remote.isOrcaTeam, false);
    assert.deepEqual(remote.members.map((m: any) => m.endpointId), ['term_remote']);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('both direct and nested child lineage references aggregate local worktrees', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [{ ...homeWorkspace, hostId: null }, childWorkspace,
    { ...childWorkspace, id: 'other-child', name: 'Other' }], truncated: false });
  f.cliData.worktree = { worktrees: [
    { ...homeCli, childWorktreeIds: ['legacy-child'], lineage: { childWorktreeIds: ['legacy-other'] } },
    childCli, { id: 'legacy-other', worktreeId: 'other-child', hostId: 'local' },
  ] };
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const state = await f.host.request('chat.snapshot');
    assert.equal(state.groups.flatMap((g: any) => g.workspaces).length, 1);
    assert.equal(state.activeChatroom.aggregationKind, 'lineage');
    assert.deepEqual(state.activeChatroom.childWorktrees.map((child: any) => child.id), [homeWorkspace.id, childWorkspace.id, 'other-child']);
  } finally { worker.dispose(); await f.cleanup(); }
});
