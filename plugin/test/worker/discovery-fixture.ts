import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockHost } from './host-fixture.ts';

export async function discoveryFixture() {
  const homeDir = await mkdtemp(join(tmpdir(), 'team-chat-discovery-'));
  const runtimeDir = join(homeDir, '.agents/orca-team/runtime');
  const host = mockHost();
  const cliData: Record<string, unknown> = { worktree: { worktrees: [] }, agent: { agents: [] }, terminal: { terminals: [] }, orchestration: { messages: [] } };
  const runProcess = async (_file: string, args: readonly string[]) => args[0] === '--version'
    ? '1.4.290'
    : JSON.stringify({ ok: true, result: args[0] === 'status' ? { runtime: { appVersion: '1.4.290' } } : cliData[args[0]] });
  return {
    host, cliData, homeDir, runtimeDir, runProcess,
    async write(relative: string, value: unknown) {
      const file = join(runtimeDir, relative);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async cleanup() { await rm(homeDir, { recursive: true, force: true }); },
  };
}

export const homeWorkspace = { id: 'identity:wt2:local:home', name: 'Home', projectId: 'repo-app', hostId: 'local', kind: 'worktree', path: '/app', branch: 'refs/heads/main' };
export const childWorkspace = { id: 'identity:wt2:local:child', name: 'Feature', projectId: 'repo-app', hostId: 'local', kind: 'worktree', path: '/app-feature', branch: 'refs/heads/feat/chat' };
export const homeCli = { id: 'legacy-home', identity: { key: 'wt2:local:home' }, repoId: 'repo-app', projectId: 'durable-different', hostId: 'local' };
export const childCli = { id: 'legacy-child', identity: { key: 'wt2:local:child' }, repoId: 'repo-app', projectId: 'durable-different', hostId: 'local' };
export const basicRoster = {
  workspace_key: 'ws_app', worktree_id: 'legacy-home',
  orca_address: { environment: 'local', worktree: homeWorkspace.id },
  active_orchestration: { id: 'mattpocock' },
  seats: {}, members: {},
};
