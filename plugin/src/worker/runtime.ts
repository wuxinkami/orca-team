import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Runtime files are external, versioned JSON rather than trusted TypeScript objects. */
export type RuntimeRecord = Record<string, any>;
export interface RuntimeTeam { workspaceKey: string; roster: RuntimeRecord }
export interface RuntimeSnapshot { teams: RuntimeTeam[]; links: RuntimeRecord[]; stale: boolean }
export interface RuntimeOptions { homeDir?: string }
export interface RuntimeReadOptions { force?: boolean }

interface CachedFileEntry {
  sig: string;
  value: RuntimeRecord;
}

const RUNTIME_READ_CONCURRENCY = 8;

function isRelevantRootFilename(filename: string | Buffer | null | undefined): boolean {
  if (!filename) return true;
  const name = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (!name) return true;
  if (name === 'worktree-links.json') return true;
  if (name.startsWith('ws_')) return true;
  return false;
}

function isRelevantTeamFilename(filename: string | Buffer | null | undefined): boolean {
  if (!filename) return true;
  const name = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (!name) return true;
  return name === 'roster.json';
}

function fileSignature(info: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }): string {
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  }));
  return results;
}

export function createRuntimeReader(options: RuntimeOptions = {}, onInvalidate: () => void = () => {}) {
  const root = join(options.homeDir ?? homedir(), '.agents/orca-team/runtime');
  let lastGood: RuntimeSnapshot = { teams: [], links: [], stale: false };
  let disposed = false;
  const watchers = new Map<string, { watcher: FSWatcher; identity: string; kind: 'ancestor' | 'root' | 'team' }>();
  const fileCache = new Map<string, CachedFileEntry>();

  async function statDirIdentity(directory: string): Promise<string | null> {
    const info = await stat(directory).catch(() => null);
    return info?.isDirectory() ? `${info.dev}:${info.ino}` : null;
  }

  async function listTeamDirNames(): Promise<{ rootIdentity: string | null; names: string[] }> {
    const rootIdentity = await statDirIdentity(root);
    if (!rootIdentity) return { rootIdentity: null, names: [] };
    try {
      const entries = await readdir(root, { withFileTypes: true });
      const names = entries
        .filter(entry => entry.isDirectory() && entry.name.startsWith('ws_'))
        .map(entry => entry.name)
        .sort();
      return { rootIdentity, names };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { rootIdentity: null, names: [] };
      throw error;
    }
  }

  async function synchronizeWatches(known?: { rootIdentity: string | null; names: string[] }) {
    if (disposed) return;
    let ancestor = dirname(root);
    let ancestorIdentity = await statDirIdentity(ancestor);
    while (!ancestorIdentity) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
      ancestorIdentity = await statDirIdentity(ancestor);
    }

    const { rootIdentity, names } = known ?? await listTeamDirNames();
    const wanted = new Map<string, { identity: string; kind: 'ancestor' | 'root' | 'team' }>();
    if (ancestorIdentity) wanted.set(ancestor, { identity: ancestorIdentity, kind: 'ancestor' });
    if (rootIdentity) {
      wanted.set(root, { identity: rootIdentity, kind: 'root' });
      const teamStats = await mapBounded(names, RUNTIME_READ_CONCURRENCY, async name => {
        const dir = join(root, name);
        const identity = await statDirIdentity(dir);
        return { dir, identity };
      });
      for (const { dir, identity } of teamStats) {
        if (identity) wanted.set(dir, { identity, kind: 'team' });
      }
    }
    if (disposed) return;

    for (const [directory, current] of watchers) {
      const next = wanted.get(directory);
      if (!next || next.identity !== current.identity || next.kind !== current.kind) {
        current.watcher.close();
        watchers.delete(directory);
      }
    }
    for (const [directory, { identity, kind }] of wanted) {
      if (watchers.has(directory)) continue;
      try {
        const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
          if (disposed) return;
          if (kind === 'root' && !isRelevantRootFilename(filename)) return;
          if (kind === 'team' && !isRelevantTeamFilename(filename)) return;
          onInvalidate();
        });
        watchers.set(directory, { watcher, identity, kind });
        watcher.on('error', () => {
          watcher.close();
          if (watchers.get(directory)?.watcher === watcher) watchers.delete(directory);
          if (!disposed) onInvalidate();
        });
      } catch { /* Polling still reconciles when fs.watch is unavailable. */ }
    }
  }

  async function readObject(file: string, force: boolean): Promise<RuntimeRecord | null> {
    let info;
    try {
      info = await stat(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        fileCache.delete(file);
        return null;
      }
      throw error;
    }
    const sig = fileSignature(info);
    if (!force) {
      const cached = fileCache.get(file);
      if (cached && cached.sig === sig) return cached.value;
    }
    try {
      const raw = await readFile(file, 'utf8');
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid runtime document');
      const record = value as RuntimeRecord;
      // Re-stat after read so concurrent replacement during read never pins a stale signature.
      const postInfo = await stat(file, { bigint: true }).catch(() => null);
      if (postInfo && fileSignature(postInfo) === sig) {
        fileCache.set(file, { sig, value: record });
      } else {
        fileCache.delete(file);
      }
      return record;
    } catch (error) {
      fileCache.delete(file);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  return {
    async read(readOptions: RuntimeReadOptions = {}): Promise<RuntimeSnapshot> {
      const force = readOptions.force === true;
      let listed: { rootIdentity: string | null; names: string[] } | null = null;
      try {
        listed = await listTeamDirNames();
        await synchronizeWatches(listed);
        if (!listed.rootIdentity) {
          if (lastGood.teams.length) throw new Error('Runtime directory temporarily missing');
          fileCache.clear();
          lastGood = { teams: [], links: [], stale: false };
          return lastGood;
        }
        const liveFiles = new Set<string>();
        const linksPath = join(root, 'worktree-links.json');
        liveFiles.add(linksPath);
        const links = await readObject(linksPath, force);
        if (links && (!links.links || typeof links.links !== 'object' || Array.isArray(links.links))) {
          fileCache.delete(linksPath);
          throw new Error('Invalid runtime links');
        }
        const teamResults = await mapBounded(listed.names, RUNTIME_READ_CONCURRENCY, async name => {
          const rosterPath = join(root, name, 'roster.json');
          liveFiles.add(rosterPath);
          const roster = await readObject(rosterPath, force);
          if (!roster) return null;
          if (typeof roster.worktree_id !== 'string' && typeof roster.orca_address?.worktree !== 'string') {
            fileCache.delete(rosterPath);
            throw new Error('Invalid runtime roster');
          }
          for (const key of ['members', 'seats', 'managed_worktrees', 'tasks']) {
            if (roster[key] != null && (typeof roster[key] !== 'object' || Array.isArray(roster[key]))) {
              fileCache.delete(rosterPath);
              throw new Error('Invalid runtime collection');
            }
          }
          return { workspaceKey: name, roster } as RuntimeTeam;
        });
        for (const cachedPath of fileCache.keys()) {
          if (!liveFiles.has(cachedPath)) fileCache.delete(cachedPath);
        }
        const teams = teamResults.filter((team): team is RuntimeTeam => team !== null);
        lastGood = { teams, links: Object.values(links?.links ?? {}), stale: false };
        return lastGood;
      } catch {
        await synchronizeWatches().catch(() => {});
        return { ...lastGood, stale: true };
      }
    },
    dispose() {
      disposed = true;
      fileCache.clear();
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
