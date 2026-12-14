import type { MemberItem, MemberVisualState, OrgLayerId, WorkspaceItem } from '../shared/protocol.ts';
import { mapModelFamily } from './model-family.ts';
import type { RuntimeRecord as Row } from './runtime.ts';

interface MemberInput {
  workspace: WorkspaceItem;
  isTeam: boolean;
  hostAgents: Row[];
  hostTerminals: Row[];
  cliAgents: Row[];
  cliTerminals: Row[];
  members: Row[];
  history: Row[];
  seats: Row[];
}
interface Endpoint {
  kind: 'terminal' | 'chat';
  terminalId: string | null;
  sessionId: string | null;
  paneKey: string | null;
  title: string | null;
  agentCli: string;
  model: string | null;
  effort: string | null;
  state: string | null;
  connected: boolean;
}
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;
const sessionFromAddress = (value: unknown) => typeof value === 'string' && value.startsWith('orca_session_id:') ? value.slice(16) : null;
const inactiveStates = new Set(['retired', 'offline', 'closed', 'disconnected', 'exited']);
export function isInactiveEndpoint(row: Row): boolean {
  return row.connected === false || row.orphaned === true || inactiveStates.has(row.state);
}
function visualState(state: string | null, retired: boolean): MemberVisualState {
  if (retired || inactiveStates.has(state ?? '')) return 'retired';
  if (state === 'blocked' || state === 'waiting') return 'blocked';
  return state === 'working' || state === 'done' ? state : 'idle';
}
function layer(role: string | null, retired: boolean, unmanaged: boolean): OrgLayerId {
  if (retired) return 'retired';
  if (unmanaged) return 'unmanaged';
  if (role === 'router' || role === 'grill') return 'control';
  return role === 'pm' ? 'management' : 'execution';
}

/** A terminal session address is still terminal-kind; titles never join identities. */
export function buildMembers(input: MemberInput): MemberItem[] {
  const endpoints: Endpoint[] = [];
  function find(terminalId: string | null, sessionId: string | null, paneKey: string | null, kind?: Endpoint['kind']) {
    const pool = endpoints.filter(endpoint => !kind || endpoint.kind === kind);
    return (terminalId && pool.find(endpoint => endpoint.terminalId === terminalId))
      || (sessionId && pool.find(endpoint => endpoint.sessionId === sessionId))
      || (paneKey && pool.find(endpoint => endpoint.paneKey === paneKey && (!sessionId || !endpoint.sessionId || endpoint.sessionId === sessionId))) || null;
  }
  function addTerminal(row: Row, fromHost = false) {
    const id = text(fromHost ? row.id : row.handle);
    if (!id) return;
    const pane = text(row.paneKey) ?? (row.tabId && row.leafId ? `${row.tabId}:${row.leafId}` : null);
    const endpoint = find(id, null, pane, 'terminal');
    if (endpoint) {
      endpoint.title = text(row.title) ?? endpoint.title;
      if (isInactiveEndpoint(row)) endpoint.connected = false;
    } else endpoints.push({
      kind: 'terminal', terminalId: id, sessionId: null, paneKey: pane,
      title: text(row.title), agentCli: text(row.agentIdentity) ?? text(row.agent) ?? 'unknown',
      model: text(row.model), effort: text(row.effort), state: text(row.state),
      connected: !isInactiveEndpoint(row),
    });
  }
  for (const row of input.cliTerminals) addTerminal(row);
  for (const row of input.hostTerminals) addTerminal(row, true);
  function addAgent(row: Row) {
    const terminalId = text(row.terminalId) ?? text(row.terminal_handle);
    const sessionId = text(row.orcaSessionId);
    const pane = text(row.paneKey);
    const explicitKind = row.kind === 'chat' ? 'chat' : row.kind === 'terminal' || terminalId ? 'terminal' : undefined;
    let endpoint = find(terminalId, sessionId, pane, explicitKind);
    if (!endpoint) {
      // Host terminalId:null is insufficient evidence of a native Chat.
      if (!explicitKind || !terminalId && !sessionId) return;
      endpoint = { kind: explicitKind, terminalId, sessionId, paneKey: pane, title: null, agentCli: 'unknown', model: null, effort: null, state: null, connected: true };
      endpoints.push(endpoint);
    }
    endpoint.terminalId ??= terminalId;
    endpoint.sessionId ??= sessionId;
    endpoint.paneKey ??= pane;
    endpoint.title = text(row.title) ?? endpoint.title;
    endpoint.agentCli = text(row.agent) ?? endpoint.agentCli;
    endpoint.model = text(row.model) ?? endpoint.model;
    endpoint.effort = text(row.effort) ?? endpoint.effort;
    endpoint.state = text(row.state) ?? endpoint.state;
    // A stale agent status cannot revive a terminal that exited in this snapshot.
    if (isInactiveEndpoint(row)) endpoint.connected = false;
  }
  for (const row of input.cliAgents) addAgent(row);
  for (const row of input.hostAgents) addAgent(row);
  const claimed = new Set<Endpoint>();
  const result: MemberItem[] = [];
  function item(endpoint: Endpoint | null, member: Row | null, seat: Row | null, retired: boolean): MemberItem | null {
    const sessionId = text(member?.orca_session_id) ?? endpoint?.sessionId ?? sessionFromAddress(member?.address);
    const terminalId = text(member?.terminal_handle) ?? (text(member?.address)?.startsWith('term_') ? member!.address : null) ?? endpoint?.terminalId ?? null;
    const kind = endpoint?.kind ?? (member?.surface === 'chat' || member?.kind === 'chat' ? 'chat' : 'terminal');
    const endpointId = kind === 'terminal' && terminalId ? terminalId : sessionId ? `orca_session_id:${sessionId}` : text(member?.address);
    if (!endpointId) return null;
    const agentCli = text(member?.agent) ?? endpoint?.agentCli ?? 'unknown';
    const model = text(member?.model) ?? endpoint?.model ?? null;
    const role = member?.role === 'secretary' ? 'router' : text(member?.role);
    const state = visualState(endpoint?.state ?? text(member?.state) ?? text(member?.status), retired || endpoint?.connected === false);
    const displayName = role === 'router' ? 'router' : (retired ? text(member?.display_name) : null) ?? text(seat?.display_name) ?? text(member?.display_name) ?? endpoint?.title ?? `${agentCli}-${result.length + 1}`;
    const branch = (retired ? text(member?.worktree_branch) : null) ?? input.workspace.branch;
    const shortName = branch?.replace(/^refs\/heads\//, '') || input.workspace.name;
    const seatId = text(member?.seat_id);
    const gen = typeof member?.gen === 'number' ? member.gen : null;
    const generations = seatId ? new Set(input.history.filter(row => row.seat_id === seatId).map(row => row.gen)).size : 0;
    const suffix = generations > 1 && gen !== null ? `#g${gen}` : '';
    return {
      endpointId, memberId: text(member?.member_id), seatId, gen, kind,
      terminalId: kind === 'terminal' ? terminalId : null, orcaSessionId: sessionId,
      paneKey: text(member?.pane_key) ?? endpoint?.paneKey ?? null,
      workspaceId: input.workspace.id, worktreeShortName: shortName, displayName,
      mentionHandle: `@${shortName}-${displayName}${suffix}`, agentCli, model,
      effort: text(member?.effort) ?? endpoint?.effort ?? null, modelFamily: mapModelFamily(model, agentCli),
      role, roleTier: text(member?.role_tier) ?? text(member?.seat_role_tier) ?? text(seat?.seat_role_tier),
      orgLayer: layer(role, state === 'retired', input.isTeam && !member), state,
      isRetired: state === 'retired', isUnmanaged: input.isTeam && !member,
    };
  }
  for (const member of input.members) {
    const seat = input.seats.find(row => row.seat_id === member.seat_id) ?? null;
    const retired = !!member.retired_at || ['retired', 'closed', 'offline'].includes(member.status)
      || !!seat && Object.hasOwn(seat, 'current_member_id') && seat.current_member_id !== member.member_id;
    let endpoint = find(text(member.terminal_handle) ?? (text(member.address)?.startsWith('term_') ? member.address : null),
      text(member.orca_session_id) ?? sessionFromAddress(member.address), text(member.pane_key));
    // Historical generations keep their own metadata even if a pane/handle is reused.
    if (retired && endpoint) {
      if (!member.orca_session_id || !endpoint.sessionId || member.orca_session_id === endpoint.sessionId) claimed.add(endpoint);
      endpoint = null;
    }
    if (endpoint) claimed.add(endpoint);
    const value = item(endpoint, member, seat, retired);
    if (value) result.push(value);
  }
  for (const endpoint of endpoints) {
    if (claimed.has(endpoint)) continue;
    const value = item(endpoint, null, null, false);
    if (value && !result.some(row => row.endpointId === value.endpointId && !row.isRetired)) result.push(value);
  }
  return result;
}

const layerOrder: Record<OrgLayerId, number> = { control: 0, management: 1, execution: 2, unmanaged: 3, retired: 4 };
const stateOrder: Record<MemberVisualState, number> = { blocked: 0, working: 1, done: 2, idle: 3, retired: 4 };
export function sortMembers(members: MemberItem[], worktreeIds: string[], isTeam: boolean): MemberItem[] {
  return members.sort((a, b) => (isTeam ? layerOrder[a.orgLayer] - layerOrder[b.orgLayer] : Number(a.isRetired) - Number(b.isRetired))
    || worktreeIds.indexOf(a.workspaceId) - worktreeIds.indexOf(b.workspaceId)
    || stateOrder[a.state] - stateOrder[b.state]
    || a.displayName.localeCompare(b.displayName) || (a.gen ?? 0) - (b.gen ?? 0));
}
