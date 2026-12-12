import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter } from '../../src/worker/cli.ts';

test('Linux discovers the user shim and becomes ready only after both CLI checks', async () => {
  const calls: { file: string; args: readonly string[]; profile: string | undefined }[] = [];
  const cli = createCliAdapter({
    platform: 'linux',
    homeDir: '/home/tester',
    env: { ORCA_USER_DATA_PATH: '/profiles/work', PATH: '/usr/bin' },
    runProcess: async (file, args, options) => {
      calls.push({ file, args, profile: options.env.ORCA_USER_DATA_PATH });
      return args[0] === '--version' ? '1.4.290\n' : JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290', reachable: true } } });
    },
  });
  try {
    const health = await cli.check();
    assert.equal(health.status, 'ready');
    assert.equal(health.cliPath, '/home/tester/.config/orca/linux-orca-cli-shim/orca');
    assert.equal(health.source, 'probe');
    assert.equal(health.version, '1.4.290');
    assert.deepEqual(calls, [
      { file: health.cliPath, args: ['--version'], profile: '/profiles/work' },
      { file: health.cliPath, args: ['status', '--json'], profile: '/profiles/work' },
    ]);
  } finally {
    cli.dispose();
  }
});

test('Windows probes the running Orca executable in Node mode with a fixed CLI entry and no shell', async () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  const entry = 'C:\\Orca\\resources\\app.asar.unpacked\\out\\cli\\index.js';
  const cli = createCliAdapter({ platform: 'win32', execPath: 'C:\\Orca\\Orca.exe', homeDir: 'C:\\Users\\tester', env: {}, runProcess: async (file, args, options) => {
    calls.push({ file, args });
    assert.equal(file, 'C:\\Orca\\Orca.exe');
    assert.equal(args[0], entry);
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1');
    return args[1] === '--version' ? '1.4.290' : JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' } } });
  } });
  try {
    const health = await cli.check();
    assert.equal(health.status, 'ready');
    await cli.read('worktrees');
    assert.deepEqual(calls[2], { file: 'C:\\Orca\\Orca.exe', args: [entry, 'worktree', 'list', '--json'] });
  } finally { cli.dispose(); }
});

test('settings override an environment CLI without letting the child launcher hand off to the old CLI', async () => {
  const files: string[] = [];
  const cli = createCliAdapter({
    env: { ORCA_CLI_COMMAND: '/environment/orca-ide', ORCA_USER_DATA_PATH: '/profiles/intended', ORCA_AGENT_SESSION_ID: 'terminal-session' },
    runProcess: async (file, args, options) => {
      files.push(file);
      assert.equal(options.env.ORCA_CLI_COMMAND, undefined);
      assert.equal(options.env.ORCA_AGENT_SESSION_ID, undefined);
      assert.equal(options.env.ORCA_USER_DATA_PATH, '/profiles/intended');
      return args[0] === '--version' ? '1.4.290' : JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' } } });
    },
  });
  try {
    assert.equal((await cli.check()).source, 'env');
    const configured = await cli.check('/configured/orca-ide');
    assert.equal(configured.status, 'ready');
    assert.equal(configured.source, 'setting');
    assert.deepEqual(files, ['/environment/orca-ide', '/environment/orca-ide', '/configured/orca-ide', '/configured/orca-ide']);
  } finally { cli.dispose(); }
});

test('Linux never probes bare orca, and an invalid explicit setting does not fall back to another profile', async () => {
  const files: string[] = [];
  const cli = createCliAdapter({ platform: 'linux', homeDir: '/home/tester', env: { PATH: '/usr/bin' }, runProcess: async file => {
    files.push(file);
    throw Object.assign(new Error('not found'), { code: 'ENOENT' });
  } });
  try {
    const missing = await cli.check();
    assert.equal(missing.status, 'error');
    assert.equal(missing.source, 'none');
    assert.ok(files.length > 0);
    assert.ok(files.every(file => file.startsWith('/') && file !== '/usr/bin/orca'));
    files.length = 0;
    const invalid = await cli.check('orca');
    assert.equal(invalid.status, 'error');
    assert.equal(invalid.source, 'setting');
    assert.equal(files.length, 0);
    assert.match(invalid.errorMessage!, /绝对路径/);
  } finally { cli.dispose(); }
});

test('real CLI children are killed at timeout or output limit with actionable error codes', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'team-chat-cli-'));
  const file = join(directory, 'orca-fixture');
  await writeFile(file, `#!${process.execPath}\nif (process.argv[2] === '--version') console.log('1.4.290');\nelse if (process.env.TEAM_CHAT_CASE === 'timeout') setTimeout(() => {}, 60000);\nelse process.stdout.write('x'.repeat(8192));\n`, { mode: 0o755 });
  try {
    for (const scenario of ['timeout', 'output'] as const) {
      const cli = createCliAdapter({ env: { ...process.env, TEAM_CHAT_CASE: scenario }, timeoutMs: scenario === 'timeout' ? 1500 : 5000, maxOutputBytes: 1024 });
      try {
        const health = await cli.check(file);
        assert.equal(health.status, 'error');
        assert.equal(health.errorCode, scenario === 'timeout' ? 'cli_timeout' : 'cli_output_limit');
        assert.match(health.remediationHint!, /orcaCliPath/);
      } finally { cli.dispose(); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI reads and rechecks share one queue and commands outside the read allowlist never run', async () => {
  let active = 0;
  let peak = 0;
  const calls: readonly string[][] = [];
  const mutableCalls = calls as string[][];
  const cli = createCliAdapter({
    runProcess: async (_file, args) => {
      active++;
      peak = Math.max(peak, active);
      mutableCalls.push([...args]);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (args[0] === '--version') return '1.4.290';
      return JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' } } });
    },
  });
  try {
    await cli.check('/custom/orca-ide');
    await Promise.all([cli.read('worktrees'), cli.read('agents'), cli.check('/custom/orca-ide'), cli.check('/custom/orca-ide')]);
    assert.equal(peak, 1);
    const countBefore = calls.length;
    await assert.rejects(cli.read('orchestration check' as never), /allowlist|白名单/);
    assert.equal(calls.length, countBefore);
    assert.deepEqual(calls.slice(2), [
      ['worktree', 'list', '--json'], ['agent', 'list', '--json'], ['--version'], ['status', '--json'],
    ]);
  } finally { cli.dispose(); }
});

test('an explicit CLI setting must report a supported version and a matching Orca runtime', async () => {
  for (const [version, status] of [
    ['1.4.100', { ok: true, result: { runtime: { appVersion: '1.4.100' } } }],
    ['1.4.290', { ok: true }],
    ['1.4.290', { ok: true, result: { runtime: { appVersion: '1.4.289' } } }],
  ] as const) {
    const cli = createCliAdapter({
      runProcess: async (_file, args) => args[0] === '--version' ? version : JSON.stringify(status),
    });
    try {
      const health = await cli.check('/custom/orca-ide');
      assert.equal(health.status, 'error');
      assert.equal(health.source, 'setting');
      assert.equal(health.cliPath, '/custom/orca-ide');
      assert.ok(health.errorCode);
      assert.match(health.remediationHint!, /orcaCliPath/);
    } finally { cli.dispose(); }
  }
});

test('mailbox reads clamp history windows and share the read-only serial queue without consuming mail', async () => {
  const calls: string[][] = [];
  let active = 0;
  let peak = 0;
  const cli = createCliAdapter({ runProcess: async (_file, args) => {
    calls.push([...args]);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (args[0] === '--version') return '1.4.290';
    return JSON.stringify({ ok: true, result: args[0] === 'status' ? { runtime: { appVersion: '1.4.290' } } : { messages: [] } });
  } });
  try {
    await cli.check('/custom/orca-ide');
    await Promise.all([cli.inbox(2), cli.inbox(999), cli.inbox(250.9), cli.read('agents')]);
    assert.equal(peak, 1);
    assert.deepEqual(calls.slice(2), [
      ['orchestration', 'inbox', '--full', '--limit', '100', '--json'],
      ['orchestration', 'inbox', '--full', '--limit', '500', '--json'],
      ['orchestration', 'inbox', '--full', '--limit', '250', '--json'],
      ['agent', 'list', '--json'],
    ]);
    assert.equal(calls.some(args => args.includes('check')), false);
  } finally { cli.dispose(); }
});

test('safe mention sends a literal multiline body file as the user and cleans it after the receipt', async () => {
  const calls: string[][] = [];
  const body = '第一行\n`literal` $(unchanged) ; "quoted"\n最后一行';
  let bodyFile = '';
  const cli = createCliAdapter({ runProcess: async (_file, args) => {
    calls.push([...args]);
    if (args[0] === '--version') return '1.4.290';
    if (args[0] === 'status') return JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' } } });
    bodyFile = args[args.indexOf('--body-file') + 1];
    assert.equal(await readFile(bodyFile, 'utf8'), body);
    if (process.platform !== 'win32') assert.equal((await stat(bodyFile)).mode & 0o777, 0o600);
    return JSON.stringify({ ok: true, result: { messageId: 'sent-1', warnings: [{ code: 'recipient_delivery_held', message: 'delivery is held' }] } });
  } });
  try {
    await cli.check('/custom/orca-ide');
    const result = await cli.sendMention({ to: 'term_target', subject: '用户指令', body });
    assert.deepEqual(calls.at(-1), ['orchestration', 'send', '--to', 'term_target', '--from', 'user:team-chat', '--type', 'question', '--subject', '用户指令', '--body-file', bodyFile, '--json']);
    assert.equal(result.messageId, 'sent-1');
    assert.equal(result.deliveryHeld, true);
    assert.match(result.warnings.join(' '), /recipient_delivery_held/);
    await assert.rejects(access(bodyFile), { code: 'ENOENT' });
  } finally { cli.dispose(); }
});

test('a real CLI rejection retains the host error code and is never retried', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'team-chat-send-rejection-'));
  const file = join(directory, 'orca-fixture');
  const marker = join(directory, 'calls');
  await writeFile(file, `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nif (args[0] === '--version') console.log('1.4.290');\nelse if (args[0] === 'status') console.log(JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' } } }));\nelse { appendFileSync(${JSON.stringify(marker)}, 'send\\n'); console.log(JSON.stringify({ ok: false, error: { code: 'surface_rejected', message: '宿主不支持向此 Chat 表面发送。' } })); process.exitCode = 1; }\n`, { mode: 0o755 });
  const cli = createCliAdapter();
  try {
    assert.equal((await cli.check(file)).status, 'ready');
    await assert.rejects(cli.sendMention({ to: 'orca_session_id:chat', subject: 'prompt', body: 'draft' }),
      { code: 'surface_rejected', message: '宿主不支持向此 Chat 表面发送。' });
    assert.equal(await readFile(marker, 'utf8'), 'send\n');
  } finally { cli.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test('mention targets reject broadcast selectors before execution and failed queued sends clean up without retry', async () => {
  const calls: string[][] = [];
  const files: string[] = [];
  let active = 0;
  let peak = 0;
  const cli = createCliAdapter({ runProcess: async (_file, args) => {
    calls.push([...args]);
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (args[0] === '--version') return '1.4.290';
      if (args[1] === 'send') {
        files.push(args[args.indexOf('--body-file') + 1]);
        assert.equal(await readFile(files.at(-1)!, 'utf8'), 'draft');
        throw new Error('宿主离线');
      }
      return JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.290' }, messages: [] } });
    } finally { active--; }
  } });
  try {
    await assert.rejects(cli.sendMention({ to: 'term_live', subject: '', body: 'draft' }), { code: 'cli_not_ready' });
    await cli.check('/custom/orca-ide');
    for (const to of ['@all', '@全员', '@worktree:*', ' @all ']) {
      await assert.rejects(cli.sendMention({ to, subject: '', body: 'draft' }), { code: 'broadcast_forbidden' });
    }
    await assert.rejects(cli.sendMention({ to: ' ', subject: '', body: 'draft' }), { code: 'invalid_target' });
    const result = await Promise.allSettled([cli.inbox(), cli.sendMention({ to: 'term_live', subject: 'prompt', body: 'draft' }), cli.read('agents')]);
    assert.deepEqual(result.map(item => item.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal(peak, 1);
    assert.equal(calls.filter(args => args[1] === 'send').length, 1);
    assert.equal(calls.some(args => args.includes('reply') || args.includes('check')), false);
    for (const file of files) await assert.rejects(access(file), { code: 'ENOENT' });
  } finally { cli.dispose(); }
});
