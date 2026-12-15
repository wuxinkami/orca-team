import type { OrcaWorkerApi } from 'orca/worker';

export function assertStrictJsonValue(value: unknown, path = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) assertStrictJsonValue(value[index], `${path}[${index}]`);
    return;
  }
  if (typeof value === 'object' && value !== null
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.getOwnPropertySymbols(value).length === 0) {
    for (const [key, child] of Object.entries(value)) assertStrictJsonValue(child, `${path}.${key}`);
    return;
  }
  throw new TypeError(`${path} contains a non-JSON value (${typeof value}).`);
}

/** External host adapter, exercised only through registered panel requests and events. */
export function mockHost(options: { minor?: number; missing?: string[] } = {}) {
  const replies: Record<string, unknown> = {
    'workspace.list': { workspaces: [], truncated: false, statusTruncated: false },
    'project.list': { projects: [], truncated: false },
    'workspace.readContext': null,
    'agents.list': { agents: [] },
    'workspace.open': { opened: true },
  };
  const requests = new Map<string, (input: any, context: any) => unknown>();
  const events = new Map<string, (payload: any) => unknown>();
  const settingListeners = new Set<(change: { key: string }) => void>();
  const storage = new Map<string, any>();
  const settings: Record<string, any> = { orcaCliPath: '/custom/orca-ide', pollIntervalSec: 15 };
  const posts: { event: string; payload: any }[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const logs: string[] = [];
  const disposable = (remove: () => void) => ({ dispose: remove });
  const orca = {
    api: { major: 1, minor: options.minor ?? 10 },
    host: {
      has: (method: string) => !options.missing?.includes(method) && Object.hasOwn(replies, method),
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        const result = replies[method];
        if (result instanceof Error) throw result;
        return typeof result === 'function' ? result(params) : structuredClone(result);
      },
    },
    panels: {
      handle: (name: string, handler: any) => { requests.set(name, handler); return disposable(() => { requests.delete(name); }); },
      post: (event: string, payload: unknown) => {
        assertStrictJsonValue(payload, `panels.post(${event})`);
        posts.push({ event, payload: structuredClone(payload) });
      },
    },
    events: { on: (event: string, handler: any) => { events.set(event, handler); return disposable(() => { events.delete(event); }); } },
    settings: {
      get: async (key?: string) => key ? settings[key] : { ...settings },
      onDidChange: (handler: (change: { key: string }) => void) => { settingListeners.add(handler); return disposable(() => { settingListeners.delete(handler); }); },
    },
    storage: { get: async (key: string) => storage.get(key) ?? null, set: async (key: string, value: unknown) => { storage.set(key, value); } },
    log(message: string) { logs.push(message); },
  } as unknown as OrcaWorkerApi;
  return {
    orca, calls, posts, settings, logs,
    respond(method: string, value: unknown) { replies[method] = value; },
    async request(name: string, input: unknown = {}) {
      const handler = requests.get(name);
      if (!handler) throw new Error(`unknown_method: ${name}`);
      const result = await handler(input, { panel: { id: 'panel-1', contributionId: 'team-chat', surface: 'panel' }, signal: new AbortController().signal });
      assertStrictJsonValue(result, `host.request(${name})`);
      return result;
    },
    async emit(name: string, payload: unknown) { await events.get(name)?.(payload); },
    changeSetting(key: string, value: unknown) { settings[key] = value; for (const listener of settingListeners) listener({ key }); },
  };
}

export const readyCli = async (_file: string, args: readonly string[]) => args[0] === '--version'
  ? '1.4.290'
  : JSON.stringify({ ok: true, result: args[0] === 'orchestration' ? { messages: [] } : { runtime: { appVersion: '1.4.290', reachable: true } } });

export function fakeClock() {
  let now = 0;
  let next = 0;
  const tasks = new Map<number, { at: number; callback: () => void | Promise<void> }>();
  return {
    now: () => now,
    setTimeout(callback: () => void | Promise<void>, delay: number) { const id = ++next; tasks.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id: unknown) { tasks.delete(id as number); },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const first = [...tasks.entries()].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        now = first[1].at;
        tasks.delete(first[0]);
        await first[1].callback();
      }
      now = end;
    },
  };
}
