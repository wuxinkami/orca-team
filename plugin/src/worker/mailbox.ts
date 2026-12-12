import type { ChatMessage, MemberItem, MessageParticipantRef, WorkspaceGroup } from '../shared/protocol.ts';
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

/** Host endpoint aliases carry identity; envelope text never enters this index. */
function endpointIndex(groups: WorkspaceGroup[]) {
  const index = new Map<string, LocatedMember[]>();
  for (const group of groups) for (const room of group.workspaces) for (const member of room.members ?? []) {
    const entry = { member, roomId: room.id };
    for (const alias of new Set([member.endpointId, member.terminalId, member.orcaSessionId && `orca_session_id:${member.orcaSessionId}`, member.paneKey])) {
      if (!alias) continue;
      index.set(alias, [...index.get(alias) ?? [], entry]);
    }
  }
  return (handle: string, pane: string | null, session: string | null): { participant: MessageParticipantRef; roomId: string | null } => {
    const unknown: MessageParticipantRef = { handle, endpointId: null, memberId: null, gen: null, kind: 'unknown', workspaceId: null,
      worktreeShortName: null, displayName: handle || '未知成员', mentionHandle: handle ? `@${handle}` : '@未知成员', agentCli: null,
      model: null, modelFamily: 'default', state: 'idle', isRetired: false };
    if (handle === 'user:team-chat') return { participant: { ...unknown, kind: 'user', displayName: '用户（Team Chat）', mentionHandle: '@用户（Team Chat）' }, roomId: null };
    const sessionAlias = session ? session.startsWith('orca_session_id:') ? session : `orca_session_id:${session}` : null;
    let matches = index.get(handle) ?? [];
    const matchesSession = (entry: LocatedMember) => !sessionAlias || !entry.member.orcaSessionId
      || `orca_session_id:${entry.member.orcaSessionId}` === sessionAlias;
    matches = matches.filter(matchesSession);
    if (matches.length > 1 && sessionAlias) matches = matches.filter(entry => `orca_session_id:${entry.member.orcaSessionId}` === sessionAlias);
    if (!matches.length && sessionAlias) matches = index.get(sessionAlias) ?? [];
    if (!matches.length && pane && !/^(?:term_|orca_session_id:)/.test(handle)) matches = index.get(pane) ?? [];
    matches = matches.filter(matchesSession);
    // A reused handle without generation evidence is deliberately unattributed.
    if (matches.length !== 1) return { participant: unknown, roomId: null };
    const { member, roomId } = matches[0];
    const generation = member.isRetired && member.gen !== null && !member.mentionHandle.endsWith(`#g${member.gen}`) ? `#g${member.gen}` : '';
    return { roomId, participant: { handle, endpointId: member.endpointId, memberId: member.memberId, gen: member.gen,
      kind: member.kind, workspaceId: member.workspaceId, worktreeShortName: member.worktreeShortName, displayName: member.displayName,
      mentionHandle: member.mentionHandle + generation, agentCli: member.agentCli, model: member.model, modelFamily: member.modelFamily,
      state: member.state, isRetired: member.isRetired } };
  };
}

/** Bounded read-only history and status reconciliation behind the Worker snapshot seam. */
export function createMailbox(readInbox: (limit: number) => Promise<unknown>) {
  let limit = 100;
  let rawCount = 0;
  let records = new Map<string, Row>();
  let pending: Promise<void> | null = null;
  const deferredHeldIds = new Set<string>();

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
      } while (fetchedLimit !== limit);
    })().finally(() => { pending = null; });
    return pending;
  }

  function allMessages(groups: WorkspaceGroup[]): ChatMessage[] {
    const resolve = endpointIndex(groups);
    return [...records.values()].map(value => {
      const sender = resolve(text(field(value, 'from_handle', 'fromHandle')) ?? '', text(field(value, 'sender_pane_key', 'senderPaneKey')),
        text(field(value, 'from_orca_session_id', 'fromOrcaSessionId')) ?? text(field(value, 'orca_session_id', 'orcaSessionId')));
      const recipient = resolve(text(field(value, 'to_handle', 'toHandle')) ?? '', text(field(value, 'recipient_pane_key', 'recipientPaneKey')),
        text(field(value, 'to_orca_session_id', 'toOrcaSessionId')));
      const readValue = value.read;
      const read = readValue === true || readValue === 1 || readValue === '1';
      const deliveredAt = text(field(value, 'delivered_at', 'deliveredAt'));
      if (read || deliveredAt !== null) deferredHeldIds.delete(String(value.id));
      const pointer = Number(field(value, 'pointer_enter_pending', 'pointerEnterPending') ?? 0);
      const pointerEnterPending = Number.isFinite(pointer) ? pointer : 0;
      const body = typeof value.body === 'string' ? value.body : '';
      const chatroomIds = [...new Set([sender.roomId, recipient.roomId].filter((id): id is string => id !== null))];
      return {
        id: String(value.id), threadId: text(field(value, 'thread_id', 'threadId')), type: text(value.type) ?? 'status', subject: text(value.subject) ?? '',
        ...parseEnvelope(body), rawBody: body, sender: sender.participant, recipient: recipient.participant,
        chatroomId: chatroomIds[0] ?? null, chatroomIds,
        worktreeIds: [...new Set([sender.participant.workspaceId, recipient.participant.workspaceId].filter((id): id is string => id !== null))],
        createdAt: createdAt(value), deliveredAt, read, pointerEnterPending,
        deliveryState: read ? 'read' : deferredHeldIds.has(String(value.id)) ? 'deferred_held'
          : [1, 2, 3].includes(pointerEnterPending) ? 'waking' : deliveredAt !== null ? 'delivered' : 'queued',
      };
    });
  }

  function view(groups: WorkspaceGroup[], selectedRoom: string | null, filter: string | null) {
    const messages = allMessages(groups);
    const viewingUnassigned = selectedRoom === UNASSIGNED_CHATROOM_ID;
    return {
      mailboxLimit: limit, mailboxHasMore: rawCount >= limit && limit < 500, mailboxCappedAtMax: limit >= 500 && rawCount >= 500,
      viewingUnassigned, unassignedCount: messages.filter(message => message.chatroomIds.length === 0).length,
      messages: messages.filter(message => viewingUnassigned ? message.chatroomIds.length === 0
        : selectedRoom !== null && message.chatroomIds.includes(selectedRoom) && (filter === null || message.worktreeIds.includes(filter))),
    };
  }

  return { refresh, view, allMessages, holdDelivery(messageId: string) { deferredHeldIds.add(messageId); },
    expand(step = 100) { limit = Math.min(500, limit + step); } };
}
