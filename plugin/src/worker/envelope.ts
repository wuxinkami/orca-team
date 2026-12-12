import type { EnvelopeMeta } from '../shared/protocol.ts';

type Fields = Map<string, string>;
const value = (fields: Fields, key: string) => fields.get(key)?.trim() || null;
function list(input: string | null): string[] {
  if (!input) return [];
  try {
    const parsed: unknown = JSON.parse(input);
    if (Array.isArray(parsed)) return [...new Set(parsed.filter((item): item is string => typeof item === 'string'))];
  } catch { /* Legacy banners use a readable skill list rather than JSON. */ }
  return [...new Set(input.split(/[;,，；]/).flatMap(item => {
    const skill = item.trim().match(/^`?([a-zA-Z][\w:/.-]*)`?(?:\s|[（(]|$)/);
    return skill ? [skill[1]] : [];
  }))];
}

/** Display metadata only. Caller retains the raw body and resolves identity from host fields. */
export function parseEnvelope(rawBody: string): { body: string; envelope: EnvelopeMeta | null } {
  const fields: Fields = new Map();
  let end = 0;
  const packet = /^\uFEFF?schema:[ \t]*orca-team\/packet\/v1[ \t]*(?:\r?\n|$)/.test(rawBody);
  if (packet) {
    for (const match of rawBody.matchAll(/[^\n]*(?:\n|$)/g)) {
      if (!match[0]) break;
      const entry = match[0].replace(/^\uFEFF/, '').replace(/\r?\n$/, '').match(/^([a-z][\w-]*):[ \t]*(.*)$/);
      if (!entry) break;
      fields.set(entry[1], entry[2]);
      end = match.index! + match[0].length;
    }
    end += rawBody.slice(end).match(/^(?:[ \t]*\r?\n)*/)?.[0].length ?? 0;
  }
  const remainder = rawBody.slice(end);
  const bannerStart = /^\[orca-team 调度指令(?:｜由代码自动生成)?\][ \t]*(?:\r?\n|$)/.test(remainder);
  const marker = bannerStart ? /^--- 以下为发件方正文 ---[ \t]*(?:\r?\n|$)/m.exec(remainder) : null;
  const banner = marker ? remainder.slice(0, marker.index) : null;
  if (banner !== null && marker) {
    const supplement = (key: string, content: string | null | undefined) => { if (content && !fields.has(key)) fields.set(key, content); };
    for (const line of banner.split(/\r?\n/)) {
      const entry = line.match(/^-\s*([a-z][\w-]*):\s*(.*)$/);
      if (entry) supplement(entry[1], entry[2]);
    }
    const label = (name: string) => banner.match(new RegExp(`^-\\s*${name}[：:]\\s*(.*)$`, 'm'))?.[1] ?? null;
    supplement('from_address', label('发件方'));
    supplement('to_address', label('收件方'));
    supplement('kind', label('消息类型'));
    supplement('packet_id', label('派工单号') ?? label('单号'));
    supplement('task_id', label('任务') ?? label('工作区与模式')?.match(/任务[：:]\s*([^｜\n]+)/)?.[1]);
    supplement('active_skills', label('本单激活技能'));
    end += marker.index + marker[0].length;
    end += rawBody.slice(end).match(/^(?:[ \t]*\r?\n)*/)?.[0].length ?? 0;
  }
  if (!packet && banner === null) return { body: rawBody, envelope: null };
  const stopped = value(fields, 'writes_stopped');
  return { body: rawBody.slice(end), envelope: {
    format: packet ? banner !== null ? 'both' : 'packet-v1' : 'dispatch-banner',
    kind: value(fields, 'kind'), packetId: value(fields, 'packet_id'), taskId: value(fields, 'task_id'),
    activeSkills: list(value(fields, 'active_skills')),
    phase: value(fields, 'phase'), writesStopped: stopped === 'true' ? true : stopped === 'false' ? false : null,
    inReplyToPacket: value(fields, 'in_reply_to_packet'), claimedFrom: value(fields, 'from_address'), claimedTo: value(fields, 'to_address'),
    rawEnvelope: rawBody.slice(0, end),
  } };
}
