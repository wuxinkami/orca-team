import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { createMailbox } from '../../src/worker/mailbox.ts';
import { createRuntimeReader } from '../../src/worker/runtime.ts';
import { basicRoster, childCli, childWorkspace, discoveryFixture, homeCli, homeWorkspace } from './discovery-fixture.ts';
import { fakeClock } from './host-fixture.ts';

test('Host RPC pool caps concurrency at 4 during both 30-workspace refresh and send preflight while pipelining above 1', async () => {
  const f = await discoveryFixture();
  const workspaces = [
    homeWorkspace,
    ...Array.from({ length: 29 }, (_, idx) => ({
      id: `ws-child-${idx}`,
      name: `child-${idx}`,
      projectId: 'repo-1',
      hostId: 'local',
      kind: 'worktree',
      path: `/code/child-${idx}`,
      branch: `feat/task-${idx}`,
    })),
  ];
  const cliWorktrees = [
    homeCli,
    ...Array.from({ length: 29 }, (_, idx) => ({
      id: `legacy-child-${idx}`,
      path: `/code/child-${idx}`,
      hostId: 'local',
      parentWorktreeId: homeCli.id,
    })),
  ];
  f.cliData.worktree = { worktrees: cliWorktrees };
  f.cliData.terminal = { terminals: [{ handle: 'term_home', worktreeId: homeCli.id, hostId: 'local', connected: true }] };
  f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'sess-home', worktreeId: homeCli.id, hostId: 'local', state: 'working' }] };

  let active = 0;
  let refreshPeak = 0;
  let preflightPeak = 0;
  let phase: 'refresh' | 'preflight' = 'refresh';

  f.host.respond('workspace.list', { workspaces, truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  const trackedRpc = async (result: unknown) => {
    active++;
    if (phase === 'refresh') refreshPeak = Math.max(refreshPeak, active);
    else preflightPeak = Math.max(preflightPeak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return result;
  };
  f.host.respond('agents.list', ({ workspaceId }: any) => trackedRpc({
    agents: workspaceId === homeWorkspace.id
      ? [{ kind: 'terminal', terminalId: 'term_home', agent: 'codex', state: 'working' }]
      : [],
  }));
  f.host.respond('terminal.list', ({ workspaceId }: any) => trackedRpc({
    terminals: workspaceId === homeWorkspace.id ? [{ id: 'term_home', title: 'PM' }] : [],
    truncated: false,
  }));

  const clock = fakeClock();
  const worker = startTeamChatWorker(f.host.orca, { clock, cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    await f.host.request('chat.snapshot');
    assert.ok(refreshPeak >= 2 && refreshPeak <= 4, `expected refresh Host RPC peak in [2, 4], got ${refreshPeak}`);

    phase = 'preflight';
    const rejected = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id,
      targetEndpointId: 'term_home',
      expectedGen: 99,
      body: 'test concurrency cap',
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.errorCode, 'target_inactive');
    assert.ok(preflightPeak >= 2 && preflightPeak <= 4, `expected send preflight Host RPC peak in [2, 4], got ${preflightPeak}`);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('never-opened and hidden panels coalesce events without spawning CLI refreshes, and visible agent.status.changed patches known endpoints with 0 CLI calls', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_home', title: '后端', paneKey: 'tab:1' }], truncated: false });
  f.host.respond('agents.list', { agents: [{ kind: 'terminal', terminalId: 'term_home', agent: 'codex', state: 'working' }] });
  f.cliData.worktree = { worktrees: [homeCli] };
  f.cliData.terminal = { terminals: [{ handle: 'term_home', worktreeId: homeCli.id, hostId: 'local', paneKey: 'tab:1', connected: true }] };
  f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'sess-1', worktreeId: homeCli.id, hostId: 'local', paneKey: 'tab:1', state: 'working' }] };

  const cliCalls: string[][] = [];
  const clock = fakeClock();
  const worker = startTeamChatWorker(f.host.orca, {
    clock,
    runtime: { homeDir: f.homeDir },
    cli: {
      runProcess: async (file, args) => {
        cliCalls.push([...args]);
        return f.runProcess(file, args);
      },
    },
  });

  try {
    // 1. Before panel is ever seen: events do NOT trigger CLI or Host RPC storms.
    for (let i = 0; i < 30; i++) {
      await f.host.emit('agent.status.changed', { workspaceListId: homeWorkspace.id, terminalId: 'term_home', paneKey: 'tab:1', state: 'done' });
    }
    await clock.advance(10_000);
    assert.equal(cliCalls.length, 0);
    assert.equal(f.host.calls.length, 0);

    // 2. Open panel: cold snapshot hydrates once.
    const initial = await f.host.request('chat.snapshot');
    assert.equal(initial.activeChatroom.members[0].state, 'working');
    const cliAfterCold = cliCalls.length;
    const hostAfterCold = f.host.calls.length;

    // 3. 100 live agent.status.changed transitions for a known endpoint -> 0 CLI calls, 0 Host RPCs!
    for (let i = 0; i < 100; i++) {
      const nextState = i % 2 === 0 ? 'done' : 'blocked';
      await f.host.emit('agent.status.changed', {
        workspaceListId: homeWorkspace.id,
        terminalId: 'term_home',
        paneKey: 'tab:1',
        state: nextState,
      });
    }
    await clock.advance(500);
    assert.equal(cliCalls.length, cliAfterCold, 'known agent.status.changed must trigger 0 CLI calls');
    assert.equal(f.host.calls.length, hostAfterCold, 'known agent.status.changed must trigger 0 Host RPCs');
    const patched = await f.host.request('chat.snapshot');
    assert.equal(patched.activeChatroom.members[0].state, 'blocked');
    assert.equal(patched.activeChatroom.blockedCount, 1);

    // 4. Hidden panel: events coalesce without firing debounce refresh.
    await f.host.request('chat.setPanelVisible', { visible: false });
    const cliWhileHidden = cliCalls.length;
    const hostWhileHidden = f.host.calls.length;
    for (let i = 0; i < 50; i++) {
      await f.host.emit('agent.status.changed', {});
      await f.host.emit('workspace.changed', { context: null });
    }
    await clock.advance(1_000);
    assert.equal(cliCalls.length, cliWhileHidden, 'hidden panel must not run debounced CLI refreshes');
    assert.equal(f.host.calls.length, hostWhileHidden, 'hidden panel must not run debounced Host RPCs');
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('steady-state 15s poll spawns only 1 CLI call (inbox) instead of 4, and refreshes CLI metadata automatically when endpoints change', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_home', title: '后端' }], truncated: false });
  f.host.respond('agents.list', { agents: [{ kind: 'terminal', terminalId: 'term_home', agent: 'codex', state: 'working' }] });
  f.cliData.worktree = { worktrees: [homeCli] };
  f.cliData.terminal = { terminals: [{ handle: 'term_home', worktreeId: homeCli.id, hostId: 'local', connected: true }] };
  f.cliData.agent = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'sess-1', worktreeId: homeCli.id, hostId: 'local', state: 'working' }] };

  const cliCalls: string[][] = [];
  const clock = fakeClock();
  const worker = startTeamChatWorker(f.host.orca, {
    clock,
    runtime: { homeDir: f.homeDir },
    cli: {
      runProcess: async (file, args) => {
        cliCalls.push([...args]);
        return f.runProcess(file, args);
      },
    },
  });

  try {
    await f.host.request('chat.snapshot');
    cliCalls.length = 0;

    // Steady-state 15s poll: topology & endpoints unchanged -> ONLY inbox!
    await clock.advance(15_000);
    assert.deepEqual(cliCalls.map(args => args[0]), ['orchestration']);

    // New terminal appears on host -> next 15s poll automatically refreshes agent + terminal CLI metadata too!
    cliCalls.length = 0;
    f.host.respond('terminal.list', { terminals: [{ id: 'term_home', title: '后端' }, { id: 'term_new', title: '前端' }], truncated: false });
    f.cliData.terminal = { terminals: [
      { handle: 'term_home', worktreeId: homeCli.id, hostId: 'local', connected: true },
      { handle: 'term_new', worktreeId: homeCli.id, hostId: 'local', connected: true },
    ] };
    await clock.advance(15_000);
    assert.deepEqual(cliCalls.map(args => args[0]).sort(), ['agent', 'orchestration', 'terminal']);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('runtime reader filters lock/temp watch noise and reuses stat-cached parsed rosters while force:true bypasses cache', async () => {
  const f = await discoveryFixture();
  for (let i = 0; i < 20; i++) {
    await f.write(`ws_team_${String(i).padStart(2, '0')}/roster.json`, {
      ...basicRoster,
      worktree_id: `legacy-team-${i}`,
      active_pack: `pack-${i}`,
    });
  }

  let invalidations = 0;
  const reader = createRuntimeReader({ homeDir: f.homeDir }, () => { invalidations++; });
  try {
    const first = await reader.read();
    assert.equal(first.stale, false);
    assert.equal(first.teams.length, 20);
    const baselineInvalidations = invalidations;

    // Noise files (.lock, temp files, packet files) must NOT fire onInvalidate.
    await writeFile(join(f.runtimeDir, 'ws_team_00/.lock'), '{"pid":1}');
    await writeFile(join(f.runtimeDir, 'ws_team_00/.lock.reclaim-gate'), '{"pid":1}');
    await writeFile(join(f.runtimeDir, 'ws_team_00/roster.json.tmp.999'), '{}');
    await mkdir(join(f.runtimeDir, 'ws_team_00/packets'), { recursive: true });
    await writeFile(join(f.runtimeDir, 'ws_team_00/packets/pkt_1.json'), '{}');
    await delay(120);
    assert.equal(invalidations, baselineInvalidations, 'lock/tmp/packet writes must not invalidate runtime watcher');

    // Second read returns exact cached objects for unchanged teams.
    const second = await reader.read();
    assert.equal(second.teams[5].roster, first.teams[5].roster, 'unchanged roster should reuse cached object');

    // Mutating one roster updates only that entry; others keep cached object identity.
    const targetPath = join(f.runtimeDir, 'ws_team_00/roster.json');
    await writeFile(targetPath, JSON.stringify({ ...basicRoster, worktree_id: 'legacy-team-0', active_pack: 'updated-pack' }));
    await utimes(targetPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    const third = await reader.read();
    assert.equal(third.teams[0].roster.active_pack, 'updated-pack');
    assert.equal(third.teams[5].roster, first.teams[5].roster, 'other 19 rosters stay cached');

    // force: true re-parses fresh from disk (new object references).
    const forced = await reader.read({ force: true });
    assert.notEqual(forced.teams[5].roster, first.teams[5].roster);
    assert.equal(forced.teams[0].roster.active_pack, 'updated-pack');
  } finally {
    reader.dispose();
    await f.cleanup();
  }
});

test('send preflight rejects terminal send on any incomplete cliAgents/cliTerminals shape or vanished live session', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', { terminals: [{ id: 'term_home', title: '后端' }], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  const fullTerminals = { terminals: [{ handle: 'term_home', worktreeId: homeCli.id, hostId: 'local', connected: true }] };
  const fullAgents = { agents: [{ kind: 'terminal', terminalId: 'term_home', orcaSessionId: 'sess-1', worktreeId: homeCli.id, hostId: 'local' }] };
  f.cliData.terminal = fullTerminals;
  f.cliData.agent = fullAgents;
  await f.write('ws_app/roster.json', {
    ...basicRoster,
    members: {
      dev: { member_id: 'dev', seat_id: 'seat_dev', gen: 1, role: 'backend', status: 'active',
        terminal_handle: 'term_home', orca_session_id: 'sess-1', worktree_id: homeCli.id },
    },
  });

  let sendCalls = 0;
  const runProcess = async (file: string, args: readonly string[]) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sendCalls++;
      return JSON.stringify({ ok: true, result: { messageId: `sent-${sendCalls}` } });
    }
    return f.runProcess(file, args);
  };
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), cli: { runProcess }, runtime: { homeDir: f.homeDir } });
  const draft = {
    chatroomId: homeWorkspace.id,
    targetEndpointId: 'term_home',
    expectedMemberId: 'dev',
    expectedGen: 1,
    expectedOrcaSessionId: 'sess-1',
    body: 'please check',
  };
  try {
    await f.host.request('chat.snapshot');
    const badCases: Array<{ label: string; agent?: unknown; terminal?: unknown }> = [
      { label: 'agents truncated', agent: { agents: [], truncated: true }, terminal: fullTerminals },
      { label: 'agents totalCount > rows', agent: { agents: [], totalCount: 1 }, terminal: fullTerminals },
      { label: 'agents omitted local host', agent: { agents: [], hostScope: { hostIds: ['other'], omittedHostIds: ['local'] } }, terminal: fullTerminals },
      { label: 'agents hostIds missing local', agent: { agents: [], hostScope: { hostIds: ['other'] } }, terminal: fullTerminals },
      { label: 'agents malformed shape', agent: { agents: null }, terminal: fullTerminals },
      { label: 'previously live session vanished', agent: { agents: [] }, terminal: fullTerminals },
      { label: 'terminals totalCount > rows', agent: fullAgents, terminal: { terminals: [], totalCount: 2 } },
      { label: 'terminals hostIds missing local', agent: fullAgents, terminal: { terminals: [], hostScope: { hostIds: ['other'] } } },
    ];
    for (const c of badCases) {
      f.cliData.agent = c.agent;
      f.cliData.terminal = c.terminal;
      const result = await f.host.request('chat.sendMention', draft);
      assert.equal(result.ok, false, `expected reject for ${c.label}`);
      assert.equal(result.errorCode, 'target_inactive', `expected target_inactive for ${c.label}`);
    }
    assert.equal(sendCalls, 0, 'no incomplete or vanished-session send may reach CLI send');

    // Positive control: remote host omitted while target host ('local') is covered and verified live -> allowed, while global status stays truncated.
    f.cliData.terminal = { ...fullTerminals, hostScope: { hostIds: ['local'], omittedHostIds: ['offline-remote'] } };
    f.cliData.agent = { ...fullAgents, hostScope: { hostIds: ['local'], omittedHostIds: ['offline-remote'] } };
    const allowed = await f.host.request('chat.sendMention', draft);
    assert.equal(allowed.ok, true);
    assert.equal(sendCalls, 1);
    assert.equal(allowed.snapshot.truncated.status, true);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('cold-start pinned orcaSessionId requires positive live proof even when cliAgents was always empty, while unpinned plain terminals still send', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', {
    terminals: [{ id: 'term_pinned', title: 'Pinned' }, { id: 'term_plain', title: 'Plain' }],
    truncated: false,
  });
  f.cliData.worktree = { worktrees: [homeCli] };
  f.cliData.terminal = {
    terminals: [
      { handle: 'term_pinned', worktreeId: homeCli.id, hostId: 'local', connected: true },
      { handle: 'term_plain', worktreeId: homeCli.id, hostId: 'local', connected: true },
    ],
  };
  // Always empty cliAgents from cold start (e.g. agent exited before plugin opened).
  f.cliData.agent = { agents: [] };
  await f.write('ws_app/roster.json', {
    ...basicRoster,
    members: {
      dev: {
        member_id: 'dev', seat_id: 'seat_dev', gen: 1, role: 'backend', status: 'active',
        terminal_handle: 'term_pinned', orca_session_id: 'sess-1', worktree_id: homeCli.id,
      },
    },
  });

  let sendCalls = 0;
  const runProcess = async (file: string, args: readonly string[]) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sendCalls++;
      return JSON.stringify({ ok: true, result: { messageId: `sent-${sendCalls}` } });
    }
    return f.runProcess(file, args);
  };
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), cli: { runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    await f.host.request('chat.snapshot');
    // 1. Pinned orcaSessionId with empty cliAgents from cold start -> MUST reject send and focus!
    const pinnedRes = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id,
      targetEndpointId: 'term_pinned',
      expectedMemberId: 'dev',
      expectedGen: 1,
      expectedOrcaSessionId: 'sess-1',
      body: 'cold start pinned session',
    });
    assert.equal(pinnedRes.ok, false);
    assert.equal(pinnedRes.errorCode, 'target_inactive');
    assert.equal(pinnedRes.fallbackAction.canFocusTarget, false);
    const pinnedFocus = await f.host.request('chat.focusMember', { endpointId: 'term_pinned', workspaceId: homeWorkspace.id });
    assert.equal(pinnedFocus.ok, false);
    assert.equal(pinnedFocus.errorCode, 'member_unavailable');
    assert.equal(sendCalls, 0);

    // 2. Unpinned plain terminal (no orcaSessionId) -> still sends cleanly!
    const plainRes = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id,
      targetEndpointId: 'term_plain',
      body: 'plain terminal message',
    });
    assert.equal(plainRes.ok, true);
    assert.equal(sendCalls, 1);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('updateLiveEndpoints scopes pane keys by host+worktree, rejects conflicting sessions, and blocks ambiguous panes', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({
    terminals: workspaceId === homeWorkspace.id
      ? [{ id: 'term_home', title: 'Home', paneKey: 'tab:1' }]
      : [{ id: 'term_child', title: 'Child', paneKey: 'tab:1' }],
    truncated: false,
  }));
  f.cliData.worktree = { worktrees: [homeCli, { ...childCli, parentWorktreeId: homeCli.id }] };
  f.cliData.terminal = {
    terminals: [
      { handle: 'term_home', worktreeId: homeCli.id, executionHostId: 'local', tabId: 'tab', leafId: '1', connected: true },
      { handle: 'term_child', worktreeId: childCli.id, executionHostId: 'local', tabId: 'tab', leafId: '1', connected: true },
    ],
  };
  f.cliData.agent = {
    agents: [
      { kind: 'terminal', worktreeId: homeCli.id, hostId: 'local', paneKey: 'tab:1', orcaSessionId: 'sess-home' },
      { kind: 'terminal', worktreeId: childCli.id, hostId: 'local', paneKey: 'tab:1', orcaSessionId: 'sess-child' },
    ],
  };
  await f.write('ws_app/roster.json', {
    ...basicRoster,
    members: {
      home: { member_id: 'home', gen: 1, role: 'pm', status: 'active', terminal_handle: 'term_home', orca_session_id: 'sess-home', worktree_id: homeCli.id },
      child: { member_id: 'child', gen: 1, role: 'dev', status: 'active', terminal_handle: 'term_child', orca_session_id: 'sess-child', worktree_id: childCli.id },
    },
  });

  let sendCalls = 0;
  const runProcess = async (file: string, args: readonly string[]) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sendCalls++;
      return JSON.stringify({ ok: true, result: { messageId: `sent-${sendCalls}` } });
    }
    return f.runProcess(file, args);
  };
  const worker = startTeamChatWorker(f.host.orca, { clock: fakeClock(), cli: { runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    await f.host.request('chat.snapshot');
    // 1. Cross-worktree identical paneKey ('tab:1') resolves cleanly per worktree without overwriting.
    const okHome = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id, targetEndpointId: 'term_home',
      expectedMemberId: 'home', expectedGen: 1, expectedOrcaSessionId: 'sess-home', body: 'hi home',
    });
    assert.equal(okHome.ok, true);
    assert.equal(sendCalls, 1);

    // 2. Two conflicting live sessions on the same terminal must reject BOTH send and focus!
    f.cliData.agent = {
      agents: [
        { kind: 'terminal', terminalId: 'term_home', worktreeId: homeCli.id, hostId: 'local', orcaSessionId: 'sess-home' },
        { kind: 'terminal', terminalId: 'term_home', worktreeId: homeCli.id, hostId: 'local', orcaSessionId: 'sess-rogue' },
      ],
    };
    const conflict = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id, targetEndpointId: 'term_home',
      expectedMemberId: 'home', expectedGen: 1, expectedOrcaSessionId: 'sess-home', body: 'conflict',
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.errorCode, 'target_inactive');
    assert.equal(conflict.fallbackAction.canFocusTarget, false);
    const conflictFocus = await f.host.request('chat.focusMember', { endpointId: 'term_home', workspaceId: homeWorkspace.id });
    assert.equal(conflictFocus.ok, false);
    assert.equal(conflictFocus.errorCode, 'member_unavailable');
    assert.equal(sendCalls, 1);

    // 3. Unscoped ambiguous paneKey colliding across home + child blocks both terminals.
    f.cliData.agent = {
      agents: [
        { kind: 'terminal', hostId: 'local', paneKey: 'tab:1', orcaSessionId: 'sess-ambig' },
      ],
    };
    const ambig = await f.host.request('chat.sendMention', {
      chatroomId: homeWorkspace.id, targetEndpointId: 'term_child',
      expectedMemberId: 'child', expectedGen: 1, expectedOrcaSessionId: 'sess-child', body: 'ambig',
    });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.errorCode, 'target_inactive');
    assert.equal(ambig.fallbackAction.canFocusTarget, false);
    const ambigFocus = await f.host.request('chat.focusMember', { endpointId: 'term_child', workspaceId: childWorkspace.id });
    assert.equal(ambigFocus.ok, false);
    assert.equal(ambigFocus.errorCode, 'member_unavailable');
    assert.equal(sendCalls, 1);
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('tryPatchAgentStatus never patches other workspaces on unknown workspaceListId and targets ambiguous matches', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace, childWorkspace], truncated: false });
  f.host.respond('workspace.readContext', { workspaceId: homeWorkspace.id, displayName: 'Home' });
  f.host.respond('terminal.list', ({ workspaceId }: any) => ({
    terminals: workspaceId === homeWorkspace.id
      ? [{ id: 'term_home', title: 'Home', paneKey: 'tab:shared' }]
      : [{ id: 'term_child', title: 'Child', paneKey: 'tab:shared' }],
    truncated: false,
  }));
  f.host.respond('agents.list', ({ workspaceId }: any) => ({
    agents: workspaceId === homeWorkspace.id
      ? [{ kind: 'terminal', terminalId: 'term_home', paneKey: 'tab:shared', agent: 'codex', state: 'working' }]
      : [{ kind: 'terminal', terminalId: 'term_child', paneKey: 'tab:shared', agent: 'claude', state: 'working' }],
  }));
  f.cliData.worktree = { worktrees: [homeCli, { ...childCli, parentWorktreeId: homeCli.id }] };
  f.cliData.terminal = {
    terminals: [
      { handle: 'term_home', worktreeId: homeCli.id, executionHostId: 'local', paneKey: 'tab:shared', connected: true },
      { handle: 'term_child', worktreeId: childCli.id, executionHostId: 'local', paneKey: 'tab:shared', connected: true },
    ],
  };
  f.cliData.agent = {
    agents: [
      { kind: 'terminal', terminalId: 'term_home', worktreeId: homeCli.id, hostId: 'local', paneKey: 'tab:shared', orcaSessionId: 'sess-home', state: 'working' },
      { kind: 'terminal', terminalId: 'term_child', worktreeId: childCli.id, hostId: 'local', paneKey: 'tab:shared', orcaSessionId: 'sess-child', state: 'working' },
    ],
  };

  const clock = fakeClock();
  const worker = startTeamChatWorker(f.host.orca, { clock, cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const initial = await f.host.request('chat.snapshot');
    assert.equal(initial.activeChatroom.members.find((m: any) => m.endpointId === 'term_home').state, 'working');

    // 1. Explicit unknown workspaceListId MUST NOT patch term_home; must fall back to topology refresh (workspace.list).
    f.host.calls.length = 0;
    await f.host.emit('agent.status.changed', {
      workspaceListId: 'ws-unknown-new',
      terminalId: 'term_home',
      paneKey: 'tab:shared',
      state: 'done',
    });
    const beforeDebounce = await f.host.request('chat.snapshot');
    assert.equal(beforeDebounce.activeChatroom.members.find((m: any) => m.endpointId === 'term_home').state, 'working');
    await clock.advance(150);
    assert.ok(f.host.calls.some(call => call.method === 'workspace.list'), 'unknown workspaceListId must fall back to workspace.list');

    // 2. Unscoped ambiguous paneKey matching 2 active members MUST NOT patch in-place; must do targeted endpoint refresh (no workspace.list).
    f.host.calls.length = 0;
    await f.host.emit('agent.status.changed', {
      paneKey: 'tab:shared',
      state: 'blocked',
    });
    const beforeAmbigRefresh = await f.host.request('chat.snapshot');
    assert.equal(beforeAmbigRefresh.activeChatroom.members.find((m: any) => m.endpointId === 'term_home').state, 'working');
    assert.equal(beforeAmbigRefresh.activeChatroom.members.find((m: any) => m.endpointId === 'term_child').state, 'working');
    await clock.advance(150);
    assert.equal(f.host.calls.some(call => call.method === 'workspace.list'), false, 'ambiguous match on known workspaces should refresh endpoints without workspace.list');
    assert.deepEqual(
      f.host.calls.filter(call => call.method === 'agents.list').map((c: any) => c.params.workspaceId).sort(),
      [childWorkspace.id, homeWorkspace.id].sort(),
    );
  } finally {
    worker.dispose();
    await f.cleanup();
  }
});

test('mailbox caches parsed envelopes and projection across repeated snapshot/view reads for 500 messages', async () => {
  const rawMessages = Array.from({ length: 500 }, (_, i) => ({
    id: `msg-${String(i).padStart(3, '0')}`,
    from_handle: 'term_a',
    to_handle: 'term_b',
    type: 'dispatch',
    subject: `Task ${i}`,
    body: `schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_${i}\ntask_id: t${i}\n\n正文内容 ${i}`,
    created_at: new Date(Date.UTC(2026, 11, 12, 0, 0, i)).toISOString(),
    delivered_at: null,
    read: 0,
    pointer_enter_pending: 0,
  }));
  const groups: any[] = [{
    projectId: 'p1',
    projectName: 'App',
    workspaces: [{
      id: 'room-1',
      name: 'App',
      members: [
        { endpointId: 'term_a', terminalId: 'term_a', orcaSessionId: null, paneKey: null, workspaceId: 'room-1', worktreeShortName: 'main', displayName: 'PM', mentionHandle: '@main-PM', agentCli: 'codex', model: 'gpt-6', modelFamily: 'gpt', state: 'working', isRetired: false, kind: 'terminal', memberId: 'm1', gen: 1 },
        { endpointId: 'term_b', terminalId: 'term_b', orcaSessionId: null, paneKey: null, workspaceId: 'room-1', worktreeShortName: 'main', displayName: 'Dev', mentionHandle: '@main-Dev', agentCli: 'claude', model: 'claude-sonnet-4.6', modelFamily: 'claude', state: 'working', isRetired: false, kind: 'terminal', memberId: 'm2', gen: 1 },
      ],
    }],
  }];

  const mailbox = createMailbox(async () => ({ messages: rawMessages }));
  mailbox.expand(400);
  await mailbox.refresh();
  const firstAll = mailbox.allMessages(groups, 1);
  assert.equal(firstAll.length, 500);
  const firstEnvelopeRef = firstAll[10].envelope;
  // Calling allMessages & view again with same revision/groups reuses exact projection object!
  assert.equal(mailbox.allMessages(groups, 1), firstAll);
  const v = mailbox.view(groups, 'room-1', null, 1);
  assert.equal(v.messages.length, 500);

  // Sparse update: change ONLY message #0's body -> message #10 reuses cached parsed envelope reference!
  rawMessages[0] = { ...rawMessages[0], body: 'schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_0_r\n\n已更新' };
  await mailbox.refresh();
  const secondAll = mailbox.allMessages(groups, 1);
  assert.equal(secondAll[0].envelope?.kind, 'receipt');
  assert.equal(secondAll[10].envelope, firstEnvelopeRef, 'unchanged message must reuse cached parsed envelope');
});
