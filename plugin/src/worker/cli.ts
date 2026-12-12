import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import type { CliHealthState } from '../shared/protocol.ts';

export interface ProcessOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  cwd: string;
  signal: AbortSignal;
}
export type RunProcess = (file: string, args: readonly string[], options: ProcessOptions) => Promise<string>;
export interface CliOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  runProcess?: RunProcess;
  timeoutMs?: number;
  maxOutputBytes?: number;
}
export interface CliMentionInput { to: string; subject: string; body: string }
export interface CliMentionReceipt { messageId: string | null; warnings: string[]; deliveryHeld: boolean }

const runProcess: RunProcess = (file, args, options) => new Promise((resolve, reject) => {
  let oversized = false;
  let bytes = 0;
  const child = execFile(file, [...args], {
    env: options.env, encoding: 'utf8', shell: false, windowsHide: true,
    cwd: options.cwd, signal: options.signal, killSignal: 'SIGKILL',
    timeout: options.timeoutMs, maxBuffer: options.maxOutputBytes,
  }, (error, stdout) => {
    if (oversized) reject(Object.assign(new Error('CLI 输出超过字节上限。'), { code: 'cli_output_limit' }));
    else if (error) reject(Object.assign(error, { stdout }));
    else resolve(stdout);
  });
  const countBytes = (chunk: string | Buffer) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > options.maxOutputBytes) { oversized = true; child.kill('SIGKILL'); }
  };
  child.stdout?.on('data', countBytes);
  child.stderr?.on('data', countBytes);
});

export type CliReadCommand = 'status' | 'worktrees' | 'agents' | 'terminals';
const READ_COMMANDS: Record<CliReadCommand, readonly string[]> = {
  status: ['status', '--json'],
  worktrees: ['worktree', 'list', '--json'],
  agents: ['agent', 'list', '--json'],
  terminals: ['terminal', 'list', '--json'],
};
const cliError = (code: string, message: string) => Object.assign(new Error(message), { code });
function describeFailure(error: unknown) {
  const detail = error as { code?: string; killed?: boolean; message?: string } | null;
  if (detail?.code === 'cli_output_limit' || detail?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { code: 'cli_output_limit', message: 'CLI 输出超过字节上限，已终止进程。' };
  if (detail?.killed) return { code: 'cli_timeout', message: 'CLI 调用超时，已终止进程。请确认 Orca 正在运行且当前 profile 可连接。' };
  if (detail?.code === 'ENOENT') return { code: 'cli_not_found', message: '指定路径不存在或 CLI 解释器不可用。' };
  if (detail?.code === 'EACCES' || detail?.code === 'EPERM') return { code: 'cli_permission_denied', message: '当前用户没有执行 Orca CLI 的权限。' };
  return { code: detail?.code?.startsWith('cli_') ? detail.code : 'cli_unavailable', message: detail?.message ?? String(error) };
}

export function createCliAdapter(options: CliOptions = {}) {
  const env = { ...(options.env ?? process.env) };
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const executable = options.execPath ?? process.execPath;
  const paths = platform === 'win32' ? win32 : { isAbsolute, join, delimiter };
  const runner = options.runProcess ?? runProcess;
  const controller = new AbortController();
  // Orca's launcher honors ORCA_CLI_COMMAND itself. Discovery may read it, but a configured
  // override must not hand off to that older path or inherit this panel's terminal identity.
  const childEnv = { ...env };
  for (const key of ['ORCA_CLI_COMMAND', 'ORCA_CLI_HANDOFF', 'ORCA_AGENT_SESSION_ID', 'ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY']) delete childEnv[key];
  childEnv.ELECTRON_RUN_AS_NODE = '1';
  const processOptions = { env: childEnv, cwd: home, signal: controller.signal, timeoutMs: options.timeoutMs ?? 12_000, maxOutputBytes: options.maxOutputBytes ?? 2 * 1024 * 1024 };
  let tail: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let readyPath: string | null = null;
  let readyPrefix: string[] = [];
  const checks = new Map<string, Promise<CliHealthState>>();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(() => {
      if (disposed) throw new Error('CLI adapter 已停止。');
      return operation();
    });
    tail = result.catch(() => {});
    return result;
  }

  async function verify(override?: string | null): Promise<CliHealthState> {
    readyPath = null;
    const envPath = env.ORCA_CLI_PATH || env.ORCA_CLI_COMMAND;
    const source = override ? 'setting' : envPath && paths.isAbsolute(envPath) ? 'env' : 'probe';
    const platformCandidates = platform === 'win32' ? [
      ...(/^(?:orca|orca-ide)\.exe$/i.test(win32.basename(executable)) ? [executable] : []),
      paths.join(env.LOCALAPPDATA ?? paths.join(home, 'AppData', 'Local'), 'Programs', 'Orca', 'Orca.exe'),
      paths.join(env.ProgramFiles ?? 'C:\\Program Files', 'Orca', 'Orca.exe'),
      paths.join(env.LOCALAPPDATA ?? paths.join(home, 'AppData', 'Local'), 'Programs', 'Orca', 'resources', 'bin', 'orca-ide.exe'),
      paths.join(env.ProgramFiles ?? 'C:\\Program Files', 'Orca', 'resources', 'bin', 'orca-ide.exe'),
    ] : platform === 'darwin' ? [
      '/Applications/Orca.app/Contents/Resources/bin/orca-ide',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      paths.join(home, 'Applications/Orca.app/Contents/Resources/bin/orca-ide'),
    ] : [
      paths.join(home, '.config/orca/linux-orca-cli-shim/orca'),
      '/opt/stably-orca/resources/bin/orca-ide',
    ];
    const candidates = override ? [override] : source === 'env' ? [envPath!] : [
      ...platformCandidates,
      ...(env.PATH ?? '').split(platform === 'win32' ? ';' : delimiter)
        .filter(directory => paths.isAbsolute(directory)).map(directory => paths.join(directory, platform === 'win32' ? 'orca-ide.exe' : 'orca-ide')),
    ];
    let failure = { code: 'cli_not_found', message: '未找到 Orca CLI。' };
    for (const file of [...new Set(candidates)]) {
      try {
        if (!paths.isAbsolute(file)) throw cliError('cli_invalid_path', 'CLI 必须是 Orca IDE CLI 的绝对路径。');
        if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) throw cliError('cli_invalid_path', '请配置可直接执行的 Orca CLI .exe 路径，不能使用需要 shell 的 .cmd/.bat。');
        // Windows .cmd launchers require a shell. Invoke the bundled Node entry directly
        // through Orca's own executable, the same unpacked entry used by Unix launchers.
        const prefix = platform === 'win32' && /^(?:orca|orca-ide)\.exe$/i.test(win32.basename(file)) && win32.basename(win32.dirname(file)).toLowerCase() !== 'bin'
          ? [win32.join(win32.dirname(file), 'resources', 'app.asar.unpacked', 'out', 'cli', 'index.js')] : [];
        const version = (await runner(file, [...prefix, '--version'], processOptions)).trim();
        if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) throw cliError('cli_invalid_version', 'CLI --version 未返回 Orca 版本。');
        const [major, minor, patch] = version.split(/[+-]/)[0].split('.').map(Number);
        if (major < 1 || major === 1 && (minor < 4 || minor === 4 && (patch < 248 || patch === 248 && version.includes('-')))) throw cliError('cli_unsupported_version', 'Team Chat 需要 Orca >=1.4.248。');
        const status = JSON.parse(await runner(file, [...prefix, 'status', '--json'], processOptions));
        if (status?.ok !== true) throw cliError('cli_status_failed', 'CLI status 核验失败。');
        if (status.result?.runtime?.appVersion !== version) throw cliError('cli_version_mismatch', 'CLI 与 Orca runtime 的版本不一致，或 status 未返回 Orca runtime。');
        if (status.result.runtime.reachable === false) throw cliError('cli_runtime_unreachable', 'CLI 无法连接当前 Orca profile 的 runtime。');
        readyPath = file;
        readyPrefix = prefix;
        return { status: 'ready', cliPath: file, version, source, checkedAt: new Date().toISOString(), errorCode: null, errorMessage: null, remediationHint: null };
      } catch (error) {
        const next = describeFailure(error);
        if (failure.code === 'cli_not_found' || next.code !== 'cli_not_found') failure = next;
      }
    }
    return { status: 'error', cliPath: override ?? (source === 'env' ? envPath! : null), version: null, source: source === 'probe' ? 'none' : source, checkedAt: new Date().toISOString(), errorCode: failure.code, errorMessage: failure.message.slice(0, 1000), remediationHint: '请在 Orca 的 Team Chat 设置中将 orcaCliPath 配为 Orca IDE CLI 的绝对路径，确认当前 profile 可连接，并点击重新核验。' };
  }
  function check(override?: string | null): Promise<CliHealthState> {
    const key = override ?? '';
    const pending = checks.get(key);
    if (pending) return pending;
    const promise = serial(() => verify(override)).finally(() => checks.delete(key));
    checks.set(key, promise);
    return promise;
  }
  async function read(command: CliReadCommand): Promise<unknown> {
    if (!Object.hasOwn(READ_COMMANDS, command)) throw new Error('命令不在 CLI 只读白名单 allowlist 内。');
    return serial(async () => {
      if (!readyPath) throw new Error('CLI 尚未通过双核验，请先重新核验。');
      const reply = JSON.parse(await runner(readyPath, [...readyPrefix, ...READ_COMMANDS[command]], processOptions));
      if (reply?.ok !== true) throw new Error('CLI 只读调用失败。');
      return reply.result;
    });
  }
  function inbox(limit = 100): Promise<unknown> {
    const bounded = Number.isFinite(limit) ? Math.max(100, Math.min(500, Math.trunc(limit))) : 100;
    return serial(async () => {
      if (!readyPath) throw new Error('CLI 尚未通过双核验，请先重新核验。');
      const args = ['orchestration', 'inbox', '--full', '--limit', String(bounded), '--json'];
      const reply = JSON.parse(await runner(readyPath, [...readyPrefix, ...args], processOptions));
      if (reply?.ok !== true) throw new Error('CLI 邮箱只读调用失败。');
      return reply.result;
    });
  }
  async function sendMention(input: CliMentionInput): Promise<CliMentionReceipt> {
    const to = typeof input.to === 'string' ? input.to.trim() : '';
    if (!to) throw cliError('invalid_target', '必须指定单个成员端点。');
    if (to.startsWith('@')) throw cliError('broadcast_forbidden', '不支持群发或通配目标，请指定单个成员端点。');
    if (to.startsWith('-') || /\s/.test(to)) throw cliError('invalid_target', '成员端点格式无效。');
    return serial(async () => {
      if (!readyPath) throw cliError('cli_not_ready', 'CLI 尚未通过双核验，请先重新核验。');
      const directory = await mkdtemp(join(tmpdir(), 'team-chat-send-'));
      try {
        const file = join(directory, 'body.txt');
        await writeFile(file, input.body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        const args = ['orchestration', 'send', '--to', to, '--from', 'user:team-chat', '--type', 'question', '--subject', input.subject, '--body-file', file, '--json'];
        let output: string;
        try { output = await runner(readyPath, [...readyPrefix, ...args], processOptions); }
        catch (error) {
          // CLI errors can still carry a structured host refusal on stdout.
          const stdout = (error as { stdout?: unknown } | null)?.stdout;
          let refusal;
          if (typeof stdout === 'string') {
            try { refusal = JSON.parse(stdout); } catch { /* Preserve process failures without a JSON receipt. */ }
          }
          if (refusal?.ok === false && typeof refusal.error?.code === 'string' && typeof refusal.error?.message === 'string') {
            throw cliError(refusal.error.code, refusal.error.message);
          }
          throw error;
        }
        const reply = JSON.parse(output);
        if (reply?.ok !== true) throw cliError(reply?.error?.code ?? 'send_failed', reply?.error?.message ?? 'Orca 拒绝了本次发送。');
        const result = reply.result ?? {};
        const warnings: string[] = [...(Array.isArray(reply.warnings) ? reply.warnings : []), ...(Array.isArray(result.warnings) ? result.warnings : [])]
          .map(value => typeof value === 'string' ? value : [value?.code, value?.message].filter(Boolean).join(': '));
        const deliveryHeld = reply.deliveryHeld === true || result.deliveryHeld === true
          || warnings.some(value => /recipient_delivery_held|delivery is held/i.test(value));
        return { messageId: result.messageId ?? result.message?.id ?? null, warnings, deliveryHeld };
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }
  return { check, read, inbox, sendMention, dispose() { disposed = true; readyPath = null; controller.abort(); } };
}

export type CliAdapter = ReturnType<typeof createCliAdapter>;
