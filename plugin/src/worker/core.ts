import type { OrcaWorkerApi } from 'orca/worker';
import type { FocusMemberResult, MemberItem, SendMentionResult, TeamChatSnapshot } from '../shared/protocol.ts';
import { CHAT_STATE_EVENT, UNASSIGNED_CHATROOM_ID } from '../shared/protocol.ts';
import { createCliAdapter } from './cli.ts';
import type { CliOptions } from './cli.ts';
import { createRuntimeReader } from './runtime.ts';
import type { RuntimeOptions } from './runtime.ts';
import type { RuntimeRecord } from './runtime.ts';
import { discoverChatrooms } from './discovery.ts';
import type { DiscoveryInput } from './discovery.ts';
import { createMailbox } from './mailbox.ts';
import { isInactiveEndpoint } from './members.ts';
import { createReadWatermarks } from './unread.ts';

export interface WorkerClock {
  now(): number;
  setTimeout(callback: () => void | Promise<void>, delay: number): unknown;
  clearTimeout(timer: unknown): void;
}
export interface WorkerOptions { cli?: CliOptions; clock?: WorkerClock; runtime?: RuntimeOptions }

/** All callers use the panel bridge; host/process details stay behind this interface. */
export function startTeamChatWorker(orca: OrcaWorkerApi, options: WorkerOptions = {}) {
  const cli = createCliAdapter(options.cli);
  const mailbox = createMailbox(limit => cli.inbox(limit));
  const runtime = createRuntimeReader(options.runtime, () => invalidate());
  const controller = new AbortController();
  const clock: WorkerClock = options.clock ?? {
    now: Date.now,
    setTimeout(callback, delay) {
      const timer = setTimeout(() => { Promise.resolve(callback()).catch(() => orca.log('Team Chat: 定时刷新失败。')); }, delay);
      timer.unref();
      return timer;
    },
    clearTimeout(timer) { clearTimeout(timer as ReturnType<typeof setTimeout>); },
  };
  const subscriptions: { dispose(): void }[] = [];
  const unread = createReadWatermarks(orca.storage, () => clock.now(), message => orca.log(message));
  const state: TeamChatSnapshot = {
    schemaVersion: 1, stateRevision: 0,
    cli: { status: 'checking', cliPath: null, version: null, source: 'none', checkedAt: null },
    pollIntervalSec: 6, previewMode: false,
    mainWorkspaceId: null, mainWorkspaceName: null, selectedWorkspaceId: null,
    selectedWorktreeId: null, activeChatroom: null,
    mailboxLimit: 100, mailboxHasMore: false, mailboxCappedAtMax: false, viewingUnassigned: false, unassignedCount: 0, messages: [],
    groups: [], truncated: { workspaces: false, projects: false, status: false },
    stale: true, lastRefreshedAt: null, warning: null,
  };
  let pending: Promise<TeamChatSnapshot> | null = null;
  let navigation: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let dirty = false;
  let needsCliCheck = true;
  let debounceTimer: unknown = null;
  let pollTimer: unknown = null;
  let panelSeen = false;
  let panelVisible = false;
  let preferencesLoaded = false;
  let navigationRevision = 0;
  let focusRevision = 0;
  let endpointRevision = 0;
  let liveEndpointIds = new Set<string>();
  let liveTerminalIds = new Set<string>();
  let liveSessions = new Map<string, string>();
  let discoveryInput: DiscoveryInput | null = null;

  function updateLiveEndpoints(groups: TeamChatSnapshot['groups'], hostAgents: Map<string, RuntimeRecord[]>,
    hostTerminals: Map<string, RuntimeRecord[]>, cliAgents: unknown, cliTerminals: unknown) {
    const entries = (value: unknown, key: string): RuntimeRecord[] => {
      const list = value && typeof value === 'object' ? (value as RuntimeRecord)[key] : null;
      return Array.isArray(list) ? list : [];
    };
    const text = (value: unknown) => typeof value === 'string' && value ? value : null;
    const terminals = [...hostTerminals.values()].flat().concat(entries(cliTerminals, 'terminals'));
    const inactiveTerminals = new Set(terminals.filter(isInactiveEndpoint).map(entry => text(entry.handle) ?? text(entry.id)));
    const paneToTerminal = new Map<string, string>();
    const liveAliases = new Set<string>();
    liveTerminalIds = new Set();
    liveSessions = new Map();
    for (const entry of terminals) {
      const id = text(entry.handle) ?? text(entry.id);
      if (!id || inactiveTerminals.has(id)) continue;
      liveTerminalIds.add(id);
      liveAliases.add(id);
      const pane = text(entry.paneKey) ?? (entry.tabId && entry.leafId ? `${entry.tabId}:${entry.leafId}` : null);
      if (pane) paneToTerminal.set(pane, id);
    }
    for (const entry of entries(cliAgents, 'agents')) {
      if (isInactiveEndpoint(entry)) continue;
      const terminal = text(entry.terminalId) ?? text(entry.terminal_handle) ?? paneToTerminal.get(entry.paneKey);
      const session = text(entry.orcaSessionId);
      if (terminal && !inactiveTerminals.has(terminal)) {
        liveTerminalIds.add(terminal);
        liveAliases.add(terminal);
        if (session) liveSessions.set(terminal, session);
      }
      if (session && (!terminal || !inactiveTerminals.has(terminal))) liveAliases.add(`orca_session_id:${session}`);
    }
    for (const entry of [...hostAgents.values()].flat()) {
      if (isInactiveEndpoint(entry)) continue;
      const terminal = text(entry.terminalId) ?? text(entry.terminal_handle);
      if (terminal && !inactiveTerminals.has(terminal)) {
        liveTerminalIds.add(terminal);
        liveAliases.add(terminal);
      }
      // Host sessionId belongs to the provider, never the Orca identity domain.
      if (entry.kind === 'chat' && text(entry.orcaSessionId)) liveAliases.add(`orca_session_id:${entry.orcaSessionId}`);
    }
    liveEndpointIds = new Set(groups.flatMap(group => group.workspaces).flatMap(room => room.members ?? [])
      .filter(member => !member.isRetired && (liveAliases.has(member.endpointId) || member.orcaSessionId && liveAliases.has(`orca_session_id:${member.orcaSessionId}`))
        && (!member.terminalId || !member.orcaSessionId || !liveSessions.has(member.terminalId) || liveSessions.get(member.terminalId) === member.orcaSessionId))
      .map(member => member.endpointId));
    endpointRevision++;
  }

  function snapshot(): TeamChatSnapshot {
    const messages = mailbox.allMessages(state.groups);
    for (const group of state.groups) for (const room of group.workspaces) room.unreadCount = unread.count(room.id, messages);
    const room = findWorkspace(state.selectedWorkspaceId);
    state.activeChatroom = room ?? null;
    if (room) state.selectedWorkspaceId = room.id;
    if (state.lastRefreshedAt && !room?.childWorktrees?.some(child => child.id === state.selectedWorktreeId)) state.selectedWorktreeId = null;
    Object.assign(state, mailbox.view(state.groups, state.selectedWorkspaceId, state.selectedWorktreeId ?? null));
    return structuredClone({ ...state, groups: state.groups.map(group => ({ ...group,
      workspaces: group.workspaces.map(room => {
        const { members: _omitted, ...summary } = room;
        return summary;
      }),
    })) });
  }
  function publish() {
    if (!disposed) {
      state.stateRevision = (state.stateRevision ?? 0) + 1;
      try {
        const payload = snapshot();
        orca.panels.post(CHAT_STATE_EVENT, Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 200 * 1024
          ? payload : { schemaVersion: 1, delta: 'refresh_required', stateRevision: state.stateRevision, lastRefreshedAt: state.lastRefreshedAt });
      }
      catch { orca.log('Team Chat: 无法推送快照，请通过 chat.snapshot 重试。'); }
    }
  }
  async function refreshOnce() {
    const observedNavigation = navigationRevision;
    if (!preferencesLoaded) {
      preferencesLoaded = true;
      try {
        const [preview, selected, filter] = await Promise.all([orca.storage.get('previewMode'), orca.storage.get('selectedWorkspaceId'), orca.storage.get('selectedWorktreeId')]);
        state.previewMode = preview === true;
        state.selectedWorkspaceId = typeof selected === 'string' ? selected : null;
        state.selectedWorktreeId = typeof filter === 'string' ? filter : null;
      } catch { orca.log('Team Chat: 无法读取本地预览偏好，使用默认值。'); }
    }
    const settings = await orca.settings.get();
    state.pollIntervalSec = typeof settings.pollIntervalSec === 'number' && Number.isInteger(settings.pollIntervalSec)
      ? Math.max(3, Math.min(30, settings.pollIntervalSec)) : 6;
    if (needsCliCheck) {
      needsCliCheck = false;
      state.cli = { ...state.cli, status: 'checking' };
      state.stale = true;
      publish();
      state.cli = await cli.check(typeof settings.orcaCliPath === 'string' ? settings.orcaCliPath.trim() : null);
    }
    const supportsStatus = orca.api.minor >= 7;
    const [listing, projects, context] = await Promise.all([
      orca.host.call('workspace.list', supportsStatus ? { includeStatus: true } : {}, { signal: controller.signal }),
      orca.host.has('project.list') ? orca.host.call('project.list', {}, { signal: controller.signal }) : Promise.resolve({ projects: [], truncated: true }),
      orca.host.call('workspace.readContext', {}, { signal: controller.signal }),
    ]);
    const hostAgents = new Map();
    const hostTerminals = new Map();
    let terminalsTruncated = false;
    for (const workspace of listing.workspaces) {
      const { agents } = await orca.host.call('agents.list', { workspaceId: workspace.id }, { signal: controller.signal });
      hostAgents.set(workspace.id, agents);
      if (orca.host.has('terminal.list')) {
        const terminals = await orca.host.call('terminal.list', { workspaceId: workspace.id }, { signal: controller.signal });
        hostTerminals.set(workspace.id, terminals.terminals);
        terminalsTruncated ||= terminals.truncated;
      }
    }
    const runtimeSnapshot = await runtime.read();
    const [cliWorktrees, cliAgents, cliTerminals] = state.cli.status === 'ready'
      ? await Promise.all([cli.read('worktrees'), cli.read('agents'), cli.read('terminals')]) : [null, null, null];
    const discovery: DiscoveryInput = { workspaces: listing.workspaces, projects: projects.projects,
      hostAgents, hostTerminals, cliWorktrees, cliAgents, cliTerminals, runtime: runtimeSnapshot, mainWorkspaceId: context?.workspaceId ?? null };
    const groups = discoverChatrooms(discovery);
    let mailboxWarning: string | null = null;
    if (state.cli.status === 'ready') {
      try { await mailbox.refresh(); }
      catch (error) { mailboxWarning = error instanceof Error ? error.message.slice(0, 1000) : '邮箱刷新失败，保留上次有效消息。'; }
    }
    if (disposed) return;
    state.groups = groups;
    discoveryInput = discovery;
    updateLiveEndpoints(groups, hostAgents, hostTerminals, cliAgents, cliTerminals);
    if (observedNavigation === navigationRevision) {
      state.mainWorkspaceId = context?.workspaceId ?? null;
      state.mainWorkspaceName = context?.displayName ?? null;
    }
    updateFocus();
    if (state.selectedWorkspaceId !== UNASSIGNED_CHATROOM_ID && (!state.previewMode || !findWorkspace(state.selectedWorkspaceId))) {
      const next = findWorkspace(state.mainWorkspaceId)?.id ?? state.groups[0]?.workspaces[0]?.id ?? null;
      if (next !== state.selectedWorkspaceId) state.selectedWorktreeId = null;
      state.selectedWorkspaceId = next;
    }
    state.activeChatroom = findWorkspace(state.selectedWorkspaceId) ?? null;
    if (state.cli.status === 'ready' && mailboxWarning === null) {
      await unread.reconcile(state.groups.flatMap(group => group.workspaces.map(room => room.id)), mailbox.allMessages(state.groups), panelVisible ? state.selectedWorkspaceId : null);
    }
    const truncated = (value: unknown) => !!value && typeof value === 'object' && 'truncated' in value && value.truncated === true;
    state.truncated = { workspaces: listing.truncated || truncated(cliWorktrees), projects: projects.truncated,
      status: !supportsStatus || listing.statusTruncated === true || terminalsTruncated || truncated(cliAgents) || truncated(cliTerminals) };
    state.stale = state.cli.status !== 'ready' || runtimeSnapshot.stale || mailboxWarning !== null;
    state.warning = [Object.values(state.truncated).some(Boolean) ? '工作区或状态列表已截断，数据可能不完整。' : null,
      runtimeSnapshot.stale ? '团队运行态暂不可读，保留上次有效快照。' : null, mailboxWarning].filter(Boolean).join(' ') || null;
    state.lastRefreshedAt = new Date(clock.now()).toISOString();
  }
  async function verifyLiveEndpointsForSend(chatroomId: string) {
    if (pending) await pending;
    const room = findWorkspace(chatroomId);
    if (!state.lastRefreshedAt || !discoveryInput || !room) { await refresh(); return; }
    if (needsCliCheck) {
      const settings = await orca.settings.get();
      needsCliCheck = false;
      state.cli = await cli.check(typeof settings.orcaCliPath === 'string' ? settings.orcaCliPath.trim() : null);
    }
    const hostAgents = new Map(discoveryInput.hostAgents);
    const hostTerminals = new Map(discoveryInput.hostTerminals);
    const workspaceIds = new Set([room.id, ...(room.childWorktrees ?? []).map(child => child.id)]);
    const [runtimeSnapshot, cliTerminals, cliAgents] = await Promise.all([
      runtime.read(),
      state.cli.status === 'ready' ? cli.read('terminals') : null,
      state.cli.status === 'ready' ? cli.read('agents') : null,
      ...[...workspaceIds].map(async workspaceId => {
        const [agents, terminals] = await Promise.all([
          orca.host.call('agents.list', { workspaceId }, { signal: controller.signal }),
          orca.host.has('terminal.list') ? orca.host.call('terminal.list', { workspaceId }, { signal: controller.signal }) : null,
        ]);
        hostAgents.set(workspaceId, agents.agents);
        if (terminals) hostTerminals.set(workspaceId, terminals.terminals);
      }),
    ]);
    if (disposed) throw new Error('Worker 已停止。');
    discoveryInput = { ...discoveryInput, hostAgents, hostTerminals, cliAgents, cliTerminals,
      runtime: runtimeSnapshot, mainWorkspaceId: state.mainWorkspaceId };
    state.groups = discoverChatrooms(discoveryInput);
    updateLiveEndpoints(state.groups, hostAgents, hostTerminals, cliAgents, cliTerminals);
    publish();
  }
  function refresh(): Promise<TeamChatSnapshot> {
    if (pending) return pending;
    if (pollTimer !== null) clock.clearTimeout(pollTimer);
    pollTimer = null;
    pending = (async () => {
      let passes = 0;
      do {
        passes++;
        dirty = false;
        if (debounceTimer !== null) clock.clearTimeout(debounceTimer);
        debounceTimer = null;
        try { await refreshOnce(); }
        catch (error) {
          state.stale = true;
          state.warning = error instanceof Error ? error.message.slice(0, 1000) : '工作区刷新失败。';
        }
        publish();
      // A busy host must still answer this request; later invalidations keep their debounce.
      } while (dirty && !disposed && passes < 2);
      return snapshot();
    })().finally(() => { pending = null; schedulePoll(); });
    return pending;
  }
  subscriptions.push(orca.panels.handle('chat.snapshot', async input => {
    if (!panelSeen) { panelSeen = true; panelVisible = true; }
    if (input?.forceRefresh || !state.lastRefreshedAt) return refresh();
    return snapshot();
  }));
  function schedulePoll() {
    if (pollTimer !== null) clock.clearTimeout(pollTimer);
    pollTimer = null;
    if (disposed || !panelSeen || pending) return;
    const delay = panelVisible ? state.pollIntervalSec * 1000 : Math.max(30_000, state.pollIntervalSec * 5000);
    pollTimer = clock.setTimeout(async () => { pollTimer = null; await refresh(); }, delay);
  }
  function invalidate(recheck = false) {
    if (disposed) return;
    dirty = true;
    needsCliCheck ||= recheck;
    if (debounceTimer !== null) clock.clearTimeout(debounceTimer);
    debounceTimer = clock.setTimeout(async () => { debounceTimer = null; await refresh(); }, 100);
  }
  for (const event of ['workspace.changed', 'workspace.created', 'workspace.removed', 'agent.status.changed'] as const) {
    subscriptions.push(orca.events.on(event, () => { invalidate(); }));
  }
  subscriptions.push(orca.settings.onDidChange(({ key }) => {
    if (key === 'orcaCliPath' || key === 'pollIntervalSec') invalidate(key === 'orcaCliPath');
  }));
  subscriptions.push(orca.panels.handle('chat.recheckCli', async () => {
    needsCliCheck = true;
    if (pending) dirty = true;
    return (await refresh()).cli;
  }));
  function findWorkspace(id: string | null) {
    return state.groups.flatMap(group => group.workspaces).find(workspace => workspace.id === id || workspace.childWorktrees?.some(child => child.id === id));
  }
  function updateFocus() {
    for (const group of state.groups) for (const workspace of group.workspaces) {
      for (const child of workspace.childWorktrees ?? []) child.isMainFocused = child.id === state.mainWorkspaceId;
      workspace.isMainFocused = workspace.id === state.mainWorkspaceId || workspace.childWorktrees?.some(child => child.isMainFocused) === true;
    }
  }
  function updateMain(id: string) {
    navigationRevision++;
    state.mainWorkspaceId = id;
    const room = findWorkspace(id);
    state.mainWorkspaceName = room?.childWorktrees?.find(child => child.id === id)?.name ?? room?.name ?? null;
    updateFocus();
  }
  function navigate<T>(operation: () => Promise<T>) {
    const result = navigation.then(async () => {
      if (disposed) throw new Error('Worker 已停止。');
      if (!state.lastRefreshedAt) await refresh();
      return operation();
    });
    navigation = result.catch(() => {});
    return result;
  }
  async function persist(key: string, value: string | boolean | null) {
    try { await orca.storage.set(key, value); }
    catch { orca.log(`Team Chat: 无法保存本地 ${key} 设置。`); }
  }
  const invalidParams = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' });
  async function markVisibleRoom() {
    const room = findWorkspace(state.selectedWorkspaceId);
    if (panelVisible && room) await unread.markRead({ chatroomId: room.id }, mailbox.allMessages(state.groups));
  }
  subscriptions.push(orca.panels.handle('chat.markRead', async input => {
    if (typeof input?.chatroomId !== 'string' || !input.chatroomId) throw invalidParams('chatroomId 必须为非空字符串。');
    if (input.lastReadAt != null && (typeof input.lastReadAt !== 'string' || !Number.isFinite(Date.parse(input.lastReadAt)))) throw invalidParams('lastReadAt 必须为有效时间。');
    if (input.lastReadMessageId != null && typeof input.lastReadMessageId !== 'string') throw invalidParams('lastReadMessageId 必须为字符串。');
    if (!state.lastRefreshedAt) await refresh();
    const room = findWorkspace(input.chatroomId);
    const ok = room?.id === input.chatroomId && await unread.markRead(input, mailbox.allMessages(state.groups));
    publish();
    return { ok: !!ok, chatroomId: input.chatroomId, unreadCount: room?.unreadCount ?? 0, snapshot: snapshot() };
  }));
  subscriptions.push(orca.panels.handle('chat.sendMention', async (input): Promise<SendMentionResult> => {
    if (typeof input?.chatroomId !== 'string' || !input.chatroomId || typeof input.targetEndpointId !== 'string'
      || typeof input.body !== 'string') throw invalidParams('必须指定聊天室、单个成员端点与正文。');
    if (input.subject != null && typeof input.subject !== 'string') throw invalidParams('subject 必须为字符串。');
    for (const key of ['expectedMemberId', 'expectedOrcaSessionId'] as const) {
      if (input[key] != null && typeof input[key] !== 'string') throw invalidParams(`${key} 必须为 string 或 null。`);
    }
    if (input.expectedGen != null && (!Number.isInteger(input.expectedGen) || input.expectedGen < 1)) throw invalidParams('expectedGen 必须为正整数或 null。');
    const hasSelectionCredentials = input.expectedMemberId !== undefined || input.expectedGen !== undefined || input.expectedOrcaSessionId !== undefined;
    if (input.quote != null && (typeof input.quote.messageId !== 'string' || typeof input.quote.senderMention !== 'string'
      || typeof input.quote.excerpt !== 'string')) throw invalidParams('quote 必须包含消息 ID、发送者与摘要。');
    let member: MemberItem | undefined;
    let previous: MemberItem | undefined;
    const canFocus = (candidate: MemberItem | undefined) => !!candidate && !candidate.isRetired
      && (candidate.kind === 'terminal' ? !!candidate.terminalId && liveEndpointIds.has(candidate.endpointId)
        : Boolean(candidate.workspaceId && findWorkspace(candidate.workspaceId)));
    const failure = (errorCode: string, errorMessage: string, canFocusTarget = canFocus(member) || !member && canFocus(previous)): SendMentionResult => ({
      ok: false, targetEndpointId: input.targetEndpointId, targetMentionHandle: member?.mentionHandle ?? null, errorCode, errorMessage,
      fallbackAction: { canCopyDraft: true, canFocusTarget, targetEndpointId: input.targetEndpointId,
        workspaceId: member?.workspaceId ?? previous?.workspaceId ?? null },
    });
    const inactive = (reason: 'not_live' | 'session_mismatch' | 'credential_mismatch' | 'runtime_stale' | 'retired', canFocusTarget?: boolean) => {
      orca.log(`Team Chat: target_inactive reason=${reason}`);
      return failure('target_inactive', '目标成员已关闭、退场或换代，请复制草稿并重新选择成员。', canFocusTarget);
    };
    if (input.targetEndpointId.trim().startsWith('@') || /(?:^|[^\w.-])@(?:all(?=$|[^\w-])|全员)/i.test(input.body)) {
      return failure('broadcast_forbidden', '一期安全限制：不支持 @all / @全员 群发广播，请指定单个活跃成员。');
    }
    if (!input.body.trim()) return failure('invalid_body', '请输入非空消息正文。');
    previous = findWorkspace(input.chatroomId)?.members?.find(item => item.endpointId === input.targetEndpointId && !item.isRetired);
    member = previous;
    if (pending) await pending;
    const observed = endpointRevision;
    try { await verifyLiveEndpointsForSend(input.chatroomId); }
    catch { return failure(state.cli.status === 'ready' ? 'send_failed' : 'cli_not_ready', '无法核验最新成员状态，请保留草稿并刷新后重试。'); }
    if (endpointRevision === observed) return failure(state.cli.status === 'ready' ? 'send_failed' : 'cli_not_ready', state.warning ?? '无法核验最新成员状态，请刷新后重试。');
    const room = findWorkspace(input.chatroomId);
    if (room?.id !== input.chatroomId) return hasSelectionCredentials ? inactive('not_live', false) : failure('target_not_found', '聊天室或目标成员已不存在，请刷新后重新选择。', false);
    const matches = room.members?.filter(item => item.endpointId === input.targetEndpointId) ?? [];
    member = matches.find(item => !item.isRetired) ?? matches[0];
    if (!member) return previous || hasSelectionCredentials ? inactive('not_live') : failure('target_not_found', '目标成员已关闭、退场或不存在，请复制草稿并重新选择成员。');
    if (room.isOrcaTeam && room.runtimeStale) return inactive('runtime_stale');
    if (member.isRetired) return inactive('retired');
    if (member.terminalId && member.orcaSessionId && liveSessions.has(member.terminalId)
      && liveSessions.get(member.terminalId) !== member.orcaSessionId) return inactive('session_mismatch');
    if (matches.filter(item => !item.isRetired).length !== 1 || !liveEndpointIds.has(member.endpointId)) return inactive('not_live');
    if (previous && (previous.memberId !== member.memberId || previous.gen !== member.gen || previous.orcaSessionId !== member.orcaSessionId)
      || input.expectedMemberId !== undefined && input.expectedMemberId !== member.memberId
      || input.expectedGen !== undefined && input.expectedGen !== member.gen
      || input.expectedOrcaSessionId !== undefined && input.expectedOrcaSessionId !== member.orcaSessionId) return inactive('credential_mismatch');
    if (state.cli.status !== 'ready') return failure('cli_not_ready', state.cli.errorMessage ?? 'CLI 尚未就绪，请先重新核验。');
    const quote = input.quote;
    const compact = (value: string, limit: number) => value.replace(/\s+/gu, ' ').trim().slice(0, limit);
    const body = quote ? `> 引用 ${compact(quote.senderMention, 160)}：${compact(quote.excerpt, 280)}\n\n${input.body}` : input.body;
    let receipt: Awaited<ReturnType<typeof cli.sendMention>>;
    try { receipt = await cli.sendMention({ to: member.endpointId, subject: input.subject?.trim() || 'Team Chat 用户消息', body }); }
    catch (error) {
      const detail = error as { code?: string; message?: string } | null;
      const code = detail?.code === 'cli_not_ready' ? 'cli_not_ready' : /surface|unsupported.*recipient|recipient.*unsupported/i.test(detail?.code ?? '') ? 'surface_rejected' : 'send_failed';
      return failure(code, detail?.message ?? String(error));
    }
    if (receipt.deliveryHeld && receipt.messageId) mailbox.holdDelivery(receipt.messageId);
    const warnings = [...receipt.warnings];
    let sentSnapshot: TeamChatSnapshot | null = null;
    try {
      await mailbox.refresh();
      await unread.markRead({ chatroomId: room.id }, mailbox.allMessages(state.groups));
    } catch {
      warnings.push('消息已发送，聊天记录暂未刷新，请稍后刷新查看；无需重复发送。');
    }
    publish();
    try { sentSnapshot = snapshot(); }
    catch { warnings.push('消息已发送，暂时无法更新面板；无需重复发送。'); }
    return { ok: true, targetEndpointId: member.endpointId, targetMentionHandle: member.mentionHandle,
      messageId: receipt.messageId, deliveryHeld: receipt.deliveryHeld, warnings, snapshot: sentSnapshot };
  }));
  subscriptions.push(orca.panels.handle('chat.loadMore', async input => {
    const step = input?.step ?? 100;
    if (!Number.isInteger(step) || step <= 0) throw invalidParams('step 必须为正整数。');
    if (!state.lastRefreshedAt) await refresh();
    let updated = snapshot();
    if ((updated.mailboxLimit ?? 100) < 500) {
      mailbox.expand(step);
      if (pending) dirty = true;
      updated = await refresh();
      // The bounded refresh loop may have already been in its final pass.
      if (dirty) updated = await refresh();
    }
    return { mailboxLimit: updated.mailboxLimit ?? 100, mailboxHasMore: updated.mailboxHasMore ?? false,
      mailboxCappedAtMax: updated.mailboxCappedAtMax ?? false, snapshot: updated };
  }));
  subscriptions.push(orca.panels.handle('chat.focusMember', (input, context) => {
    if (typeof input?.endpointId !== 'string' || !input.endpointId.trim()) throw invalidParams('endpointId 必须为非空字符串。');
    if (input.workspaceId !== undefined && input.workspaceId !== null && typeof input.workspaceId !== 'string') throw invalidParams('workspaceId 必须为 string 或 null。');
    const revision = ++focusRevision;
    let exitedPreviewMode = state.previewMode;
    if (exitedPreviewMode) { state.previewMode = false; publish(); }
    const savedPreview = exitedPreviewMode ? persist('previewMode', false) : Promise.resolve();
    return navigate(async (): Promise<FocusMemberResult> => {
      await savedPreview;
      // The first refresh may have restored a saved preview preference after the click.
      if (state.previewMode) {
        exitedPreviewMode = true;
        state.previewMode = false;
        await persist('previewMode', false);
      }
      const members = state.groups.flatMap(group => group.workspaces).flatMap(room => room.members ?? []);
      const matches = members.filter(member => (member.endpointId === input.endpointId || member.terminalId === input.endpointId
        || member.orcaSessionId !== null && `orca_session_id:${member.orcaSessionId}` === input.endpointId)
        && (!input.workspaceId || member.workspaceId === input.workspaceId));
      const live = matches.filter(member => !member.isRetired);
      const member = live.length === 1 ? live[0] : matches.length === 1 ? matches[0] : null;
      const base = { kind: member?.kind ?? 'unknown', workspaceId: member?.workspaceId ?? input.workspaceId ?? null, exitedPreviewMode } as const;
      const superseded = (): FocusMemberResult => ({ ...base, ok: true, focused: false, degraded: false, superseded: true, toast: '聚焦已被更新的头像点击取代。' });
      if (revision !== focusRevision) return superseded();
      if (!member || member.isRetired || member.kind === 'terminal' && (!member.terminalId || !liveEndpointIds.has(member.endpointId))) {
        publish();
        return { ...base, ok: false, focused: false, degraded: false, errorCode: 'member_unavailable', toast: '成员面板已关闭或无法定位，请刷新后重试。' };
      }
      try {
        if (member.kind === 'terminal') {
          if (!orca.host.has('terminal.focus')) return { ...base, ok: false, focused: false, degraded: false,
            errorCode: 'focus_unsupported', toast: '当前 Orca 不支持终端聚焦，请手动选择成员面板。' };
          const result = await orca.host.call('terminal.focus', { terminalId: member.terminalId! }, { signal: context.signal });
          if (revision !== focusRevision) return superseded();
          if (!result.focused) return { ...base, ok: false, focused: false, degraded: false, errorCode: 'focus_not_moved', toast: '聚焦未移动：面板可能已关闭，或宿主已有更新的聚焦请求。' };
        } else {
          const result = await orca.host.call('workspace.open', { workspaceId: member.workspaceId }, { signal: context.signal });
          if (revision !== focusRevision) return superseded();
          if (!result.opened) return { ...base, ok: false, focused: false, degraded: true, chatTabHint: member.displayName, errorCode: 'workspace_not_opened', toast: '所属工作区未能打开，请刷新后重试。' };
        }
        updateMain(member.workspaceId);
        state.selectedWorkspaceId = findWorkspace(member.workspaceId)?.id ?? member.workspaceId;
        state.selectedWorktreeId = null;
        await persist('selectedWorkspaceId', state.selectedWorkspaceId);
        await persist('selectedWorktreeId', null);
        if (revision !== focusRevision) return superseded();
        await markVisibleRoom();
        publish();
        return member.kind === 'terminal'
          ? { ...base, ok: true, focused: true, degraded: false, toast: null }
          : { ...base, ok: true, focused: false, degraded: true, chatTabHint: member.displayName, toast: `已切换到所属工作区，请手动点击 Chat 标签「${member.displayName}」` };
      } catch {
        if (revision !== focusRevision) return superseded();
        return { ...base, ok: false, focused: false, degraded: member.kind === 'chat', errorCode: 'focus_failed', toast: '聚焦未移动：成员面板可能已关闭，请刷新后重试。' };
      }
    });
  }));
  subscriptions.push(orca.panels.handle('chat.setPanelVisible', async input => {
    if (typeof input?.visible !== 'boolean') throw invalidParams('visible 必须为 boolean。');
    const wasVisible = panelVisible;
    panelSeen = true;
    panelVisible = input.visible;
    if (panelVisible && !wasVisible) {
      await markVisibleRoom();
      publish();
      invalidate();
    }
    schedulePoll();
    return { visible: panelVisible };
  }));
  subscriptions.push(orca.panels.handle('chat.setPreviewMode', input => navigate(async () => {
    if (typeof input?.enabled !== 'boolean') throw invalidParams('enabled 必须为 boolean。');
    state.previewMode = input.enabled;
    await persist('previewMode', state.previewMode);
    publish();
    return { previewMode: state.previewMode, mainWorkspaceId: state.mainWorkspaceId, mainWorkspaceName: state.mainWorkspaceName };
  })));
  subscriptions.push(orca.panels.handle('chat.selectWorkspace', (input, context) => navigate(async () => {
    if (typeof input?.workspaceId !== 'string' || !input.workspaceId) throw invalidParams('workspaceId 必须为非空字符串。');
    if (input.filterWorktreeId !== undefined && input.filterWorktreeId !== null && typeof input.filterWorktreeId !== 'string') throw invalidParams('filterWorktreeId 必须为 string 或 null。');
    const failure = (error: string) => ({ ok: false, selectedWorkspaceId: state.selectedWorkspaceId ?? input.workspaceId, previewMode: state.previewMode, mainWindowSwitched: false, error });
    if (input.workspaceId === UNASSIGNED_CHATROOM_ID) {
      if (input.filterWorktreeId != null) throw invalidParams('未归属消息没有子工作树筛选。');
      navigationRevision++;
      state.selectedWorkspaceId = UNASSIGNED_CHATROOM_ID;
      state.selectedWorktreeId = null;
      await persist('selectedWorkspaceId', UNASSIGNED_CHATROOM_ID);
      await persist('selectedWorktreeId', null);
      publish();
      return { ok: true, selectedWorkspaceId: UNASSIGNED_CHATROOM_ID, previewMode: state.previewMode, mainWindowSwitched: false };
    }
    const room = findWorkspace(input.workspaceId);
    if (!room) return failure('工作区已移除或列表中不可用，请刷新后重试。');
    const filter = input.filterWorktreeId !== undefined ? input.filterWorktreeId : room.id === input.workspaceId ? null : input.workspaceId;
    if (filter !== null && !room.childWorktrees?.some(child => child.id === filter)) throw invalidParams('子工作树不属于当前聊天室。');
    const target = filter ?? room.id;
    if (!state.previewMode) {
      try {
        const result = await orca.host.call('workspace.open', { workspaceId: target }, { signal: context.signal });
        if (result.opened !== true) return failure('Orca 未确认主窗口已切换。');
        updateMain(target);
      } catch (error) { return failure(error instanceof Error ? error.message : '主窗口切换失败。'); }
    }
    navigationRevision++;
    state.selectedWorkspaceId = room.id;
    state.selectedWorktreeId = filter;
    await persist('selectedWorkspaceId', state.selectedWorkspaceId);
    await persist('selectedWorktreeId', filter);
    await markVisibleRoom();
    publish();
    return { ok: true, selectedWorkspaceId: state.selectedWorkspaceId, previewMode: state.previewMode, mainWindowSwitched: !state.previewMode };
  })));
  subscriptions.push(orca.panels.handle('chat.setWorktreeFilter', input => navigate(async () => {
    if (input?.worktreeId !== null && (typeof input?.worktreeId !== 'string' || !input.worktreeId)) throw invalidParams('worktreeId 必须为非空 string 或 null。');
    const room = findWorkspace(state.selectedWorkspaceId);
    if (input.worktreeId !== null && !room?.childWorktrees?.some(child => child.id === input.worktreeId)) throw invalidParams('子工作树不属于当前聊天室。');
    navigationRevision++;
    state.selectedWorktreeId = input.worktreeId;
    await persist('selectedWorktreeId', input.worktreeId);
    publish();
    return { selectedWorktreeId: state.selectedWorktreeId };
  })));
  subscriptions.push(orca.panels.handle('chat.switchMainToSelected', (_input, context) => navigate(async () => {
    const id = state.selectedWorktreeId ?? state.selectedWorkspaceId;
    if (!id || !findWorkspace(id)) return { ok: false, switchedWorkspaceId: null, error: '没有可切换的已选工作区。' };
    try {
      const result = await orca.host.call('workspace.open', { workspaceId: id }, { signal: context.signal });
      if (result.opened !== true) return { ok: false, switchedWorkspaceId: null, error: 'Orca 未确认主窗口已切换。' };
      updateMain(id);
      publish();
      return { ok: true, switchedWorkspaceId: id };
    } catch (error) { return { ok: false, switchedWorkspaceId: null, error: error instanceof Error ? error.message : '主窗口切换失败。' }; }
  })));
  return {
    dispose() {
      disposed = true;
      focusRevision++;
      if (debounceTimer !== null) clock.clearTimeout(debounceTimer);
      if (pollTimer !== null) clock.clearTimeout(pollTimer);
      controller.abort();
      cli.dispose();
      runtime.dispose();
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
}
