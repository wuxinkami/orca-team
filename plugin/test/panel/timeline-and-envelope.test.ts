import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel } from '../../panel/panel.js';

function createFakeBridge(initialSnapshot, handlers = {}) {
  const requests = [];
  const stateListeners = new Set();

  const bridge = {
    async request(name, input) {
      requests.push({ name, input });
      if (handlers[name]) {
        return await handlers[name](input, requests);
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
    subject: '默认标题',
    body: '请确认当前进度',
    rawBody: '请确认当前进度',
    envelope: null,
    sender: makeParticipant(),
    recipient: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s04',
      displayName: 'frontend-02',
      mentionHandle: 'feat/s04-frontend-02',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      state: 'blocked',
    }),
    chatroomId: 'ws-home',
    worktreeIds: ['ws-home', 'ws-feat'],
    createdAt: '2026-12-12T06:10:00Z',
    deliveredAt: '2026-12-12T06:10:02Z',
    read: false,
    pointerEnterPending: 0,
    deliveryState: 'delivered',
    ...overrides,
  };
}

function makeTimelineSnapshot(messages = [], overrides = {}) {
  const chatroom = {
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
    activeAgentCount: 2,
    activeMemberCount: 2,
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
        branch: 'refs/heads/feat/s04',
        shortBranch: 'feat/s04',
        path: '/repo/orca-team-feat',
        kind: 'worktree',
        isHome: false,
        status: 'blocked',
        activeAgentCount: 1,
        isMainFocused: false,
      },
    ],
    members: [
      {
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
      },
      {
        endpointId: 'term_fe',
        memberId: 'mem_fe',
        seatId: 'seat_fe',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_fe',
        orcaSessionId: 'sess_fe',
        paneKey: 'pane_fe',
        workspaceId: 'ws-feat',
        worktreeShortName: 'feat/s04',
        displayName: 'frontend-02',
        mentionHandle: 'feat/s04-frontend-02',
        agentCli: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        effort: null,
        modelFamily: 'gemini',
        role: 'frontend',
        roleTier: null,
        orgLayer: 'execution',
        state: 'blocked',
        isRetired: false,
        isUnmanaged: false,
      },
    ],
  };

  return {
    schemaVersion: 1,
    cli: {
      status: 'ready',
      cliPath: '/home/dev/.config/orca/linux-orca-cli-shim/orca',
      version: '1.4.290',
      source: 'probe',
      checkedAt: '2026-12-12T06:20:00.000Z',
    },
    pollIntervalSec: 6,
    previewMode: false,
    mainWorkspaceId: 'ws-home',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-home',
    selectedWorktreeId: null,
    activeChatroom: chatroom,
    mailboxLimit: 100,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    viewingUnassigned: false,
    unassignedCount: 0,
    messages,
    groups: [
      {
        projectId: 'proj-orca',
        projectName: 'orca-team',
        workspaces: [chatroom],
      },
    ],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T06:20:00.000Z',
    warning: null,
    ...overrides,
  };
}

test('chat timeline renders messages chronologically with four-state/retired avatars, @mention badges, worktree filter linkage, and message avatar click-to-focus', async () => {
  const olderRetiredMsg = makeMessage({
    id: 'msg_older',
    type: 'status',
    subject: '前代交接说明',
    body: '第一代前端已完成切片 02。',
    createdAt: '2026-12-12T05:50:00Z',
    worktreeIds: ['ws-home'],
    sender: makeParticipant({
      handle: 'term_fe_g1',
      endpointId: 'term_fe_g1',
      memberId: 'mem_fe_g1',
      gen: 1,
      workspaceId: 'ws-home',
      worktreeShortName: 'main',
      displayName: 'frontend-01',
      mentionHandle: 'main-frontend-01',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      state: 'retired',
      isRetired: true,
    }),
    recipient: makeParticipant({
      handle: 'user:team-chat',
      endpointId: null,
      memberId: null,
      gen: null,
      kind: 'user',
      workspaceId: null,
      worktreeShortName: null,
      displayName: '用户（Team Chat）',
      mentionHandle: '用户（Team Chat）',
      agentCli: null,
      model: null,
      modelFamily: 'default',
      state: 'idle',
      isRetired: false,
    }),
  });

  const newerFeatMsg = makeMessage({
    id: 'msg_newer',
    type: 'question',
    subject: '子分支联调确认',
    body: '请核对协议字段对齐情况。',
    createdAt: '2026-12-12T06:12:00Z',
    worktreeIds: ['ws-feat'],
  });

  // Deliberately supply reverse order to verify ascending chronological sorting
  const harness = createFakeBridge(makeTimelineSnapshot([newerFeatMsg, olderRetiredMsg]), {
    'chat.focusMember': async ({ endpointId, workspaceId }) => ({
      ok: true,
      focused: true,
      degraded: false,
      kind: 'terminal',
      workspaceId,
      exitedPreviewMode: false,
      toast: `已从消息气泡聚焦 ${endpointId}`,
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  // Chronological ascending: msg_older appears before msg_newer
  const olderPos = html.indexOf('data-message-id="msg_older"');
  const newerPos = html.indexOf('data-message-id="msg_newer"');
  assert.ok(olderPos > -1 && newerPos > olderPos, 'messages must render in ascending chronological order');

  // Retired sender preserves grayscale avatar, Line 1 Chinese identity with #g1, and Line 2 full hierarchy jump ID; user:team-chat renders @用户（Team Chat）
  assert.match(html, /data-message-id="msg_older"[\s\S]*?state-retired/);
  assert.match(html, /data-message-id="msg_older"[\s\S]*?class="msg-sender[^"]*"[^>]*>orca-team\/前端#g1</);
  assert.match(html, /data-message-id="msg_newer"[\s\S]*?class="msg-sender[^"]*"[^>]*>orca-team\/主PM</);
  assert.doesNotMatch(html, /class="msg-sender[^"]*"[^>]*>pm-01</);
  assert.match(html, /@用户（Team Chat）/);
  // Active recipient full Orca hierarchy ID jump badge & message sender avatar focus hook
  assert.match(html, /orca-team\/orca-team-feat\/frontend-02/);
  assert.match(html, /data-avatar-surface="message"[^>]*data-endpoint-id="term_pm"/);

  // Filter by child worktree ws-feat -> only msg_newer stays visible
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-feat' });
  const filteredHtml = panel.getHtml();
  assert.match(filteredHtml, /data-message-id="msg_newer"/);
  assert.doesNotMatch(filteredHtml, /data-message-id="msg_older"/);

  // Reset filter to all -> both visible again
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: null });
  assert.match(panel.getHtml(), /data-message-id="msg_older"/);

  // Clicking message sender avatar dispatches chat.focusMember
  await panel.dispatch({ type: 'focus-member', endpointId: 'term_pm', workspaceId: 'ws-home' });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.focusMember',
    input: { endpointId: 'term_pm', workspaceId: 'ws-home' },
  });
  assert.match(panel.getHtml(), /已从消息气泡聚焦 term_pm/);

  panel.destroy();
});

test('orca-team envelope folds into compact metadata bar with raw envelope toggle, ignores spoofed claimedFrom/claimedTo, and non-orca-team messages show full subject and body', async () => {
  const dispatchWithSpoofedEnvelope = makeMessage({
    id: 'msg_dispatch',
    type: 'question',
    subject: '工单 03+04 前端派工',
    body: '请实现悬停迷你身份卡与群聊时间线。',
    rawBody: 'schema: orca-team/packet/v1\nkind: dispatch\n...',
    envelope: {
      format: 'both',
      kind: 'dispatch',
      packetId: 'pkt_s03_s04_frontend_01',
      taskId: 'team-chat',
      activeSkills: ['tdd', 'codebase-design'],
      phase: null,
      writesStopped: null,
      inReplyToPacket: null,
      claimedFrom: 'spoofed-ceo-admin',
      claimedTo: 'spoofed-root-target',
      rawEnvelope: 'schema: orca-team/packet/v1\nfrom_role: spoofed-ceo-admin\n[orca-team 调度指令｜由代码自动生成]\n<script>alert(1)</script>',
    },
    createdAt: '2026-12-12T06:00:00Z',
  });

  const receiptMsg = makeMessage({
    id: 'msg_receipt',
    type: 'status',
    subject: 'Re: 工单 03+04 前端派工',
    body: '已停写并通过全部面板测试。',
    rawBody: 'schema: orca-team/packet/v1\nkind: receipt\nphase: completed\nwrites_stopped: true\n\n已停写并通过全部面板测试。',
    envelope: {
      format: 'packet-v1',
      kind: 'receipt',
      packetId: 'receipt_fe_done',
      taskId: 'team-chat',
      activeSkills: [],
      phase: 'completed',
      writesStopped: true,
      inReplyToPacket: 'pkt_s03_s04_frontend_01',
      claimedFrom: null,
      claimedTo: null,
      rawEnvelope: 'schema: orca-team/packet/v1\nkind: receipt\nphase: completed\nwrites_stopped: true',
    },
    createdAt: '2026-12-12T06:05:00Z',
  });

  const nativeMsg = makeMessage({
    id: 'msg_native',
    type: 'question',
    subject: '普通原生 Orca 提问 <tag>',
    body: '这是一条不带 orca-team 信封的原生消息正文 <img src=x onerror=alert(1)>。',
    rawBody: '这是一条不带 orca-team 信封的原生消息正文 <img src=x onerror=alert(1)>。',
    envelope: null,
    createdAt: '2026-12-12T06:08:00Z',
  });

  const harness = createFakeBridge(makeTimelineSnapshot([dispatchWithSpoofedEnvelope, receiptMsg, nativeMsg]));
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const collapsedHtml = panel.getHtml();
  // Dispatch envelope metadata bar is collapsed by default
  assert.match(collapsedHtml, /data-message-id="msg_dispatch"[\s\S]*?data-envelope-expanded="false"/);
  assert.match(collapsedHtml, /\[orca-team 调度指令\]/);
  assert.match(collapsedHtml, /pkt_s03_s04_frontend_01/);
  assert.match(collapsedHtml, /team-chat/);
  assert.doesNotMatch(collapsedHtml, /写单|badge-write|env-chip-write/);
  assert.match(collapsedHtml, /tdd, codebase-design/);
  assert.match(collapsedHtml, /原始信封 ▾/);
  assert.doesNotMatch(collapsedHtml, /data-region="raw-envelope"/);

  // Receipt envelope shows phase & writes_stopped
  assert.match(collapsedHtml, /phase:completed/);
  assert.match(collapsedHtml, /已停写/);

  // Anti-spoofing: authoritative host sender/recipient are displayed with Chinese identity & full hierarchy ID, NOT spoofed claimedFrom/claimedTo
  assert.doesNotMatch(collapsedHtml, /spoofed-ceo-admin/);
  assert.doesNotMatch(collapsedHtml, /spoofed-root-target/);
  assert.match(collapsedHtml, /class="msg-sender[^"]*"[^>]*>orca-team\/主PM</);
  assert.match(collapsedHtml, /orca-team\/orca-team-feat\/frontend-02/);

  // Non-orca-team native message renders full subject & body directly with XSS escaped, no envelope bar
  const nativeSlice = collapsedHtml.slice(collapsedHtml.indexOf('data-message-id="msg_native"'));
  assert.doesNotMatch(nativeSlice, /data-region="message-envelope"/);
  assert.match(nativeSlice, /普通原生 Orca 提问 &lt;tag&gt;/);
  assert.match(nativeSlice, /这是一条不带 orca-team 信封的原生消息正文 &lt;img src=x onerror=alert\(1\)&gt;。/);

  // Toggle raw envelope open -> displays escaped rawEnvelope
  await panel.dispatch({ type: 'toggle-envelope', messageId: 'msg_dispatch' });
  const expandedHtml = panel.getHtml();
  assert.match(expandedHtml, /data-message-id="msg_dispatch"[\s\S]*?data-envelope-expanded="true"/);
  assert.match(expandedHtml, /data-region="raw-envelope"/);
  assert.match(expandedHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(expandedHtml, /<script>alert\(1\)<\/script>/);
  assert.match(expandedHtml, /收起信封 ▴/);

  // Toggle back closed
  await panel.dispatch({ type: 'toggle-envelope', messageId: 'msg_dispatch' });
  assert.doesNotMatch(panel.getHtml(), /data-region="raw-envelope"/);

  panel.destroy();
});

test('long message body (>6 lines or >320 chars) folds by default, toggles full text, and copies full prompt with brief feedback', async () => {
  const longLines = [
    '第 1 行：核对悬停迷你身份卡字段',
    '第 2 行：检查 280px 宽度不裁切',
    '第 3 行：确认点击头像直接聚焦无二次弹窗',
    '第 4 行：验证原生 Chat 诚实降级提示',
    '第 5 行：实现群聊时间线与子工作树联动过滤',
    '第 6 行：信封默认折叠与宿主防伪',
    '第 7 行：展开全文后才应出现的尾部明细',
    '第 8 行：最终验收要求',
  ].join('\n');
  const longCharBody = '超长单行提示词'.repeat(55);

  const longLinesMsg = makeMessage({
    id: 'msg_long_lines',
    subject: '长文派工',
    body: longLines,
    rawBody: longLines,
    createdAt: '2026-12-12T06:01:00Z',
  });
  const longCharsMsg = makeMessage({
    id: 'msg_long_chars',
    subject: '单行超长提示',
    body: longCharBody,
    rawBody: longCharBody,
    createdAt: '2026-12-12T06:02:00Z',
  });

  const copiedTexts = [];
  let shouldFailCopy = false;
  const fakeClipboard = {
    async writeText(text) {
      if (shouldFailCopy) throw new Error('clipboard permission denied');
      copiedTexts.push(text);
    },
  };

  let nextTimerId = 1;
  const scheduled = new Map();
  const fakeClock = {
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      scheduled.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
  };

  const harness = createFakeBridge(makeTimelineSnapshot([longLinesMsg, longCharsMsg]));
  const panel = createTeamChatPanel({
    bridge: harness.bridge,
    clipboard: fakeClipboard,
    clock: fakeClock,
  });
  await panel.mount();

  const collapsedHtml = panel.getHtml();
  // >6 lines collapsed by default: line 7 hidden, button shows 共 8 行
  assert.match(collapsedHtml, /data-message-id="msg_long_lines"[\s\S]*?data-body-collapsed="true"/);
  assert.doesNotMatch(collapsedHtml, /第 7 行：展开全文后才应出现的尾部明细/);
  assert.match(collapsedHtml, /展开全文（共 8 行）/);
  // >320 chars single-line message also collapses by default
  assert.match(collapsedHtml, /data-message-id="msg_long_chars"[\s\S]*?data-body-collapsed="true"/);

  // 复制ID copies the sender's full Orca workspace hierarchy ID
  await panel.dispatch({ type: 'copy-message', messageId: 'msg_long_lines' });
  assert.deepEqual(copiedTexts, ['orca-team/pm-01']);
  assert.match(panel.getHtml(), /已复制 ✓/);

  // Timer resets copied feedback label back to 复制ID
  const copyTimers = [...scheduled.entries()].filter(([, entry]) => entry.delay <= 3000);
  assert.equal(copyTimers.length, 1);
  copyTimers[0][1].fn();
  assert.doesNotMatch(panel.getHtml(), /已复制 ✓/);
  assert.match(panel.getHtml(), />复制ID</);

  // Expanding reveals full text and switches label to 收起
  await panel.dispatch({ type: 'toggle-body', messageId: 'msg_long_lines' });
  const expandedHtml = panel.getHtml();
  assert.match(expandedHtml, /data-message-id="msg_long_lines"[\s\S]*?data-body-collapsed="false"/);
  assert.match(expandedHtml, /第 7 行：展开全文后才应出现的尾部明细/);
  assert.match(expandedHtml, /data-action="toggle-body"[^>]*data-message-id="msg_long_lines"[^>]*aria-expanded="true"[^>]*>收起</);

  // Collapsing back hides line 7 again
  await panel.dispatch({ type: 'toggle-body', messageId: 'msg_long_lines' });
  assert.doesNotMatch(panel.getHtml(), /第 7 行：展开全文后才应出现的尾部明细/);

  // Clipboard failure shows honest dismissible notice
  shouldFailCopy = true;
  await panel.dispatch({ type: 'copy-message', messageId: 'msg_long_chars' });
  assert.match(panel.getHtml(), /data-region="notice"/);
  assert.match(panel.getHtml(), /复制失败|clipboard permission denied/);

  panel.destroy();
});

test('delivery badges strictly map all five honest states and never fabricate typing claims from waking state', async () => {
  const messages = [
    makeMessage({
      id: 'msg_q',
      createdAt: '2026-12-12T06:00:00Z',
      deliveredAt: null,
      read: false,
      pointerEnterPending: 0,
      deliveryState: 'queued',
    }),
    makeMessage({
      id: 'msg_w',
      createdAt: '2026-12-12T06:01:00Z',
      deliveredAt: null,
      read: false,
      pointerEnterPending: 2,
      deliveryState: 'waking',
    }),
    makeMessage({
      id: 'msg_d',
      createdAt: '2026-12-12T06:02:00Z',
      deliveredAt: '2026-12-12T06:02:01Z',
      read: false,
      pointerEnterPending: 0,
      deliveryState: 'delivered',
    }),
    makeMessage({
      id: 'msg_r',
      createdAt: '2026-12-12T06:03:00Z',
      deliveredAt: '2026-12-12T06:03:01Z',
      read: true,
      pointerEnterPending: 0,
      deliveryState: 'read',
    }),
    makeMessage({
      id: 'msg_h',
      createdAt: '2026-12-12T06:04:00Z',
      deliveredAt: null,
      read: false,
      pointerEnterPending: 0,
      deliveryState: 'deferred_held',
    }),
  ];

  const harness = createFakeBridge(makeTimelineSnapshot(messages));
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  assert.match(html, /data-delivery-state="queued"[^>]*>已入箱待唤醒</);
  assert.match(html, /data-delivery-state="waking"[^>]*>正在唤醒终端</);
  assert.match(html, /data-delivery-state="delivered"[^>]*>已标记投递</);
  assert.match(html, /data-delivery-state="read"[^>]*>对方已读</);
  assert.match(html, /data-delivery-state="deferred_held"[^>]*>宿主已收下，暂缓唤醒</);
  // Never fabricate partial user typing claims from waking / pointerEnterPending
  assert.doesNotMatch(html, /正在打字|半截输入/);

  panel.destroy();
});

test('top load-more button calls chat.loadMore and renders honest 500-message cap notice when capped', async () => {
  const initialMsg = makeMessage({ id: 'msg_recent', body: '近期消息', createdAt: '2026-12-12T06:10:00Z' });
  const olderMsg = makeMessage({ id: 'msg_older_page', body: '更早历史消息', createdAt: '2026-12-12T05:10:00Z' });

  const initialSnap = makeTimelineSnapshot([initialMsg], {
    mailboxLimit: 100,
    mailboxHasMore: true,
    mailboxCappedAtMax: false,
  });

  const cappedSnap = makeTimelineSnapshot([olderMsg, initialMsg], {
    mailboxLimit: 500,
    mailboxHasMore: false,
    mailboxCappedAtMax: true,
  });

  const harness = createFakeBridge(initialSnap, {
    'chat.loadMore': async ({ step }) => ({
      mailboxLimit: 500,
      mailboxHasMore: false,
      mailboxCappedAtMax: true,
      snapshot: structuredClone(cappedSnap),
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const beforeHtml = panel.getHtml();
  assert.match(beforeHtml, /data-action="load-more"/);
  assert.match(beforeHtml, /加载更早（当前 100 条 \/ 上限 500）/);
  assert.doesNotMatch(beforeHtml, /data-region="mailbox-cap-notice"/);

  await panel.dispatch({ type: 'load-more' });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.loadMore',
    input: { step: 100 },
  });

  const afterHtml = panel.getHtml();
  assert.match(afterHtml, /更早历史消息/);
  assert.doesNotMatch(afterHtml, /data-action="load-more"/);
  assert.match(afterHtml, /data-region="mailbox-cap-notice"/);
  assert.match(afterHtml, /500/);

  panel.destroy();
});

test('workspace dropdown bottom provides independent read-only 未归属消息 entry, switches via __unassigned__, and isolates orphan messages from business chatrooms', async () => {
  const roomMsg = makeMessage({
    id: 'msg_business',
    body: '业务聊天室正常消息',
    chatroomId: 'ws-home',
    worktreeIds: ['ws-home'],
  });
  const orphanMsg = makeMessage({
    id: 'msg_orphan',
    body: '已关闭终端遗留的孤儿消息',
    chatroomId: null,
    worktreeIds: [],
    sender: makeParticipant({
      handle: 'term_closed_ghost',
      endpointId: 'term_closed_ghost',
      workspaceId: null,
      worktreeShortName: null,
      displayName: 'closed-terminal',
      mentionHandle: 'closed-terminal',
      state: 'retired',
      isRetired: true,
    }),
  });

  const initialSnap = makeTimelineSnapshot([roomMsg, orphanMsg], {
    unassignedCount: 1,
    viewingUnassigned: false,
  });

  const unassignedSnap = makeTimelineSnapshot([orphanMsg], {
    selectedWorkspaceId: '__unassigned__',
    selectedWorktreeId: null,
    activeChatroom: null,
    viewingUnassigned: true,
    unassignedCount: 1,
    previewMode: true,
  });

  const harness = createFakeBridge(initialSnap, {
    'chat.selectWorkspace': async ({ workspaceId }) => ({
      ok: true,
      selectedWorkspaceId: workspaceId,
      previewMode: workspaceId === '__unassigned__' ? false : false,
      mainWindowSwitched: workspaceId !== '__unassigned__',
    }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // In business chatroom, orphan message MUST NOT leak in
  const roomHtml = panel.getHtml();
  assert.match(roomHtml, /业务聊天室正常消息/);
  assert.doesNotMatch(roomHtml, /已关闭终端遗留的孤儿消息/);

  // Open workspace dropdown -> bottom has 未归属消息 (1) entry with highlighted count
  await panel.dispatch({ type: 'toggle-dropdown' });
  const menuHtml = panel.getHtml();
  assert.match(menuHtml, /data-action="select-workspace"[^>]*data-workspace-id="__unassigned__"/);
  assert.match(menuHtml, /未归属消息/);
  assert.match(menuHtml, /data-unassigned-count="1"/);

  // Select __unassigned__
  await panel.dispatch({ type: 'select-workspace', workspaceId: '__unassigned__' });
  assert.deepEqual(harness.requests.at(-1), {
    name: 'chat.selectWorkspace',
    input: { workspaceId: '__unassigned__' },
  });

  // Also test worker chat.state push with viewingUnassigned: true
  harness.emitState(unassignedSnap);
  const unassignedHtml = panel.getHtml();
  assert.match(unassignedHtml, /只读\s*·\s*未归属消息/);
  assert.match(unassignedHtml, /data-region="unassigned-banner"/);
  assert.match(unassignedHtml, /已关闭终端遗留的孤儿消息/);
  assert.doesNotMatch(unassignedHtml, /业务聊天室正常消息/);
  // No worktree filter bar and no misleading preview-sync banner in read-only unassigned view
  assert.doesNotMatch(unassignedHtml, /data-region="worktree-filters"/);
  assert.doesNotMatch(unassignedHtml, /data-region="preview-banner"/);
  assert.doesNotMatch(unassignedHtml, /data-region="member-strip"/);

  // Switching to empty unassigned view renders honest empty state
  harness.emitState(makeTimelineSnapshot([], {
    selectedWorkspaceId: '__unassigned__',
    activeChatroom: null,
    viewingUnassigned: true,
    unassignedCount: 0,
  }));
  assert.match(panel.getHtml(), /当前暂无未归属消息/);

  panel.destroy();
});

test('non-user sender label shows full worktree-prefixed Mention Handle and timeline scopes messages via chatroomIds with legacy fallback', async () => {
  const crossRoomMsg = makeMessage({
    id: 'msg_cross_room',
    body: '跨工作区同步消息',
    chatroomId: 'ws-home',
    chatroomIds: ['ws-home', 'ws-docs'],
    worktreeIds: ['ws-home', 'ws-docs'],
    sender: makeParticipant({
      handle: 'term_dev_auth',
      endpointId: 'term_dev_auth',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat-auth',
      displayName: 'dev-01',
      mentionHandle: '',
      gen: 1,
      isRetired: true,
      state: 'retired',
    }),
  });
  const orphanNewFmt = makeMessage({
    id: 'msg_orphan_ids',
    body: '新版空 chatroomIds 孤儿消息',
    chatroomId: null,
    chatroomIds: [],
    worktreeIds: [],
  });
  const userDirectMsg = makeMessage({
    id: 'msg_user_direct',
    body: '用户本人直发消息',
    chatroomId: 'ws-docs',
    chatroomIds: ['ws-docs'],
    worktreeIds: ['ws-docs'],
    sender: makeParticipant({
      handle: 'user:team-chat',
      endpointId: null,
      memberId: null,
      gen: null,
      kind: 'user',
      workspaceId: null,
      worktreeShortName: null,
      displayName: '用户（Team Chat）',
      mentionHandle: '@用户（Team Chat）',
    }),
  });

  const docsRoom = {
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
    unreadCount: 0,
    isOrcaTeam: false,
    members: [],
  };

  const snap = makeTimelineSnapshot([crossRoomMsg, orphanNewFmt, userDirectMsg]);
  snap.groups.push({ projectId: 'proj-docs', projectName: 'docs-site', workspaces: [docsRoom] });

  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // In ws-home: crossRoomMsg visible with Chinese identity on ws-feat (orca-team-feat-dev-01#g1); orphan & ws-docs-only hidden
  const homeHtml = panel.getHtml();
  assert.match(homeHtml, /data-message-id="msg_cross_room"/);
  assert.match(homeHtml, /class="msg-sender[^"]*"[^>]*>orca-team-feat\/dev-01#g1</);
  assert.doesNotMatch(homeHtml, /data-message-id="msg_orphan_ids"/);
  assert.doesNotMatch(homeHtml, /data-message-id="msg_user_direct"/);

  // Switch to ws-docs: crossRoomMsg (via chatroomIds) AND userDirectMsg BOTH appear; user sender stays 用户（Team Chat）
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  const docsHtml = panel.getHtml();
  assert.match(docsHtml, /data-message-id="msg_cross_room"/);
  assert.match(docsHtml, /data-message-id="msg_user_direct"/);
  assert.match(docsHtml, /class="msg-sender is-user"[^>]*>用户（Team Chat）</);
  assert.doesNotMatch(docsHtml, /data-message-id="msg_orphan_ids"/);

  // Switch to __unassigned__: only orphanNewFmt appears
  await panel.dispatch({ type: 'select-workspace', workspaceId: '__unassigned__' });
  const unassignedHtml = panel.getHtml();
  assert.match(unassignedHtml, /data-message-id="msg_orphan_ids"/);
  assert.doesNotMatch(unassignedHtml, /data-message-id="msg_cross_room"/);
  assert.doesNotMatch(unassignedHtml, /data-message-id="msg_user_direct"/);

  panel.destroy();
});

test('R2-L1: explicit unknown/null-endpoint and memberId/gen-conflicting participants never bind to live replacement member or become clickable', async () => {
  const snap = makeTimelineSnapshot([]);
  // Replace active term_fe with generation 2 successor
  snap.activeChatroom.members[1] = {
    ...snap.activeChatroom.members[1],
    endpointId: 'term_fe',
    terminalId: 'term_fe',
    memberId: 'mem_fe_g2',
    gen: 2,
    displayName: 'frontend-gen2',
    mentionHandle: 'feat/s04-frontend-gen2#g2',
    modelFamily: 'claude',
    state: 'working',
    isRetired: false,
  };

  // Case 1: Worker emitted explicit unknown (session conflict on reused handle term_fe)
  const sessionConflictMsg = makeMessage({
    id: 'msg_conflict_unknown',
    body: '会话冲突历史消息（发件人应保持 unknown）',
    createdAt: '2026-12-12T06:01:00Z',
    chatroomId: 'ws-home',
    chatroomIds: ['ws-home'],
    worktreeIds: ['ws-home'],
    sender: {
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

  // Case 2: Historical participant carries endpointId 'term_fe' but explicit gen1/memberId conflicting with live gen2
  const genConflictMsg = makeMessage({
    id: 'msg_conflict_gen',
    body: '旧代次历史消息（不得绑定到新代次 gen2 或误点聚焦）',
    createdAt: '2026-12-12T06:02:00Z',
    chatroomId: 'ws-home',
    chatroomIds: ['ws-home'],
    worktreeIds: ['ws-home'],
    sender: {
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe_g1',
      gen: 1,
      kind: 'terminal',
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s04',
      displayName: 'frontend-gen1',
      mentionHandle: '',
      agentCli: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      modelFamily: 'gemini',
      state: 'retired',
      isRetired: true,
    },
    recipient: makeParticipant({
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
  });

  // Case 3: Genuine gen 2 message still binds and remains clickable
  const genuineGen2Msg = makeMessage({
    id: 'msg_live_gen2',
    body: '当前活成员 gen2 的正常消息',
    createdAt: '2026-12-12T06:03:00Z',
    chatroomId: 'ws-home',
    chatroomIds: ['ws-home'],
    worktreeIds: ['ws-home'],
    sender: makeParticipant({
      handle: 'term_fe',
      endpointId: 'term_fe',
      memberId: 'mem_fe_g2',
      gen: 2,
      workspaceId: 'ws-feat',
      worktreeShortName: 'feat/s04',
      displayName: 'frontend-gen2',
      mentionHandle: 'feat/s04-frontend-gen2#g2',
      modelFamily: 'claude',
      state: 'working',
    }),
  });

  snap.messages = [sessionConflictMsg, genConflictMsg, genuineGen2Msg];
  const harness = createFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  const extractRow = (id) => {
    const start = html.indexOf(`data-message-id="${id}"`);
    assert.ok(start > -1, `expected message row ${id}`);
    const end = html.indexOf('</article>', start);
    return html.slice(start, end);
  };

  // Case 1: unknown/null-endpoint MUST NOT leak gen2 label, claude avatar, or clickable focus-member buttons
  const unknownRow = extractRow('msg_conflict_unknown');
  assert.doesNotMatch(unknownRow, /frontend-gen2|#g2/);
  assert.doesNotMatch(unknownRow, /data-action="focus-member"/);
  assert.doesNotMatch(unknownRow, /data-endpoint-id="term_fe"/);
  assert.match(unknownRow, /data-model-family="default"/);
  assert.match(unknownRow, /class="msg-sender mono"[^>]*>term_fe</);
  assert.match(unknownRow, /<span class="msg-mention-target[^"]*"[^>]*>term_fe<\/span>/);

  // Case 2: memberId/gen conflict MUST NOT inherit gen2 mention/modelFamily or render clickable focus button for term_fe
  const genConflictRow = extractRow('msg_conflict_gen');
  assert.doesNotMatch(genConflictRow, /frontend-gen2|#g2/);
  assert.doesNotMatch(genConflictRow, /data-model-family="claude"/);
  assert.doesNotMatch(genConflictRow, /data-action="focus-member"/);
  assert.match(genConflictRow, /data-model-family="gemini"/);
  assert.match(genConflictRow, /class="msg-sender[^"]*"[^>]*>orca-team-feat\/前端-gen1#g1</);

  // Case 3: matching live gen2 message still renders clickable focus avatar and clickable sender name
  const liveRow = extractRow('msg_live_gen2');
  assert.match(liveRow, /data-action="focus-member"[^>]*data-avatar-surface="message"[^>]*data-endpoint-id="term_fe"/);
  assert.match(liveRow, /data-action="focus-member"[^>]*data-avatar-surface="sender-name"[^>]*data-endpoint-id="term_fe"/);
  assert.match(liveRow, /orca-team-feat\/前端-gen2#g2/);

  panel.destroy();
});

test('R2-L2: delayed chat.loadMore receipt never rolls back room switch, worktree filter, or newer stateRevision', async () => {
  const homeMsg = makeMessage({ id: 'msg_home_init', body: '主房初始消息', createdAt: '2026-12-12T06:10:00Z' });
  const staleOlderMsg = makeMessage({ id: 'msg_stale_old', body: '迟到回执里的旧房消息', createdAt: '2026-12-12T05:10:00Z' });
  const docsRoom = {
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
    activeAgentCount: 0,
    activeMemberCount: 0,
    unreadCount: 0,
    isOrcaTeam: false,
    members: [],
  };

  const initialSnap = makeTimelineSnapshot([homeMsg], {
    stateRevision: 10,
    mailboxLimit: 100,
    mailboxHasMore: true,
  });
  initialSnap.groups.push({ projectId: 'proj-docs', projectName: 'docs-site', workspaces: [docsRoom] });

  let resolveLoadMore = null;
  const harness = createFakeBridge(initialSnap, {
    'chat.loadMore': () => new Promise((resolve) => {
      resolveLoadMore = resolve;
    }),
    'chat.markRead': async ({ chatroomId }) => ({ ok: true, chatroomId, unreadCount: 0 }),
  });

  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  // Scenario 1: Room switches ws-home -> ws-docs while chat.loadMore is in flight
  const p1 = panel.dispatch({ type: 'load-more' });
  assert.ok(resolveLoadMore, 'load-more should initiate chat.loadMore');
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-docs' });
  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs');

  const lateHomeSnap = makeTimelineSnapshot([staleOlderMsg, homeMsg], {
    stateRevision: 12,
    selectedWorkspaceId: 'ws-home',
    mailboxLimit: 200,
    mailboxHasMore: false,
  });
  lateHomeSnap.groups.push({ projectId: 'proj-docs', projectName: 'docs-site', workspaces: [docsRoom] });
  resolveLoadMore({
    mailboxLimit: 200,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    snapshot: lateHomeSnap,
  });
  await p1;

  assert.equal(panel.getState().snapshot.selectedWorkspaceId, 'ws-docs', 'late loadMore must not roll back selected room');
  assert.equal(panel.getState().busy.loadMore, false);

  // Switch back to ws-home for Scenario 2 (worktree filter changed during loadMore)
  await panel.dispatch({ type: 'select-workspace', workspaceId: 'ws-home' });
  resolveLoadMore = null;
  const p2 = panel.dispatch({ type: 'load-more' });
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-feat' });
  assert.equal(panel.getState().snapshot.selectedWorktreeId, 'ws-feat');

  resolveLoadMore({
    mailboxLimit: 200,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    snapshot: makeTimelineSnapshot([staleOlderMsg, homeMsg], {
      stateRevision: 15,
      selectedWorkspaceId: 'ws-home',
      selectedWorktreeId: null,
      mailboxLimit: 200,
    }),
  });
  await p2;

  assert.equal(panel.getState().snapshot.selectedWorktreeId, 'ws-feat', 'late loadMore must not roll back worktree filter');

  // Scenario 3: Live push advances stateRevision to 30 while loadMore returns strictly older stateRevision 25
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: null });
  resolveLoadMore = null;
  const p3 = panel.dispatch({ type: 'load-more' });
  const newerPushedMsg = makeMessage({ id: 'msg_pushed_rev30', body: '最新推送 rev30', createdAt: '2026-12-12T06:30:00Z' });
  harness.emitState(makeTimelineSnapshot([homeMsg, newerPushedMsg], {
    stateRevision: 30,
    selectedWorkspaceId: 'ws-home',
    mailboxLimit: 100,
    mailboxHasMore: true,
  }));
  assert.equal(panel.getState().snapshot.stateRevision, 30);

  resolveLoadMore({
    mailboxLimit: 200,
    mailboxHasMore: false,
    mailboxCappedAtMax: false,
    snapshot: makeTimelineSnapshot([staleOlderMsg, homeMsg], {
      stateRevision: 25,
      selectedWorkspaceId: 'ws-home',
      mailboxLimit: 200,
    }),
  });
  await p3;

  assert.equal(panel.getState().snapshot.stateRevision, 30, 'strictly older loadMore snapshot must not overwrite newer revision');
  assert.match(panel.getHtml(), /data-message-id="msg_pushed_rev30"/);
  assert.doesNotMatch(panel.getHtml(), /data-message-id="msg_stale_old"/);

  panel.destroy();
});

test('Spec-S1: unread waking state (pointerEnterPending in [1,2,3] or explicit waking) takes priority over deliveredAt != null while read still wins', async () => {
  const messages = [
    makeMessage({
      id: 'msg_waking_with_delivered_at',
      createdAt: '2026-12-12T06:01:00Z',
      deliveredAt: '2026-12-12T06:01:01Z',
      read: false,
      pointerEnterPending: 1,
      deliveryState: 'waking',
    }),
    makeMessage({
      id: 'msg_waking_pending_3_no_explicit',
      createdAt: '2026-12-12T06:02:00Z',
      deliveredAt: '2026-12-12T06:02:01Z',
      read: false,
      pointerEnterPending: 3,
      deliveryState: undefined,
    }),
    makeMessage({
      id: 'msg_waking_explicit_only',
      createdAt: '2026-12-12T06:03:00Z',
      deliveredAt: '2026-12-12T06:03:01Z',
      read: false,
      pointerEnterPending: 0,
      deliveryState: 'waking',
    }),
    makeMessage({
      id: 'msg_delivered_pending_zero',
      createdAt: '2026-12-12T06:04:00Z',
      deliveredAt: '2026-12-12T06:04:01Z',
      read: false,
      pointerEnterPending: 0,
      deliveryState: 'delivered',
    }),
    makeMessage({
      id: 'msg_read_beats_waking',
      createdAt: '2026-12-12T06:05:00Z',
      deliveredAt: '2026-12-12T06:05:01Z',
      read: true,
      pointerEnterPending: 2,
      deliveryState: 'waking',
    }),
  ];

  const harness = createFakeBridge(makeTimelineSnapshot(messages));
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const html = panel.getHtml();
  const extractRow = (id) => {
    const start = html.indexOf(`data-message-id="${id}"`);
    assert.ok(start > -1, `expected message row ${id}`);
    const end = html.indexOf('</article>', start);
    return html.slice(start, end);
  };

  assert.match(extractRow('msg_waking_with_delivered_at'), /data-delivery-state="waking"[^>]*>正在唤醒终端</);
  assert.match(extractRow('msg_waking_pending_3_no_explicit'), /data-delivery-state="waking"[^>]*>正在唤醒终端</);
  assert.match(extractRow('msg_waking_explicit_only'), /data-delivery-state="waking"[^>]*>正在唤醒终端</);
  assert.match(extractRow('msg_delivered_pending_zero'), /data-delivery-state="delivered"[^>]*>已标记投递</);
  assert.match(extractRow('msg_read_beats_waking'), /data-delivery-state="read"[^>]*>对方已读</);

  panel.destroy();
});

test('two-line message header renders Line 1 Chinese identity without orca-team/ prefix, Line 2 full Orca hierarchy jump ID, and 复制ID copies codebase/wf04-public-cloud-chart/grill-wf04-public-cloud-chart', async () => {
  const copiedIds = [];
  const codebaseRoom = {
    id: 'ws-codebase',
    name: 'codebase',
    path: '/home/dev/orca/workspaces/Stella/codebase',
    branch: 'codebase',
    kind: 'worktree',
    projectId: 'proj-stella',
    projectName: 'Stella',
    hostId: 'local',
    status: 'working',
    isMainFocused: true,
    activeAgentCount: 3,
    activeMemberCount: 3,
    blockedCount: 0,
    unreadCount: 0,
    isOrcaTeam: true,
    aggregationKind: 'orca-team',
    packId: 'mattpocock',
    runtimeStale: false,
    childWorktrees: [
      {
        id: 'ws-codebase',
        legacyWorktreeId: 'legacy::codebase',
        name: 'codebase',
        branch: 'codebase',
        shortBranch: 'codebase',
        path: '/home/dev/orca/workspaces/Stella/codebase',
        kind: 'worktree',
        isHome: true,
        status: 'active',
        activeAgentCount: 1,
        isMainFocused: false,
      },
      {
        id: 'ws-wf04',
        legacyWorktreeId: 'legacy::wf04',
        name: 'wf04-public-cloud-chart',
        branch: 'orca-team/wf04-public-cloud-chart',
        shortBranch: 'orca-team/wf04-public-cloud-chart',
        path: '/home/dev/orca/workspaces/Stella/wf04-public-cloud-chart',
        kind: 'worktree',
        isHome: false,
        status: 'working',
        activeAgentCount: 2,
        isMainFocused: true,
      },
    ],
    members: [
      {
        endpointId: 'term_pm_wf',
        memberId: 'mem_pm_wf',
        seatId: 'seat_pm_wf',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_pm_wf',
        orcaSessionId: 'sess_pm_wf',
        paneKey: 'pane_pm_wf',
        workspaceId: 'ws-codebase',
        worktreeShortName: 'codebase',
        displayName: '主PM-Wayfinder定型',
        mentionHandle: '@codebase-主PM-Wayfinder定型',
        agentCli: 'antigravity',
        model: 'gemini-4-carbon-high',
        effort: null,
        modelFamily: 'gemini',
        role: 'pm',
        roleTier: 'primary',
        orgLayer: 'management',
        state: 'done',
        isRetired: false,
        isUnmanaged: false,
      },
      {
        endpointId: 'term_grill_lead',
        memberId: 'mem_grill_lead',
        seatId: 'seat_grill_lead',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_grill_lead',
        orcaSessionId: 'sess_grill_lead',
        paneKey: 'pane_grill_lead',
        workspaceId: 'ws-wf04',
        worktreeShortName: 'orca-team/wf04-public-cloud-chart',
        displayName: 'grill-wf04-public-cloud-chart',
        mentionHandle: '@orca-team/wf04-public-cloud-chart-grill-wf04-public-cloud-chart',
        agentCli: 'antigravity',
        model: 'gemini-4-carbon-high',
        effort: null,
        modelFamily: 'gemini',
        role: 'grill',
        roleTier: 'lead',
        orgLayer: 'control',
        state: 'working',
        isRetired: false,
        isUnmanaged: false,
      },
      {
        endpointId: 'term_grill_deputy',
        memberId: 'mem_grill_deputy',
        seatId: 'seat_grill_deputy',
        gen: 1,
        kind: 'terminal',
        terminalId: 'term_grill_deputy',
        orcaSessionId: 'sess_grill_deputy',
        paneKey: 'pane_grill_deputy',
        workspaceId: 'ws-wf04',
        worktreeShortName: 'orca-team/wf04-public-cloud-chart',
        displayName: 'grill-wf04-public-cloud-chart-02',
        mentionHandle: '@orca-team/wf04-public-cloud-chart-grill-wf04-public-cloud-chart-02',
        agentCli: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        modelFamily: 'gpt',
        role: 'grill',
        roleTier: 'member',
        orgLayer: 'control',
        state: 'done',
        isRetired: false,
        isUnmanaged: false,
      },
    ],
  };

  const pmDispatchMsg = makeMessage({
    id: 'msg_wf04_dispatch',
    type: 'dispatch',
    subject: 'Wayfinder专题建图派工',
    body: '请执行建图访谈。',
    chatroomId: 'ws-codebase',
    chatroomIds: ['ws-codebase'],
    worktreeIds: ['ws-codebase', 'ws-wf04'],
    sender: makeParticipant({
      handle: 'term_pm_wf',
      endpointId: 'term_pm_wf',
      memberId: 'mem_pm_wf',
      workspaceId: 'ws-codebase',
      worktreeShortName: 'codebase',
      displayName: '主PM-Wayfinder定型',
      mentionHandle: '@codebase-主PM-Wayfinder定型',
      agentCli: 'antigravity',
      model: 'gemini-4-carbon-high',
      modelFamily: 'gemini',
      role: 'pm',
      roleTier: 'primary',
      state: 'done',
    }),
    recipient: makeParticipant({
      handle: 'term_grill_lead',
      endpointId: 'term_grill_lead',
      memberId: 'mem_grill_lead',
      workspaceId: 'ws-wf04',
      worktreeShortName: 'orca-team/wf04-public-cloud-chart',
      displayName: 'grill-wf04-public-cloud-chart',
      mentionHandle: '@orca-team/wf04-public-cloud-chart-grill-wf04-public-cloud-chart',
      agentCli: 'antigravity',
      model: 'gemini-4-carbon-high',
      modelFamily: 'gemini',
      role: 'grill',
      roleTier: 'lead',
      state: 'working',
    }),
    createdAt: '2026-12-26T09:31:00Z',
  });

  const grillSyncMsg = makeMessage({
    id: 'msg_wf04_sync',
    type: 'status',
    subject: '主副访谈同步',
    body: '请同步审查意见。',
    chatroomId: 'ws-codebase',
    chatroomIds: ['ws-codebase'],
    worktreeIds: ['ws-wf04'],
    sender: pmDispatchMsg.recipient,
    recipient: makeParticipant({
      handle: 'term_grill_deputy',
      endpointId: 'term_grill_deputy',
      memberId: 'mem_grill_deputy',
      workspaceId: 'ws-wf04',
      worktreeShortName: 'orca-team/wf04-public-cloud-chart',
      displayName: 'grill-wf04-public-cloud-chart-02',
      mentionHandle: '@orca-team/wf04-public-cloud-chart-grill-wf04-public-cloud-chart-02',
      agentCli: 'codex',
      model: 'gpt-6.3-astra',
      modelFamily: 'gpt',
      role: 'grill',
      roleTier: 'member',
      state: 'done',
    }),
    createdAt: '2026-12-26T09:34:00Z',
  });

  const snapshot = makeTimelineSnapshot([pmDispatchMsg, grillSyncMsg], {
    mainWorkspaceId: 'ws-wf04',
    mainWorkspaceName: 'wf04-public-cloud-chart',
    selectedWorkspaceId: 'ws-codebase',
    activeChatroom: codebaseRoom,
    groups: [{ projectId: 'proj-stella', projectName: 'Stella', workspaces: [codebaseRoom] }],
  });

  const harness = createFakeBridge(snapshot);
  const panel = createTeamChatPanel({
    bridge: harness.bridge,
    clipboard: { async writeText(t) { copiedIds.push(t); } },
  });
  await panel.mount();

  const html = panel.getHtml();
  // Never displays raw git branch prefix `orca-team/` in worktree pills, sender labels, or jump targets
  assert.doesNotMatch(html, /orca-team\/wf04-public-cloud-chart/);
  // Top-level workspace (`全部`, selectedWorktreeId === null) shows `<workspace>/<短身份>` (e.g. `wf04-public-cloud-chart/主grill`)
  assert.match(html, /class="msg-sender msg-sender-btn mono"[^>]*data-action="focus-member"[^>]*data-endpoint-id="term_pm_wf"[^>]*>codebase\/主PM-Wayfinder定型</);
  assert.match(html, /class="msg-sender msg-sender-btn mono"[^>]*data-action="focus-member"[^>]*data-endpoint-id="term_grill_lead"[^>]*>wf04-public-cloud-chart\/主grill</);
  // Displays Agent CLI tool, Model ID, and Thinking Effort (including Antigravity folded effort `high`)
  assert.match(html, /Antigravity/);
  assert.match(html, /gemini-4-carbon-high/);
  assert.match(html, /思考:high/);
  // Enlarged SVG arrow & Line 2 clickable jump target showing full Orca left-sidebar hierarchy ID
  assert.match(html, /class="msg-target-arrow-icon"/);
  assert.match(html, /class="msg-mention-target"[^>]*data-action="focus-member"[^>]*data-endpoint-id="term_grill_lead"[^>]*>codebase\/wf04-public-cloud-chart\/grill-wf04-public-cloud-chart</);
  assert.match(html, /class="msg-mention-target"[^>]*data-action="focus-member"[^>]*data-endpoint-id="term_grill_deputy"[^>]*>codebase\/wf04-public-cloud-chart\/grill-wf04-public-cloud-chart-02</);

  // Selecting child worktree `ws-wf04` drops the `wf04-public-cloud-chart/` prefix and shows ONLY `主grill`
  await panel.dispatch({ type: 'set-worktree-filter', worktreeId: 'ws-wf04' });
  const wtScopedHtml = panel.getHtml();
  assert.match(wtScopedHtml, /class="msg-sender msg-sender-btn mono"[^>]*data-endpoint-id="term_grill_lead"[^>]*>主grill</);
  assert.doesNotMatch(wtScopedHtml, />wf04-public-cloud-chart\/主grill</);

  // Clicking 复制ID on grill message copies exact `codebase/wf04-public-cloud-chart/grill-wf04-public-cloud-chart`
  await panel.dispatch({ type: 'copy-message', messageId: 'msg_wf04_sync' });
  assert.equal(copiedIds.at(-1), 'codebase/wf04-public-cloud-chart/grill-wf04-public-cloud-chart');
  // Clicking 复制ID on home PM message copies `codebase/主PM-Wayfinder定型`
  await panel.dispatch({ type: 'copy-message', messageId: 'msg_wf04_dispatch' });
  assert.equal(copiedIds.at(-1), 'codebase/主PM-Wayfinder定型');

  panel.destroy();
});
