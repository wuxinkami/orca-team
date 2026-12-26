import type { OrcaWorkerApi } from 'orca/worker';
import type { FocusMemberResult, MemberItem, MemberVisualState, SendMentionResult, TeamChatSnapshot } from '../shared/protocol.ts';
import { CHAT_STATE_EVENT, UNASSIGNED_CHATROOM_ID } from '../shared/protocol.ts';
import { createCliAdapter } from './cli.ts';
import type { CliOptions } from './cli.ts';
import { createRuntimeReader } from './runtime.ts';
import type { RuntimeOptions, RuntimeRecord } from './runtime.ts';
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

const MAX_HOST_RPC_CONCURRENCY = 4;
const CLI_METADATA_RECONCILE_MS = 60_000;
const MAX_PUSH_SNAPSHOT_BYTES = 200 * 1024;
/** Orca Host enforces a 1 MiB JSON cap on plugin RPC replies; leave headroom for RPC envelopes. */
const MAX_RPC_SNAPSHOT_BYTES = 900 * 1024;
const MAX_WIRE_MESSAGE_BODY_CHARS = 65_536;
const MAX_WIRE_ENVELOPE_CHARS = 16_384;
const MAX_WIRE_UNREFERENCED_RETIRED_MEMBERS = 40;

function compactSnapshotForWire(payload: TeamChatSnapshot): number {
  let byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (byteLength <= MAX_RPC_SNAPSHOT_BYTES) return byteLength;

  // Stage 1: Drop redundant rawBody (parsed body + envelope.rawEnvelope already carry content)
  // and worker-only previousAliases on activeChatroom.members.
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (msg.body && msg.rawBody) msg.rawBody = '';
    }
  }
  if (Array.isArray(payload.activeChatroom?.members)) {
    for (const member of payload.activeChatroom.members) {
      delete member.previousAliases;
    }
  }
  byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (byteLength <= MAX_RPC_SNAPSHOT_BYTES) return byteLength;

  // Stage 2: Trim excess unreferenced retired historical members while keeping all active members,
  // any retired member referenced by visible messages, and the most recent retired tail.
  if (payload.activeChatroom && Array.isArray(payload.activeChatroom.members)) {
    const referencedIds = new Set<string>();
    for (const msg of payload.messages ?? []) {
      for (const part of [msg.sender, msg.recipient]) {
        if (!part) continue;
        if (part.endpointId) referencedIds.add(part.endpointId);
        if (part.handle) referencedIds.add(part.handle);
        if (part.memberId) referencedIds.add(part.memberId);
      }
    }
    const isEssentialMember = (member: MemberItem) => !member.isRetired
      || referencedIds.has(member.endpointId)
      || Boolean(member.terminalId && referencedIds.has(member.terminalId))
      || Boolean(member.memberId && referencedIds.has(member.memberId))
      || Boolean(member.orcaSessionId && referencedIds.has(`orca_session_id:${member.orcaSessionId}`));
    const unreferencedRetired = payload.activeChatroom.members.filter(member => !isEssentialMember(member));
    if (unreferencedRetired.length > MAX_WIRE_UNREFERENCED_RETIRED_MEMBERS) {
      const keptRetired = new Set(unreferencedRetired.slice(-MAX_WIRE_UNREFERENCED_RETIRED_MEMBERS));
      payload.activeChatroom.members = payload.activeChatroom.members.filter(
        member => isEssentialMember(member) || keptRetired.has(member),
      );
      byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (byteLength <= MAX_RPC_SNAPSHOT_BYTES) return byteLength;
    }
  }

  // Stage 3: Clamp outlier single-message bodies or envelopes.
  let clampedOutlier = false;
  for (const msg of payload.messages ?? []) {
    if (msg.envelope?.rawEnvelope && msg.envelope.rawEnvelope.length > MAX_WIRE_ENVELOPE_CHARS) {
      msg.envelope.rawEnvelope = `${msg.envelope.rawEnvelope.slice(0, MAX_WIRE_ENVELOPE_CHARS)}\n…[信封过长已截断]`;
      clampedOutlier = true;
    }
    if (msg.body && msg.body.length > MAX_WIRE_MESSAGE_BODY_CHARS) {
      msg.body = `${msg.body.slice(0, MAX_WIRE_MESSAGE_BODY_CHARS)}\n\n…[正文过长已截断，请前往终端查看完整输出]`;
      clampedOutlier = true;
    }
  }
  if (clampedOutlier) {
    byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (byteLength <= MAX_RPC_SNAPSHOT_BYTES) return byteLength;
  }

  // Stage 4: Binary-search the largest newest suffix of messages that fits under MAX_RPC_SNAPSHOT_BYTES.
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const fullMessages = payload.messages;
    let lo = 1;
    let hi = fullMessages.length;
    let best = fullMessages.length;
    let bestBytes = byteLength;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      payload.messages = fullMessages.slice(mid);
      const candidateBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (candidateBytes <= MAX_RPC_SNAPSHOT_BYTES) {
        best = mid;
        bestBytes = candidateBytes;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    payload.messages = fullMessages.slice(best);
    payload.mailboxCappedAtMax = true;
    payload.mailboxHasMore = false;
    byteLength = best < fullMessages.length
      ? bestBytes
      : Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (byteLength <= MAX_RPC_SNAPSHOT_BYTES) return byteLength;
  }

  if (payload.activeChatroom && Array.isArray(payload.activeChatroom.members)) {
    payload.activeChatroom.members = payload.activeChatroom.members.filter(member => !member.isRetired);
    byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  }
  return byteLength;
}

type RpcPriority = 'high' | 'normal';

function createRpcPool(limit: number) {
  let active = 0;
  const highQueue: (() => void)[] = [];
  const normalQueue: (() => void)[] = [];
  function pump() {
    while (active < limit) {
      const next = highQueue.shift() ?? normalQueue.shift();
      if (!next) break;
      active++;
      next();
    }
  }
  return function run<T>(priority: RpcPriority, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
          active--;
          pump();
        });
      };
      if (active < limit) {
        active++;
        start();
      } else if (priority === 'high') {
        highQueue.push(start);
      } else {
        normalQueue.push(start);
      }
    });
  };
}

function sortedIdsSignature(ids: Iterable<string>): string {
  return [...ids].sort().join('\0');
}

function isCompleteCliList(
  value: unknown,
  listKey: 'agents' | 'terminals' | 'worktrees',
  targetHostId?: string | null,
): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as {
    truncated?: unknown;
    totalCount?: unknown;
    hostScope?: { hostIds?: unknown; omittedHostIds?: unknown } | null;
    [key: string]: unknown;
  };
  const rows = obj[listKey];
  if (!Array.isArray(rows)) return false;
  if (obj.truncated === true) return false;
  if (typeof obj.totalCount === 'number' && Number.isFinite(obj.totalCount) && obj.totalCount > rows.length) return false;
  const hostScope = obj.hostScope;
  if (hostScope && typeof hostScope === 'object') {
    const omitted = Array.isArray(hostScope.omittedHostIds) ? hostScope.omittedHostIds : null;
    const hostIds = Array.isArray(hostScope.hostIds) ? hostScope.hostIds : null;
    if (targetHostId) {
      if (omitted && omitted.includes(targetHostId)) return false;
      if (hostIds && !hostIds.includes(targetHostId)) return false;
      if (omitted && omitted.length > 0 && !hostIds) return false;
    } else if (omitted && omitted.length > 0) {
      return false;
    }
  }
  return true;
}

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function worktreeAliases(value: string): string[] {
  const bare = value.startsWith('id:') ? value.slice(3)
    : value.startsWith('identity:') ? value.slice(9) : value;
  return [value, bare, `identity:${bare}`, `id:${bare}`];
}

function hostEndpointSignature(
  hostAgents: Map<string, RuntimeRecord[]>,
  hostTerminals: Map<string, RuntimeRecord[]>,
): string {
  const tokens: string[] = [];
  for (const [wsId, terminals] of hostTerminals) {
    for (const t of terminals) {
      const id = typeof t?.id === 'string' ? t.id : typeof t?.handle === 'string' ? t.handle : '';
      if (id) tokens.push(`t:${wsId}:${id}`);
    }
  }
  for (const [wsId, agents] of hostAgents) {
    for (const a of agents) {
      const tid = typeof a?.terminalId === 'string' ? a.terminalId : '';
      const sid = typeof a?.orcaSessionId === 'string' ? a.orcaSessionId : typeof a?.sessionId === 'string' ? a.sessionId : '';
      const kind = typeof a?.kind === 'string' ? a.kind : '';
      if (tid || sid) tokens.push(`a:${wsId}:${kind}:${tid}:${sid}`);
    }
  }
  return tokens.sort().join('\0');
}

function mapEventVisualState(raw: unknown): MemberVisualState | null {
  if (raw === 'working') return 'working';
  if (raw === 'blocked' || raw === 'waiting') return 'blocked';
  if (raw === 'done') return 'done';
  return null;
}

/** All callers use the panel bridge; host/process details stay behind this interface. */
export function startTeamChatWorker(orca: OrcaWorkerApi, options: WorkerOptions = {}) {
  const cli = createCliAdapter(options.cli);
  const mailbox = createMailbox(limit => cli.inbox(limit));
  const runtime = createRuntimeReader(options.runtime, () => invalidate('runtime'));
  const rpc = createRpcPool(MAX_HOST_RPC_CONCURRENCY);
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
    pollIntervalSec: 15, previewMode: false,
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
  let dirtyTopology = true;
  let dirtyEndpoints = true;
  let dirtyRuntime = true;
  let dirtyMailbox = true;
  let dirtyCliWorktrees = true;
  let dirtyCliEndpoints = true;
  let forceNextRefresh = false;
  const dirtyWorkspaceIds = new Set<string>();
  let needsCliCheck = true;
  let debounceTimer: unknown = null;
  let pollTimer: unknown = null;
  let panelSeen = false;
  let panelVisible = false;
  let preferencesLoaded = false;
  let navigationRevision = 0;
  let focusRevision = 0;
  let endpointRevision = 0;
  let groupsVersion = 0;
  let lastCliWorktreesAt = -Infinity;
  let lastCliEndpointsAt = -Infinity;
  let lastWorkspaceIdsSig = '';
  let lastHostEndpointsSig = '';
  let cachedCliWorktrees: unknown = null;
  let cachedCliAgents: unknown = null;
  let cachedCliTerminals: unknown = null;
  let cachedListing: { workspaces: RuntimeRecord[]; truncated: boolean; statusTruncated?: boolean } | null = null;
  let cachedProjects: { projects: RuntimeRecord[]; truncated: boolean } = { projects: [], truncated: true };
  let cachedTerminalsTruncated = false;
  let hostTerminalsTruncatedWorkspaces = new Set<string>();
  let cachedSupportsStatus = orca.api.minor >= 7;
  let liveEndpointIds = new Set<string>();
  let liveTerminalIds = new Set<string>();
  let cliLiveTerminalIds = new Set<string>();
  let liveSessions = new Map<string, Set<string>>();
  let ambiguousPaneTerminals = new Set<string>();
  let discoveryInput: DiscoveryInput | null = null;
  let cachedSnapshot: { revision: number; payload: TeamChatSnapshot; byteLength: number } | null = null;
  type IndexedMember = { room: TeamChatSnapshot['groups'][number]['workspaces'][number]; member: MemberItem };
  let knownWorkspaceIds = new Set<string>();
  let workspaceRoomIndex = new Map<string, TeamChatSnapshot['groups'][number]['workspaces'][number]>();
  let activeByTerminal = new Map<string, IndexedMember[]>();
  let activeByPane = new Map<string, IndexedMember[]>();

  function invalidateSnapshotCache() {
    cachedSnapshot = null;
  }

  function rebuildIndexes(groups: TeamChatSnapshot['groups'], workspaces: readonly RuntimeRecord[]) {
    knownWorkspaceIds = new Set(workspaces.map(w => w.id).filter((id): id is string => typeof id === 'string' && id.length > 0));
    workspaceRoomIndex = new Map();
    activeByTerminal = new Map();
    activeByPane = new Map();
    const pushIndex = (map: Map<string, IndexedMember[]>, key: string | null | undefined, entry: IndexedMember) => {
      if (!key) return;
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push(entry);
    };
    for (const group of groups) {
      for (const room of group.workspaces) {
        workspaceRoomIndex.set(room.id, room);
        for (const child of room.childWorktrees ?? []) workspaceRoomIndex.set(child.id, room);
        for (const member of room.members ?? []) {
          if (member.isRetired) continue;
          const indexed: IndexedMember = { room, member };
          if (member.terminalId) pushIndex(activeByTerminal, member.terminalId, indexed);
          if (member.endpointId && member.endpointId !== member.terminalId) pushIndex(activeByTerminal, member.endpointId, indexed);
          if (member.paneKey) pushIndex(activeByPane, member.paneKey, indexed);
        }
      }
    }
  }

  function updateLiveEndpoints(
    groups: TeamChatSnapshot['groups'],
    hostAgents: Map<string, RuntimeRecord[]>,
    hostTerminals: Map<string, RuntimeRecord[]>,
    cliAgents: unknown,
    cliTerminals: unknown,
    workspaces: readonly RuntimeRecord[] = discoveryInput?.workspaces ?? [],
    cliWorktrees: unknown = discoveryInput?.cliWorktrees ?? null,
  ) {
    const entries = (value: unknown, key: string): RuntimeRecord[] => {
      const list = value && typeof value === 'object' ? (value as RuntimeRecord)[key] : null;
      return Array.isArray(list) ? list : [];
    };
    const text = (value: unknown) => typeof value === 'string' && value ? value : null;

    const wsHostById = new Map<string, string>();
    const wsAliasesById = new Map<string, Set<string>>();
    const hostAliasToWsIds = new Map<string, Set<string>>();
    const registerWsAlias = (host: string, wsId: string, raw: string | null) => {
      if (!raw) return;
      const set = wsAliasesById.get(wsId);
      if (!set) return;
      for (const alias of worktreeAliases(raw)) {
        set.add(alias);
        addToSetMap(hostAliasToWsIds, `${host}\0${alias}`, wsId);
      }
    };
    for (const ws of workspaces) {
      const wsId = text(ws?.id);
      if (!wsId) continue;
      const host = text(ws.hostId) ?? 'local';
      wsHostById.set(wsId, host);
      wsAliasesById.set(wsId, new Set());
      registerWsAlias(host, wsId, wsId);
      const wsPath = text(ws.path);
      if (wsPath) addToSetMap(hostAliasToWsIds, `${host}\0path:${wsPath}`, wsId);
    }
    for (const wt of entries(cliWorktrees, 'worktrees')) {
      const host = text(wt.hostId) ?? text(wt.executionHostId) ?? text(wt.identity?.executionHostId) ?? text(wt.identity?.hostId) ?? 'local';
      const candidateWsIds = new Set<string>();
      for (const ref of [text(wt.id), text(wt.identity?.key)]) {
        if (!ref) continue;
        for (const alias of worktreeAliases(ref)) {
          for (const id of hostAliasToWsIds.get(`${host}\0${alias}`) ?? []) candidateWsIds.add(id);
        }
      }
      const wtPath = text(wt.path);
      if (candidateWsIds.size === 0 && wtPath) {
        for (const id of hostAliasToWsIds.get(`${host}\0path:${wtPath}`) ?? []) candidateWsIds.add(id);
      }
      if (candidateWsIds.size === 1) {
        const wsId = [...candidateWsIds][0];
        registerWsAlias(host, wsId, text(wt.id));
        registerWsAlias(host, wsId, text(wt.identity?.key));
      }
    }

    const cliTerminalRows = entries(cliTerminals, 'terminals');
    const allTerminals = [...hostTerminals.values()].flat().concat(cliTerminalRows);
    const inactiveTerminals = new Set(allTerminals.filter(isInactiveEndpoint).map(entry => text(entry.handle) ?? text(entry.id)));
    const scopedPaneToTerminals = new Map<string, Set<string>>();
    const unscopedHostPaneToTerminals = new Map<string, Set<string>>();
    const hostPaneToTerminals = new Map<string, Set<string>>();
    const globalPaneToTerminals = new Map<string, Set<string>>();
    const liveAliases = new Set<string>();
    liveTerminalIds = new Set();
    cliLiveTerminalIds = new Set();
    liveSessions = new Map();
    ambiguousPaneTerminals = new Set();

    const recordPane = (id: string, pane: string | null, host: string, aliases: Iterable<string> | null) => {
      if (!pane) return;
      addToSetMap(hostPaneToTerminals, `${host}\0${pane}`, id);
      addToSetMap(globalPaneToTerminals, pane, id);
      let hasScoped = false;
      if (aliases) {
        for (const alias of aliases) {
          hasScoped = true;
          addToSetMap(scopedPaneToTerminals, `${host}\0${alias}\0${pane}`, id);
        }
      }
      if (!hasScoped) addToSetMap(unscopedHostPaneToTerminals, `${host}\0${pane}`, id);
    };

    for (const [wsId, rows] of hostTerminals) {
      const host = wsHostById.get(wsId) ?? 'local';
      const aliases = wsAliasesById.get(wsId) ?? null;
      for (const entry of rows) {
        const id = text(entry.handle) ?? text(entry.id);
        if (!id || inactiveTerminals.has(id)) continue;
        liveTerminalIds.add(id);
        liveAliases.add(id);
        const pane = text(entry.paneKey) ?? (entry.tabId && entry.leafId ? `${entry.tabId}:${entry.leafId}` : null);
        recordPane(id, pane, host, aliases);
      }
    }
    for (const entry of cliTerminalRows) {
      const id = text(entry.handle) ?? text(entry.id);
      if (!id || inactiveTerminals.has(id)) continue;
      liveTerminalIds.add(id);
      cliLiveTerminalIds.add(id);
      liveAliases.add(id);
      const pane = text(entry.paneKey) ?? (entry.tabId && entry.leafId ? `${entry.tabId}:${entry.leafId}` : null);
      const host = text(entry.executionHostId) ?? text(entry.hostId) ?? 'local';
      const wt = text(entry.worktreeId) ?? text(entry.workspaceId);
      recordPane(id, pane, host, wt ? worktreeAliases(wt) : null);
    }

    for (const entry of entries(cliAgents, 'agents')) {
      const session = text(entry.orcaSessionId);
      if (isInactiveEndpoint(entry)) continue;
      let terminal = text(entry.terminalId) ?? text(entry.terminal_handle);
      if (!terminal) {
        const pane = text(entry.paneKey);
        if (pane) {
          const entryHost = text(entry.hostId) ?? text(entry.executionHostId);
          const entryWt = text(entry.worktreeId) ?? text(entry.workspaceId);
          let candidates: Set<string> | undefined;
          if (entryWt) {
            const host = entryHost ?? 'local';
            candidates = scopedPaneToTerminals.get(`${host}\0${entryWt}\0${pane}`)
              ?? unscopedHostPaneToTerminals.get(`${host}\0${pane}`);
          } else if (entryHost) {
            candidates = hostPaneToTerminals.get(`${entryHost}\0${pane}`);
          } else {
            candidates = globalPaneToTerminals.get(pane);
          }
          if (candidates && candidates.size === 1) {
            terminal = [...candidates][0];
          } else if (candidates && candidates.size > 1) {
            for (const cid of candidates) ambiguousPaneTerminals.add(cid);
          }
        }
      }
      if (terminal && !inactiveTerminals.has(terminal)) {
        liveTerminalIds.add(terminal);
        liveAliases.add(terminal);
        if (session) addToSetMap(liveSessions, terminal, session);
      }
      if (session && (!terminal || !inactiveTerminals.has(terminal))) {
        liveAliases.add(`orca_session_id:${session}`);
      }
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
    const cliAgentsQueried = state.cli.status === 'ready';
    liveEndpointIds = new Set(groups.flatMap(group => group.workspaces).flatMap(room => room.members ?? [])
      .filter(member => {
        if (member.isRetired) return false;
        const aliasLive = liveAliases.has(member.endpointId)
          || Boolean(member.orcaSessionId && liveAliases.has(`orca_session_id:${member.orcaSessionId}`));
        if (!aliasLive) return false;
        if (member.terminalId && ambiguousPaneTerminals.has(member.terminalId)) return false;
        if (member.terminalId && member.orcaSessionId) {
          const sessions = liveSessions.get(member.terminalId);
          if (cliAgentsQueried) {
            if (!sessions || sessions.size !== 1 || !sessions.has(member.orcaSessionId)) return false;
          } else if (sessions && (sessions.size !== 1 || !sessions.has(member.orcaSessionId))) {
            return false;
          }
        }
        return true;
      })
      .map(member => member.endpointId));
    endpointRevision++;
  }

  function buildCurrentSnapshot(): { payload: TeamChatSnapshot; byteLength: number } {
    const rev = state.stateRevision ?? 0;
    if (cachedSnapshot && cachedSnapshot.revision === rev) {
      return { payload: cachedSnapshot.payload, byteLength: cachedSnapshot.byteLength };
    }
    const buckets = mailbox.roomBuckets(state.groups, groupsVersion);
    for (const group of state.groups) {
      for (const room of group.workspaces) {
        room.unreadCount = unread.countBucket(room.id, buckets.get(room.id) ?? []);
      }
    }
    const room = findWorkspace(state.selectedWorkspaceId);
    state.activeChatroom = room ?? null;
    if (room) state.selectedWorkspaceId = room.id;
    if (state.lastRefreshedAt && !room?.childWorktrees?.some(child => child.id === state.selectedWorktreeId)) state.selectedWorktreeId = null;
    Object.assign(state, mailbox.view(state.groups, state.selectedWorkspaceId, state.selectedWorktreeId ?? null, groupsVersion));
    const payload = structuredClone({
      ...state,
      groups: state.groups.map(group => ({
        ...group,
        workspaces: group.workspaces.map(item => {
          const { members: _omitted, ...summary } = item;
          return summary;
        }),
      })),
    });
    const byteLength = compactSnapshotForWire(payload);
    cachedSnapshot = { revision: rev, payload, byteLength };
    return { payload, byteLength };
  }

  function snapshot(): TeamChatSnapshot {
    return structuredClone(buildCurrentSnapshot().payload);
  }

  function publish() {
    if (!disposed) {
      state.stateRevision = (state.stateRevision ?? 0) + 1;
      invalidateSnapshotCache();
      try {
        const { payload, byteLength } = buildCurrentSnapshot();
        orca.panels.post(CHAT_STATE_EVENT, byteLength <= MAX_PUSH_SNAPSHOT_BYTES
          ? payload : { schemaVersion: 1, delta: 'refresh_required', stateRevision: state.stateRevision, lastRefreshedAt: state.lastRefreshedAt });
      }
      catch { orca.log('Team Chat: 无法推送快照，请通过 chat.snapshot 重试。'); }
    }
  }

  async function fetchWorkspaceEndpoints(
    workspaceIds: readonly string[],
    hostAgents: Map<string, RuntimeRecord[]>,
    hostTerminals: Map<string, RuntimeRecord[]>,
    priority: RpcPriority,
  ): Promise<{ truncated: boolean; truncatedWorkspaces: Set<string> }> {
    const hasTerminalList = orca.host.has('terminal.list');
    let truncated = false;
    const truncatedWorkspaces = new Set<string>();
    await Promise.all(workspaceIds.map(async workspaceId => {
      const [agentsRes, terminalsRes] = await Promise.all([
        rpc(priority, () => orca.host.call('agents.list', { workspaceId }, { signal: controller.signal })),
        hasTerminalList
          ? rpc(priority, () => orca.host.call('terminal.list', { workspaceId }, { signal: controller.signal }))
          : Promise.resolve(null),
      ]);
      hostAgents.set(workspaceId, agentsRes.agents);
      if (terminalsRes) {
        hostTerminals.set(workspaceId, terminalsRes.terminals);
        if (terminalsRes.truncated) {
          truncated = true;
          truncatedWorkspaces.add(workspaceId);
        }
      }
    }));
    return { truncated, truncatedWorkspaces };
  }

  function hasUnresolvedActiveTeamEndpoints(runtimeSnapshot: { teams: { roster: RuntimeRecord }[] }): boolean {
    if (!runtimeSnapshot.teams.length) return false;
    for (const team of runtimeSnapshot.teams) {
      const members = Object.values(team.roster.members ?? {}) as RuntimeRecord[];
      for (const m of members) {
        if (!m || m.retired_at || ['retired', 'closed', 'offline'].includes(m.status)) continue;
        const handle = typeof m.terminal_handle === 'string' ? m.terminal_handle
          : (typeof m.address === 'string' && m.address.startsWith('term_') ? m.address : null);
        const sess = typeof m.orca_session_id === 'string' ? m.orca_session_id : null;
        if (handle && !liveTerminalIds.has(handle)) return true;
        if (sess && !liveEndpointIds.has(`orca_session_id:${sess}`) && (!handle || !liveSessions.has(handle))) return true;
      }
    }
    return false;
  }

  async function refreshOnce() {
    const observedNavigation = navigationRevision;
    const isCold = !state.lastRefreshedAt || !discoveryInput || !cachedListing;
    const force = forceNextRefresh || isCold;
    const wantTopology = force || dirtyTopology;
    const wantRuntime = force || dirtyRuntime || wantTopology;
    const wantMailbox = force || dirtyMailbox;
    const targetedWorkspaces = !wantTopology && dirtyWorkspaceIds.size > 0 ? [...dirtyWorkspaceIds] : null;
    const wantAllEndpoints = force || wantTopology || (dirtyEndpoints && !targetedWorkspaces);

    // Clear consumed dirty flags BEFORE awaits so events arriving mid-refresh re-arm dirty cleanly.
    forceNextRefresh = false;
    dirtyTopology = false;
    dirtyEndpoints = false;
    dirtyRuntime = false;
    dirtyMailbox = false;
    dirtyWorkspaceIds.clear();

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
      ? Math.max(3, Math.min(60, settings.pollIntervalSec)) : 15;
    let cliJustVerified = false;
    if (needsCliCheck) {
      needsCliCheck = false;
      cliJustVerified = true;
      state.cli = { ...state.cli, status: 'checking' };
      state.stale = true;
      publish();
      state.cli = await cli.check(typeof settings.orcaCliPath === 'string' ? settings.orcaCliPath.trim() : null);
    }

    const supportsStatus = orca.api.minor >= 7;
    cachedSupportsStatus = supportsStatus;

    let listing = cachedListing;
    let projects = cachedProjects;
    let context: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null = null;
    let contextFetched = false;

    if (wantTopology || wantRuntime) {
      const [nextListing, nextProjects, nextContext] = await Promise.all([
        rpc('normal', () => orca.host.call('workspace.list', supportsStatus ? { includeStatus: true } : {}, { signal: controller.signal })),
        orca.host.has('project.list')
          ? rpc('normal', () => orca.host.call('project.list', {}, { signal: controller.signal }))
          : Promise.resolve({ projects: [], truncated: true }),
        rpc('normal', () => orca.host.call('workspace.readContext', {}, { signal: controller.signal })),
      ]);
      listing = nextListing;
      projects = nextProjects;
      context = nextContext;
      contextFetched = true;
      cachedListing = listing;
      cachedProjects = projects;
    }

    const workspaceList = listing?.workspaces ?? [];
    const nextWorkspaceIdsSig = sortedIdsSignature(workspaceList.map(w => w.id));
    const workspacesChanged = nextWorkspaceIdsSig !== lastWorkspaceIdsSig;
    lastWorkspaceIdsSig = nextWorkspaceIdsSig;

    const hostAgents = new Map<string, RuntimeRecord[]>(discoveryInput?.hostAgents ?? []);
    const hostTerminals = new Map<string, RuntimeRecord[]>(discoveryInput?.hostTerminals ?? []);
    let terminalsTruncated = cachedTerminalsTruncated;

    if (wantAllEndpoints || workspacesChanged) {
      hostAgents.clear();
      hostTerminals.clear();
      const fetched = await fetchWorkspaceEndpoints(workspaceList.map(w => w.id), hostAgents, hostTerminals, 'normal');
      terminalsTruncated = fetched.truncated;
      hostTerminalsTruncatedWorkspaces = fetched.truncatedWorkspaces;
      cachedTerminalsTruncated = terminalsTruncated;
    } else if (targetedWorkspaces && targetedWorkspaces.length > 0) {
      const validIds = new Set(workspaceList.map(w => w.id));
      const scopedIds = targetedWorkspaces.filter(id => validIds.has(id));
      if (scopedIds.length > 0) {
        const fetched = await fetchWorkspaceEndpoints(scopedIds, hostAgents, hostTerminals, 'normal');
        for (const id of scopedIds) {
          if (fetched.truncatedWorkspaces.has(id)) hostTerminalsTruncatedWorkspaces.add(id);
          else hostTerminalsTruncatedWorkspaces.delete(id);
        }
        terminalsTruncated = hostTerminalsTruncatedWorkspaces.size > 0;
        cachedTerminalsTruncated = terminalsTruncated;
      }
    }

    const nextHostEndpointsSig = hostEndpointSignature(hostAgents, hostTerminals);
    const hostEndpointsChanged = nextHostEndpointsSig !== lastHostEndpointsSig;
    lastHostEndpointsSig = nextHostEndpointsSig;

    const runtimeSnapshot = wantRuntime || !discoveryInput
      ? await runtime.read()
      : discoveryInput.runtime;

    const nowMs = clock.now();
    let cliWorktrees = cachedCliWorktrees;
    let cliAgents = cachedCliAgents;
    let cliTerminals = cachedCliTerminals;

    if (state.cli.status === 'ready') {
      const needWorktrees = force || cliJustVerified || dirtyCliWorktrees || workspacesChanged
        || cliWorktrees === null || (nowMs - lastCliWorktreesAt >= CLI_METADATA_RECONCILE_MS);
      const needEndpoints = force || cliJustVerified || dirtyCliEndpoints || workspacesChanged || hostEndpointsChanged
        || cliAgents === null || cliTerminals === null
        || (wantRuntime && hasUnresolvedActiveTeamEndpoints(runtimeSnapshot))
        || (nowMs - lastCliEndpointsAt >= CLI_METADATA_RECONCILE_MS);

      dirtyCliWorktrees = false;
      dirtyCliEndpoints = false;

      if (needWorktrees) {
        cliWorktrees = await cli.read('worktrees');
        cachedCliWorktrees = cliWorktrees;
        lastCliWorktreesAt = clock.now();
      }
      if (needEndpoints) {
        cliAgents = await cli.read('agents');
        cliTerminals = await cli.read('terminals');
        cachedCliAgents = cliAgents;
        cachedCliTerminals = cliTerminals;
        lastCliEndpointsAt = clock.now();
      }
    } else {
      cliWorktrees = null;
      cliAgents = null;
      cliTerminals = null;
    }

    const effectiveMainWorkspaceId = contextFetched
      ? (context?.workspaceId ?? null)
      : state.mainWorkspaceId;

    const discovery: DiscoveryInput = {
      workspaces: workspaceList,
      projects: projects.projects,
      hostAgents,
      hostTerminals,
      cliWorktrees,
      cliAgents,
      cliTerminals,
      runtime: runtimeSnapshot,
      mainWorkspaceId: observedNavigation === navigationRevision ? effectiveMainWorkspaceId : state.mainWorkspaceId,
    };
    const groups = discoverChatrooms(discovery);
    let mailboxWarning: string | null = null;
    if (state.cli.status === 'ready' && (wantMailbox || cliJustVerified)) {
      try { await mailbox.refresh(); }
      catch (error) { mailboxWarning = error instanceof Error ? error.message.slice(0, 1000) : '邮箱刷新失败，保留上次有效消息。'; }
    }
    if (disposed) return;
    state.groups = groups;
    groupsVersion++;
    discoveryInput = discovery;
    rebuildIndexes(groups, workspaceList);
    updateLiveEndpoints(groups, hostAgents, hostTerminals, cliAgents, cliTerminals, workspaceList, cliWorktrees);
    if (contextFetched && observedNavigation === navigationRevision) {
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
      const buckets = mailbox.roomBuckets(state.groups, groupsVersion);
      await unread.reconcile(
        state.groups.flatMap(group => group.workspaces.map(room => room.id)),
        mailbox.allMessages(state.groups, groupsVersion),
        panelVisible ? state.selectedWorkspaceId : null,
        buckets,
      );
    }
    const cliIncomplete = (value: unknown, key: 'worktrees' | 'agents' | 'terminals') =>
      state.cli.status === 'ready' && !isCompleteCliList(value, key);
    state.truncated = {
      workspaces: Boolean(listing?.truncated) || cliIncomplete(cliWorktrees, 'worktrees'),
      projects: projects.truncated,
      status: !cachedSupportsStatus || listing?.statusTruncated === true || terminalsTruncated
        || cliIncomplete(cliAgents, 'agents') || cliIncomplete(cliTerminals, 'terminals'),
    };
    state.stale = state.cli.status !== 'ready' || runtimeSnapshot.stale || mailboxWarning !== null;
    state.warning = [Object.values(state.truncated).some(Boolean) ? '工作区或状态列表已截断，数据可能不完整。' : null,
      runtimeSnapshot.stale ? '团队运行态暂不可读，保留上次有效快照。' : null, mailboxWarning].filter(Boolean).join(' ') || null;
    state.lastRefreshedAt = new Date(clock.now()).toISOString();
    invalidateSnapshotCache();
  }

  async function verifyLiveEndpointsForSend(chatroomId: string) {
    if (pending) await pending;
    const room = findWorkspace(chatroomId);
    if (!state.lastRefreshedAt || !discoveryInput || !room) { await refresh({ force: true }); return; }
    if (needsCliCheck) {
      const settings = await orca.settings.get();
      needsCliCheck = false;
      state.cli = await cli.check(typeof settings.orcaCliPath === 'string' ? settings.orcaCliPath.trim() : null);
    }
    const hostAgents = new Map(discoveryInput.hostAgents);
    const hostTerminals = new Map(discoveryInput.hostTerminals);
    const workspaceIds = [...new Set([room.id, ...(room.childWorktrees ?? []).map(child => child.id)])];
    const [runtimeSnapshot, cliTerminals, cliAgents, hostFetched] = await Promise.all([
      runtime.read({ force: true }),
      state.cli.status === 'ready' ? cli.read('terminals') : Promise.resolve(null),
      state.cli.status === 'ready' ? cli.read('agents') : Promise.resolve(null),
      fetchWorkspaceEndpoints(workspaceIds, hostAgents, hostTerminals, 'high'),
    ]);
    if (disposed) throw new Error('Worker 已停止。');
    if (state.cli.status === 'ready') {
      cachedCliTerminals = cliTerminals;
      cachedCliAgents = cliAgents;
      lastCliEndpointsAt = clock.now();
    } else {
      cachedCliTerminals = null;
      cachedCliAgents = null;
    }
    for (const wsId of workspaceIds) {
      if (hostFetched.truncatedWorkspaces.has(wsId)) hostTerminalsTruncatedWorkspaces.add(wsId);
      else hostTerminalsTruncatedWorkspaces.delete(wsId);
    }
    cachedTerminalsTruncated = hostTerminalsTruncatedWorkspaces.size > 0;
    const cliIncomplete = (value: unknown, key: 'agents' | 'terminals') =>
      state.cli.status === 'ready' && !isCompleteCliList(value, key);
    state.truncated = {
      ...state.truncated,
      status: !cachedSupportsStatus || cachedListing?.statusTruncated === true || cachedTerminalsTruncated
        || cliIncomplete(cliAgents, 'agents') || cliIncomplete(cliTerminals, 'terminals'),
    };
    discoveryInput = { ...discoveryInput, hostAgents, hostTerminals, cliAgents, cliTerminals,
      runtime: runtimeSnapshot, mainWorkspaceId: state.mainWorkspaceId };
    state.groups = discoverChatrooms(discoveryInput);
    groupsVersion++;
    rebuildIndexes(state.groups, discoveryInput.workspaces);
    updateLiveEndpoints(state.groups, hostAgents, hostTerminals, cliAgents, cliTerminals, discoveryInput.workspaces, discoveryInput.cliWorktrees);
    publish();
  }

  function refresh(opts: { force?: boolean; poll?: boolean } = {}): Promise<TeamChatSnapshot> {
    if (opts.force) {
      forceNextRefresh = true;
      dirtyTopology = true;
      dirtyEndpoints = true;
      dirtyRuntime = true;
      dirtyMailbox = true;
      dirtyCliWorktrees = true;
      dirtyCliEndpoints = true;
    } else if (opts.poll) {
      dirtyTopology = true;
      dirtyEndpoints = true;
      dirtyRuntime = true;
      dirtyMailbox = true;
    }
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
          invalidateSnapshotCache();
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
    if (input?.forceRefresh || !state.lastRefreshedAt) return refresh({ force: true });
    return snapshot();
  }));

  function schedulePoll() {
    if (pollTimer !== null) clock.clearTimeout(pollTimer);
    pollTimer = null;
    if (disposed || !panelSeen || pending) return;
    const delay = panelVisible ? state.pollIntervalSec * 1000 : Math.max(30_000, state.pollIntervalSec * 5000);
    pollTimer = clock.setTimeout(async () => { pollTimer = null; await refresh({ poll: true }); }, delay);
  }

  type InvalidationKind = 'all' | 'topology' | 'endpoints' | 'runtime' | 'mailbox';
  function invalidate(kind: InvalidationKind = 'all', options: { recheck?: boolean; evenWhenHidden?: boolean } = {}) {
    if (disposed) return;
    if (kind === 'all' || kind === 'topology') {
      dirtyTopology = true;
      dirtyEndpoints = true;
      dirtyCliWorktrees = true;
      dirtyCliEndpoints = true;
      if (kind === 'all') {
        dirtyRuntime = true;
        dirtyMailbox = true;
      }
    } else if (kind === 'endpoints') {
      dirtyEndpoints = true;
    } else if (kind === 'runtime') {
      dirtyRuntime = true;
    } else if (kind === 'mailbox') {
      dirtyMailbox = true;
    }
    if (options.recheck) {
      needsCliCheck = true;
      dirtyCliWorktrees = true;
      dirtyCliEndpoints = true;
      dirtyMailbox = true;
    }
    if (!panelSeen) return;
    if (!panelVisible && !options.evenWhenHidden) return;
    dirty = true;
    if (debounceTimer !== null) clock.clearTimeout(debounceTimer);
    debounceTimer = clock.setTimeout(async () => { debounceTimer = null; await refresh(); }, 100);
  }

  function tryPatchAgentStatus(payload: unknown): 'patched' | 'targeted' | 'fallback' {
    if (!payload || typeof payload !== 'object' || !state.lastRefreshedAt || !discoveryInput) return 'fallback';
    const event = payload as {
      workspaceId?: string | null;
      workspaceListId?: string;
      paneKey?: string;
      terminalId?: string;
      title?: string;
      state?: string;
    };
    const nextVisual = mapEventVisualState(event.state);
    const targetWsId = typeof event.workspaceListId === 'string' && event.workspaceListId
      ? event.workspaceListId
      : (typeof event.workspaceId === 'string' && event.workspaceId ? event.workspaceId : null);
    const termId = typeof event.terminalId === 'string' && event.terminalId ? event.terminalId : null;
    const paneKey = typeof event.paneKey === 'string' && event.paneKey ? event.paneKey : null;
    if (!nextVisual && !targetWsId && !termId && !paneKey) return 'fallback';

    const knownWs = targetWsId ? knownWorkspaceIds.has(targetWsId) : false;
    // Never fall back to global endpoint matching when an explicit unknown workspaceId arrives.
    if (targetWsId && !knownWs) return 'fallback';

    if (nextVisual && (termId || paneKey)) {
      const seen = new Set<MemberItem>();
      const matches: IndexedMember[] = [];
      const collect = (list: IndexedMember[] | undefined) => {
        if (!list) return;
        for (const entry of list) {
          if (seen.has(entry.member)) continue;
          if (targetWsId && entry.member.workspaceId !== targetWsId) continue;
          seen.add(entry.member);
          matches.push(entry);
        }
      };
      if (termId) collect(activeByTerminal.get(termId));
      if (paneKey) collect(activeByPane.get(paneKey));
      if (matches.length === 1) {
        const { room, member } = matches[0];
        const prevState = member.state;
        const prevHostAgents = discoveryInput.hostAgents.get(member.workspaceId);
        if (prevHostAgents && event.state) {
          for (const row of prevHostAgents) {
            if ((termId && row.terminalId === termId) || (paneKey && row.paneKey === paneKey)) {
              row.state = event.state;
            }
          }
        }
        if (prevState !== nextVisual) {
          member.state = nextVisual;
          let blockedCount = 0;
          const workingBlockedByWs = new Map<string, number>();
          for (const m of room.members ?? []) {
            if (m.state === 'blocked') blockedCount++;
            if (m.state === 'working' || m.state === 'blocked') {
              workingBlockedByWs.set(m.workspaceId, (workingBlockedByWs.get(m.workspaceId) ?? 0) + 1);
            }
          }
          room.blockedCount = blockedCount;
          let totalActive = 0;
          for (const child of room.childWorktrees ?? []) {
            let unknownActive = 0;
            for (const agent of discoveryInput.hostAgents.get(child.id) ?? []) {
              if (!agent.terminalId && !agent.sessionId && (agent.state === 'working' || agent.state === 'blocked' || agent.state === 'waiting')) {
                unknownActive++;
              }
            }
            child.activeAgentCount = unknownActive + (workingBlockedByWs.get(child.id) ?? 0);
            totalActive += child.activeAgentCount;
          }
          if (room.childWorktrees?.length) room.activeAgentCount = totalActive;
          groupsVersion++;
          publish();
        }
        return 'patched';
      }
      if (matches.length > 1) {
        let added = false;
        for (const entry of matches) {
          if (knownWorkspaceIds.has(entry.member.workspaceId)) {
            dirtyWorkspaceIds.add(entry.member.workspaceId);
            added = true;
          }
        }
        if (targetWsId && knownWs) {
          dirtyWorkspaceIds.add(targetWsId);
          added = true;
        }
        return added ? 'targeted' : 'fallback';
      }
    }
    if (knownWs && targetWsId) {
      dirtyWorkspaceIds.add(targetWsId);
      return 'targeted';
    }
    return 'fallback';
  }

  function tryPatchWorkspaceChanged(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object' || !state.lastRefreshedAt || !discoveryInput) return false;
    const context = (payload as { context?: { workspaceId?: string; displayName?: string; terminals?: { id: string; title?: string }[] } | null }).context;
    const wsId = typeof context?.workspaceId === 'string' && context.workspaceId ? context.workspaceId : null;
    if (!wsId) return false;
    if (!knownWorkspaceIds.has(wsId)) return false;
    if (Array.isArray(context?.terminals)) {
      const existing = discoveryInput.hostTerminals.get(wsId) ?? [];
      const prevIds = sortedIdsSignature(existing.map(t => String(t?.id ?? '')));
      const nextIds = sortedIdsSignature(context.terminals.map(t => String(t?.id ?? '')));
      if (prevIds !== nextIds) {
        dirtyWorkspaceIds.add(wsId);
        dirtyCliEndpoints = true;
        return false;
      }
      // Same terminal IDs: update titles in place if unchanged topology.
      const titlesById = new Map(context.terminals.map(t => [t.id, t.title]));
      for (const row of existing) {
        if (typeof row?.id === 'string' && titlesById.has(row.id)) row.title = titlesById.get(row.id);
      }
    }
    const prevMain = state.mainWorkspaceId;
    const prevSelected = state.selectedWorkspaceId;
    const prevName = state.mainWorkspaceName;
    state.mainWorkspaceId = wsId;
    state.mainWorkspaceName = context?.displayName ?? findWorkspace(wsId)?.name ?? state.mainWorkspaceName;
    updateFocus();
    if (state.selectedWorkspaceId !== UNASSIGNED_CHATROOM_ID && (!state.previewMode || !findWorkspace(state.selectedWorkspaceId))) {
      const next = findWorkspace(state.mainWorkspaceId)?.id ?? state.groups[0]?.workspaces[0]?.id ?? null;
      if (next !== state.selectedWorkspaceId) state.selectedWorktreeId = null;
      state.selectedWorkspaceId = next;
    }
    if (prevMain !== state.mainWorkspaceId || prevSelected !== state.selectedWorkspaceId || prevName !== state.mainWorkspaceName) {
      groupsVersion++;
      publish();
    }
    return true;
  }

  subscriptions.push(orca.events.on('workspace.created', () => { invalidate('topology'); }));
  subscriptions.push(orca.events.on('workspace.removed', () => { invalidate('topology'); }));
  subscriptions.push(orca.events.on('workspace.changed', payload => {
    if (!panelSeen || !panelVisible) {
      dirtyTopology = true;
      dirtyEndpoints = true;
      return;
    }
    if (!tryPatchWorkspaceChanged(payload)) {
      if (dirtyWorkspaceIds.size > 0 && !dirtyTopology) invalidate('endpoints');
      else invalidate('topology');
    }
  }));
  subscriptions.push(orca.events.on('agent.status.changed', payload => {
    if (!panelSeen || !panelVisible) {
      dirtyEndpoints = true;
      return;
    }
    const outcome = tryPatchAgentStatus(payload);
    if (outcome === 'targeted') invalidate('endpoints');
    else if (outcome === 'fallback') invalidate('topology');
  }));

  subscriptions.push(orca.settings.onDidChange(({ key }) => {
    if (key === 'orcaCliPath' || key === 'pollIntervalSec') {
      invalidate(key === 'orcaCliPath' ? 'all' : 'topology', { recheck: key === 'orcaCliPath', evenWhenHidden: true });
    }
  }));
  subscriptions.push(orca.panels.handle('chat.recheckCli', async () => {
    needsCliCheck = true;
    if (pending) dirty = true;
    return (await refresh({ force: true })).cli;
  }));
  function findWorkspace(id: string | null) {
    if (!id) return undefined;
    const indexed = workspaceRoomIndex.get(id);
    if (indexed) return indexed;
    for (const group of state.groups) {
      for (const workspace of group.workspaces) {
        if (workspace.id === id || workspace.childWorktrees?.some(child => child.id === id)) return workspace;
      }
    }
    return undefined;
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
    groupsVersion++;
  }
  function navigate<T>(operation: () => Promise<T>) {
    const result = navigation.then(async () => {
      if (disposed) throw new Error('Worker 已停止。');
      if (!state.lastRefreshedAt) await refresh({ force: true });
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
    if (panelVisible && room) {
      await unread.markRead(
        { chatroomId: room.id },
        mailbox.allMessages(state.groups, groupsVersion),
        mailbox.roomBuckets(state.groups, groupsVersion),
      );
    }
  }
  subscriptions.push(orca.panels.handle('chat.markRead', async input => {
    if (typeof input?.chatroomId !== 'string' || !input.chatroomId) throw invalidParams('chatroomId 必须为非空字符串。');
    if (input.lastReadAt != null && (typeof input.lastReadAt !== 'string' || !Number.isFinite(Date.parse(input.lastReadAt)))) throw invalidParams('lastReadAt 必须为有效时间。');
    if (input.lastReadMessageId != null && typeof input.lastReadMessageId !== 'string') throw invalidParams('lastReadMessageId 必须为字符串。');
    if (!state.lastRefreshedAt) await refresh({ force: true });
    const room = findWorkspace(input.chatroomId);
    const ok = room?.id === input.chatroomId && await unread.markRead(
      input,
      mailbox.allMessages(state.groups, groupsVersion),
      mailbox.roomBuckets(state.groups, groupsVersion),
    );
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
    const targetWorkspace = discoveryInput?.workspaces.find(w => w.id === member!.workspaceId)
      ?? discoveryInput?.workspaces.find(w => w.id === room.id);
    const targetHostId = typeof targetWorkspace?.hostId === 'string' && targetWorkspace.hostId
      ? targetWorkspace.hostId
      : 'local';
    if (state.cli.status === 'ready') {
      const cliTerminalsComplete = isCompleteCliList(cachedCliTerminals, 'terminals', targetHostId);
      const cliAgentsComplete = isCompleteCliList(cachedCliAgents, 'agents', targetHostId);
      if (member.terminalId && !cliTerminalsComplete) return inactive('not_live', false);
      if (member.terminalId && hostTerminalsTruncatedWorkspaces.has(member.workspaceId) && !cliLiveTerminalIds.has(member.terminalId)) {
        return inactive('not_live', false);
      }
      if ((member.orcaSessionId || member.kind === 'chat') && !cliAgentsComplete) {
        return inactive(member.terminalId && member.orcaSessionId ? 'session_mismatch' : 'not_live', false);
      }
    }
    if (member.terminalId && ambiguousPaneTerminals.has(member.terminalId)) return inactive('session_mismatch', false);
    if (member.terminalId && member.orcaSessionId) {
      const sessions = liveSessions.get(member.terminalId);
      if (state.cli.status === 'ready') {
        if (!sessions || sessions.size !== 1 || !sessions.has(member.orcaSessionId)) return inactive('session_mismatch', false);
      } else if (sessions && (sessions.size !== 1 || !sessions.has(member.orcaSessionId))) {
        return inactive('session_mismatch', false);
      }
    }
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
      await unread.markRead(
        { chatroomId: room.id },
        mailbox.allMessages(state.groups, groupsVersion),
        mailbox.roomBuckets(state.groups, groupsVersion),
      );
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
    if (!state.lastRefreshedAt) await refresh({ force: true });
    let updated = snapshot();
    if ((updated.mailboxLimit ?? 100) < 500) {
      mailbox.expand(step);
      dirtyMailbox = true;
      if (pending) dirty = true;
      updated = await refresh();
      // The bounded refresh loop may have already been in its final pass.
      if (dirty || dirtyMailbox) {
        dirtyMailbox = true;
        updated = await refresh();
      }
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
          const result = await rpc('high', () => orca.host.call('terminal.focus', { terminalId: member.terminalId! }, { signal: context.signal }));
          if (revision !== focusRevision) return superseded();
          if (!result.focused) return { ...base, ok: false, focused: false, degraded: false, errorCode: 'focus_not_moved', toast: '聚焦未移动：面板可能已关闭，或宿主已有更新的聚焦请求。' };
        } else {
          const result = await rpc('high', () => orca.host.call('workspace.open', { workspaceId: member.workspaceId }, { signal: context.signal }));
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
      invalidate('all');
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
        const result = await rpc('high', () => orca.host.call('workspace.open', { workspaceId: target }, { signal: context.signal }));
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
      const result = await rpc('high', () => orca.host.call('workspace.open', { workspaceId: id }, { signal: context.signal }));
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
