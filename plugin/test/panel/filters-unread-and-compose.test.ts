import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel, mountPanelToDom } from '../../panel/panel.js';

function createFakeBridge(initialSnapshot, handlers = {}) {
  const requests = [];
  const stateListeners = new Set();

  const bridge = {
    async request(name, input, options) {
      requests.push(options !== undefined ? { name, input, options } : { name, input });
      if (handlers[name]) {
        return await handlers[name](input, requests, options);
      }
      if (name === 'chat.snapshot') {
        return structuredClone(initialSnapshot);
      }
      if (name === 'chat.setWorktreeFilter') {
        return { selectedWorktreeId: input?.worktreeId ?? null };
      }
      if (name === 'chat.selectWorkspace') {
        return {
          ok: true,
          selectedWorkspaceId: input.workspaceId,
          previewMode: false,
          mainWindowSwitched: input.workspaceId !== '__unassigned__',
        };
      }
      if (name === 'chat.markRead') {
        return {
          ok: true,
          chatroomId: input.chatroomId,
          unreadCount: 0,
        };
      }
      if (name === 'chat.setPanelVisible') {
        return { visible: Boolean(input?.visible) };
      }
      throw new Error(`Unexpected bridge request: ${name}`);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onTheme() {
      return () => {};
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
  };
}

function makeMember(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeParticipant(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeMessage(overrides = {}) {
  return {
    id: 'msg_01',
    threadId: 'msg_01',
    type: 'question',
    subject: '默认主题',
    body: '默认消息正文',
    rawBody: '默认消息正文',
    envelope: null,
    sender: makeParticipant(),
    recipient: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-03',
      mentionHandle: 'feat/s05-frontend-03',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      state: 'working',
    }),
    chatroomId: 'ws-home',
    worktreeIds: ['ws-home', 'ws-feat'],
    createdAt: '2026-12-12T06:40:00Z',
    deliveredAt: '2026-12-12T06:40:01Z',
    read: false,
    pointerEnterPending: 0,
    deliveryState: 'delivered',
    ...overrides,
  };
}

function makeRoomSnapshot(messages = [], overrides = {}) {
  const pmMember = makeMember();
  const feMember = makeMember({
    endpointId: 'term_fe',
    memberId: 'mem_fe',
    seatId: 'seat_fe',
    terminalId: 'term_fe',
    orcaSessionId: 'sess_fe',
    paneKey: 'pane_fe',
    workspaceId: 'ws-feat',
    worktreeShortName: 'feat/s05',
    displayName: 'frontend-03',
    mentionHandle: 'feat/s05-frontend-03',
    agentCli: 'antigravity',
    model: 'gemini-4-neon-xhigh',
    modelFamily: 'gemini',
    role: 'frontend',
    roleTier: null,
    orgLayer: 'execution',
    state: 'working',
  });
  const beMember = makeMember({
    endpointId: 'term_be',
    memberId: 'mem_be',
    seatId: 'seat_be',
    terminalId: 'term_be',
    orcaSessionId: 'sess_be',
    paneKey: 'pane_be',
    workspaceId: 'ws-feat',
    worktreeShortName: 'feat/s05',
    displayName: 'backend-03',
    mentionHandle: 'feat/s05-backend-03',
    agentCli: 'codex',
    model: 'gpt-6.1-sol',
    modelFamily: 'gpt',
    role: 'backend',
    roleTier: null,
    orgLayer: 'execution',
    state: 'blocked',
  });
  const retiredFeMember = makeMember({
    endpointId: 'term_fe_old',
    memberId: 'mem_fe_g0',
    seatId: 'seat_fe',
    gen: 0,
    terminalId: 'term_fe_old',
    orcaSessionId: 'sess_fe_old',
    paneKey: 'pane_fe_old',
    workspaceId: 'ws-feat',
    worktreeShortName: 'feat/s05',
    displayName: 'frontend-02',
    mentionHandle: 'feat/s05-frontend-02#g0',
    agentCli: 'antigravity',
    model: 'gemini-4-neon-xhigh',
    modelFamily: 'gemini',
    role: 'frontend',
    roleTier: null,
    orgLayer: 'retired',
    state: 'retired',
    isRetired: true,
  });

  const mainRoom = {
    id: 'ws-home',
    name: 'orca-team',
    path: '/repo/orca-team',
    branch: 'refs/heads/main',
    kind: 'worktree',
    projectId: 'proj-orca',
    projectName: 'orca-team',
    hostId: 'local',
    status: 'working',
    isMainFocused: true,
    activeAgentCount: 3,
    activeMemberCount: 3,
    blockedCount: 1,
    unreadCount: 0,
    isOrcaTeam: true,
    aggregationKind: 'orca-team',
    packId: 'mattpocock',
    runtimeStale: false,
    childWorktrees: [
      {
        id: 'ws-home',
        legacyWorktreeId: null,
        name: 'orca-team',
        branch: 'refs/heads/main',
        shortBranch: 'main',
        path: '/repo/orca-team',
        kind: 'worktree',
        isHome: true,
        status: 'working',
        activeAgentCount: 1,
        isMainFocused: true,
      },
      {
        id: 'ws-feat',
        legacyWorktreeId: null,
        name: 'orca-team-feat',
        branch: 'refs/heads/feat/s05',
        shortBranch: 'feat/s05',
        path: '/repo/orca-team-feat',
        kind: 'worktree',
        isHome: false,
        status: 'blocked',
        activeAgentCount: 2,
        isMainFocused: false,
      },
    ],
    members: [pmMember, feMember, beMember, retiredFeMember],
  };

  const secondaryRoom = {
    id: 'ws-docs',
    name: 'docs-site',
    path: '/repo/docs-site',
    branch: 'refs/heads/main',
    kind: 'worktree',
    projectId: 'proj-docs',
    projectName: 'docs-site',
    hostId: 'local',
    status: 'idle',
    isMainFocused: false,
    activeAgentCount: 1,
    activeMemberCount: 1,
    blockedCount: 0,
    unreadCount: 3,
    isOrcaTeam: false,
    aggregationKind: 'standalone',
    packId: null,
    members: [
      makeMember({
        endpointId: 'term_docs',
        memberId: null,
        seatId: null,
        gen: null,
        terminalId: 'term_docs',
        workspaceId: 'ws-docs',
        worktreeShortName: 'main',
        displayName: 'docs-writer',
        mentionHandle: 'main-docs-writer',
        agentCli: 'claude',
        model: 'claude-sonnet-4.6',
        modelFamily: 'claude',
        role: null,
        orgLayer: 'unmanaged',
        state: 'idle',
        isUnmanaged: true,
      }),
    ],
  };

  return {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T06:40:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-home',
    selectedWorktreeId: null,
    activeChatroom: mainRoom,
    mailboxLimit: 100,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    viewingUnassigned: false,
    unassignedCount: 1,
    messages,
    groups: [
      { projectId: 'proj-orca', projectName: 'orca-team', workspaces: [mainRoom] },
      { projectId: 'proj-docs', projectName: 'docs-site', workspaces: [secondaryRoom] },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:40:00.000Z',
    warning: null,
    ...overrides,
  };
}

test('four-dimensional combinatorial filter combines worktree, member, keyword search, and important-only toggle with hit count, empty state, and one-click clear', async () => {
  const pureHeartbeat = makeMessage({
    id: 'msg_heartbeat',
    type: 'status',
    subject: '心跳同步',
    body: '仍在跑单元测试，无异常。',
    rawBody: '仍在跑单元测试，无异常。',
    envelope: null,
    sender: makeParticipant({
      handle: 'term_be',
      endpointId: 'term_be',
      memberId: 'mem_be',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'backend-03',
      mentionHandle: 'feat/s05-backend-03',
    }),
    recipient: makeParticipant(),
    worktreeIds: ['ws-home', 'ws-feat'],
    createdAt: '2026-12-12T06:30:00Z',
  });

  const structuredReceipt = makeMessage({
    id: 'msg_receipt',
    type: 'status',
    subject: 'Re: 工单 05 后端派工',
    body: '已停写并通过全部 Worker 测试。',
    rawBody: 'schema: orca-team/packet/v1\nkind: receipt\nphase: completed\n\n已停写并通过全部 Worker 测试。',
    envelope: {
      format: 'packet-v1',
      kind: 'receipt',
      packetId: 'receipt_be_05',
      taskId: 'team-chat',
      activeSkills: [],
      phase: 'completed',
      writesStopped: true,
      inReplyToPacket: 'pkt_s05_backend_01',
      claimedFrom: null,
      claimedTo: null,
      rawEnvelope: 'schema: orca-team/packet/v1\nkind: receipt\nphase: completed',
    },
    sender: makeParticipant({
      handle: 'term_be',
      endpointId: 'term_be',
      memberId: 'mem_be',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'backend-03',
      mentionHandle: 'feat/s05-backend-03',
    }),
    recipient: makeParticipant(),
    worktreeIds: ['ws-feat'],
    createdAt: '2026-12-12T06:32:00Z',
  });

  const decisionMsg = makeMessage({
    id: 'msg_decision',
    type: 'decision_gate',
    subject: '主分支合并门禁确认',
    body: '请确认 release-note 关键字段是否完整。',
    rawBody: '请确认 release-note 关键字段是否完整。',
    envelope: null,
    sender: makeParticipant(),
    recipient: makeParticipant(),
    worktreeIds: ['ws-home'],
    createdAt: '2026-12-12T06:33:00Z',
  });

  const feDispatch = makeMessage({
    id: 'msg_fe_dispatch',
    type: 'question',
    subject: '工单 05 前端派工',
    body: '请实现四维筛选与安全 @工作区-昵称 输入框。',
    rawBody: 'RAW_TOKEN_S05_SECRET\n请实现四维筛选与安全 @工作区-昵称 输入框。',
    envelope: {
      format: 'both',
      kind: 'dispatch',
      packetId: 'pkt_s05_frontend_01',
      taskId: 'team-chat',
      activeSkills: ['tdd'],
      phase: null,
      writesStopped: null,
      inReplyToPacket: null,
      claimedFrom: null,
      claimedTo: null,
      rawEnvelope: 'schema: orca-team/packet/v1\nkind: dispatch',
    },
    sender: makeParticipant(),
    recipient: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-03',
      mentionHandle: 'feat/s05-frontend-03',
    }),
    worktreeIds: ['ws-home', 'ws-feat'],
    createdAt: '2026-12-12T06:35:00Z',
  });

  const escalationMsg = makeMessage({
    id: 'msg_escalation',
    type: 'escalation',
    subject: '权限升级通知',
    body: '需要人工核准合并。',
    rawBody: '需要人工核准合并。',
    worktreeIds: ['ws-feat'],
    sender: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-03',
      mentionHandle: 'feat/s05-frontend-03',
    }),
    recipient: makeParticipant(),
    createdAt: '2026-12-12T06:36:00Z',
  });

  const harness = createFakeBridge(
    makeRoomSnapshot([pureHeartbeat, structuredReceipt, decisionMsg, feDispatch, escalationMsg]),
  );
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Initially all 5 messages are shown and filter bar is rendered
  const initialHtml = panel.getHtml();
  assert.match(initialHtml, /data-region="message-filters"/);
  assert.match(initialHtml, /data-matched-count="5"[^>]*data-total-count="5"/);
  assert.doesNotMatch(initialHtml, /data-action="clear-filters"/);

  // Dimension 4: important-only hides pure status heartbeat, keeps dispatch/receipt/decision_gate/escalation
  await panel.dispatch({ type: 'toggle-important-filter' });
  const importantHtml = panel.getHtml();
  assert.doesNotMatch(importantHtml, /data-message-id="msg_heartbeat"/);
  assert.match(importantHtml, /data-message-id="msg_receipt"/);
  assert.match(importantHtml, /data-message-id="msg_decision"/);
  assert.match(importantHtml, /data-message-id="msg_fe_dispatch"/);
  assert.match(importantHtml, /data-message-id="msg_escalation"/);
  assert.match(importantHtml, /data-matched-count="4"[^>]*data-total-count="5"/);
  assert.match(importantHtml, /data-action="clear-filters"/);

  // Dimension 1: combine with sub-worktree ws-feat -> drops msg_decision (ws-home only)
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-feat' });
  const wtHtml = panel.getHtml();
  assert.doesNotMatch(wtHtml, /data-message-id="msg_decision"/);
  assert.match(wtHtml, /data-message-id="msg_receipt"/);
  assert.match(wtHtml, /data-message-id="msg_fe_dispatch"/);
  assert.match(wtHtml, /data-message-id="msg_escalation"/);
  assert.match(wtHtml, /data-matched-count="3"[^>]*data-total-count="5"/);

  // Dimension 2: combine with member term_fe (matches both sender and recipient) -> drops msg_receipt (be -> pm)
  await panel.dispatch({ type: 'set-member-filter', memberEndpointId: 'term_fe' });
  const memberHtml = panel.getHtml();
  assert.doesNotMatch(memberHtml, /data-message-id="msg_receipt"/);
  assert.match(memberHtml, /data-message-id="msg_fe_dispatch"/);
  assert.match(memberHtml, /data-message-id="msg_escalation"/);
  assert.match(memberHtml, /data-matched-count="2"[^>]*data-total-count="5"/);

  // Dimension 3: combine with keyword matching rawBody/subject/mentionHandle
  await panel.dispatch({ type: 'set-keyword-filter', keyword: 'raw_token_s05_secret' });
  const kwHtml = panel.getHtml();
  assert.match(kwHtml, /data-message-id="msg_fe_dispatch"/);
  assert.doesNotMatch(kwHtml, /data-message-id="msg_escalation"/);
  assert.match(kwHtml, /data-matched-count="1"[^>]*data-total-count="5"/);

  // Non-matching keyword shows honest empty state with clear-filters button
  await panel.dispatch({ type: 'set-keyword-filter', keyword: 'definitely-no-match-xyz' });
  const emptyHtml = panel.getHtml();
  assert.match(emptyHtml, /data-empty-kind="filtered-empty"/);
  assert.match(emptyHtml, /当前筛选条件下无匹配消息/);
  assert.match(emptyHtml, /data-matched-count="0"[^>]*data-total-count="5"/);

  // One-click clear-filters resets all 4 dimensions (including worktree filter via chat.setWorktreeFilter)
  await panel.dispatch({ type: 'clear-filters' });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.setWorktreeFilter',
    input: { worktreeId: null },
  });
  const clearedHtml = panel.getHtml();
  assert.match(clearedHtml, /data-message-id="msg_heartbeat"/);
  assert.match(clearedHtml, /data-message-id="msg_decision"/);
  assert.match(clearedHtml, /data-matched-count="5"[^>]*data-total-count="5"/);
  assert.doesNotMatch(clearedHtml, /data-action="clear-filters"/);

  panel.destroy();
});

test('local unread red badges show in workspace dropdown and header trigger, and switching rooms or receiving visible messages triggers chat.markRead without touching unassigned view', async () => {
  const initialMsg = makeMessage({
    id: 'msg_init_01',
    body: '初始消息',
    createdAt: '2026-12-12T06:40:00Z',
  });
  const docsMsg = makeMessage({
    id: 'msg_docs_01',
    chatroomId: 'ws-docs',
    worktreeIds: ['ws-docs'],
    body: 'docs 聊天室最新消息',
    createdAt: '2026-12-12T06:41:00Z',
  });

  const markReadCalls = [];
  const harness = createFakeBridge(makeRoomSnapshot([initialMsg]), {
    'chat.markRead': async (input) => {
      markReadCalls.push(input);
      return {
        ok: true,
        chatroomId: input.chatroomId,
        unreadCount: 0,
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Header shows summary badge for other rooms' unread count (ws-docs has 3)
  const mountedHtml = panel.getHtml();
  assert.match(mountedHtml, /data-total-other-unread="3"/);
  assert.match(mountedHtml, /class="unread-dot"/);
  assert.equal(markReadCalls.length, 0, 'mounting room with 0 unread should not fire redundant markRead');

  // Opening dropdown highlights unread room with red badge & unread dot
  await panel.dispatch({ type: 'toggle-dropdown' });
  const menuHtml = panel.getHtml();
  assert.match(menuHtml, /has-unread/);
  assert.match(menuHtml, /data-unread-count="3"/);

  // New message arrives in active room while panel is visible -> auto calls chat.markRead with lastReadMessageId & lastReadAt
  const incomingMsg = makeMessage({
    id: 'msg_incoming_02',
    body: '刚到达的新派工消息',
    createdAt: '2026-12-12T06:42:00Z',
  });
  harness.emitState(makeRoomSnapshot([initialMsg, incomingMsg]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(markReadCalls.length, 1);
  assert.deepEqual(markReadCalls[0], {
    chatroomId: 'ws-home',
    lastReadMessageId: 'msg_incoming_02',
    lastReadAt: '2026-12-12T06:42:00Z',
  });

  // When panel is hidden, new messages do NOT call chat.markRead until panel becomes visible again
  panel.setVisible(false);
  const hiddenMsg = makeMessage({
    id: 'msg_hidden_03',
    body: '隐藏期间到达的消息',
    createdAt: '2026-12-12T06:43:00Z',
  });
  const hiddenSnap = makeRoomSnapshot([initialMsg, incomingMsg, hiddenMsg]);
  hiddenSnap.activeChatroom.unreadCount = 1;
  hiddenSnap.groups[0].workspaces[0].unreadCount = 1;
  harness.emitState(hiddenSnap);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(markReadCalls.length, 1, 'hidden panel must not call chat.markRead');

  // Becoming visible triggers catch-up markRead
  panel.setVisible(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(
    markReadCalls.some((c) => c.chatroomId === 'ws-home' && c.lastReadMessageId === 'msg_hidden_03'),
    'resuming visibility must mark unseen room messages read',
  );

  // Switching to unread business chatroom ws-docs calls chat.markRead and clears its badge
  const beforeSwitchCount = markReadCalls.length;
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(markReadCalls.length > beforeSwitchCount);
  assert.equal(markReadCalls.at(-1).chatroomId, 'ws-docs');

  // Worker pushes ws-docs messages -> marks exact latest message watermark
  const docsSnap = makeRoomSnapshot([docsMsg], {
    selectedWorkspaceId: 'ws-docs',
    activeChatroom: { ...makeRoomSnapshot().groups[1].workspaces[0], unreadCount: 0 },
  });
  docsSnap.groups[1].workspaces[0].unreadCount = 0;
  harness.emitState(docsSnap);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(
    markReadCalls.some((c) => c.chatroomId === 'ws-docs' && c.lastReadMessageId === 'msg_docs_01'),
    'entering room with messages should seal exact lastReadMessageId',
  );
  assert.doesNotMatch(panel.getHtml(), /data-total-other-unread=/);

  // Switching to __unassigned__ MUST NEVER call chat.markRead
  const countBeforeUnassigned = markReadCalls.length;
  await panel.dispatch({ type: 'select-workspace', workspaceId: '__unassigned__' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(markReadCalls.length, countBeforeUnassigned);

  // Manual mark-read action works explicitly for a business chatroom
  await panel.dispatch({ type: 'mark-read', chatroomId: 'ws-home' });
  assert.equal(markReadCalls.at(-1).chatroomId, 'ws-home');

  panel.destroy();
});

test('safe @mention autocomplete lists only active members, supports keyboard & toolbar & hover/org @TA selection, locks stable targetEndpointId, blocks @all/@全员 preserving draft, and disables compose in unassigned view', async () => {
  const sendCalls = [];
  const harness = createFakeBridge(makeRoomSnapshot([makeMessage()]), {
    'chat.sendMention': async (input) => {
      sendCalls.push(input);
      return { ok: true, messageId: 'msg_sent_01', targetEndpointId: input.targetEndpointId };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Business chatroom renders active composer (not old placeholder)
  const initialHtml = panel.getHtml();
  assert.match(initialHtml, /data-region="composer"[^>]*data-composer-mode="active"/);
  assert.match(initialHtml, /data-composer-input="body"/);
  assert.match(initialHtml, /data-action="toggle-mention-popover"/);

  // Typing "@" opens autocomplete popover with ONLY active members (retired term_fe_old excluded!)
  await panel.dispatch({ type: 'composer-input', text: '请帮我核查 @', cursorPos: 7 });
  const popHtml = panel.getHtml();
  assert.match(popHtml, /data-region="mention-popover"/);
  assert.match(popHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_pm"/);
  assert.match(popHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_fe"/);
  assert.match(popHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_be"/);
  assert.doesNotMatch(popHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_fe_old"/);

  // Keyword filtering narrows autocomplete list
  await panel.dispatch({ type: 'composer-input', text: '请帮我核查 @back', cursorPos: 11 });
  const filteredPopHtml = panel.getHtml();
  assert.match(filteredPopHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_be"/);
  assert.doesNotMatch(filteredPopHtml, /data-action="pick-mention"[^>]*data-endpoint-id="term_fe"/);

  // Keyboard navigation + confirm picks active option, strips @back trigger, and locks targetEndpointId badge
  await panel.dispatch({ type: 'mention-confirm-active' });
  const lockedHtml = panel.getHtml();
  assert.doesNotMatch(lockedHtml, /data-region="mention-popover"/);
  assert.match(lockedHtml, /data-region="selected-target"[^>]*data-target-endpoint-id="term_be"/);
  assert.match(lockedHtml, /@feat\/s05-backend-03/);
  assert.equal(panel.getState().composer.draft, '请帮我核查 ');

  // Clicking × clears locked target so user can switch target
  await panel.dispatch({ type: 'clear-mention-target' });
  assert.doesNotMatch(panel.getHtml(), /data-region="selected-target"/);

  // Toolbar "@ 成员" opens popover; arrow navigation wraps and Escape closes
  await panel.dispatch({ type: 'toggle-mention-popover' });
  assert.match(panel.getHtml(), /data-region="mention-popover"/);
  await panel.dispatch({ type: 'mention-nav', delta: 1 });
  assert.equal(panel.getState().composer.mentionActiveIndex, 1);
  await panel.dispatch({ type: 'close-mention-popover' });
  assert.doesNotMatch(panel.getHtml(), /data-region="mention-popover"/);

  // Hover card / org tree @TA quick button directly locks active member target and closes overlays
  await panel.dispatch({ type: 'show-hover-card', endpointId: 'term_fe' });
  await panel.dispatch({ type: 'mention-member', endpointId: 'term_fe', mentionHandle: '@feat/s05-frontend-03' });
  assert.equal(panel.getState().hoveredMemberEndpointId, null);
  assert.equal(panel.getState().composer.target?.endpointId, 'term_fe');
  assert.match(panel.getHtml(), /data-region="selected-target"[^>]*data-target-endpoint-id="term_fe"/);

  // Typing @all blocks send immediately, shows safety warning, preserves draft, and never calls chat.sendMention
  await panel.dispatch({ type: 'composer-input', text: '@all 请同步一下测试结果', cursorPos: 13 });
  const allBlockedHtml = panel.getHtml();
  assert.match(allBlockedHtml, /data-region="composer-safety-alert"/);
  assert.match(allBlockedHtml, /一期不支持 @all \/ @全员 群发广播/);
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(sendCalls.length, 0);
  assert.equal(panel.getState().composer.draft, '@all 请同步一下测试结果');

  // Typing @全员 also blocks send and preserves draft
  await panel.dispatch({ type: 'composer-input', text: '通知 @全员 停写', cursorPos: 9 });
  assert.match(panel.getHtml(), /data-region="composer-safety-alert"/);
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(sendCalls.length, 0);
  assert.equal(panel.getState().composer.draft, '通知 @全员 停写');

  // Switching to read-only __unassigned__ disables/hides active compose and quote actions
  await panel.dispatch({ type: 'select-workspace', workspaceId: '__unassigned__' });
  const readonlyHtml = panel.getHtml();
  assert.match(readonlyHtml, /data-region="composer"[^>]*data-composer-mode="readonly"/);
  assert.match(readonlyHtml, /只读 · 未归属消息视图不支持直接发送/);
  assert.doesNotMatch(readonlyHtml, /data-composer-input="body"/);
  assert.doesNotMatch(readonlyHtml, /data-action="send-mention"/);

  panel.destroy();
});

test('quote-reply pre-selects active counterpart, sends quote via chat.sendMention with double-submit protection, and renders deliveryHeld deferred wakeup in bubble and notice', async () => {
  const sourceMsg = makeMessage({
    id: 'msg_quote_src',
    subject: '联调字段确认',
    body: '请确认 chat.sendMention 回执里的 fallbackAction 与 deliveryHeld 字段是否完全对齐。',
    rawBody: '请确认 chat.sendMention 回执里的 fallbackAction 与 deliveryHeld 字段是否完全对齐。',
    sender: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-03',
      mentionHandle: 'feat/s05-frontend-03',
    }),
    recipient: makeParticipant(),
    createdAt: '2026-12-12T06:40:00Z',
  });

  const sentPayloads = [];
  let resolveSend = null;
  const harness = createFakeBridge(makeRoomSnapshot([sourceMsg]), {
    'chat.sendMention': (input) => new Promise((resolve) => {
      sentPayloads.push(input);
      resolveSend = resolve;
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Business message bubble renders Quote button
  assert.match(panel.getHtml(), /data-action="quote-message"[^>]*data-message-id="msg_quote_src"/);

  // Clicking Quote shows compact quote bar and pre-selects active sender (term_fe)
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_quote_src' });
  const quotedHtml = panel.getHtml();
  assert.match(quotedHtml, /data-region="composer-quote"[^>]*data-quote-message-id="msg_quote_src"/);
  assert.match(quotedHtml, /@feat\/s05-frontend-03/);
  assert.match(quotedHtml, /data-region="selected-target"[^>]*data-target-endpoint-id="term_fe"/);

  // User may freely switch to another active member (term_be) while keeping quote bar intact
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_be' });
  assert.equal(panel.getState().composer.target?.endpointId, 'term_be');
  assert.equal(panel.getState().composer.quote?.messageId, 'msg_quote_src');

  // Type draft and trigger send twice concurrently -> only 1 request fires (anti-double-submit)
  await panel.dispatch({ type: 'composer-input', text: '收到，请同步补测降级路径。', cursorPos: 13 });
  const p1 = panel.dispatch({ type: 'send-mention' });
  assert.equal(panel.getState().busy.send, true);
  assert.match(panel.getHtml(), /发送中…/);
  const p2 = panel.dispatch({ type: 'send-mention' });
  assert.equal(sentPayloads.length, 1, 'in-flight send must block duplicate submission');
  assert.deepEqual(sentPayloads[0], {
    chatroomId: 'ws-home',
    targetEndpointId: 'term_be',
    expectedMemberId: 'mem_be',
    expectedGen: 1,
    expectedOrcaSessionId: 'sess_be',
    body: '收到，请同步补测降级路径。',
    quote: {
      messageId: 'msg_quote_src',
      senderMention: '@feat/s05-frontend-03',
      excerpt: '请确认 chat.sendMention 回执里的 fallbackAction 与 deliveryHeld 字段是否完全对齐。',
    },
  });

  // Resolve with deliveryHeld: true and a snapshot containing the new message
  const heldMsg = makeMessage({
    id: 'msg_held_99',
    type: 'question',
    subject: '',
    body: '收到，请同步补测降级路径。',
    rawBody: '收到，请同步补测降级路径。',
    sender: makeParticipant({
      handle: 'user:team-chat',
      endpointId: null,
      memberId: null,
      gen: null,
      kind: 'user',
      workspaceId: null,
      worktreeShortName: null,
      displayName: '用户（Team Chat）',
      mentionHandle: '用户（Team Chat）',
    }),
    recipient: makeParticipant({
      handle: 'term_be',
      endpointId: 'term_be',
      memberId: 'mem_be',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'backend-03',
      mentionHandle: 'feat/s05-backend-03',
    }),
    createdAt: '2026-12-12T06:45:00Z',
    deliveredAt: null,
    read: false,
    pointerEnterPending: 0,
    deliveryState: 'queued',
  });
  resolveSend({
    ok: true,
    messageId: 'msg_held_99',
    targetEndpointId: 'term_be',
    targetMentionHandle: '@feat/s05-backend-03',
    deliveryHeld: true,
    warnings: [],
    snapshot: makeRoomSnapshot([sourceMsg, heldMsg]),
  });
  await Promise.all([p1, p2]);

  assert.equal(panel.getState().busy.send, false);
  assert.equal(panel.getState().composer.draft, '');
  assert.equal(panel.getState().composer.quote, null);

  const afterHtml = panel.getHtml();
  assert.match(afterHtml, /data-notice-kind="send-deferred-held"/);
  assert.match(afterHtml, /宿主已收下，暂缓唤醒（如终端繁忙或有未发输入）/);
  assert.match(afterHtml, /data-message-id="msg_held_99"[\s\S]*?data-delivery-state="deferred_held"/);
  assert.match(afterHtml, /data-message-id="msg_held_99"[\s\S]*?data-region="deferred-delivery-note"[^>]*>[\s\S]*宿主已收下，暂缓唤醒（如终端繁忙或有未发输入）/);

  panel.destroy();
});

test('send failure or rejected target preserves draft and quote intact, shows exact errorMessage, and provides one-click copy-draft-and-focus fallback', async () => {
  const sourceMsg = makeMessage({
    id: 'msg_fail_quote',
    body: '请先检查任务状态',
    rawBody: '请先检查任务状态',
  });
  const copied = [];
  const focusCalls = [];

  const harness = createFakeBridge(makeRoomSnapshot([sourceMsg]), {
    'chat.sendMention': async () => ({
      ok: false,
      targetEndpointId: 'term_be',
      errorCode: 'target_retired',
      errorMessage: '目标成员 feat/s05-backend-03 已退场或终端已关闭，宿主拒绝投递',
      fallbackAction: {
        canCopyDraft: true,
        canFocusTarget: true,
        targetEndpointId: 'term_be',
        workspaceId: 'ws-feat',
      },
    }),
    'chat.focusMember': async (input) => {
      focusCalls.push(input);
      return {
        ok: true,
        focused: true,
        degraded: false,
        kind: 'terminal',
        workspaceId: input.workspaceId,
        exitedPreviewMode: false,
        toast: null,
      };
    },
  });

  const panel = createTeamChatPanel({
    bridge: harness.bridge,
    clipboard: {
      async writeText(text) {
        copied.push(text);
      },
    },
  });
  await panel.mount();

  await panel.dispatch({ type: 'quote-message', messageId: 'msg_fail_quote' });
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_be' });
  await panel.dispatch({ type: 'composer-input', text: '重要草稿：请补充 protocol.ts 类型导出', cursorPos: 26 });
  await panel.dispatch({ type: 'send-mention' });

  // Draft and quote MUST remain intact
  assert.equal(panel.getState().composer.draft, '重要草稿：请补充 protocol.ts 类型导出');
  assert.equal(panel.getState().composer.quote?.messageId, 'msg_fail_quote');

  const errHtml = panel.getHtml();
  assert.match(errHtml, /data-region="composer-send-error"/);
  assert.match(errHtml, /目标成员 feat\/s05-backend-03 已退场或终端已关闭，宿主拒绝投递/);
  assert.match(errHtml, /data-action="fallback-copy-focus"/);
  assert.match(errHtml, /复制草稿并跳转聚焦目标/);

  // Clicking fallback copies full draft AND calls chat.focusMember
  await panel.dispatch({ type: 'fallback-copy-focus' });
  assert.deepEqual(copied, ['重要草稿：请补充 protocol.ts 类型导出']);
  assert.deepEqual(focusCalls, [{ endpointId: 'term_be', workspaceId: 'ws-feat' }]);
  assert.match(panel.getHtml(), /已复制草稿/);

  panel.destroy();
});

test('mountPanelToDom delegates filter input/change, quote click, @mention keyboard navigation (ArrowDown/Enter/Tab/Escape), Enter-to-send vs Shift+Enter, outside-click close, and cleans up all listeners', async () => {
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
      for (const fn of [...(rootListeners.get(type) ?? [])]) fn(event);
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
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  function makeEl(attrs = {}, { value = '', selectionStart = null, matches = [] } = {}) {
    const matchSet = new Set(matches);
    const el = {
      value,
      selectionStart: selectionStart ?? value.length,
      dataset: Object.fromEntries(
        Object.entries(attrs).map(([k, v]) => [
          k.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()),
          v,
        ]),
      ),
      getAttribute(name) {
        return attrs[name] ?? null;
      },
      closest(selector) {
        if (matchSet.has(selector)) return el;
        if (selector === '[data-action]' && attrs['data-action']) return el;
        if (selector === '[data-filter-input]' && attrs['data-filter-input']) return el;
        if (selector === '[data-filter-select]' && attrs['data-filter-select']) return el;
        if (selector === '[data-composer-input]' && attrs['data-composer-input']) return el;
        return null;
      },
    };
    return el;
  }

  const msgA = makeMessage({ id: 'msg_dom_a', subject: '筛选命中项', body: '唯一关键字 ALPHA_KEY' });
  const msgB = makeMessage({ id: 'msg_dom_b', subject: '另一条消息', body: '无关内容 BETA_KEY' });
  const sendCalls = [];

  const harness = createFakeBridge(makeRoomSnapshot([msgA, msgB]), {
    'chat.sendMention': async (input) => {
      sendCalls.push(input);
      return {
        ok: true,
        messageId: 'msg_dom_sent',
        targetEndpointId: input.targetEndpointId,
        targetMentionHandle: '@feat/s05-frontend-03',
        deliveryHeld: false,
      };
    },
  });

  const mounted = mountPanelToDom({ root, bridge: harness.bridge, doc });
  await mounted.ready;

  // Delegated keyword search input filters messages immediately
  root.emit('input', {
    target: makeEl({ 'data-filter-input': 'keyword' }, { value: 'ALPHA_KEY' }),
  });
  assert.match(root.innerHTML, /data-message-id="msg_dom_a"/);
  assert.doesNotMatch(root.innerHTML, /data-message-id="msg_dom_b"/);

  // Delegated clear-filters restores all messages
  root.emit('click', { target: makeEl({ 'data-action': 'clear-filters' }) });
  assert.match(root.innerHTML, /data-message-id="msg_dom_b"/);

  // Delegated member select change filters by member
  root.emit('change', {
    target: makeEl({ 'data-filter-select': 'member' }, { value: 'term_be' }),
  });
  assert.match(root.innerHTML, /data-empty-kind="filtered-empty"/);
  root.emit('click', { target: makeEl({ 'data-action': 'clear-filters' }) });

  // Delegated composer "@" input opens mention popover -> ArrowDown -> Tab confirms second active member (term_fe)
  const composerEl = makeEl({ 'data-composer-input': 'body' }, { value: '请核对 @', selectionStart: 5, matches: ['.tc-composer'] });
  root.emit('input', { target: composerEl });
  assert.match(root.innerHTML, /data-region="mention-popover"/);

  let prevented = 0;
  root.emit('keydown', {
    key: 'ArrowDown',
    target: composerEl,
    preventDefault() { prevented += 1; },
  });
  root.emit('keydown', {
    key: 'Tab',
    target: composerEl,
    preventDefault() { prevented += 1; },
  });
  assert.equal(prevented, 2);
  assert.doesNotMatch(root.innerHTML, /data-region="mention-popover"/);
  assert.match(root.innerHTML, /data-region="selected-target"[^>]*data-target-endpoint-id="term_fe"/);

  // Shift+Enter does NOT submit; Enter without Shift submits via chat.sendMention
  const readyComposerEl = makeEl({ 'data-composer-input': 'body' }, { value: '请核对接口契约', matches: ['.tc-composer'] });
  root.emit('input', { target: readyComposerEl });
  root.emit('keydown', {
    key: 'Enter',
    shiftKey: true,
    target: readyComposerEl,
    preventDefault() { prevented += 1; },
  });
  assert.equal(sendCalls.length, 0);

  root.emit('keydown', {
    key: 'Enter',
    shiftKey: false,
    target: readyComposerEl,
    preventDefault() { prevented += 1; },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].targetEndpointId, 'term_fe');
  assert.equal(sendCalls[0].body, '请核对接口契约');

  // Outside click closes open mention popover
  root.emit('click', { target: makeEl({ 'data-action': 'toggle-mention-popover' }, { matches: ['.tc-composer'] }) });
  assert.match(root.innerHTML, /data-region="mention-popover"/);
  root.emit('click', { target: makeEl({}, { matches: [] }) });
  assert.doesNotMatch(root.innerHTML, /data-region="mention-popover"/);

  // Destroy cleans up all new DOM listeners
  mounted.destroy();
  assert.equal(root.listenerCount('click'), 0);
  assert.equal(root.listenerCount('input'), 0);
  assert.equal(root.listenerCount('change'), 0);
  assert.equal(root.listenerCount('keydown'), 0);
  assert.equal(root.listenerCount('compositionstart'), 0);
  assert.equal(root.listenerCount('compositionend'), 0);
  assert.equal(doc.listenerCount('keydown'), 0);
});

test('composer and filters escape untrusted XSS payloads, avoid false-positive @all blocks on @alice, and degrade safely on thrown bridge send errors', async () => {
  const xssMsg = makeMessage({
    id: 'msg_xss_quote',
    body: '<img src=x onerror=alert(1)> 正常说明',
    rawBody: '<img src=x onerror=alert(1)> 正常说明',
  });
  const sendCalls = [];
  const harness = createFakeBridge(makeRoomSnapshot([xssMsg]), {
    'chat.sendMention': async (input) => {
      sendCalls.push(input);
      throw new Error('bridge rejected <script>boom()</script>');
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Untrusted search keyword is escaped in rendered HTML
  await panel.dispatch({ type: 'set-keyword-filter', keyword: '"><script>evil()</script>' });
  assert.doesNotMatch(panel.getHtml(), /<script>evil\(\)<\/script>/);
  await panel.dispatch({ type: 'clear-filters' });

  // Quote XSS message and draft containing @alice (must NOT be falsely blocked as @all)
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_xss_quote' });
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_fe' });
  await panel.dispatch({ type: 'composer-input', text: '抄送 @alice 与 user@all.example 请核查', cursorPos: 30 });
  assert.doesNotMatch(panel.getHtml(), /data-region="composer-safety-alert"/);
  assert.doesNotMatch(panel.getHtml(), /<img src=x/);

  // Thrown send error preserves draft + quote, escapes errorMessage, and renders fallback button
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(sendCalls.length, 1);
  assert.equal(panel.getState().composer.draft, '抄送 @alice 与 user@all.example 请核查');
  assert.equal(panel.getState().composer.quote?.messageId, 'msg_xss_quote');
  const html = panel.getHtml();
  assert.match(html, /data-region="composer-send-error"/);
  assert.match(html, /&lt;script&gt;boom\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>boom\(\)<\/script>/);
  assert.match(html, /data-action="fallback-copy-focus"/);

  panel.destroy();
});

test('chat.sendMention carries selected member credentials (memberId, gen, orcaSessionId) including null fields for unmanaged targets', async () => {
  const unmanagedMember = makeMember({
    endpointId: 'term_unmanaged_01',
    memberId: null,
    seatId: null,
    gen: null,
    terminalId: 'term_unmanaged_01',
    orcaSessionId: null,
    workspaceId: 'ws-home',
    worktreeShortName: 'main',
    displayName: 'manual-cli',
    mentionHandle: 'main-manual-cli',
    orgLayer: 'unmanaged',
    isUnmanaged: true,
  });
  const gen2Member = makeMember({
    endpointId: 'term_fe_g2',
    memberId: 'mem_fe_g2',
    seatId: 'seat_fe',
    gen: 2,
    terminalId: 'term_fe_g2',
    orcaSessionId: 'sess_fe_g2',
    workspaceId: 'ws-feat',
    worktreeShortName: 'feat/s05',
    displayName: 'frontend-04',
    mentionHandle: 'feat/s05-frontend-04',
    orgLayer: 'execution',
  });
  const snap = makeRoomSnapshot([]);
  snap.activeChatroom.members.push(unmanagedMember, gen2Member);

  const sentPayloads = [];
  const harness = createFakeBridge(snap, {
    'chat.sendMention': async (input) => {
      sentPayloads.push(input);
      return { ok: true, messageId: `msg_${sentPayloads.length}`, targetEndpointId: input.targetEndpointId };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Managed gen 2 member carries exact expectedMemberId / expectedGen / expectedOrcaSessionId
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_fe_g2' });
  await panel.dispatch({ type: 'composer-input', text: '核对第二代凭据', cursorPos: 7 });
  await panel.dispatch({ type: 'send-mention' });

  // Unmanaged member carries explicit null credentials
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_unmanaged_01' });
  await panel.dispatch({ type: 'composer-input', text: '核对手开成员凭据', cursorPos: 8 });
  await panel.dispatch({ type: 'send-mention' });

  assert.equal(sentPayloads.length, 2);
  assert.deepEqual(sentPayloads[0], {
    chatroomId: 'ws-home',
    targetEndpointId: 'term_fe_g2',
    expectedMemberId: 'mem_fe_g2',
    expectedGen: 2,
    expectedOrcaSessionId: 'sess_fe_g2',
    body: '核对第二代凭据',
  });
  assert.deepEqual(sentPayloads[1], {
    chatroomId: 'ws-home',
    targetEndpointId: 'term_unmanaged_01',
    expectedMemberId: null,
    expectedGen: null,
    expectedOrcaSessionId: null,
    body: '核对手开成员凭据',
  });
  // chat.sendMention must pass 45s timeoutMs option to bridge.request
  const sendRequests = harness.requests.filter((r) => r.name === 'chat.sendMention');
  assert.equal(sendRequests.length, 2);
  assert.deepEqual(sendRequests[0].options, { timeoutMs: 45_000 });
  assert.deepEqual(sendRequests[1].options, { timeoutMs: 45_000 });

  panel.destroy();
});

test('host delivered/read states override deferredHeldMessageIds and applySnapshot prunes reconciled IDs permanently', async () => {
  const userSender = makeParticipant({
    handle: 'user:team-chat',
    endpointId: null,
    memberId: null,
    gen: null,
    kind: 'user',
    workspaceId: null,
    worktreeShortName: null,
    displayName: '用户（Team Chat）',
    mentionHandle: '用户（Team Chat）',
  });
  const queuedHeldMsg = makeMessage({
    id: 'msg_held_reconcile',
    sender: userSender,
    body: '等待宿主投递对账',
    rawBody: '等待宿主投递对账',
    createdAt: '2026-12-12T06:45:00Z',
    deliveredAt: null,
    read: false,
    pointerEnterPending: 0,
    deliveryState: 'queued',
  });
  const alreadyReadMsg = makeMessage({
    id: 'msg_held_already_read',
    sender: userSender,
    body: '回执内已读消息',
    rawBody: '回执内已读消息',
    createdAt: '2026-12-12T06:46:00Z',
    deliveredAt: '2026-12-12T06:46:01Z',
    read: true,
    pointerEnterPending: 0,
    deliveryState: 'read',
  });

  let sendCount = 0;
  const harness = createFakeBridge(makeRoomSnapshot([]), {
    'chat.sendMention': async () => {
      sendCount += 1;
      if (sendCount === 1) {
        return {
          ok: true,
          messageId: 'msg_held_reconcile',
          targetEndpointId: 'term_be',
          deliveryHeld: true,
          snapshot: makeRoomSnapshot([queuedHeldMsg]),
        };
      }
      return {
        ok: true,
        messageId: 'msg_held_already_read',
        targetEndpointId: 'term_be',
        deliveryHeld: true,
        snapshot: makeRoomSnapshot([queuedHeldMsg, alreadyReadMsg]),
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // First send is held and neither delivered nor read -> shows deferred_held
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_be' });
  await panel.dispatch({ type: 'composer-input', text: '等待宿主投递对账', cursorPos: 8 });
  await panel.dispatch({ type: 'send-mention' });
  assert.match(panel.getHtml(), /data-message-id="msg_held_reconcile"[\s\S]*?data-delivery-state="deferred_held"/);

  // Second send returns deliveryHeld: true, but snapshot already confirms read: true -> host read MUST win immediately
  await panel.dispatch({ type: 'composer-input', text: '回执内已读消息', cursorPos: 7 });
  await panel.dispatch({ type: 'send-mention' });
  assert.match(panel.getHtml(), /data-message-id="msg_held_already_read"[\s\S]*?data-delivery-state="read"/);
  assert.doesNotMatch(panel.getHtml(), /data-message-id="msg_held_already_read"[\s\S]*?data-region="deferred-delivery-note"/);

  // Host later confirms deliveredAt on msg_held_reconcile -> transitions to delivered and prunes deferredHeldMessageIds
  const deliveredMsg = {
    ...queuedHeldMsg,
    deliveredAt: '2026-12-12T06:47:00Z',
    deliveryState: 'delivered',
  };
  harness.emitState(makeRoomSnapshot([deliveredMsg, alreadyReadMsg], { lastRefreshedAt: '2026-12-12T06:47:00.000Z' }));
  const afterDeliveredHtml = panel.getHtml();
  assert.match(afterDeliveredHtml, /data-message-id="msg_held_reconcile"[\s\S]*?data-delivery-state="delivered"/);
  assert.doesNotMatch(afterDeliveredHtml, /data-message-id="msg_held_reconcile"[\s\S]*?data-region="deferred-delivery-note"/);

  // Even if a subsequent snapshot omits deliveredAt (queued), pruned ID must NOT regress back to deferred_held
  harness.emitState(makeRoomSnapshot([queuedHeldMsg, alreadyReadMsg], { lastRefreshedAt: '2026-12-12T06:48:00.000Z' }));
  assert.match(panel.getHtml(), /data-message-id="msg_held_reconcile"[\s\S]*?data-delivery-state="queued"/);

  panel.destroy();
});

test('delayed chat.markRead receipt never rolls back workspace navigation or worktree filter and only merges target unreadCount', async () => {
  const initialSnap = makeRoomSnapshot([makeMessage()], { stateRevision: 10 });
  initialSnap.activeChatroom.unreadCount = 2;
  initialSnap.groups[0].workspaces[0].unreadCount = 2;
  initialSnap.groups[1].workspaces[0].unreadCount = 5;

  let resolveHomeMarkRead = null;
  const harness = createFakeBridge(initialSnap, {
    'chat.markRead': (input) => {
      if (input.chatroomId === 'ws-home') {
        return new Promise((resolve) => {
          resolveHomeMarkRead = resolve;
        });
      }
      return Promise.resolve({ ok: true, chatroomId: input.chatroomId, unreadCount: 0 });
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Mount triggered auto markRead for ws-home (which had unreadCount: 2); keep it pending
  assert.ok(resolveHomeMarkRead, 'initial unread room should start chat.markRead');

  // While ws-home markRead is in flight, user switches to ws-docs
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');

  // Delayed ws-home markRead resolves with a snapshot still pointing at ws-home and higher revision
  const delayedHomeSnapshot = makeRoomSnapshot([makeMessage()], {
    stateRevision: 11,
    selectedWorkspaceId: 'ws-home',
    lastRefreshedAt: '2026-12-12T06:50:00.000Z',
  });
  delayedHomeSnapshot.activeChatroom.unreadCount = 0;
  delayedHomeSnapshot.groups[0].workspaces[0].unreadCount = 0;
  resolveHomeMarkRead({
    ok: true,
    chatroomId: 'ws-home',
    unreadCount: 0,
    snapshot: delayedHomeSnapshot,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Navigation MUST remain on ws-docs, NOT roll back to ws-home; ws-home unreadCount merged to 0
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');
  const wsHome = panel.getState().snapshot.groups[0].workspaces[0];
  assert.equal(wsHome.unreadCount, 0);

  // Also verify stateRevision ordering rejects older stateRevision even if lastRefreshedAt is newer
  harness.emitState(makeRoomSnapshot([makeMessage()], {
    stateRevision: 20,
    selectedWorkspaceId: 'ws-docs',
    lastRefreshedAt: '2026-12-12T06:50:00.000Z',
  }));
  assert.equal(panel.getState().snapshot.stateRevision, 20);
  harness.emitState(makeRoomSnapshot([makeMessage()], {
    stateRevision: 19,
    selectedWorkspaceId: 'ws-home',
    lastRefreshedAt: '2026-12-12T06:59:00.000Z',
  }));
  assert.equal(panel.getState().snapshot.stateRevision, 20);
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');

  panel.destroy();
});

test('failed workspace switch preserves draft, quote, target, sendError, filters, and org tree; successful switch hydrates omitted members', async () => {
  const sourceMsg = makeMessage({ id: 'msg_keep_quote', body: '切房失败不得丢失引用' });
  const slimSnap = makeRoomSnapshot([sourceMsg], { stateRevision: 3 });
  // Simulate backend slim groups: non-active rooms in groups[].workspaces[] omit `members` while activeChatroom keeps them
  const docsMembers = structuredClone(slimSnap.groups[1].workspaces[0].members);
  slimSnap.groups[0].workspaces[0] = { ...slimSnap.groups[0].workspaces[0] };
  slimSnap.groups[1].workspaces[0] = { ...slimSnap.groups[1].workspaces[0] };
  delete slimSnap.groups[0].workspaces[0].members;
  delete slimSnap.groups[1].workspaces[0].members;

  const docsHydratedSnap = makeRoomSnapshot([], {
    stateRevision: 4,
    selectedWorkspaceId: 'ws-docs',
    activeChatroom: { ...slimSnap.groups[1].workspaces[0], members: docsMembers, unreadCount: 0 },
  });
  docsHydratedSnap.groups[0].workspaces[0] = { ...docsHydratedSnap.groups[0].workspaces[0] };
  docsHydratedSnap.groups[1].workspaces[0] = { ...docsHydratedSnap.groups[1].workspaces[0] };
  delete docsHydratedSnap.groups[0].workspaces[0].members;
  delete docsHydratedSnap.groups[1].workspaces[0].members;

  let selectMode = 'fail_ok_false';
  let snapshotFetches = 0;
  const harness = createFakeBridge(slimSnap, {
    'chat.snapshot': async () => {
      snapshotFetches += 1;
      return structuredClone(snapshotFetches === 1 ? slimSnap : docsHydratedSnap);
    },
    'chat.sendMention': async () => ({
      ok: false,
      targetEndpointId: 'term_be',
      errorCode: 'target_inactive',
      errorMessage: '目标已退场，请保留草稿',
    }),
    'chat.selectWorkspace': async ({ workspaceId }) => {
      if (selectMode === 'fail_ok_false') {
        return {
          ok: false,
          selectedWorkspaceId: 'ws-home',
          previewMode: false,
          mainWindowSwitched: false,
          error: 'host rejected switch',
        };
      }
      if (selectMode === 'throw_error') {
        throw new Error('bridge timeout during switch');
      }
      return {
        ok: true,
        selectedWorkspaceId: workspaceId,
        previewMode: false,
        mainWindowSwitched: true,
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Populate composer (draft, quote, target, sendError), filters, and orgTree/retiredSection states
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_keep_quote' });
  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_be' });
  await panel.dispatch({ type: 'composer-input', text: '绝不能丢失的草稿正文', cursorPos: 10 });
  await panel.dispatch({ type: 'send-mention' });
  await panel.dispatch({ type: 'set-member-filter', memberEndpointId: 'term_fe' });
  await panel.dispatch({ type: 'set-keyword-filter', keyword: '重要关键字' });
  await panel.dispatch({ type: 'toggle-important-filter' });
  await panel.dispatch({ type: 'toggle-org-tree' });
  await panel.dispatch({ type: 'toggle-retired-section' });

  // 1. selectWorkspace returns ok: false -> EVERY state must remain intact
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  let st = panel.getState();
  assert.equal(st.snapshot.selectedWorkspaceId, 'ws-home');
  assert.equal(st.composer.draft, '绝不能丢失的草稿正文');
  assert.equal(st.composer.quote?.messageId, 'msg_keep_quote');
  assert.equal(st.composer.target?.endpointId, 'term_be');
  assert.equal(st.composer.sendError?.errorCode, 'target_inactive');
  assert.equal(st.filters.memberEndpointId, 'term_fe');
  assert.equal(st.filters.keyword, '重要关键字');
  assert.equal(st.filters.importantOnly, true);
  assert.equal(st.orgTreeOpen, true);
  assert.equal(st.retiredSectionOpen, true);
  assert.match(st.notice?.text || '', /host rejected switch/);

  // 2. selectWorkspace throws -> EVERY state must STILL remain intact
  selectMode = 'throw_error';
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  st = panel.getState();
  assert.equal(st.composer.draft, '绝不能丢失的草稿正文');
  assert.equal(st.composer.quote?.messageId, 'msg_keep_quote');
  assert.equal(st.composer.target?.endpointId, 'term_be');
  assert.equal(st.composer.sendError?.errorCode, 'target_inactive');
  assert.equal(st.filters.memberEndpointId, 'term_fe');
  assert.equal(st.filters.keyword, '重要关键字');
  assert.equal(st.filters.importantOnly, true);
  assert.equal(st.orgTreeOpen, true);
  assert.equal(st.retiredSectionOpen, true);
  assert.match(st.notice?.text || '', /bridge timeout during switch/);

  // 3. selectWorkspace succeeds -> resets room-scoped states AND triggers lightweight chat.snapshot to hydrate omitted members
  selectMode = 'succeed';
  const fetchesBefore = snapshotFetches;
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  st = panel.getState();
  assert.equal(st.snapshot.selectedWorkspaceId, 'ws-docs');
  assert.equal(st.composer.draft, '');
  assert.equal(st.composer.quote, null);
  assert.equal(st.composer.target, null);
  assert.equal(st.composer.sendError, null);
  assert.equal(st.filters.memberEndpointId, null);
  assert.equal(st.filters.keyword, '');
  assert.equal(st.filters.importantOnly, false);
  assert.equal(st.orgTreeOpen, false);
  assert.equal(st.retiredSectionOpen, false);
  assert.equal(snapshotFetches, fetchesBefore + 1, 'switching to a room without members must hydrate via lightweight chat.snapshot');
  assert.ok(Array.isArray(st.snapshot.activeChatroom?.members), 'activeChatroom.members must be hydrated');
  assert.equal(st.snapshot.activeChatroom.members[0]?.endpointId, 'term_docs');

  panel.destroy();
});

test('R2-L1: quoting unknown/null-endpoint or memberId/gen-conflicting message leaves defaultTarget null instead of pre-selecting replacement member', async () => {
  const userPart = makeParticipant({
    handle: 'user:team-chat',
    endpointId: null,
    memberId: null,
    gen: null,
    kind: 'user',
    workspaceId: null,
    worktreeShortName: null,
    displayName: '用户（Team Chat）',
    mentionHandle: '用户（Team Chat）',
  });

  // Historical message with explicit unknown sender whose bare handle matches live gen2 term_fe
  const unknownSenderMsg = makeMessage({
    id: 'msg_quote_unknown_sender',
    body: '旧会话冲突发件人消息',
    sender: {
      handle: 'term_fe',
      endpointId: null,
      memberId: null,
      gen: null,
      kind: 'unknown',
      workspaceId: null,
      worktreeShortName: null,
      displayName: 'term_fe',
      mentionHandle: '',
      agentCli: null,
      model: null,
      modelFamily: 'default',
      state: 'idle',
      isRetired: false,
    },
    recipient: userPart,
  });

  // User message addressed to explicit unknown recipient on reused handle term_fe
  const unknownRecipientMsg = makeMessage({
    id: 'msg_quote_unknown_recipient',
    body: '发给已冲突旧端点的用户消息',
    sender: userPart,
    recipient: {
      handle: 'term_fe',
      endpointId: null,
      memberId: null,
      gen: null,
      kind: 'unknown',
      workspaceId: null,
      worktreeShortName: null,
      displayName: 'term_fe',
      mentionHandle: '@term_fe',
      agentCli: null,
      model: null,
      modelFamily: 'default',
      state: 'idle',
      isRetired: false,
    },
  });

  // Historical message where endpointId matches live term_fe, but memberId & gen differ from live gen2
  const genMismatchMsg = makeMessage({
    id: 'msg_quote_gen_mismatch',
    body: '第一代前端遗留消息',
    sender: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe_g1',
      gen: 1,
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-01',
      mentionHandle: 'feat/s05-frontend-01#g1',
    }),
    recipient: userPart,
  });

  // Historical message where memberId is null, endpointId matches live term_fe, but gen differs (gen 1 vs live gen 2)
  const genOnlyMismatchMsg = makeMessage({
    id: 'msg_quote_gen_only_mismatch',
    body: '仅代次不一致的历史消息',
    sender: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: null,
      gen: 1,
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s05',
      displayName: 'frontend-01',
      mentionHandle: 'feat/s05-frontend-01#g1',
    }),
    recipient: userPart,
  });

  const snap = makeRoomSnapshot([
    unknownSenderMsg,
    unknownRecipientMsg,
    genMismatchMsg,
    genOnlyMismatchMsg,
  ]);
  // Live term_fe is gen 2 successor
  snap.activeChatroom.members[1] = {
    ...snap.activeChatroom.members[1],
    endpointId: 'term_fe',
    terminalId: 'term_fe',
    memberId: 'mem_fe_g2',
    gen: 2,
    displayName: 'frontend-gen2',
    mentionHandle: 'feat/s05-frontend-gen2#g2',
  };

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // 1. Unknown sender -> target remains null and quote label stays @term_fe (NOT gen2 handle)
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_quote_unknown_sender' });
  assert.equal(panel.getState().composer.target, null);
  assert.equal(panel.getState().composer.quote?.senderMention, '@term_fe');

  // 2. Unknown recipient -> target remains null
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_quote_unknown_recipient' });
  assert.equal(panel.getState().composer.target, null);

  // 3. Explicit memberId/gen mismatch on same endpointId -> target remains null
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_quote_gen_mismatch' });
  assert.equal(panel.getState().composer.target, null);

  // 4. Explicit gen-only mismatch on same endpointId -> target remains null
  await panel.dispatch({ type: 'quote-message', messageId: 'msg_quote_gen_only_mismatch' });
  assert.equal(panel.getState().composer.target, null);

  panel.destroy();
});

test('Spec-S2: chat.sendMention success renders non-empty result.warnings as warn notice for both normal and deliveryHeld sends', async () => {
  const antiResendWarning = '消息已发送，聊天记录暂未刷新，请稍后刷新查看；无需重复发送。';
  let callIndex = 0;
  const harness = createFakeBridge(makeRoomSnapshot([]), {
    'chat.sendMention': async (input) => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          ok: true,
          messageId: 'msg_warn_normal',
          targetEndpointId: input.targetEndpointId,
          targetMentionHandle: '@feat/s05-backend-03',
          deliveryHeld: false,
          warnings: ['  ', antiResendWarning, antiResendWarning, null],
        };
      }
      if (callIndex === 2) {
        return {
          ok: true,
          messageId: 'msg_warn_held',
          targetEndpointId: input.targetEndpointId,
          targetMentionHandle: '@feat/s05-backend-03',
          deliveryHeld: true,
          warnings: [antiResendWarning],
        };
      }
      return {
        ok: true,
        messageId: 'msg_clean_ok',
        targetEndpointId: input.targetEndpointId,
        targetMentionHandle: '@feat/s05-backend-03',
        deliveryHeld: false,
        warnings: ['', '   '],
      };
    },
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  await panel.dispatch({ type: 'pick-mention', endpointId: 'term_be' });

  // 1. deliveryHeld: false + non-empty warnings -> tone: 'warn' showing anti-resend text (deduped)
  await panel.dispatch({ type: 'composer-input', text: '测试发后刷新失败提示', cursorPos: 10 });
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(panel.getState().notice?.tone, 'warn');
  const html1 = panel.getHtml();
  assert.match(html1, /data-region="notice"[^>]*data-notice-tone="warn"/);
  assert.match(html1, /消息已发送，聊天记录暂未刷新，请稍后刷新查看；无需重复发送。/);
  assert.equal(
    panel.getState().notice.text.split(antiResendWarning).length - 1,
    1,
    'duplicate warnings should not be repeated',
  );

  // 2. deliveryHeld: true + extra warning -> tone: 'warn', kind: 'send-deferred-held', shows BOTH held & extra warning
  await panel.dispatch({ type: 'composer-input', text: '测试暂缓且刷新失败提示', cursorPos: 11 });
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(panel.getState().notice?.tone, 'warn');
  assert.equal(panel.getState().notice?.kind, 'send-deferred-held');
  const html2 = panel.getHtml();
  assert.match(html2, /data-notice-kind="send-deferred-held"/);
  assert.match(html2, /宿主已收下，暂缓唤醒/);
  assert.match(html2, /消息已发送，聊天记录暂未刷新，请稍后刷新查看；无需重复发送。/);

  // 3. deliveryHeld: false + whitespace-only warnings -> normal done notice
  await panel.dispatch({ type: 'composer-input', text: '测试正常发送无告警', cursorPos: 9 });
  await panel.dispatch({ type: 'send-mention' });
  assert.equal(panel.getState().notice?.tone, 'done');
  assert.equal(panel.getState().notice?.kind, 'send-ok');

  panel.destroy();
});

test('Spec-S5b: delayed chat.markRead receipt never overwrites previewMode or focus state when toggle-preview or focus-member ran in flight', async () => {
  const initialSnap = makeRoomSnapshot([makeMessage()], {
    stateRevision: 10,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
  });
  initialSnap.activeChatroom.unreadCount = 3;
  initialSnap.groups[0].workspaces[0].unreadCount = 3;

  const markReadResolvers = [];
  const harness = createFakeBridge(initialSnap, {
    'chat.markRead': () => new Promise((resolve) => {
      markReadResolvers.push(resolve);
    }),
    'chat.setPreviewMode': async ({ enabled }) => ({
      previewMode: enabled,
      mainWorkspaceId: 'ws-home',
      mainWorkspaceName: 'orca-team',
    }),
    'chat.focusMember': async ({ workspaceId }) => ({
      ok: true,
      focused: true,
      degraded: false,
      kind: 'terminal',
      workspaceId: workspaceId || 'ws-feat',
      exitedPreviewMode: true,
      toast: '已退出仅预览模式并聚焦目标终端',
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Case 1: Initial auto markRead is in flight while user toggles previewMode ON
  assert.equal(markReadResolvers.length, 1);
  await panel.dispatch({ type: 'toggle-preview' });
  assert.equal(panel.getState().snapshot.previewMode, true);

  const stalePreviewFalseSnap = makeRoomSnapshot([makeMessage()], {
    stateRevision: 15,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
  });
  stalePreviewFalseSnap.activeChatroom.unreadCount = 0;
  stalePreviewFalseSnap.groups[0].workspaces[0].unreadCount = 0;
  markReadResolvers.shift()({
    ok: true,
    chatroomId: 'ws-home',
    unreadCount: 0,
    snapshot: stalePreviewFalseSnap,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(panel.getState().snapshot.previewMode, true, 'delayed markRead must not overwrite previewMode after toggle-preview');
  assert.equal(panel.getState().snapshot.activeChatroom.unreadCount, 0, 'target unreadCount must still be merged locally');
  assert.equal(panel.getState().snapshot.groups[0].workspaces[0].unreadCount, 0);

  // Case 2: Manual markRead starts while previewMode is true, and focus-member exits previewMode in flight
  panel.getState().snapshot.activeChatroom.unreadCount = 2;
  panel.getState().snapshot.groups[0].workspaces[0].unreadCount = 2;
  const pManualRead = panel.dispatch({ type: 'mark-read', chatroomId: 'ws-home' });
  assert.equal(markReadResolvers.length, 1);

  await panel.dispatch({ type: 'focus-member', endpointId: 'term_fe', workspaceId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.previewMode, false);
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-feat');

  const stalePreviewTrueSnap = makeRoomSnapshot([makeMessage()], {
    stateRevision: 20,
    previewMode: true,
    mainWorkspaceId: 'ws-home',
  });
  stalePreviewTrueSnap.activeChatroom.unreadCount = 0;
  stalePreviewTrueSnap.groups[0].workspaces[0].unreadCount = 0;
  markReadResolvers.shift()({
    ok: true,
    chatroomId: 'ws-home',
    unreadCount: 0,
    snapshot: stalePreviewTrueSnap,
  });
  await pManualRead;

  assert.equal(panel.getState().snapshot.previewMode, false, 'delayed markRead must not revert exitedPreviewMode after focus-member');
  assert.equal(panel.getState().snapshot.mainWorkspaceId, 'ws-feat', 'delayed markRead must not revert mainWorkspaceId after focus-member');
  assert.equal(panel.getState().snapshot.activeChatroom.unreadCount, 0, 'target unreadCount must still be merged locally');

  panel.destroy();
});
