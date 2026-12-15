import type { OrcaWorkerApi } from 'orca/worker';
import type { ChatMessage, MarkReadInput } from '../shared/protocol.ts';

type Watermark = { lastReadAt: string; lastReadMessageIds: string[] };
type CompiledWatermark = Watermark & { atMs: number; readIds: Set<string> };

const timestampCache = new WeakMap<ChatMessage, number>();
const timestamp = (value: string) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const messageTimestamp = (message: ChatMessage) => {
  let cached = timestampCache.get(message);
  if (cached === undefined) {
    cached = timestamp(message.createdAt);
    timestampCache.set(message, cached);
  }
  return cached;
};

/** Private plugin storage is the only write destination; native read bits are irrelevant. */
export function createReadWatermarks(storage: OrcaWorkerApi['storage'], now: () => number, log: (message: string) => void) {
  const watermarks: Record<string, CompiledWatermark> = Object.create(null);
  let loading: Promise<void> | null = null;
  let saving: Promise<unknown> = Promise.resolve();
  function setWatermark(id: string, lastReadAt: string, lastReadMessageIds: string[]) {
    const atMs = timestamp(lastReadAt);
    watermarks[id] = { lastReadAt, lastReadMessageIds, atMs, readIds: new Set(lastReadMessageIds) };
  }
  function load() {
    return loading ??= (async () => {
      const stored = await storage.get('readWatermarks');
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
      for (const [id, value] of Object.entries(stored)) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.lastReadAt !== 'string'
          || !Number.isFinite(Date.parse(value.lastReadAt)) || !Array.isArray(value.lastReadMessageIds)) continue;
        setWatermark(
          id,
          new Date(Date.parse(value.lastReadAt)).toISOString(),
          value.lastReadMessageIds.filter((item): item is string => typeof item === 'string'),
        );
      }
    })().catch(() => { log('Team Chat: 无法读取本地已读水位。'); });
  }
  function save() {
    const serialized: Record<string, Watermark> = Object.create(null);
    for (const [id, wm] of Object.entries(watermarks)) {
      serialized[id] = { lastReadAt: wm.lastReadAt, lastReadMessageIds: [...wm.lastReadMessageIds] };
    }
    const result = saving.then(() => storage.set('readWatermarks', serialized));
    saving = result.catch(() => { log('Team Chat: 无法保存本地已读水位。'); });
    return saving;
  }
  function advanceRoom(input: MarkReadInput, roomMessages: readonly ChatMessage[]) {
    const targetIndex = input.lastReadMessageId ? roomMessages.findIndex(message => message.id === input.lastReadMessageId) : -1;
    const target = targetIndex >= 0 ? roomMessages[targetIndex] : null;
    if (input.lastReadMessageId && !target) return false;
    const previous = watermarks[input.chatroomId];
    let maxMs = 0;
    if (!input.lastReadAt && !target && roomMessages.length) {
      maxMs = -Infinity;
      for (const message of roomMessages) {
        const ms = messageTimestamp(message);
        if (ms > maxMs) maxMs = ms;
      }
    }
    const cutoff = input.lastReadAt ? timestamp(input.lastReadAt) : target ? messageTimestamp(target)
      : roomMessages.length ? maxMs : now();
    const at = Math.max(previous ? previous.atMs : cutoff, cutoff);
    const ids = new Set(previous && previous.atMs === at ? previous.lastReadMessageIds : []);
    const seenEnd = target ? targetIndex + 1 : roomMessages.length;
    for (let i = 0; i < seenEnd; i++) {
      const message = roomMessages[i];
      const ms = messageTimestamp(message);
      if (ms === at && ms <= cutoff) ids.add(message.id);
    }
    const lastReadAt = new Date(at).toISOString();
    if (previous?.lastReadAt === lastReadAt && previous.readIds.size === ids.size
      && previous.lastReadMessageIds.every(id => ids.has(id))) return false;
    setWatermark(input.chatroomId, lastReadAt, [...ids]);
    return true;
  }
  function countRoom(chatroomId: string, roomMessages: readonly ChatMessage[]): number {
    const watermark = watermarks[chatroomId];
    if (!watermark || roomMessages.length === 0) return 0;
    const at = watermark.atMs;
    const readIds = watermark.readIds;
    let total = 0;
    for (const message of roomMessages) {
      if (message.sender.handle === 'user:team-chat') continue;
      const ms = messageTimestamp(message);
      if (ms > at || (ms === at && !readIds.has(message.id))) total++;
    }
    return total;
  }
  return {
    load,
    async reconcile(roomIds: string[], messages: ChatMessage[], visibleRoom: string | null, roomBuckets?: Map<string, ChatMessage[]>) {
      await load();
      let changed = false;
      for (const chatroomId of roomIds) {
        if (!watermarks[chatroomId] || chatroomId === visibleRoom) {
          const bucket = roomBuckets
            ? (roomBuckets.get(chatroomId) ?? [])
            : messages.filter(message => message.chatroomIds.includes(chatroomId));
          changed = advanceRoom({ chatroomId }, bucket) || changed;
        }
      }
      if (changed) await save();
    },
    async markRead(input: MarkReadInput, messages: ChatMessage[], roomBuckets?: Map<string, ChatMessage[]>) {
      await load();
      const bucket = roomBuckets
        ? (roomBuckets.get(input.chatroomId) ?? [])
        : messages.filter(message => message.chatroomIds.includes(input.chatroomId));
      if (input.lastReadMessageId && !bucket.some(message => message.id === input.lastReadMessageId)) return false;
      if (advanceRoom(input, bucket)) await save();
      return true;
    },
    countBucket: countRoom,
    count(chatroomId: string, messages: ChatMessage[]) {
      const watermark = watermarks[chatroomId];
      if (!watermark) return 0;
      const at = watermark.atMs;
      const readIds = watermark.readIds;
      let total = 0;
      for (const message of messages) {
        if (!message.chatroomIds.includes(chatroomId) || message.sender.handle === 'user:team-chat') continue;
        const ms = messageTimestamp(message);
        if (ms > at || (ms === at && !readIds.has(message.id))) total++;
      }
      return total;
    },
  };
}
