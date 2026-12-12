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

export function createRuntimeReader(options: RuntimeOptions = {}, onInvalidate: () => void = () => {}) {
  const root = join(options.homeDir ?? homedir(), '.agents/orca-team/runtime');
  let lastGood: RuntimeSnapshot = { teams: [], links: [], stale: false };
  let disposed = false;
  const watchers = new Map<string, { watcher: FSWatcher; identity: string }>();
  async function directories() {
    try { return (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith('ws_')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  async function synchronizeWatches() {
    if (disposed) return;
    let ancestor = dirname(root);
    for (;;) {
      if (await stat(ancestor).then(value => value.isDirectory(), () => false)) break;
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const candidates = [ancestor, root, ...(await directories()).map(entry => join(root, entry.name))];
    const wanted = new Map<string, string>();
    for (const directory of candidates) {
      const info = await stat(directory).catch(() => null);
      if (info?.isDirectory()) wanted.set(directory, `${info.dev}:${info.ino}`);
    }
    if (disposed) return;
    for (const [directory, current] of watchers) if (wanted.get(directory) !== current.identity) {
      current.watcher.close();
      watchers.delete(directory);
    }
    for (const [directory, identity] of wanted) {
      if (watchers.has(directory)) continue;
      try {
        const watcher = watch(directory, { persistent: false }, () => { if (!disposed) onInvalidate(); });
        watchers.set(directory, { watcher, identity });
        watcher.on('error', () => {
          watcher.close();
          if (watchers.get(directory)?.watcher === watcher) watchers.delete(directory);
          if (!disposed) onInvalidate();
        });
      } catch { /* Polling still reconciles when fs.watch is unavailable. */ }
    }
  }
  async function readObject(file: string): Promise<RuntimeRecord | null> {
    try {
      const value: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid runtime document');
      return value as RuntimeRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  return {
    async read(): Promise<RuntimeSnapshot> {
      try {
        await synchronizeWatches();
        const entries = await directories();
        if (!await stat(root).then(value => value.isDirectory(), () => false) && lastGood.teams.length) throw new Error('Runtime directory temporarily missing');
        const links = await readObject(join(root, 'worktree-links.json'));
        if (links && (!links.links || typeof links.links !== 'object' || Array.isArray(links.links))) throw new Error('Invalid runtime links');
        const teams: RuntimeTeam[] = [];
        for (const entry of entries) {
          const roster = await readObject(join(root, entry.name, 'roster.json'));
          if (!roster) continue;
          if (typeof roster.worktree_id !== 'string' && typeof roster.orca_address?.worktree !== 'string') throw new Error('Invalid runtime roster');
          for (const key of ['members', 'seats', 'managed_worktrees', 'tasks']) {
            if (roster[key] != null && (typeof roster[key] !== 'object' || Array.isArray(roster[key]))) throw new Error('Invalid runtime collection');
          }
          teams.push({ workspaceKey: entry.name, roster });
        }
        lastGood = { teams, links: Object.values(links?.links ?? {}), stale: false };
        return lastGood;
      } catch { return { ...lastGood, stale: true }; }
      finally { await synchronizeWatches().catch(() => {}); }
    },
    dispose() {
      disposed = true;
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
