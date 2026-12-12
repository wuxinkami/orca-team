import type { OrcaWorkerApi } from 'orca/worker';
import type { ChatMessage, MarkReadInput } from '../shared/protocol.ts';

type Watermark = { lastReadAt: string; lastReadMessageIds: string[] };
const timestamp = (value: string) => Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;

/** Private plugin storage is the only write destination; native read bits are irrelevant. */
export function createReadWatermarks(storage: OrcaWorkerApi['storage'], now: () => number, log: (message: string) => void) {
  const watermarks: Record<string, Watermark> = Object.create(null);
  let loading: Promise<void> | null = null;
  let saving: Promise<unknown> = Promise.resolve();
  function load() {
    return loading ??= (async () => {
      const stored = await storage.get('readWatermarks');
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
      for (const [id, value] of Object.entries(stored)) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.lastReadAt !== 'string'
          || !Number.isFinite(Date.parse(value.lastReadAt)) || !Array.isArray(value.lastReadMessageIds)) continue;
        watermarks[id] = { lastReadAt: new Date(Date.parse(value.lastReadAt)).toISOString(),
          lastReadMessageIds: value.lastReadMessageIds.filter((id): id is string => typeof id === 'string') };
      }
    })().catch(() => { log('Team Chat: 无法读取本地已读水位。'); });
  }
  function save() {
    const value = structuredClone(watermarks);
    const result = saving.then(() => storage.set('readWatermarks', value));
    saving = result.catch(() => { log('Team Chat: 无法保存本地已读水位。'); });
    return saving;
  }
  function advance(input: MarkReadInput, messages: ChatMessage[]) {
    const roomMessages = messages.filter(message => message.chatroomIds.includes(input.chatroomId));
    const targetIndex = input.lastReadMessageId ? roomMessages.findIndex(message => message.id === input.lastReadMessageId) : -1;
    const target = targetIndex >= 0 ? roomMessages[targetIndex] : null;
    if (input.lastReadMessageId && !target) return false;
    const previous = watermarks[input.chatroomId];
    const cutoff = input.lastReadAt ? timestamp(input.lastReadAt) : target ? timestamp(target.createdAt)
      : roomMessages.length ? Math.max(...roomMessages.map(message => timestamp(message.createdAt))) : now();
    const at = Math.max(previous ? timestamp(previous.lastReadAt) : cutoff, cutoff);
    const ids = new Set(previous && timestamp(previous.lastReadAt) === at ? previous.lastReadMessageIds : []);
    const seen = target ? roomMessages.slice(0, targetIndex + 1) : roomMessages;
    for (const message of seen) if (timestamp(message.createdAt) === at && timestamp(message.createdAt) <= cutoff) ids.add(message.id);
    const next = { lastReadAt: new Date(at).toISOString(), lastReadMessageIds: [...ids] };
    if (previous?.lastReadAt === next.lastReadAt && previous.lastReadMessageIds.length === ids.size
      && previous.lastReadMessageIds.every(id => ids.has(id))) return false;
    watermarks[input.chatroomId] = next;
    return true;
  }
  return {
    load,
    async reconcile(roomIds: string[], messages: ChatMessage[], visibleRoom: string | null) {
      await load();
      let changed = false;
      for (const chatroomId of roomIds) if (!watermarks[chatroomId] || chatroomId === visibleRoom) changed = advance({ chatroomId }, messages) || changed;
      if (changed) await save();
    },
    async markRead(input: MarkReadInput, messages: ChatMessage[]) {
      await load();
      if (input.lastReadMessageId && !messages.some(message => message.chatroomIds.includes(input.chatroomId) && message.id === input.lastReadMessageId)) return false;
      if (advance(input, messages)) await save();
      return true;
    },
    count(chatroomId: string, messages: ChatMessage[]) {
      const watermark = watermarks[chatroomId];
      if (!watermark) return 0;
      const at = timestamp(watermark.lastReadAt);
      const readIds = new Set(watermark.lastReadMessageIds);
      return messages.filter(message => message.chatroomIds.includes(chatroomId) && message.sender.handle !== 'user:team-chat'
        && (timestamp(message.createdAt) > at || timestamp(message.createdAt) === at && !readIds.has(message.id))).length;
    },
  };
}
