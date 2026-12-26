import type { ChatMessage, EnvelopeMeta, MemberItem, MessageParticipantRef, WorkspaceGroup } from '../shared/protocol.ts';
import { UNASSIGNED_CHATROOM_ID } from '../shared/protocol.ts';
import { parseEnvelope } from './envelope.ts';

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown): string | null => typeof value === 'string' && value.length > 0 ? value : null;
const field = (value: Row, snake: string, camel: string) => Object.hasOwn(value, snake) ? value[snake] : value[camel];
const createdAt = (value: Row) => text(field(value, 'created_at', 'createdAt')) ?? '';
const compare = (a: Row, b: Row) => createdAt(a).localeCompare(createdAt(b))
  || Number(a.sequence ?? 0) - Number(b.sequence ?? 0) || String(a.id).localeCompare(String(b.id));

interface LocatedMember { member: MemberItem; roomId: string | null }

interface EnvelopeCacheEntry {
  rawBody: string;
  parsed: { body: string; envelope: EnvelopeMeta | null };
}

interface ResolvedProjection {
  recordsRevision: number;
  groupsRef: WorkspaceGroup[];
  groupsVersion: number;
  messages: ChatMessage[];
  roomBuckets: Map<string, ChatMessage[]>;
  unassignedMessages: ChatMessage[];
}

/** Host endpoint aliases carry identity; envelope text never enters this index. */
function endpointIndex(groups: WorkspaceGroup[]) {
  const index = new Map<string, LocatedMember[]>();
  const seenAliases = new Set<string>();
  for (const group of groups) for (const room of group.workspaces) for (const member of room.members ?? []) {
    const entry = { member, roomId: room.id };
    seenAliases.clear();
    if (member.endpointId) seenAliases.add(member.endpointId);
    if (member.terminalId) seenAliases.add(member.terminalId);
    if (member.orcaSessionId) seenAliases.add(`orca_session_id:${member.orcaSessionId}`);
    if (member.paneKey) seenAliases.add(member.paneKey);
    if (member.previousAliases) {
      for (const alias of member.previousAliases) if (alias) seenAliases.add(alias);
    }
    for (const alias of seenAliases) {
      let list = index.get(alias);
      if (!list) { list = []; index.set(alias, list); }
      list.push(entry);
    }
  }
  return (handle: string, pane: string | null, session: string | null): { participant: MessageParticipantRef; roomId: string | null } => {
    const unknown: MessageParticipantRef = { handle, endpointId: null, memberId: null, gen: null, kind: 'unknown', workspaceId: null,
      worktreeShortName: null, displayName: handle || '未知成员', mentionHandle: handle ? `@${handle}` : '@未知成员', agentCli: null,
      model: null, effort: null, modelFamily: 'default', role: null, roleTier: null, state: 'idle', isRetired: false };
    if (handle === 'user:team-chat') return { participant: { ...unknown, kind: 'user', displayName: '用户（Team Chat）', mentionHandle: '@用户（Team Chat）' }, roomId: null };
    if (handle === 'user:orca-team-keepalive') return { participant: { ...unknown, kind: 'user', displayName: '缓存保活', mentionHandle: '@缓存保活' }, roomId: null };
    const sessionAlias = session ? session.startsWith('orca_session_id:') ? session : `orca_session_id:${session}` : null;
    let matches = index.get(handle) ?? [];
    const matchesSession = (entry: LocatedMember) => !sessionAlias || !entry.member.orcaSessionId
      || `orca_session_id:${entry.member.orcaSessionId}` === sessionAlias
      || (entry.member.previousAliases?.includes(sessionAlias) ?? false);
    if (matches.length) matches = matches.filter(matchesSession);
    if (matches.length > 1 && sessionAlias) {
      matches = matches.filter(entry =>
        `orca_session_id:${entry.member.orcaSessionId}` === sessionAlias
        || (entry.member.previousAliases?.includes(sessionAlias) ?? false));
    }
    if (!matches.length && sessionAlias) matches = (index.get(sessionAlias) ?? []).filter(matchesSession);
    if (!matches.length && pane && !/^(?:term_|orca_session_id:)/.test(handle)) matches = (index.get(pane) ?? []).filter(matchesSession);
    // A reused handle without generation evidence is deliberately unattributed.
    if (matches.length !== 1) return { participant: unknown, roomId: null };
    const { member, roomId } = matches[0];
    const generation = member.isRetired && member.gen !== null && !member.mentionHandle.endsWith(`#g${member.gen}`) ? `#g${member.gen}` : '';
    return { roomId, participant: { handle, endpointId: member.endpointId, memberId: member.memberId, gen: member.gen,
      kind: member.kind, workspaceId: member.workspaceId, worktreeShortName: member.worktreeShortName, displayName: member.displayName,
      mentionHandle: member.mentionHandle + generation, agentCli: member.agentCli, model: member.model, effort: member.effort, modelFamily: member.modelFamily,
      role: member.role, roleTier: member.roleTier, state: member.state, isRetired: member.isRetired } };
  };
}

/** Bounded read-only history and status reconciliation behind the Worker snapshot seam. */
export function createMailbox(readInbox: (limit: number) => Promise<unknown>) {
  let limit = 100;
  let rawCount = 0;
  let records = new Map<string, Row>();
  let recordsRevision = 0;
  let pending: Promise<void> | null = null;
  const deferredHeldIds = new Set<string>();
  const envelopeCache = new Map<string, EnvelopeCacheEntry>();
  let cachedProjection: ResolvedProjection | null = null;

  function parseEnvelopeCached(id: string, rawBody: string): { body: string; envelope: EnvelopeMeta | null } {
    const hit = envelopeCache.get(id);
    if (hit && hit.rawBody === rawBody) return hit.parsed;
    const parsed = parseEnvelope(rawBody);
    envelopeCache.set(id, { rawBody, parsed });
    return parsed;
  }

  function refresh(): Promise<void> {
    if (pending) return pending;
    pending = (async () => {
      let fetchedLimit: number;
      do {
        fetchedLimit = limit;
        const reply = await readInbox(fetchedLimit);
        const messages = Array.isArray(reply) ? reply : row(reply).messages;
        if (!Array.isArray(messages)) throw new Error('邮箱返回格式不完整，保留上次有效消息。');
        rawCount = messages.length;
        const next = new Map(records);
        for (const value of messages) {
          const outer = row(value);
          const message = { ...(outer.id ? outer : row(outer.message)) };
          for (const [snake, camel] of [
            ['from_handle', 'fromHandle'], ['to_handle', 'toHandle'], ['sender_pane_key', 'senderPaneKey'], ['recipient_pane_key', 'recipientPaneKey'],
            ['orca_session_id', 'orcaSessionId'], ['from_orca_session_id', 'fromOrcaSessionId'], ['to_orca_session_id', 'toOrcaSessionId'],
            ['created_at', 'createdAt'], ['delivered_at', 'deliveredAt'], ['pointer_enter_pending', 'pointerEnterPending'], ['thread_id', 'threadId'],
          ]) {
            if (!Object.hasOwn(message, snake) && Object.hasOwn(message, camel)) message[snake] = message[camel];
          }
          const id = text(message.id);
          if (id) next.set(id, { ...next.get(id), ...message });
        }
        records = new Map([...next.entries()].sort((a, b) => compare(a[1], b[1])).slice(-fetchedLimit));
        for (const cachedId of envelopeCache.keys()) {
          if (!records.has(cachedId)) envelopeCache.delete(cachedId);
        }
        recordsRevision++;
        cachedProjection = null;
      } while (fetchedLimit !== limit);
    })().finally(() => { pending = null; });
    return pending;
  }

  function project(groups: WorkspaceGroup[], groupsVersion = 0): ResolvedProjection {
    if (
      cachedProjection
      && cachedProjection.recordsRevision === recordsRevision
      && cachedProjection.groupsRef === groups
      && cachedProjection.groupsVersion === groupsVersion
    ) {
      return cachedProjection;
    }
    const resolve = endpointIndex(groups);
    const messages: ChatMessage[] = [];
    const roomBuckets = new Map<string, ChatMessage[]>();
    const unassignedMessages: ChatMessage[] = [];

    for (const value of records.values()) {
      const id = String(value.id);
      const sender = resolve(text(field(value, 'from_handle', 'fromHandle')) ?? '', text(field(value, 'sender_pane_key', 'senderPaneKey')),
        text(field(value, 'from_orca_session_id', 'fromOrcaSessionId')) ?? text(field(value, 'orca_session_id', 'orcaSessionId')));
      const recipient = resolve(text(field(value, 'to_handle', 'toHandle')) ?? '', text(field(value, 'recipient_pane_key', 'recipientPaneKey')),
        text(field(value, 'to_orca_session_id', 'toOrcaSessionId')));
      const readValue = value.read;
      const read = readValue === true || readValue === 1 || readValue === '1';
      const deliveredAt = text(field(value, 'delivered_at', 'deliveredAt'));
      if (read || deliveredAt !== null) deferredHeldIds.delete(id);
      const pointer = Number(field(value, 'pointer_enter_pending', 'pointerEnterPending') ?? 0);
      const pointerEnterPending = Number.isFinite(pointer) ? pointer : 0;
      const rawBody = typeof value.body === 'string' ? value.body : '';
      const parsed = parseEnvelopeCached(id, rawBody);
      const chatroomIds: string[] = [];
      if (sender.roomId !== null) chatroomIds.push(sender.roomId);
      if (recipient.roomId !== null && recipient.roomId !== sender.roomId) chatroomIds.push(recipient.roomId);
      const worktreeIds: string[] = [];
      if (sender.participant.workspaceId !== null) worktreeIds.push(sender.participant.workspaceId);
      if (recipient.participant.workspaceId !== null && recipient.participant.workspaceId !== sender.participant.workspaceId) {
        worktreeIds.push(recipient.participant.workspaceId);
      }
      const message: ChatMessage = {
        id, threadId: text(field(value, 'thread_id', 'threadId')), type: text(value.type) ?? 'status', subject: text(value.subject) ?? '',
        body: parsed.body, envelope: parsed.envelope, rawBody, sender: sender.participant, recipient: recipient.participant,
        chatroomId: chatroomIds[0] ?? null, chatroomIds, worktreeIds,
        createdAt: createdAt(value), deliveredAt, read, pointerEnterPending,
        deliveryState: read ? 'read' : deferredHeldIds.has(id) ? 'deferred_held'
          : (pointerEnterPending === 1 || pointerEnterPending === 2 || pointerEnterPending === 3) ? 'waking'
          : deliveredAt !== null ? 'delivered' : 'queued',
      };
      messages.push(message);
      if (chatroomIds.length === 0) {
        unassignedMessages.push(message);
      } else {
        for (const roomId of chatroomIds) {
          let bucket = roomBuckets.get(roomId);
          if (!bucket) { bucket = []; roomBuckets.set(roomId, bucket); }
          bucket.push(message);
        }
      }
    }

    cachedProjection = { recordsRevision, groupsRef: groups, groupsVersion, messages, roomBuckets, unassignedMessages };
    return cachedProjection;
  }

  function allMessages(groups: WorkspaceGroup[], groupsVersion = 0): ChatMessage[] {
    return project(groups, groupsVersion).messages;
  }

  function roomBuckets(groups: WorkspaceGroup[], groupsVersion = 0): Map<string, ChatMessage[]> {
    return project(groups, groupsVersion).roomBuckets;
  }

  function view(groups: WorkspaceGroup[], selectedRoom: string | null, filter: string | null, groupsVersion = 0) {
    const projected = project(groups, groupsVersion);
    const viewingUnassigned = selectedRoom === UNASSIGNED_CHATROOM_ID;
    const roomMessages = viewingUnassigned
      ? projected.unassignedMessages
      : selectedRoom !== null
        ? (projected.roomBuckets.get(selectedRoom) ?? [])
        : [];
    const messages = !viewingUnassigned && filter !== null
      ? roomMessages.filter(message => message.worktreeIds.includes(filter))
      : roomMessages;
    return {
      mailboxLimit: limit, mailboxHasMore: rawCount >= limit && limit < 500, mailboxCappedAtMax: limit >= 500 && rawCount >= 500,
      viewingUnassigned, unassignedCount: projected.unassignedMessages.length,
      messages,
    };
  }

  return {
    refresh, view, allMessages, roomBuckets,
    holdDelivery(messageId: string) {
      deferredHeldIds.add(messageId);
      recordsRevision++;
      cachedProjection = null;
    },
    expand(step = 100) { limit = Math.min(500, limit + step); },
  };
}
