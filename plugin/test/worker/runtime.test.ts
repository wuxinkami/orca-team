import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rename, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startTeamChatWorker } from '../../src/worker/core.ts';
import { basicRoster, discoveryFixture, homeCli, homeWorkspace } from './discovery-fixture.ts';

async function waitFor(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 4000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert.ok(predicate(), message);
}

test('runtime watches debounce real file changes, retain members on broken JSON, and close on disposal', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  const roster = { ...basicRoster, members: {
    dev: { member_id: 'dev', role: 'backend', agent: 'codex', model: 'gpt-6', terminal_handle: 'term_dev', worktree_id: 'legacy-home', status: 'active' },
  } };
  await f.write('ws_app/roster.json', roster);
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    const first = await f.host.request('chat.snapshot');
    const readsBefore = f.host.calls.filter(c => c.method === 'workspace.list').length;
    await f.write('ws_app/roster.json', '{"members":');
    await waitFor(() => f.host.posts.some(post => post.payload.activeChatroom?.runtimeStale), 'a broken JSON watch event should publish stale data');
    const stale = await f.host.request('chat.snapshot');
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.activeChatroom.members, first.activeChatroom.members);
    assert.match(stale.warning, /运行态|runtime/i);
    assert.equal(f.host.calls.filter(c => c.method === 'workspace.list').length, readsBefore + 1);
    const staged = join(f.runtimeDir, 'ws_app/roster.tmp');
    await writeFile(staged, JSON.stringify({ ...roster, members: { dev: { ...roster.members.dev, model: 'deepseek-v4' } } }));
    await rename(staged, join(f.runtimeDir, 'ws_app/roster.json'));
    await waitFor(() => f.host.posts.at(-1)?.payload.activeChatroom?.members[0]?.modelFamily === 'deepseek', 'an atomic file replacement should recover the watcher');
    const recovered = await f.host.request('chat.snapshot');
    assert.equal(recovered.activeChatroom.runtimeStale, false);
    assert.equal(recovered.stale, false);
    for (const [file, broken] of [['worktree-links.json', '{'], ['ws_app/roster.json', '{"worktree_id":"legacy-home","members":[null]}']]) {
      await f.write(file, broken);
      const state = await f.host.request('chat.snapshot', { forceRefresh: true });
      assert.equal(state.activeChatroom.runtimeStale, true, file);
      assert.deepEqual(state.activeChatroom.members, recovered.activeChatroom.members, file);
      await f.write(file, file === 'worktree-links.json' ? { links: {} }
        : { ...roster, members: { dev: { ...roster.members.dev, model: 'deepseek-v4' } } });
    }
    worker.dispose();
    const count = f.host.calls.length;
    await f.write('ws_app/roster.json', roster);
    await delay(180);
    assert.equal(f.host.calls.length, count);
  } finally { worker.dispose(); await f.cleanup(); }
});

test('a runtime created after worker startup is discovered without restarting the worker', async () => {
  const f = await discoveryFixture();
  f.host.respond('workspace.list', { workspaces: [homeWorkspace], truncated: false });
  f.cliData.worktree = { worktrees: [homeCli] };
  const worker = startTeamChatWorker(f.host.orca, { cli: { runProcess: f.runProcess }, runtime: { homeDir: f.homeDir } });
  try {
    assert.equal((await f.host.request('chat.snapshot')).activeChatroom.isOrcaTeam, false);
    await f.write('ws_app/roster.json', basicRoster);
    await waitFor(() => f.host.posts.at(-1)?.payload.activeChatroom?.isOrcaTeam === true, 'missing ancestor directories should be watched until runtime exists');
    await rename(f.runtimeDir, `${f.runtimeDir}-old`);
    await mkdir(f.runtimeDir);
    await f.write('ws_app/roster.json', { ...basicRoster, active_orchestration: { id: 'replacement' } });
    await waitFor(() => f.host.posts.at(-1)?.payload.activeChatroom?.packId === 'replacement', 'directory replacement should reattach watchers');
  } finally { worker.dispose(); await f.cleanup(); }
});
