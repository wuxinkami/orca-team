import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCancel, multiselect, select } from "@clack/prompts";
import { createOrcaClient } from "../skills/orca-team/lib/orca/client.mjs";
import { inspectAllPacks, loadHostConfig } from "../skills/orca-team/lib/config/routing.mjs";
import { setupDoctor } from "../skills/orca-team/lib/setup/doctor.mjs";
import { setupInit } from "../skills/orca-team/lib/setup/init.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

export const PACKAGE_NAME = PACKAGE_JSON.name;
export const VERSION = PACKAGE_JSON.version;
export const RECEIPT_FILE = ".orca-team-install.json";
export const BACKUP_DIR_NAME = ".orca-team-backups";

export const SKILLS = {
  "orca-team": {
    root: path.join(ROOT, "skills", "orca-team"),
    entries: ["SKILL.md", "scripts", "lib", "orchestrations", "references", "templates"]
  },
  "orca-team-setup": {
    root: path.join(ROOT, "skills", "orca-team-setup"),
    entries: ["SKILL.md"]
  }
};

export function resolveHomeDir(env = process.env, platform = process.platform) {
  return platform === "win32"
    ? env.USERPROFILE || env.HOME || os.homedir()
    : env.HOME || os.homedir();
}

const sharedAgentsDir = {
  project: path.join(".agents", "skills"),
  global: (env, platform) => path.join(resolveHomeDir(env, platform), ".agents", "skills")
};

const geminiDir = {
  project: path.join(".gemini", "skills"),
  global: (env, platform) => path.join(resolveHomeDir(env, platform), ".gemini", "skills")
};

export const TARGETS = {
  codex: { ...sharedAgentsDir, label: "Codex（.agents/skills）" },
  claude: {
    label: "Claude Code（.claude/skills）",
    project: path.join(".claude", "skills"),
    global: (env, platform) => path.join(
      env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(resolveHomeDir(env, platform), ".claude"),
      "skills"
    )
  },
  antigravity: { ...geminiDir, label: "Antigravity（.gemini/skills）" },
  gemini: { ...geminiDir, label: "Gemini CLI（.gemini/skills）" },
  cursor: {
    label: "Cursor（.cursor/skills）",
    project: path.join(".cursor", "skills"),
    global: (env, platform) => path.join(resolveHomeDir(env, platform), ".cursor", "skills")
  },
  opencode: {
    label: "OpenCode（opencode/skills）",
    project: path.join(".opencode", "skills"),
    global: (env, platform) => path.join(resolveHomeDir(env, platform), ".config", "opencode", "skills")
  },
  pi: { ...sharedAgentsDir, label: "Pi（.agents/skills）" },
  agents: { ...sharedAgentsDir, label: "通用 .agents/skills" }
};

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
}

function listFiles(base, rel = "") {
  const abs = path.join(base, rel);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    return fs.readdirSync(abs)
      .filter((entry) => entry !== ".DS_Store" && entry !== "Thumbs.db")
      .sort()
      .flatMap((entry) => listFiles(base, path.join(rel, entry)));
  }
  return [rel.split(path.sep).join("/")];
}

export function findProjectRoot(cwd = process.cwd()) {
  let cursor = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(cursor, ".git"))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return path.resolve(cwd);
    cursor = parent;
  }
}

export function targetDir(target, { project, global = false, env = process.env, platform = process.platform }, skillName = "orca-team") {
  if (!Object.hasOwn(TARGETS, target)) {
    throw new Error(`未知目标 "${target}"；可选：${Object.keys(TARGETS).join(", ")}`);
  }
  const spec = TARGETS[target];
  const base = global ? spec.global(env, platform) : path.join(project, spec.project);
  return path.join(base, skillName);
}

function resolveExistingPrefix(dir) {
  const abs = path.resolve(dir);
  if (fs.existsSync(abs)) return fs.realpathSync(abs);
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(resolveExistingPrefix(parent), path.basename(abs));
}

// Resolve only the parent skills/ directory so symlinks at the skill leaf stay intact for safety checks.
function canonicalSkillLocation(dir) {
  return path.join(resolveExistingPrefix(path.dirname(dir)), path.basename(dir));
}

function moveToBackup(srcPath, skillName, ts) {
  const backupsDir = path.resolve(srcPath, "..", "..", BACKUP_DIR_NAME);
  fs.mkdirSync(backupsDir, { recursive: true });
  const backupPath = path.join(backupsDir, `${skillName}-${ts}-${crypto.randomUUID().slice(0, 8)}`);
  try {
    fs.renameSync(srcPath, backupPath);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.cpSync(srcPath, backupPath, { recursive: true });
    fs.rmSync(srcPath, { recursive: true, force: true });
  }
  return backupPath;
}

function removeEmptyParentDirs(filePath, stopDir) {
  let current = path.dirname(filePath);
  const root = path.resolve(stopDir);
  while (current !== root && current.startsWith(`${root}${path.sep}`)) {
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

function readReceipt(dir, expectedSkill) {
  const receiptPath = path.join(dir, RECEIPT_FILE);
  const stat = fs.lstatSync(receiptPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return null;
  const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  if (parsed?.package !== PACKAGE_NAME || parsed?.skill !== expectedSkill || !parsed?.files || typeof parsed.files !== "object") {
    return null;
  }
  return parsed;
}

function assertCanInstall(dir, { force = false } = {}, skillName = "orca-team") {
  if (force) return;
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(dir);
    throw new Error(`${dir} 是软链（指向 ${linkTarget}），非本安装器创建；确认替换为复制安装请加 --force`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${dir} 已存在且不是本安装器创建的目录；确认后用 --force 覆盖`);
  }
  if (!readReceipt(dir, skillName)) {
    throw new Error(`${dir} 已存在且不是本安装器创建的；确认后用 --force 覆盖`);
  }
}

function assertCanUninstall(dir, { force = false } = {}, skillName = "orca-team") {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dir} 不是本安装器创建的目录，未删除`);
  }
  const receipt = readReceipt(dir, skillName);
  if (!receipt) {
    throw new Error(`${dir} 不是本安装器创建的，未删除`);
  }
  if (force) return;
  const modified = Object.entries(receipt.files)
    .filter(([rel, hash]) => {
      const abs = path.join(dir, ...rel.split("/"));
      return fs.existsSync(abs) && sha256File(abs) !== hash;
    })
    .map(([rel]) => rel);
  if (modified.length > 0) {
    throw new Error(`以下文件有本地修改，确认后用 --force 删除：${modified.join(", ")}`);
  }
}

export function installOne(dir, { force = false } = {}, skillName = "orca-team") {
  const skill = SKILLS[skillName];
  if (!skill) throw new Error(`未知技能 "${skillName}"`);

  const notes = [];
  const ts = timestamp();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  let previous = null;

  if (stat) {
    if (stat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(dir);
      if (!force) {
        throw new Error(`${dir} 是软链（指向 ${linkTarget}），非本安装器创建；确认替换为复制安装请加 --force`);
      }
      fs.unlinkSync(dir);
      notes.push(`已移除旧软链（原目标未改动）：${linkTarget}`);
    } else if (!stat.isDirectory()) {
      if (!force) {
        throw new Error(`${dir} 已存在且不是本安装器创建的目录；确认后用 --force 覆盖`);
      }
      const backup = moveToBackup(dir, skillName, ts);
      notes.push(`旧文件已备份至 ${backup}`);
    } else {
      previous = readReceipt(dir, skillName);
      if (!previous) {
        if (!force) {
          throw new Error(`${dir} 已存在且不是本安装器创建的；确认后用 --force 覆盖`);
        }
        const backup = moveToBackup(dir, skillName, ts);
        notes.push(`旧目录已完整保留在 ${backup}`);
      }
    }
  }

  const files = skill.entries.flatMap((entry) => listFiles(skill.root, entry));
  const nextFileSet = new Set(files);

  if (previous) {
    for (const [rel, hash] of Object.entries(previous.files)) {
      const abs = path.join(dir, ...rel.split("/"));
      if (!fs.existsSync(abs)) continue;
      if (sha256File(abs) !== hash) {
        fs.copyFileSync(abs, `${abs}.local-${ts}`);
        notes.push(`本地修改已备份：${rel}.local-${ts}`);
      }
      if (!nextFileSet.has(rel)) {
        fs.rmSync(abs, { force: true });
        removeEmptyParentDirs(abs, dir);
      }
    }
  }

  fs.mkdirSync(dir, { recursive: true });
  const record = {};
  for (const rel of files) {
    const src = path.join(skill.root, ...rel.split("/"));
    const dest = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (previous && !Object.hasOwn(previous.files, rel) && fs.existsSync(dest) && sha256File(dest) !== sha256File(src)) {
      fs.copyFileSync(dest, `${dest}.local-${ts}`);
      notes.push(`本地文件已备份：${rel}.local-${ts}`);
    }
    fs.copyFileSync(src, dest);
    if (process.platform !== "win32") {
      fs.chmodSync(dest, fs.statSync(src).mode & 0o777);
    }
    record[rel] = sha256File(dest);
  }

  const receipt = {
    package: PACKAGE_NAME,
    skill: skillName,
    version: VERSION,
    installedAt: new Date().toISOString(),
    files: record
  };
  fs.writeFileSync(path.join(dir, RECEIPT_FILE), `${JSON.stringify(receipt, null, 2)}\n`);
  return { dir, skill: skillName, from: previous?.version ?? null, to: VERSION, notes };
}

export function uninstallOne(dir, { force = false } = {}, skillName = "orca-team") {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return { dir, skill: skillName, removed: false, notes: ["未安装"] };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dir} 不是本安装器创建的目录，未删除`);
  }
  const receipt = readReceipt(dir, skillName);
  if (!receipt) {
    throw new Error(`${dir} 不是本安装器创建的，未删除`);
  }
  const modified = Object.entries(receipt.files)
    .filter(([rel, hash]) => {
      const abs = path.join(dir, ...rel.split("/"));
      return fs.existsSync(abs) && sha256File(abs) !== hash;
    })
    .map(([rel]) => rel);
  if (modified.length > 0 && !force) {
    throw new Error(`以下文件有本地修改，确认后用 --force 删除：${modified.join(", ")}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { dir, skill: skillName, removed: true, notes: [] };
}

function inspectInstalled(dir, skillName) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return { state: "not_installed" };
  if (stat.isSymbolicLink()) return { state: "symlink", target: fs.readlinkSync(dir) };
  if (!stat.isDirectory()) return { state: "external_file" };
  const receipt = readReceipt(dir, skillName);
  if (!receipt) return { state: "external_dir" };
  const modified = Object.entries(receipt.files)
    .filter(([rel, hash]) => {
      const abs = path.join(dir, ...rel.split("/"));
      return !fs.existsSync(abs) || sha256File(abs) !== hash;
    })
    .map(([rel]) => rel);
  return { state: "installed", version: receipt.version, modified };
}

function parseArgs(argv) {
  const parsed = {
    _: [],
    targets: [],
    project: null,
    pack: null,
    global: false,
    force: false,
    apply: false,
    json: false,
    help: false,
    version: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 缺少参数值`);
      return value;
    };
    if (["--target", "-t", "--agent", "-a"].includes(arg)) {
      parsed.targets.push(...take().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--target=") || arg.startsWith("--agent=")) {
      parsed.targets.push(...arg.slice(arg.indexOf("=") + 1).split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--project" || arg === "--workspace") {
      parsed.project = path.resolve(take());
    } else if (arg.startsWith("--project=") || arg.startsWith("--workspace=")) {
      parsed.project = path.resolve(arg.slice(arg.indexOf("=") + 1));
    } else if (arg === "--pack") {
      parsed.pack = take();
    } else if (arg.startsWith("--pack=")) {
      parsed.pack = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "--global" || arg === "-g") {
      parsed.global = true;
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--apply") {
      parsed.apply = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--version" || arg === "-v") {
      parsed.version = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数 ${arg}`);
    } else {
      parsed._.push(arg);
    }
  }
  if (parsed.global && parsed.project) {
    throw new Error("--global 与 --project 不能同时使用");
  }
  return parsed;
}

async function pickInstallOptions(opts, io, project, homeDir) {
  if (!io.stdin.isTTY) {
    if (opts.targets.length === 0) {
      throw new Error(`非交互环境请用 --agent 指定目标：${Object.keys(TARGETS).join(", ")}`);
    }
    return { global: opts.global, targets: opts.targets };
  }

  const terminal = { input: io.stdin, output: io.stdout };
  let isGlobal = opts.global;
  if (!opts.project && !opts.global) {
    isGlobal = await select({
      ...terminal,
      message: "选择安装范围（↑↓ 移动，回车确认）",
      options: [
        { value: true, label: "全局（推荐，所有 Orca 工作区可用）", hint: homeDir },
        { value: false, label: "项目（仅当前仓库）", hint: project }
      ]
    });
    if (isCancel(isGlobal)) return null;
  }

  const targets = opts.targets.length > 0
    ? opts.targets
    : await multiselect({
        ...terminal,
        message: "选择要安装的 Agent / CLI（↑↓ 移动，空格勾选，回车确认）",
        options: Object.entries(TARGETS).map(([value, { label }]) => ({ value, label })),
        required: true
      });
  if (isCancel(targets)) return null;
  return { global: isGlobal, targets };
}

function buildDestinations(targets, scope) {
  const skillNames = Object.keys(SKILLS);
  const seen = new Map();
  const list = [];

  for (const target of targets) {
    for (const skillName of skillNames) {
      const dir = canonicalSkillLocation(targetDir(target, scope, skillName));
      if (seen.has(dir)) {
        seen.get(dir).aliases.push(target);
        continue;
      }
      const entry = { target, aliases: [target], skillName, dir };
      seen.set(dir, entry);
      list.push(entry);
    }
  }
  return list;
}

function sharedTargetNames(dir, scope, skillName) {
  return Object.keys(TARGETS).filter((key) => canonicalSkillLocation(targetDir(key, scope, skillName)) === dir);
}

function formatDoctorSummary(result) {
  const lines = [];
  const cliDesc = result.cli ? `${result.cli.command}（${result.cli.source}）` : `未就绪（${result.cli_error?.message || "未找到 orca CLI"}）`;
  lines.push(`Orca CLI：${cliDesc}`);
  if (Array.isArray(result.installed_agents)) {
    const ids = result.installed_agents.map((a) => (typeof a === "string" ? a : a.id)).filter(Boolean);
    lines.push(`Orca 已装 Agent：${ids.length ? ids.join(", ") : "无"}`);
  } else if (result.installed_agents_error) {
    lines.push(`Orca 已装 Agent：读取失败（${result.installed_agents_error.message}）`);
  }
  lines.push(`路由配置：${result.config.initialized ? "已初始化" : "未初始化"}（当前默认策略：${result.config.active_pack || result.config.active_orchestration}）`);
  if (Array.isArray(result.config.configured_packs)) {
    lines.push(`已独立配置策略：${result.config.configured_packs.join(", ") || "无"}`);
  }
  if (result.config.sources.global) lines.push(`  全局策略路由：${result.config.sources.global}`);
  if (result.config.sources.workspace) lines.push(`  项目策略路由：${result.config.sources.workspace}`);
  lines.push(`可用编排包：${result.orchestrations.ids.join(", ") || "无"}`);
  for (const skillName of Object.keys(SKILLS)) {
    const cand = result.skill_candidates?.[skillName];
    const locs = cand?.locations?.map((l) => `${l.scope}:${l.path}`).join("；");
    lines.push(`技能 ${skillName}：${locs || "未在常见目录发现"}`);
  }
  return lines.join("\n");
}

const HELP = `${PACKAGE_NAME} ${VERSION}

用法：
  npx github:wuxinkami/orca-team install [--agent ${Object.keys(TARGETS).join(",")}] [--global | --project DIR] [--force]
  npx github:wuxinkami/orca-team uninstall [--agent ...] [--global | --project DIR] [--force]
  npx github:wuxinkami/orca-team status [--global | --project DIR]
  npx github:wuxinkami/orca-team doctor [--project DIR] [--json]
  npx github:wuxinkami/orca-team init [--global | --project DIR] [--pack <pack>] [--apply] [--json]

说明：
  - --agent / -a 与 --target / -t 等价，可逗号分隔或重复传入。
  - 默认同时安装 orca-team 与 orca-team-setup 两个技能；共享同一目录的 CLI 自动去重只装一次。
  - 重新运行 install 即升级；若本地改过技能文件，升级前自动备份为 *.local-<时间>。
  - 首次使用请通过 doctor 检查环境，或运行 init --global --apply 生成默认全局路由。`;

export async function run(argv, io = { stdin: process.stdin, stdout: process.stdout, env: process.env, cwd: process.cwd(), platform: process.platform }) {
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const platform = io.platform || process.platform;
  const say = (text) => io.stdout.write(`${text}\n`);

  const opts = parseArgs(argv);
  if (opts.version) {
    say(`${PACKAGE_NAME} ${VERSION}`);
    return 0;
  }

  const cmd = opts._[0] ?? (io.stdin?.isTTY || opts.targets.length > 0 ? "install" : undefined);
  if (!cmd || opts.help) {
    say(HELP);
    return 0;
  }

  const homeDir = resolveHomeDir(env, platform);
  const project = opts.project ?? findProjectRoot(cwd);

  if (cmd === "install") {
    const picked = await pickInstallOptions(opts, io, project, homeDir);
    if (!picked) {
      say("已取消安装");
      return 130;
    }
    const targets = [...new Set(picked.targets)];
    const scope = { project, global: picked.global, env, platform };
    const destinations = buildDestinations(targets, scope);
    for (const { skillName, dir } of destinations) {
      assertCanInstall(dir, { force: opts.force }, skillName);
    }
    for (const { target, aliases, skillName, dir } of destinations) {
      const res = installOne(dir, { force: opts.force }, skillName);
      const aliasNote = aliases.length > 1 ? `（共用：${aliases.join(", ")}）` : "";
      const verb = res.from ? `${res.from} → ${res.to}` : `已安装 ${res.to}`;
      say(`${target}/${skillName}: ${res.dir} ${verb}${aliasNote}`);
      for (const note of res.notes) say(`  ${note}`);
    }
    say("下一步：运行 `npx github:wuxinkami/orca-team doctor` 检查环境，或在 Orca 中调用 `orca-team-setup` 初始化与配置路由。");
    return 0;
  }

  if (cmd === "uninstall") {
    const scope = { project, global: opts.global, env, platform };
    const skillNames = Object.keys(SKILLS);
    const targets = opts.targets.length > 0
      ? [...new Set(opts.targets)]
      : Object.keys(TARGETS).filter((t) => skillNames.some((s) => Boolean(readReceipt(canonicalSkillLocation(targetDir(t, scope, s)), s))));
    if (targets.length === 0) {
      say("没有找到由本安装器安装的技能");
      return 0;
    }
    const destinations = buildDestinations(targets, scope);
    for (const { skillName, dir } of destinations) {
      assertCanUninstall(dir, { force: opts.force }, skillName);
    }
    for (const { target, skillName, dir } of destinations) {
      const owners = sharedTargetNames(dir, scope, skillName);
      const res = uninstallOne(dir, { force: opts.force }, skillName);
      if (res.removed) {
        const sharedHint = owners.length > 1 ? `（共用目录：${owners.join(", ")}）` : "";
        say(`${target}/${skillName}: ${res.dir} 已删除${sharedHint}`);
      } else {
        say(`${target}/${skillName}: ${res.dir} 未安装`);
      }
    }
    return 0;
  }

  if (cmd === "status") {
    const scope = { project, global: opts.global, env, platform };
    const skillNames = Object.keys(SKILLS);
    say(`检查范围：${scope.global ? `全局（${homeDir}）` : `项目（${project}）`}`);
    for (const target of Object.keys(TARGETS)) {
      for (const skillName of skillNames) {
        const dir = canonicalSkillLocation(targetDir(target, scope, skillName));
        const info = inspectInstalled(dir, skillName);
        if (info.state === "installed") {
          const modNote = info.modified.length > 0 ? `（本地有 ${info.modified.length} 处修改）` : "";
          say(`${target}/${skillName}: ${info.version} @ ${dir}${modNote}`);
        } else if (info.state === "symlink") {
          say(`${target}/${skillName}: 软链 @ ${dir} -> ${info.target}`);
        } else if (info.state === "external_dir" || info.state === "external_file") {
          say(`${target}/${skillName}: 已存在（非本安装器管理）@ ${dir}`);
        } else {
          say(`${target}/${skillName}: 未安装`);
        }
      }
    }
    const inspected = inspectAllPacks({ homeDir, workspaceRoot: scope.global ? null : project, skillRoot: SKILLS["orca-team"].root });
    for (const p of inspected) {
      const globalTag = p.global_routing_file ? `已配置 @ ${p.global_routing_file}` : `未配置（${p.expected_global_file}）`;
      say(`全局路由 [${p.pack_id}]：${globalTag}`);
      if (!scope.global) {
        const wsTag = p.workspace_routing_file ? `已配置 @ ${p.workspace_routing_file}` : `未配置（${p.expected_workspace_file}）`;
        say(`项目路由 [${p.pack_id}]：${wsTag}`);
      }
    }
    return 0;
  }

  if (cmd === "doctor") {
    let orcaClient = null;
    try {
      const hostConfig = loadHostConfig({ homeDir });
      orcaClient = createOrcaClient({ platform, env, hostConfig });
    } catch {
      orcaClient = null;
    }
    const result = await setupDoctor({
      homeDir,
      workspaceRoot: opts.project || null,
      orcaClient,
      env,
      platform
    });
    if (opts.json) {
      say(JSON.stringify({ ok: true, result }, null, 2));
    } else {
      say(formatDoctorSummary(result));
    }
    return 0;
  }

  if (cmd === "init") {
    const scopeName = opts.project ? "workspace" : "global";
    const result = setupInit({
      skillRoot: SKILLS["orca-team"].root,
      homeDir,
      workspaceRoot: scopeName === "workspace" ? project : null,
      scope: scopeName,
      packId: opts.pack || null,
      apply: opts.apply
    });
    if (opts.json) {
      say(JSON.stringify({ ok: true, result }, null, 2));
    } else if (result.written.length > 0) {
      say(`已生成路由配置：${result.written.join(", ")}`);
    } else if (result.skipped_existing.length > 0) {
      say(`保留已有路由配置：${result.skipped_existing.join(", ")}`);
    } else if (result.planned_writes.length > 0) {
      say(`预览模式：加上 --apply 将生成 ${result.planned_writes.join(", ")}`);
    }
    return 0;
  }

  throw new Error(`未知命令 "${argv.join(" ")}"；运行 --help 查看用法`);
}
