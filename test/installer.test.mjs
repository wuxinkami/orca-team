import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RECEIPT_FILE, VERSION, run as runInstaller, targetDir } from "../lib/install.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "cli.mjs");

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-team-install-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, "profile");
  const project = path.join(root, "Project 中文 Space");
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env, HOME: profile, USERPROFILE: profile };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.ORCA_TAB_ID;
  delete env.ORCA_WORKTREE_ID;

  const runCli = (args, { expected = 0, cwd = project, extraEnv = {} } = {}) => {
    const res = spawnSync(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: "utf8"
    });
    assert.equal(res.status, expected, `exit=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    return res;
  };
  return { root, profile, project, env, runCli };
}

function makeTerminal(t, env, cwd, answers) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  let output = "";
  let next = 0;
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk) => {
    output += chunk;
    const answer = answers[next];
    if (!answer || !output.includes(answer[0])) return;
    next++;
    setImmediate(() => stdin.write(answer[1]));
  });
  t.after(() => {
    stdin.destroy();
    stdout.destroy();
  });
  return { io: { stdin, stdout, env, cwd }, getOutput: () => output };
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test("interactive TTY install: select scope & multiselect agents with keyboard", { timeout: 5000 }, async (t) => {
  const { profile, project, env } = makeFixture(t);
  const down = "\x1b[B";
  // First prompt default is 全局 (index 0); press Enter.
  // Second prompt: select codex (space), down to claude (space), Enter.
  const { io, getOutput } = makeTerminal(t, env, project, [
    ["选择安装范围", "\r"],
    ["选择要安装的 Agent", ` ${down} \r`]
  ]);

  const code = await runInstaller(["install"], io);
  assert.equal(code, 0, getOutput());
  assert.ok(fs.existsSync(path.join(profile, ".agents", "skills", "orca-team", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(profile, ".agents", "skills", "orca-team-setup", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(profile, ".claude", "skills", "orca-team", RECEIPT_FILE)));
  assert.ok(!fs.existsSync(path.join(project, ".agents")));
});

test("interactive TTY cancel via Ctrl+C returns 130 and writes nothing", { timeout: 5000 }, async (t) => {
  const { profile, project, env } = makeFixture(t);
  const { io } = makeTerminal(t, env, project, [
    ["选择要安装的 Agent", " \x03"]
  ]);

  const code = await runInstaller(["install", "--project", project], io);
  assert.equal(code, 130);
  assert.deepEqual(fs.readdirSync(project), []);
  assert.deepEqual(fs.readdirSync(profile), []);
});

test("non-interactive install deduplicates shared directories, honors CLAUDE_CONFIG_DIR, and installed copy runs standalone", (t) => {
  const { root, profile, project, runCli } = makeFixture(t);
  const customClaude = path.join(root, "custom-claude");

  const { stdout } = runCli(
    ["install", "--agent", "codex,agents,pi,antigravity,gemini,claude,cursor,opencode", "--global"],
    { extraEnv: { CLAUDE_CONFIG_DIR: customClaude } }
  );

  // Shared groups should install once per skill (codex/agents/pi -> 2 skills, antigravity/gemini -> 2 skills).
  assert.equal((stdout.match(/^codex\//gm) || []).length, 2);
  assert.equal((stdout.match(/^agents\//gm) || []).length, 0);
  assert.equal((stdout.match(/^pi\//gm) || []).length, 0);
  assert.equal((stdout.match(/^antigravity\//gm) || []).length, 2);
  assert.equal((stdout.match(/^gemini\//gm) || []).length, 0);

  const expectedRoots = [
    path.join(profile, ".agents", "skills"),
    path.join(profile, ".gemini", "skills"),
    path.join(customClaude, "skills"),
    path.join(profile, ".cursor", "skills"),
    path.join(profile, ".config", "opencode", "skills")
  ];
  for (const base of expectedRoots) {
    assert.ok(fs.existsSync(path.join(base, "orca-team", "SKILL.md")), base);
    assert.ok(fs.existsSync(path.join(base, "orca-team", RECEIPT_FILE)), base);
    assert.ok(fs.existsSync(path.join(base, "orca-team-setup", "SKILL.md")), base);
    assert.ok(fs.existsSync(path.join(base, "orca-team-setup", RECEIPT_FILE)), base);
  }

  // Verify orca-team-setup relative path resolves to the standalone installed script and executes without node_modules.
  const installedSetupDir = path.join(profile, ".agents", "skills", "orca-team-setup");
  const installedScript = path.resolve(installedSetupDir, "../orca-team/scripts/orca-team.mjs");
  assert.ok(fs.existsSync(installedScript));

  const standalone = spawnSync(process.execPath, [installedScript, "setup", "pack", "list", "--json"], {
    cwd: project,
    env: { ...process.env, HOME: profile, USERPROFILE: profile },
    encoding: "utf8"
  });
  assert.equal(standalone.status, 0, standalone.stderr);
  const parsed = JSON.parse(standalone.stdout);
  assert.equal(parsed.ok, true);
  const packIds = parsed.result.packs.map((p) => p.pack_id);
  assert.ok(packIds.includes("default"));
  assert.ok(packIds.includes("mattpocock"));
});

test("re-install upgrades cleanly, backs up locally modified files, and removes obsolete tracked files", (t) => {
  const { project, runCli } = makeFixture(t);
  runCli(["install", "-a", "codex", "--project", project]);

  const skillDir = path.join(project, ".agents", "skills", "orca-team");
  const skillMd = path.join(skillDir, "SKILL.md");
  const receiptPath = path.join(skillDir, RECEIPT_FILE);

  // Simulate local edit + older version + obsolete tracked file.
  fs.appendFileSync(skillMd, "\n<!-- local note -->\n");
  const obsoleteRel = "references/obsolete-doc.md";
  writeFile(path.join(skillDir, obsoleteRel), "old content\n");
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  receipt.version = "0.9.0";
  receipt.files[obsoleteRel] = "deadbeef";
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));

  const { stdout } = runCli(["install", "-a", "codex", "--project", project]);
  assert.match(stdout, new RegExp(`0\\.9\\.0 → ${VERSION.replace(/\./g, "\\.")}`));
  assert.match(stdout, /本地修改已备份：SKILL\.md\.local-/);

  const backups = fs.readdirSync(skillDir).filter((f) => f.startsWith("SKILL.md.local-"));
  assert.equal(backups.length, 1);
  assert.match(fs.readFileSync(path.join(skillDir, backups[0]), "utf8"), /<!-- local note -->/);
  assert.doesNotMatch(fs.readFileSync(skillMd, "utf8"), /<!-- local note -->/);
  assert.ok(!fs.existsSync(path.join(skillDir, obsoleteRel)));
  const updatedReceipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  assert.equal(updatedReceipt.version, VERSION);
});

test("conflict protection: refuses non-installer dirs & symlinks atomically; --force backs up dir and safely unlinks symlink", (t) => {
  const { root, project, runCli } = makeFixture(t);

  // 1. Pre-existing non-installer directory in claude must block codex too (atomic preflight).
  const claudeSkillDir = path.join(project, ".claude", "skills", "orca-team");
  writeFile(path.join(claudeSkillDir, "custom.txt"), "precious data\n");

  const blocked = runCli(["install", "-a", "codex,claude", "--project", project], { expected: 1 });
  assert.match(blocked.stderr, /不是本安装器创建的/);
  assert.ok(!fs.existsSync(path.join(project, ".agents", "skills", "orca-team")), "codex must not be partially written");

  // With --force, old directory is moved to .orca-team-backups intact.
  const forced = runCli(["install", "-a", "codex,claude", "--project", project, "--force"]);
  assert.match(forced.stdout, /旧目录已完整保留在/);
  const backupRoot = path.join(project, ".claude", ".orca-team-backups");
  const backupDirs = fs.readdirSync(backupRoot).filter((d) => d.startsWith("orca-team-"));
  assert.equal(backupDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(backupRoot, backupDirs[0], "custom.txt"), "utf8"), "precious data\n");

  // 2. Pre-existing symlink (like local dev `setup link`) must never be written through.
  const externalSource = path.join(root, "external-src");
  writeFile(path.join(externalSource, "keep.txt"), "untouched\n");
  const cursorSkillDir = path.join(project, ".cursor", "skills", "orca-team");
  fs.mkdirSync(path.dirname(cursorSkillDir), { recursive: true });
  fs.symlinkSync(externalSource, cursorSkillDir, "dir");

  const symBlocked = runCli(["install", "-a", "cursor", "--project", project], { expected: 1 });
  assert.match(symBlocked.stderr, /是软链/);

  const symForced = runCli(["install", "-a", "cursor", "--project", project, "--force"]);
  assert.match(symForced.stdout, /已移除旧软链/);
  assert.equal(fs.lstatSync(cursorSkillDir).isSymbolicLink(), false);
  assert.ok(fs.existsSync(path.join(cursorSkillDir, RECEIPT_FILE)));
  assert.equal(fs.readFileSync(path.join(externalSource, "keep.txt"), "utf8"), "untouched\n");
  assert.ok(!fs.existsSync(path.join(externalSource, RECEIPT_FILE)), "symlink target must never be modified");
});

test("uninstall protects locally modified files unless --force, and never removes unmanaged directories", (t) => {
  const { project, runCli } = makeFixture(t);
  runCli(["install", "-a", "codex,claude", "--project", project]);

  // Modify a file in claude copy.
  const claudeSkillMd = path.join(project, ".claude", "skills", "orca-team", "SKILL.md");
  fs.appendFileSync(claudeSkillMd, "\n# user tweak\n");

  // Status reflects the modification.
  const statusRes = runCli(["status", "--project", project]);
  assert.match(statusRes.stdout, /claude\/orca-team: .*本地有 1 处修改/);

  // Uninstall without --force must fail atomically (leaving codex intact too).
  const blocked = runCli(["uninstall", "--project", project], { expected: 1 });
  assert.match(blocked.stderr, /以下文件有本地修改/);
  assert.ok(fs.existsSync(path.join(project, ".agents", "skills", "orca-team")));

  // Uninstall with --force removes all managed installs.
  const forced = runCli(["uninstall", "--project", project, "--force"]);
  assert.match(forced.stdout, /已删除/);
  assert.ok(!fs.existsSync(path.join(project, ".agents", "skills", "orca-team")));
  assert.ok(!fs.existsSync(path.join(project, ".agents", "skills", "orca-team-setup")));
  assert.ok(!fs.existsSync(path.join(project, ".claude", "skills", "orca-team")));

  // Unmanaged directory is never removed even with --force.
  const unmanaged = path.join(project, ".cursor", "skills", "orca-team");
  writeFile(path.join(unmanaged, "SKILL.md"), "third-party\n");
  const refuse = runCli(["uninstall", "-a", "cursor", "--project", project, "--force"], { expected: 1 });
  assert.match(refuse.stderr, /不是本安装器创建的/);
  assert.ok(fs.existsSync(path.join(unmanaged, "SKILL.md")));
});

test("doctor, init (preview & apply), help, version, and Windows home resolution", (t) => {
  const { profile, project, runCli } = makeFixture(t);

  assert.match(runCli(["--version"]).stdout, new RegExp(`^orca-team ${VERSION.replace(/\./g, "\\.")}`));
  assert.match(runCli(["--help"]).stdout, /npx github:wuxinkami\/orca-team install/);

  // Non-TTY without command prints help.
  assert.match(runCli([]).stdout, /用法：/);

  // Init preview does not write, --apply writes complete orchestrations/default/ + config.json, repeated --apply preserves existing.
  const preview = runCli(["init", "--global"]);
  assert.match(preview.stdout, /预览模式/);
  const globalRouting = path.join(profile, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const globalManifest = path.join(profile, ".agents", "orca-team", "orchestrations", "default", "manifest.json");
  const globalConfig = path.join(profile, ".agents", "orca-team", "config.json");
  assert.ok(!fs.existsSync(globalRouting));
  assert.ok(!fs.existsSync(globalManifest));
  assert.ok(!fs.existsSync(globalConfig));

  const applied = runCli(["init", "--global", "--apply"]);
  assert.match(applied.stdout, /已生成路由配置/);
  assert.ok(fs.existsSync(globalRouting));
  assert.ok(fs.existsSync(globalManifest));
  assert.ok(fs.existsSync(globalConfig));

  const preserved = runCli(["init", "--global", "--apply"]);
  assert.match(preserved.stdout, /保留已有路由配置/);

  // Doctor --json reports initialized routing and built-in packs.
  const doc = runCli(["doctor", "--project", project, "--json"]);
  const docJson = JSON.parse(doc.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.result.config.initialized, true);
  assert.ok(docJson.result.orchestrations.ids.includes("default"));

  // Windows path resolution uses USERPROFILE.
  const winDir = targetDir("codex", {
    project: "C:\\work",
    global: true,
    env: { USERPROFILE: "C:\\Users\\Alice" },
    platform: "win32"
  });
  assert.equal(winDir, path.join("C:\\Users\\Alice", ".agents", "skills", "orca-team"));
});

test("npm pack --dry-run includes only release allowlist files", () => {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = spawnSync(npmBin, ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const [pack] = JSON.parse(res.stdout);
  const paths = pack.files.map((f) => f.path);
  for (const required of [
    "bin/cli.mjs",
    "lib/install.mjs",
    "skills/orca-team/SKILL.md",
    "skills/orca-team/scripts/orca-team.mjs",
    "skills/orca-team-setup/SKILL.md",
    "README.md",
    "LICENSE"
  ]) {
    assert.ok(paths.includes(required), `missing ${required}`);
  }
  for (const p of paths) {
    assert.ok(!p.startsWith("test/"), `unexpected test file ${p}`);
    assert.ok(!p.startsWith(".scratch/"), `unexpected scratch file ${p}`);
    assert.ok(!p.startsWith(".agents/"), `unexpected .agents file ${p}`);
    assert.ok(!p.startsWith("scripts/"), `unexpected dev script ${p}`);
  }
});
