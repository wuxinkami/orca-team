import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getRoleWorktreePlacement } from "../skills/orca-team/lib/packs/manifest.mjs";
import { loadBuiltinPack } from "../skills/orca-team/lib/packs/registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "skills", "orca-team", "scripts", "orca-team.mjs");

const childEnv = { ...process.env };
for (const key of [
  "ORCA_TAB_ID",
  "ORCA_WORKTREE_ID",
  "ORCA_TERMINAL_HANDLE",
  "ORCA_PANE_KEY",
  "ORCA_AGENT_SESSION_ID",
  "ANTIGRAVITY_SOURCE_METADATA",
  "CODEX_THREAD_ID",
  "ORCA_TEAM_PROVIDER_SESSION_ID",
  "ORCA_TEAM_PROVIDER_SESSION_PATH",
  "ORCA_TEAM_PROVIDER_SESSION_AGENT"
]) {
  delete childEnv[key];
}

function runGit(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...childEnv,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim();
}

function createFakeOrcaScript(binPath, statePath) {
  const script = `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2));
const ok = (result) => { process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n"); process.exit(0); };
const fail = (code, message, data = {}) => {
  process.stdout.write(JSON.stringify({ ok: false, error: { code, message, data } }) + "\\n");
  process.exit(1);
};
const flag = (name) => {
  const eq = args.find((a) => a.startsWith(name + "="));
  if (eq) return eq.slice(name.length + 1);
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};

const state = readState();
const [g, s] = args;

if (g === "status") {
  ok({ installationId: state.installationId, caller: null, app: { running: true } });
}
if (g === "agent" && s === "installed") {
  ok({ agents: [{ id: "codex", default: true }, { id: "claude" }, { id: "antigravity" }] });
}
if (g === "skills" && s === "installed") {
  ok({ skills: [] });
}
if (g === "worktree" && s === "ps") {
  ok({ installationId: state.installationId, totalCount: state.worktrees.length, truncated: false, worktrees: state.worktrees });
}
if (g === "worktree" && s === "create") {
  const name = flag("--name") || "wt";
  const branch = flag("--branch") || ("orca-team/" + name);
  const baseBranch = flag("--base-branch") || "dev";
  const parentWorktree = flag("--parent-worktree") || null;
  const wtRoot = path.join(state.worktreesDir, name);
  if (state.gitRepoRoot) {
    execFileSync("git", ["-C", state.gitRepoRoot, "worktree", "add", "-b", branch, wtRoot, baseBranch], { stdio: "pipe" });
  } else {
    fs.mkdirSync(wtRoot, { recursive: true });
  }
  const realWtRoot = fs.realpathSync(wtRoot);
  const wtId = state.repoId + "::" + realWtRoot;
  const row = {
    worktreeId: wtId,
    worktreeInstanceId: "inst_" + (++state.nextWt),
    repoId: state.repoId,
    repo: "Stella",
    hostId: "host_local",
    path: realWtRoot,
    branch: "refs/heads/" + branch,
    parentWorktree,
    address: { environment: "local", worktree: "id:" + wtId }
  };
  state.worktrees.push(row);
  if (state.autoOpenDefaultTerminalOnCreate) {
    const n = ++state.nextTerm;
    state.terminals.push({
      handle: "term_default_" + n,
      worktreeId: wtId,
      worktreePath: realWtRoot,
      hostId: "host_local",
      ptyId: "pty_default_" + n,
      incarnationId: "inc_default_" + n,
      paneKey: "tab_default_" + n + ":leaf_default_" + n,
      tabId: "tab_default_" + n,
      leafId: "leaf_default_" + n,
      connected: true,
      writable: true,
      agentIdentity: null
    });
  }
  writeState(state);
  ok({ worktree: row, worktreeId: wtId, path: realWtRoot, branch, address: row.address });
}
if (g === "worktree" && s === "rm") {
  const sel = flag("--worktree") || "";
  const force = args.includes("--force");
  const deleteBranch = args.includes("--delete-branch");
  const idx = state.worktrees.findIndex((w) => w.address.worktree === sel || w.worktreeId === sel || ("id:" + w.worktreeId) === sel);
  if (idx < 0) fail("worktree_not_found", "Unknown worktree: " + sel);
  const wt = state.worktrees[idx];
  if (state.gitRepoRoot && fs.existsSync(wt.path)) {
    const rmArgs = ["-C", state.gitRepoRoot, "worktree", "remove"];
    if (force) rmArgs.push("--force");
    rmArgs.push(wt.path);
    execFileSync("git", rmArgs, { stdio: "pipe" });
    const bareBranch = wt.branch ? (wt.branch.startsWith("refs/heads/") ? wt.branch.slice(11) : wt.branch) : null;
    if (deleteBranch && bareBranch) {
      try {
        execFileSync("git", ["-C", state.gitRepoRoot, "branch", force ? "-D" : "-d", bareBranch], { stdio: "pipe" });
      } catch {}
    }
  }
  state.worktrees.splice(idx, 1);
  state.removedWorktrees.push({ worktreeId: wt.worktreeId, branch: wt.branch, force, deleteBranch });
  writeState(state);
  ok({ removed: true, worktreeId: wt.worktreeId, deletedBranch: deleteBranch });
}
if (g === "terminal" && s === "list") {
  const wtSel = flag("--worktree");
  const list = wtSel
    ? state.terminals.filter((t) => t.worktreeId === wtSel || ("id:" + t.worktreeId) === wtSel)
    : state.terminals;
  ok({ terminals: list });
}
if (g === "terminal" && s === "show") {
  const handle = flag("--terminal");
  const found = state.terminals.find((t) => t.handle === handle);
  if (!found) fail("terminal_not_found", "Not found");
  ok({ terminal: found });
}
if (g === "agent" && s === "list") {
  const wtSel = flag("--worktree");
  const list = wtSel
    ? state.agents.filter((a) => a.worktreeId === wtSel || ("id:" + a.worktreeId) === wtSel)
    : state.agents;
  ok({ agents: list });
}
if (g === "agent" && s === "launch") {
  const agent = flag("--agent") || "codex";
  const surface = flag("--surface") || "terminal";
  const wtSel = flag("--worktree") || state.worktrees[0].address.worktree;
  const wt = state.worktrees.find((w) => w.address.worktree === wtSel || ("id:" + w.worktreeId) === wtSel || w.worktreeId === wtSel);
  if (!wt) fail("worktree_not_found", "Unknown launch worktree: " + wtSel);
  const n = ++state.nextTerm;
  if (surface === "chat") {
    const sessionId = "chat_sess_" + n;
    state.agents.push({
      kind: "chat",
      surface: "chat",
      agent,
      orcaSessionId: sessionId,
      worktreeId: wt.worktreeId,
      worktreePath: wt.path,
      hostId: "host_local",
      executionHostId: "host_local",
      sleeping: false
    });
    writeState(state);
    ok({
      operationId: "op_" + n,
      worktreeId: wt.worktreeId,
      outcome: { kind: "structured", surface: "chat", sessionId },
      prompt: { outcome: "journaled" }
    });
  }
  const handle = "term_" + n;
  const paneKey = "tab_" + n + ":leaf_" + n;
  state.terminals.push({
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.path,
    hostId: "host_local",
    ptyId: "pty_" + n,
    incarnationId: "inc_" + n,
    paneKey,
    tabId: "tab_" + n,
    leafId: "leaf_" + n,
    connected: true,
    writable: true,
    agentIdentity: agent
  });
  state.agents.push({
    kind: "terminal",
    agent,
    terminalHandle: handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.path,
    hostId: "host_local",
    paneKey,
    tabId: "tab_" + n,
    leafId: "leaf_" + n
  });
  writeState(state);
  ok({
    operationId: "op_" + n,
    worktreeId: wt.worktreeId,
    outcome: { kind: "terminal", handle, paneKey },
    prompt: { outcome: "handed-to-terminal" }
  });
}
if (g === "terminal" && s === "rename") {
  ok({ renamed: true, handle: flag("--terminal"), title: flag("--title") });
}
if (g === "terminal" && s === "close") {
  if (args.includes("--all")) {
    const wtSel = flag("--worktree");
    const removed = [];
    state.terminals = state.terminals.filter((t) => {
      const match = wtSel && (t.worktreeId === wtSel || ("id:" + t.worktreeId) === wtSel);
      if (match) removed.push(t.handle);
      return !match;
    });
    const removedSet = new Set(removed);
    state.agents = state.agents.filter((a) => !removedSet.has(a.terminalHandle));
    writeState(state);
    ok({ closed: removed.length, handles: removed });
  }
  const handle = flag("--terminal");
  const idx = state.terminals.findIndex((t) => t.handle === handle);
  if (idx < 0) fail("terminal_not_found", "Not found");
  const [removed] = state.terminals.splice(idx, 1);
  state.agents = state.agents.filter((a) => a.terminalHandle !== handle);
  writeState(state);
  ok({ close: { handle, ptyKilled: true, ptyId: removed.ptyId, incarnationId: removed.incarnationId } });
}
if (g === "orchestration" && (s === "send" || s === "reply")) {
  const n = ++state.nextMsg;
  const msg = {
    id: "msg_" + n,
    from: flag("--from") || process.env.ORCA_TERMINAL_HANDLE || "term_sec_1",
    to: flag("--to") || null,
    subject: flag("--subject") || "",
    body: flag("--body-file") ? fs.readFileSync(flag("--body-file"), "utf8") : (flag("--body") || "")
  };
  if (s === "reply") {
    const orig = state.messages.find((m) => m.id === flag("--id"));
    if (orig && !msg.to) msg.to = orig.from;
  }
  state.messages.push(msg);
  writeState(state);
  ok({ messageId: msg.id, delivery: { status: "delivered" } });
}
if (g === "orchestration" && (s === "inbox" || s === "check")) {
  const who = flag("--terminal") || process.env.ORCA_TERMINAL_HANDLE;
  const msgs = state.messages.filter((m) => !who || m.to === who);
  ok({ messages: msgs });
}
fail("unsupported_command", "Unsupported fake orca args: " + args.join(" "));
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function runCli(args, env, { expectOk = true } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI_PATH, ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...childEnv, ...env }
    });
    const parsed = JSON.parse(out);
    if (expectOk) assert.equal(parsed.ok, true);
    return parsed;
  } catch (err) {
    const raw = (err.stderr || err.stdout || "").trim();
    const parsed = raw ? JSON.parse(raw) : { ok: false, error: { code: "UNKNOWN", message: err.message } };
    if (expectOk) {
      assert.fail(`Expected CLI success for [${args.join(" ")}], got: ${JSON.stringify(parsed)}`);
    }
    return parsed;
  }
}

function createGitFixture(t, { folderOnly = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orca-adr0007-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const worktreesDir = path.join(root, "wts");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  let gitRepoRoot = null;
  let homeWsPath;
  let initialWorktreeRow;
  const repoId = "repo_stella";

  if (folderOnly) {
    homeWsPath = path.join(root, "plain-folder");
    fs.mkdirSync(homeWsPath, { recursive: true });
    initialWorktreeRow = {
      worktreeId: null,
      id: "folder_plain",
      hostId: "host_local",
      path: homeWsPath,
      address: { environment: "local", worktree: "folder:folder_plain" }
    };
  } else {
    gitRepoRoot = path.join(root, "stella-dev");
    fs.mkdirSync(gitRepoRoot, { recursive: true });
    runGit(gitRepoRoot, ["init", "-b", "dev"]);
    fs.mkdirSync(path.join(gitRepoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(gitRepoRoot, "src", "shared.txt"), "base-v1\n");
    runGit(gitRepoRoot, ["add", "."]);
    runGit(gitRepoRoot, ["commit", "-m", "initial on dev"]);

    // Create a `debug` worktree BEFORE advancing `dev`, simulating stale debug hub vs fresh dev baseline!
    homeWsPath = path.join(root, "stella-debug");
    runGit(gitRepoRoot, ["worktree", "add", "-b", "debug", homeWsPath, "dev"]);

    // Advance `dev` with a newer commit not present in `debug`
    fs.writeFileSync(path.join(gitRepoRoot, "dev-latest.txt"), "only-on-dev\n");
    runGit(gitRepoRoot, ["add", "."]);
    runGit(gitRepoRoot, ["commit", "-m", "advance dev baseline"]);

    const wtId = `${repoId}::${homeWsPath}`;
    initialWorktreeRow = {
      worktreeId: wtId,
      worktreeInstanceId: "inst_home_debug",
      repo: { id: repoId },
      hostId: "host_local",
      path: homeWsPath,
      branch: "debug",
      address: { environment: "local", worktree: `id:${wtId}` }
    };
  }

  const statePath = path.join(root, "orca-state.json");
  const binPath = path.join(root, "fake-orca");
  const initState = {
    installationId: "inst_stella_test",
    repoId,
    gitRepoRoot,
    worktreesDir,
    nextWt: 1,
    nextTerm: 1,
    nextMsg: 0,
    removedWorktrees: [],
    worktrees: [initialWorktreeRow],
    terminals: [
      {
        handle: "term_sec_1",
        worktreeId: initialWorktreeRow.worktreeId || "folder_plain",
        worktreePath: homeWsPath,
        hostId: "host_local",
        ptyId: "pty_sec",
        incarnationId: "inc_sec",
        paneKey: "tab_sec:leaf_sec",
        tabId: "tab_sec",
        leafId: "leaf_sec",
        connected: true,
        writable: true,
        agentIdentity: "claude"
      }
    ],
    agents: [
      {
        kind: "terminal",
        agent: "claude",
        terminalHandle: "term_sec_1",
        worktreeId: initialWorktreeRow.worktreeId || "folder_plain",
        worktreePath: homeWsPath,
        hostId: "host_local",
        paneKey: "tab_sec:leaf_sec",
        tabId: "tab_sec",
        leafId: "leaf_sec"
      }
    ],
    messages: []
  };
  fs.writeFileSync(statePath, JSON.stringify(initState, null, 2));
  createFakeOrcaScript(binPath, statePath);

  const secEnv = {
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_sec:leaf_sec"
  };

  const envForMember = (member) => ({
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: member.address,
    ORCA_PANE_KEY: member.pane_key
  });

  return { root, homeDir, gitRepoRoot, homeWsPath, statePath, secEnv, envForMember };
}

test("ADR 0007: PM Group (primary+deputy) works under allow_multi_pm:false while 2nd standalone PM stays blocked, and unlimited grill works alongside active PMs", (t) => {
  const { homeWsPath, secEnv, envForMember } = createGitFixture(t);
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--apply"], secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "workspace", "--workspace", homeWsPath], secEnv);
  runCli(["setup", "set-role", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "pm", "--candidate", "deputy", "--agent", "claude", "--apply"], secEnv);
  runCli(["router", "bind", "--workspace", homeWsPath], secEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock", "--phase", "implementation", "--worktree-choice", "local"], secEnv);

  // 1. Opening a PM Group (primary + deputy via --lead) succeeds even though allow_multi_pm=false!
  const pmGroup = runCli([
    "router", "open", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--role", "pm", "--task", "task_one", "--candidate", "codex", "--candidate", "deputy", "--lead", "codex"
  ], secEnv).result;
  assert.equal(pmGroup.opened_count, 2);
  const primaryPm = pmGroup.opened.find((x) => x.seat.seat_role_tier === "primary").member;
  const deputyPm = pmGroup.opened.find((x) => x.seat.seat_role_tier === "co").member;
  assert.ok(primaryPm && deputyPm);

  // 2. Opening a 2nd standalone PM for another task STILL fails with ERR_SINGLE_PM_ONLY!
  const secondPmErr = runCli([
    "router", "open", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--role", "pm", "--task", "task_two"
  ], secEnv, { expectOk: false });
  assert.equal(secondPmErr.error.code, "ERR_SINGLE_PM_ONLY");

  // Both PMs can send work on the same file.
  const be = runCli(["router", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "backend", "--task", "task_one"], secEnv).result.opened[0].member;
  const deputyDispatch = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_co", "--to", be.member_id, "--task", "task_one", "--path", "src/a.js"
  ], envForMember(deputyPm)).result;
  assert.equal(deputyDispatch.packet_id, "pkt_co");
  const primaryDispatch = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_pri", "--to", be.member_id, "--task", "task_one", "--path", "src/a.js"
  ], envForMember(primaryPm)).result;
  assert.equal(primaryDispatch.packet_id, "pkt_pri");

  // Independent interviews can proceed while PMs are active.
  const g1 = runCli(["router", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "grill", "--task", "idea_1"], secEnv).result.opened[0].member;
  const g2 = runCli(["router", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "grill", "--task", "idea_2"], secEnv).result.opened[0].member;
  const r1 = runCli(["router", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "research", "--task", "idea_1"], secEnv).result.opened[0].member;
  const r2 = runCli(["router", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "research", "--task", "idea_2"], secEnv).result.opened[0].member;
  const c1 = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_g1", "--to", r1.member_id, "--task", "idea_1", "--path", "research/idea-1.md"
  ], envForMember(g1)).result;
  const c2 = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_g2", "--to", r2.member_id, "--task", "idea_2", "--path", "docs/idea-2.md"
  ], envForMember(g2)).result;
  assert.equal(c1.packet_id, "pkt_g1");
  assert.equal(c2.packet_id, "pkt_g2");
});

test("ADR 0007: kickoff-plan surfaces mandatory worktree choice on Git worktrees (default ask), enforces ERR_WORKTREE_CHOICE_REQUIRED + per_task, and skips cleanly on plain folder workspaces", (t) => {
  // 1. Git worktree under default task_worktree.mode = "ask"
  const { homeWsPath, secEnv } = createGitFixture(t);
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "default", "--apply"], secEnv);
  runCli(["router", "bind", "--workspace", homeWsPath], secEnv);

  const plan = runCli(["roster", "kickoff-plan", "--workspace", homeWsPath], secEnv).result;
  assert.equal(plan.worktree_choice_required, true);
  assert.match(plan.markdown_plan, /必答确认项：任务代码隔离与临时 Orca Worktree 选择/);
  assert.match(plan.markdown_plan, /--worktree-choice <local\|new\|per_task>/);

  // Missing --worktree-choice is hard-blocked
  const missingChoice = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--plan-hash", plan.plan_hash], secEnv, { expectOk: false });
  assert.equal(missingChoice.error.code, "ERR_WORKTREE_CHOICE_REQUIRED");

  // ADR 0009: kickoff-plan surfaces Home Workspace's current branch ("debug") as default_base_branch,
  // and --worktree-choice new without --base-branch defaults to Home Workspace's current branch!
  assert.equal(plan.default_base_branch, "debug");
  const defaultBaseConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--worktree-choice", "new"], secEnv).result;
  assert.equal(defaultBaseConf.worktree_choice, "new");
  assert.equal(defaultBaseConf.base_branch, "debug");

  // Explicit --base-branch dev overrides the default current branch
  const overrideBaseConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--worktree-choice", "new", "--base-branch", "dev"], secEnv).result;
  assert.equal(overrideBaseConf.base_branch, "dev");

  // Detached HEAD (no current branch & no configured base_branch) STILL enforces ERR_BASE_BRANCH_REQUIRED
  const detached = createGitFixture(t);
  runGit(detached.homeWsPath, ["checkout", "--detach", "HEAD"]);
  const detachedState = JSON.parse(fs.readFileSync(detached.statePath, "utf8"));
  detachedState.worktrees[0].branch = "HEAD";
  fs.writeFileSync(detached.statePath, JSON.stringify(detachedState, null, 2));
  runCli(["setup", "init", "--scope", "workspace", "--workspace", detached.homeWsPath, "--pack", "default", "--apply"], detached.secEnv);
  runCli(["router", "bind", "--workspace", detached.homeWsPath], detached.secEnv);
  const missingBase = runCli(["roster", "kickoff-confirm", "--workspace", detached.homeWsPath, "--worktree-choice", "new"], detached.secEnv, { expectOk: false });
  assert.equal(missingBase.error.code, "ERR_BASE_BRANCH_REQUIRED");

  // Confirm with per_task -> opening PM without --worktree-mode is blocked until agent passes user's choice!
  const perTaskConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--worktree-choice", "per_task"], secEnv).result;
  assert.equal(perTaskConf.worktree_choice, "per_task");
  const pmMissing = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm"], secEnv, { expectOk: false });
  assert.equal(pmMissing.error.code, "ERR_WORKTREE_CHOICE_REQUIRED");
  const pmOk = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm", "--worktree-mode", "local"], secEnv).result;
  assert.equal(pmOk.opened_count, 1);

  // 2. Plain non-Git folder workspace skips worktree choice automatically
  const folder = createGitFixture(t, { folderOnly: true });
  runCli(["setup", "init", "--scope", "workspace", "--workspace", folder.homeWsPath, "--pack", "default", "--apply"], folder.secEnv);
  runCli(["router", "bind", "--workspace", folder.homeWsPath], folder.secEnv);
  const folderPlan = runCli(["roster", "kickoff-plan", "--workspace", folder.homeWsPath], folder.secEnv).result;
  assert.equal(folderPlan.worktree_choice_required, false);
  const folderConf = runCli(["roster", "kickoff-confirm", "--workspace", folder.homeWsPath, "--plan-hash", folderPlan.plan_hash], folder.secEnv).result;
  assert.equal(folderConf.worktree_choice, "local");
});

test("ADR 0007 E2E: 1 Router in debug Home Workspace + parallel auto-numbered PMs (t01/t02) + lazy Managed Task Worktrees from dev + overlapping dispatches + pure-Git merge + worktree close", (t) => {
  const { homeDir, gitRepoRoot, homeWsPath, statePath, secEnv, envForMember } = createGitFixture(t);

  // Project-level mattpocock override: enable allow_multi_pm + default base_branch=dev (mode stays ask)
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--apply"], secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "workspace", "--workspace", homeWsPath], secEnv);
  const pol = runCli([
    "setup", "set-policy", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--allow-multi-pm", "true", "--worktree-mode", "ask", "--base-branch", "dev", "--apply"
  ], secEnv).result;
  assert.equal(pol.allow_multi_pm, true);
  assert.deepEqual(pol.task_worktree, { mode: "ask", base_branch: "dev" });

  // Bind 1 Router in debug Home Workspace & confirm kickoff with worktree-choice=new (inherits base_branch=dev!)
  runCli(["router", "bind", "--workspace", homeWsPath], secEnv);
  const conf = runCli([
    "roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], secEnv).result;
  assert.equal(conf.worktree_choice, "new");
  assert.equal(conf.base_branch, "dev");

  // 1. Open PM-1 and PM-2 WITHOUT --task -> auto-mint t01 and t02, BOTH stay on debug Home Workspace, ZERO child worktrees created yet (lazy!)
  const pm1Res = runCli([
    "router", "open", "--workspace", homeWsPath, "--role", "pm",
    "--forward-text", "修一下登录接口偶发 500 错误"
  ], secEnv).result;
  const pm2Res = runCli([
    "router", "open", "--workspace", homeWsPath, "--role", "pm",
    "--forward-text", "修一下导出 CSV 中文表头乱码"
  ], secEnv).result;
  assert.equal(pm1Res.task_id, "t01");
  assert.equal(pm2Res.task_id, "t02");
  assert.equal(pm1Res.opened[0].member.worktree_path, homeWsPath);
  assert.equal(pm2Res.opened[0].member.worktree_path, homeWsPath);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 1, "PM open must NOT eagerly create temp worktrees");

  // 2. ADR 0009: Under "new" mode, ONLY router + PM stay on Home Workspace!
  // Opening grill for t01 immediately creates wt-t01 from `dev` (NOT `debug`), keeping Home Workspace pure,
  // and attempting --worktree-mode local for grill under "new" mode is hard-blocked!
  const grillLocalErr = runCli([
    "router", "open", "--workspace", homeWsPath, "--role", "grill", "--task", "t01", "--worktree-mode", "local"
  ], secEnv, { expectOk: false });
  assert.equal(grillLocalErr.error.code, "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN");

  const grillRes = runCli(["router", "open", "--workspace", homeWsPath, "--role", "grill", "--task", "t01"], secEnv).result;
  assert.ok(grillRes.task_worktree, "Under new mode, grill MUST create/enter Managed Task Worktree");
  const wt1 = grillRes.task_worktree;
  assert.equal(wt1.base_branch, "dev");
  assert.equal(wt1.branch, "orca-team/t01");
  assert.ok(fs.existsSync(path.join(wt1.path, "dev-latest.txt")), "wt-t01 MUST branch from latest dev, NOT stale debug!");
  assert.equal(fs.existsSync(path.join(homeWsPath, "dev-latest.txt")), false, "debug Home Workspace itself remains untouched");
  assert.equal(grillRes.opened[0].member.worktree_id, wt1.worktree_id);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 2);

  // 3. First code-execution role for t01 (backend) REUSES wt-t01 seamlessly!
  const be1Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "t01"], secEnv).result;
  assert.equal(be1Res.task_worktree.worktree_id, wt1.worktree_id);
  assert.equal(be1Res.opened[0].member.worktree_id, wt1.worktree_id);

  // 4. Second execution role for t01 (frontend) REUSES the SAME wt-t01!
  const fe1Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "frontend", "--task", "t01"], secEnv).result;
  assert.equal(fe1Res.task_worktree.worktree_id, wt1.worktree_id);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 2, "t01 frontend reuses wt-t01");

  // 5. Execution role for t02 (backend) lazy-creates its OWN separate wt-t02!
  const be2Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "t02"], secEnv).result;
  const wt2 = be2Res.task_worktree;
  assert.notEqual(wt2.worktree_id, wt1.worktree_id);
  assert.equal(wt2.branch, "orca-team/t02");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 3);

  // 6. Federated roster list sees ALL members across Home + wt-t01 + wt-t02 as live!
  const roster = runCli(["roster", "list", "--workspace", homeWsPath], secEnv).result;
  assert.equal(roster.seats.length, 6);
  assert.ok(roster.seats.every((s) => s.current_member.live_on_host === true));

  // Identical paths can be used in the same worktree and across worktrees.
  const pm1 = pm1Res.opened[0].member;
  const pm2 = pm2Res.opened[0].member;
  const be1 = be1Res.opened[0].member;
  const fe1 = fe1Res.opened[0].member;
  const be2 = be2Res.opened[0].member;

  // PM-1 dispatches be1 on src/shared.txt (in wt-t01)
  const d1 = runCli([
    "dispatch", "--workspace", homeWsPath, "--packet-id", "pkt_t01_be", "--task", "t01",
    "--to", be1.member_id, "--path", "src/shared.txt", "--body", "修复登录 500"
  ], envForMember(pm1)).result;
  assert.equal(d1.packet_id, "pkt_t01_be");

  // A second member in the same worktree can work on this file immediately.
  const sameWtDispatch = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_t01_fe", "--task", "t01",
    "--to", fe1.member_id, "--path", "src/shared.txt"
  ], envForMember(pm1)).result;
  assert.equal(sameWtDispatch.packet_id, "pkt_t01_fe");

  // PM-2 giving be2 (DIFFERENT wt-t02) the EXACT SAME path -> SUCCEEDS (worktree-isolated)!
  const diffWtDispatch = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_t02_be", "--task", "t02",
    "--to", be2.member_id, "--path", "src/shared.txt"
  ], envForMember(pm2)).result;
  assert.equal(diffWtDispatch.packet_id, "pkt_t02_be");

  // 8. be1 makes a real Git commit on orca-team/t01 inside wt-t01 & replies completion receipt
  fs.writeFileSync(path.join(wt1.path, "src", "shared.txt"), "fixed-login-500\n");
  runGit(wt1.path, ["add", "src/shared.txt"]);
  runGit(wt1.path, ["commit", "-m", "fix login 500"]);

  const receiptFile = path.join(wt1.path, ".receipt_t01.txt");
  const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const dispatchMsg = st.messages.find((m) => m.to === be1.address && m.body.includes("pkt_t01_be"));
  assert.ok(dispatchMsg && dispatchMsg.body.includes(wt1.path), "Dispatch envelope must include Managed Task Worktree path");
  const receiptBody = [
    "schema: orca-team/packet/v1",
    "kind: receipt",
    "packet_id: rcpt_t01_be",
    `workspace_key: ${roster.workspace_key}`,
    `from_address: ${be1.address}`,
    "in_reply_to_packet: pkt_t01_be",
    "phase: completed",
    "writes_stopped: true",
    "",
    "登录 500 已修复并提交。"
  ].join("\n");
  fs.writeFileSync(receiptFile, receiptBody);
  const replyRes = runCli(["mail", "reply", "--workspace", wt1.path, "--msg-id", dispatchMsg.id, "--packet-file", receiptFile], envForMember(be1)).result;
  fs.rmSync(receiptFile);

  // 9. Protected `worktree close`:
  // Gate 1: Active members inside wt-t01 -> ERR_WORKTREE_HAS_ACTIVE_MEMBERS
  assert.equal(
    runCli(["worktree", "close", "--workspace", homeWsPath, "--task", "t01"], secEnv, { expectOk: false }).error.code,
    "ERR_WORKTREE_HAS_ACTIVE_MEMBERS"
  );

  runCli(["member", "close", "--workspace", homeWsPath, "--member", grillRes.opened[0].member.member_id], secEnv);
  runCli(["member", "close", "--workspace", homeWsPath, "--member", be1.member_id], secEnv);
  runCli(["member", "close", "--workspace", homeWsPath, "--member", fe1.member_id], secEnv);

  // Gate 2: Branch orca-team/t01 is NOT yet merged into dev -> ERR_WORKTREE_UNMERGED!
  assert.equal(
    runCli(["worktree", "close", "--workspace", homeWsPath, "--task", "t01"], secEnv, { expectOk: false }).error.code,
    "ERR_WORKTREE_UNMERGED"
  );

  // Pure Git merge into dev (in gitRepoRoot where dev is checked out)
  runGit(gitRepoRoot, ["merge", "--no-ff", "orca-team/t01", "-m", "merge t01 into dev"]);
  assert.equal(fs.readFileSync(path.join(gitRepoRoot, "src", "shared.txt"), "utf8"), "fixed-login-500\n");

  // Now all 3 gates pass -> worktree close removes wt-t01 + branch cleanly!
  const closed = runCli(["worktree", "close", "--workspace", homeWsPath, "--task", "t01", "--delete-branch"], secEnv).result;
  assert.equal(closed.closed, true);
  assert.equal(closed.git_verification.merged, true);
  assert.equal(fs.existsSync(wt1.path), false, "wt-t01 directory removed by orca worktree rm");

  // Verify worktree-links.json unregistered wt1 while preserving wt2, and wt2 + pm2 remain healthy!
  const linksDoc = JSON.parse(fs.readFileSync(path.join(homeDir, ".agents", "orca-team", "runtime", "worktree-links.json"), "utf8"));
  assert.equal(Object.hasOwn(linksDoc.links, wt1.worktree_id), false);
  assert.equal(Object.hasOwn(linksDoc.links, wt2.worktree_id), true);
  const wtList = runCli(["worktree", "list", "--workspace", homeWsPath], secEnv).result;
  assert.equal(wtList.worktrees.find((w) => w.worktree_id === wt1.worktree_id).status, "closed");
  assert.equal(wtList.worktrees.find((w) => w.worktree_id === wt2.worktree_id).status, "active");
});

test("ADR 0007: worktree close rejects dirty working tree, supports explicit --discard-unmerged, and Web UI exposes allow_multi_pm & task_worktree without native <select>", async (t) => {
  const { homeWsPath, secEnv } = createGitFixture(t);
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--apply"], secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "workspace", "--workspace", homeWsPath], secEnv);
  runCli(["setup", "set-policy", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--allow-multi-pm", "true", "--worktree-mode", "auto", "--base-branch", "dev", "--apply"], secEnv);

  // 1. Test dirty check + explicit --discard-unmerged on worktree close
  runCli(["router", "bind", "--workspace", homeWsPath], secEnv);
  // mode=auto with configured base_branch=dev automatically confirms worktree_choice=new without extra flag
  const autoConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock", "--phase", "implementation"], secEnv).result;
  assert.equal(autoConf.worktree_choice, "new");
  assert.equal(autoConf.base_branch, "dev");

  const pmRes = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm"], secEnv).result;
  const beRes = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", pmRes.task_id], secEnv).result;
  const wt = beRes.task_worktree;
  fs.writeFileSync(path.join(wt.path, "dirty.tmp"), "uncommitted\n");
  runCli(["member", "close", "--workspace", homeWsPath, "--member", beRes.opened[0].member.member_id], secEnv);
  assert.equal(
    runCli(["worktree", "close", "--workspace", homeWsPath, "--task", pmRes.task_id], secEnv, { expectOk: false }).error.code,
    "ERR_WORKTREE_DIRTY"
  );
  const discarded = runCli(["worktree", "close", "--workspace", homeWsPath, "--task", pmRes.task_id, "--discard-unmerged", "--delete-branch"], secEnv).result;
  assert.equal(discarded.closed, true);
  assert.equal(discarded.worktree.discarded_unmerged, true);

  // 2. Verify Strategy Studio Web UI HTML & draft round-trip for allow_multi_pm + task_worktree
  const uiRes = runCli(["setup", "ui", "--workspace", homeWsPath, "--no-open"], secEnv).result;
  t.after(() => {
    try { runCli(["setup", "ui-stop", "--workspace", homeWsPath, "--session", uiRes.session_id, "--draft", uiRes.draft_file, "--clean-draft"], secEnv, { expectOk: false }); } catch {}
  });

  const pageHtml = await (await fetch(uiRes.url)).text();
  assert.doesNotMatch(pageHtml, /<select[\s>]/i, "Web UI must use pure-DOM pickers, never native <select>");
  assert.match(pageHtml, /packMultiPmToggle/);
  assert.match(pageHtml, /packWorktreeModeBtn/);
  assert.match(pageHtml, /packBaseBranchInput/);

  const baseUrl = new URL(uiRes.url).origin;
  const token = new URL(uiRes.url).searchParams.get("token");
  const stateRes = await (await fetch(`${baseUrl}/api/state`, { headers: { "X-Orca-Setup-Token": token } })).json();
  const mp = stateRes.packs.find((p) => p.pack_id === "mattpocock");
  assert.equal(mp.allow_multi_pm, true);
  assert.deepEqual(mp.task_worktree, { mode: "auto", base_branch: "dev" });

  // Submit updated draft switching task_worktree to ask + base_branch=dev
  const submitRes = await fetch(`${baseUrl}/api/submit`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-orca-setup-token": token },
    body: JSON.stringify({
      scope: "workspace",
      active_pack: "mattpocock",
      packs: {
        mattpocock: {
          configure: true,
          title: mp.title,
          description: mp.description,
          fresh_worker_per_task: false,
          require_kickoff_confirmation: true,
          allow_multi_pm: true,
          task_worktree: { mode: "ask", base_branch: "dev" },
          orchestration_md: mp.orchestration_md,
          roles: mp.roles
        }
      }
    })
  });
  assert.equal(submitRes.status, 200);
  const inspected = runCli(["setup", "ui-draft", "--workspace", homeWsPath, "--draft", uiRes.draft_file], secEnv).result;
  assert.equal(inspected.valid, true);
  assert.equal(inspected.strategy_specs.mattpocock.manifest.allow_multi_pm, true);
  assert.deepEqual(inspected.strategy_specs.mattpocock.routing.task_worktree, { mode: "ask", base_branch: "dev" });
});

test("ADR 0009 E2E: Pure Home Workspace (only router + PMs under new), grill/translator child worktrees, grill->PM single-wt takeover, 1-PM-to-N child worktrees with --target-worktree & ERR_WORKTREE_AMBIGUOUS, and serial landing into root branch", (t) => {
  const { gitRepoRoot, homeWsPath, statePath, secEnv, envForMember } = createGitFixture(t);

  // Use gitRepoRoot (branch "dev")? Here homeWsPath is on "debug" and dev is at gitRepoRoot.
  // Enable multi-PM on project mattpocock; leave base_branch unset to also verify Home current-branch default, then test explicit override.
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock", "--apply"], secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "workspace", "--workspace", homeWsPath], secEnv);
  runCli([
    "setup", "set-policy", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--allow-multi-pm", "true", "--worktree-mode", "ask", "--apply"
  ], secEnv);
  runCli(["router", "bind", "--workspace", homeWsPath], secEnv);
  const conf = runCli([
    "roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], secEnv).result;
  assert.equal(conf.worktree_choice, "new");
  assert.equal(conf.base_branch, "debug", "Unset base_branch must default to Home Workspace current branch (debug)");

  // 1. Opening grill BEFORE any PM immediately creates child wt (auto-minted t01), and same-task research/translator share it!
  const g1 = runCli(["router", "open", "--workspace", homeWsPath, "--role", "grill", "--forward-text", "澄清登录方案"], secEnv).result;
  assert.equal(g1.task_id, "t01");
  assert.ok(g1.task_worktree?.worktree_id);
  assert.notEqual(g1.opened[0].member.worktree_id, JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees[0].worktreeId);
  assert.equal(g1.task_worktree.base_branch, "debug");

  const r1 = runCli(["router", "open", "--workspace", homeWsPath, "--role", "research", "--task", "t01"], secEnv).result;
  const tr1 = runCli(["router", "open", "--workspace", homeWsPath, "--role", "translator", "--task", "t01"], secEnv).result;
  assert.equal(r1.opened[0].member.worktree_id, g1.task_worktree.worktree_id);
  assert.equal(tr1.opened[0].member.worktree_id, g1.task_worktree.worktree_id);

  // 2. Flexible grill -> PM takeover (Q12 A): PM opens on Home Workspace for t01 and inherits grill's wt-t01!
  const pm1Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm", "--task", "t01", "--forward-text", "接手 t01 规格实施"], secEnv).result;
  const pm1 = pm1Res.opened[0].member;
  assert.equal(pm1.worktree_path, homeWsPath, "PM MUST stay on Home Workspace");
  const be1Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "t01"], secEnv).result;
  assert.equal(be1Res.opened[0].member.worktree_id, g1.task_worktree.worktree_id, "PM's backend reuses grill's child wt directly");

  // 3. Translator for a Home Workspace PM that has NO child wt yet creates a temporary child wt (Home Workspace stays pure!)
  const pmTrRes = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm", "--task", "t_pure"], secEnv).result;
  assert.equal(pmTrRes.opened[0].member.worktree_path, homeWsPath);
  const trPm = runCli(["router", "open", "--workspace", homeWsPath, "--role", "translator", "--task", "t_pure"], secEnv).result;
  assert.ok(trPm.task_worktree?.worktree_id);
  assert.notEqual(trPm.opened[0].member.worktree_path, homeWsPath, "translator must NEVER sit on Home Workspace under new mode");

  // 4. 1 PM : N Child Worktrees (Q10): PM-2 opens 3 parallel slices (slice-a, slice-b, slice-c) under the SAME PM/task!
  const pm2Res = runCli(["router", "open", "--workspace", homeWsPath, "--role", "pm", "--task", "multi_wt"], secEnv).result;
  const pm2 = pm2Res.opened[0].member;
  assert.equal(pm2.worktree_path, homeWsPath);

  const sliceA = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "multi_wt", "--worktree-name", "slice-a"], secEnv).result;
  const sliceB = runCli(["router", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "multi_wt", "--new-worktree", "--worktree-name", "slice-b"], secEnv).result;
  const sliceC = runCli(["router", "open", "--workspace", homeWsPath, "--role", "frontend", "--task", "multi_wt", "--new-worktree", "--worktree-name", "slice-c"], secEnv).result;
  assert.equal(sliceA.task_worktree.branch, "orca-team/slice-a");
  assert.equal(sliceB.task_worktree.branch, "orca-team/slice-b");
  assert.equal(sliceC.task_worktree.branch, "orca-team/slice-c");
  assert.equal(new Set([sliceA.task_worktree.worktree_id, sliceB.task_worktree.worktree_id, sliceC.task_worktree.worktree_id]).size, 3);

  // 5. Same PM dispatches overlapping path src/shared.txt concurrently across slice-a and slice-b -> BOTH succeed (per-wt claim isolation)!
  const beA = sliceA.opened[0].member;
  const beB = sliceB.opened[0].member;
  const dispatchA = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_slice_a", "--task", "multi_wt",
    "--to", beA.member_id, "--path", "src/shared.txt"
  ], envForMember(pm2)).result;
  const dispatchB = runCli([
    "dispatch", "--body", "更新文件", "--workspace", homeWsPath, "--packet-id", "pkt_slice_b", "--task", "multi_wt",
    "--to", beB.member_id, "--path", "src/shared.txt"
  ], envForMember(pm2)).result;
  assert.equal(dispatchA.packet_id, "pkt_slice_a");
  assert.equal(dispatchB.packet_id, "pkt_slice_b");

  // 6. Ambiguity guardrail: opening reviewer for multi_wt WITHOUT --target-worktree or --new-worktree MUST fail with ERR_WORKTREE_AMBIGUOUS!
  const ambigErr = runCli(["router", "open", "--workspace", homeWsPath, "--role", "reviewer", "--task", "multi_wt"], secEnv, { expectOk: false });
  assert.equal(ambigErr.error.code, "ERR_WORKTREE_AMBIGUOUS");

  // Passing --target-worktree slice-b puts reviewer cleanly into slice-b (and passing --target-worktree without --task inherits multi_wt!)
  const revB = runCli(["router", "open", "--workspace", homeWsPath, "--role", "reviewer", "--target-worktree", "slice-b"], secEnv).result;
  assert.equal(revB.task_id, "multi_wt");
  assert.equal(revB.opened[0].member.worktree_id, sliceB.task_worktree.worktree_id);

  // 7. Verify Home Workspace purity across entire roster: ONLY router + PM seats live on homeWsPath!
  const fullRoster = runCli(["roster", "list", "--workspace", homeWsPath], secEnv).result;
  const homeMembers = fullRoster.seats
    .map((s) => s.current_member)
    .filter((m) => m && m.status === "active" && m.worktree_path === homeWsPath);
  assert.ok(homeMembers.length === 3 && homeMembers.every((m) => m.role === "pm"), "ONLY PM seats may live on Home Workspace under new mode");

  // 8. Serial landing of slice-a & slice-b into checked-out Home Workspace branch ("debug"), then closing each child wt cleanly!
  fs.writeFileSync(path.join(sliceA.task_worktree.path, "slice-a.txt"), "from-slice-a\n");
  runGit(sliceA.task_worktree.path, ["add", "slice-a.txt"]);
  runGit(sliceA.task_worktree.path, ["commit", "-m", "feat: slice a"]);

  fs.writeFileSync(path.join(sliceB.task_worktree.path, "slice-b.txt"), "from-slice-b\n");
  runGit(sliceB.task_worktree.path, ["add", "slice-b.txt"]);
  runGit(sliceB.task_worktree.path, ["commit", "-m", "feat: slice b"]);

  runCli(["member", "close", "--workspace", homeWsPath, "--member", beA.member_id], secEnv);
  runCli(["member", "close", "--workspace", homeWsPath, "--member", beB.member_id], secEnv);
  runCli(["member", "close", "--workspace", homeWsPath, "--member", revB.opened[0].member.member_id], secEnv);

  // Merge slice-a, then slice-b serially into Home Workspace ("debug", clean because Home Workspace had zero edits!)
  runGit(homeWsPath, ["merge", "--no-ff", "orca-team/slice-a", "-m", "merge slice-a into debug"]);
  runGit(homeWsPath, ["merge", "--no-ff", "orca-team/slice-b", "-m", "merge slice-b into debug"]);
  assert.equal(fs.readFileSync(path.join(homeWsPath, "slice-a.txt"), "utf8"), "from-slice-a\n");
  assert.equal(fs.readFileSync(path.join(homeWsPath, "slice-b.txt"), "utf8"), "from-slice-b\n");

  const closeA = runCli(["worktree", "close", "--workspace", homeWsPath, "--target-worktree", "slice-a", "--delete-branch"], secEnv).result;
  const closeB = runCli(["worktree", "close", "--workspace", homeWsPath, "--target-worktree", "slice-b", "--delete-branch"], secEnv).result;
  assert.equal(closeA.closed, true);
  assert.equal(closeA.git_verification.merged, true);
  assert.equal(closeB.closed, true);
  assert.equal(closeB.git_verification.merged, true);
  assert.equal(fs.existsSync(sliceA.task_worktree.path), false);
  assert.equal(fs.existsSync(sliceB.task_worktree.path), false);

  // slice-c is still active and untouched
  const wtList = runCli(["worktree", "list", "--workspace", homeWsPath], secEnv).result;
  assert.equal(wtList.worktrees.find((w) => w.worktree_id === sliceC.task_worktree.worktree_id).status, "active");
});

test("ADR 0009 unit: getRoleWorktreePlacement defaults only router + PM to home, all other roles to task, and honors explicit custom worktree_placement", () => {
  const mp = loadBuiltinPack("mattpocock");
  assert.equal(getRoleWorktreePlacement(mp, "router"), "home");
  assert.equal(getRoleWorktreePlacement(mp, "pm"), "home");
  for (const taskRole of ["grill", "research", "prototype", "designer", "translator", "frontend", "backend", "blackbox", "reviewer", "merger"]) {
    assert.equal(getRoleWorktreePlacement(mp, taskRole), "task", `mattpocock role "${taskRole}" must default to "task"`);
  }

  const def = loadBuiltinPack("default");
  assert.equal(getRoleWorktreePlacement(def, "router"), "home");
  assert.equal(getRoleWorktreePlacement(def, "pm"), "home");
  for (const taskRole of ["frontend", "backend", "designer", "searcher", "reviewer", "merge", "translator"]) {
    assert.equal(getRoleWorktreePlacement(def, taskRole), "task", `default role "${taskRole}" must default to "task"`);
  }

  const customPack = {
    manifest: {
      pm_role: "lead",
      roles: {
        lead: { file: "lead.md" },
        observer: { file: "observer.md", worktree_placement: "home" },
        worker: { file: "worker.md" }
      }
    },
    roles: {
      lead: { worktree_placement: undefined },
      observer: { worktree_placement: "home" },
      worker: { worktree_placement: undefined }
    }
  };
  assert.equal(getRoleWorktreePlacement(customPack, "router"), "home");
  assert.equal(getRoleWorktreePlacement(customPack, "lead"), "home");
  assert.equal(getRoleWorktreePlacement(customPack, "observer"), "home");
  assert.equal(getRoleWorktreePlacement(customPack, "worker"), "task");
});

test("new mode isolates router-opened grill (single & primary/deputy) and prototype into child worktrees off Home branch; local mode keeps all in Home Workspace", (t) => {
  // 1. new mode: router + pm stay on Home Workspace (branch debug); router-opened single/dual grill and prototype all open in child worktrees off debug.
  const newFx = createGitFixture(t);
  runCli(["setup", "init", "--scope", "global", "--pack", "mattpocock", "--apply"], newFx.secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "global"], newFx.secEnv);
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "mattpocock",
    "--role", "grill", "--candidate", "deputy", "--agent", "claude", "--apply"
  ], newFx.secEnv);
  runCli(["router", "bind", "--workspace", newFx.homeWsPath], newFx.secEnv);
  runCli([
    "roster", "kickoff-confirm", "--workspace", newFx.homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], newFx.secEnv);

  const pmNew = runCli(["router", "open", "--workspace", newFx.homeWsPath, "--role", "pm", "--task", "t01"], newFx.secEnv).result;
  assert.equal(pmNew.opened[0].member.worktree_path, newFx.homeWsPath);

  for (const blockedRole of ["grill", "prototype"]) {
    const blocked = runCli([
      "router", "open", "--workspace", newFx.homeWsPath, "--role", blockedRole, "--task", "t01", "--worktree-mode", "local"
    ], newFx.secEnv, { expectOk: false });
    assert.equal(blocked.error?.code, "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN", `${blockedRole} must not open on Home Workspace in new mode`);
  }

  // Router opening grill (single, auto-minted task), dual primary+deputy grill for a ticket, and prototype ALL land in child worktrees off Home branch `debug`
  const mapGrill = runCli(["router", "open", "--workspace", newFx.homeWsPath, "--role", "grill"], newFx.secEnv).result;
  const dualTicketGrill = runCli([
    "router", "open", "--workspace", newFx.homeWsPath, "--role", "grill", "--task", "t01-959",
    "--candidate", "codex", "--candidate", "deputy", "--lead", "codex"
  ], newFx.secEnv).result;
  const protoNew = runCli(["router", "open", "--workspace", newFx.homeWsPath, "--role", "prototype", "--task", "t01-963"], newFx.secEnv).result;
  const homeWtAddr = JSON.parse(fs.readFileSync(newFx.statePath, "utf8")).worktrees[0].address.worktree;
  for (const res of [mapGrill, dualTicketGrill, protoNew]) {
    assert.ok(res.task_worktree?.worktree_id);
    assert.equal(res.task_worktree.base_branch, "debug");
    const createdWt = JSON.parse(fs.readFileSync(newFx.statePath, "utf8")).worktrees.find((w) => w.worktreeId === res.task_worktree.worktree_id);
    assert.equal(createdWt.parentWorktree, homeWtAddr, "child wt must be parented under router Home Workspace");
    for (const item of res.opened) {
      assert.notEqual(item.member.worktree_path, newFx.homeWsPath);
      assert.equal(item.member.worktree_id, res.task_worktree.worktree_id);
    }
  }
  assert.equal(dualTicketGrill.opened.length, 2);
  assert.equal(new Set([
    mapGrill.task_worktree.worktree_id,
    dualTicketGrill.task_worktree.worktree_id,
    protoNew.task_worktree.worktree_id
  ]).size, 3);

  // 2. local mode: router, pm, single/dual grill, and prototype all share Home Workspace.
  const localFx = createGitFixture(t);
  runCli(["setup", "init", "--scope", "global", "--pack", "mattpocock", "--apply"], localFx.secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--scope", "global"], localFx.secEnv);
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "mattpocock",
    "--role", "grill", "--candidate", "deputy", "--agent", "claude", "--apply"
  ], localFx.secEnv);
  runCli(["router", "bind", "--workspace", localFx.homeWsPath], localFx.secEnv);
  runCli([
    "roster", "kickoff-confirm", "--workspace", localFx.homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "local"
  ], localFx.secEnv);

  const pmLocal = runCli(["router", "open", "--workspace", localFx.homeWsPath, "--role", "pm", "--task", "t01"], localFx.secEnv).result;
  const mapGrillLocal = runCli(["router", "open", "--workspace", localFx.homeWsPath, "--role", "grill", "--task", "t01"], localFx.secEnv).result;
  const dualTicketLocal = runCli([
    "router", "open", "--workspace", localFx.homeWsPath, "--role", "grill", "--task", "t01-959",
    "--candidate", "codex", "--candidate", "deputy", "--lead", "codex"
  ], localFx.secEnv).result;
  const protoLocal = runCli(["router", "open", "--workspace", localFx.homeWsPath, "--role", "prototype", "--task", "t01-963"], localFx.secEnv).result;
  for (const res of [pmLocal, mapGrillLocal, dualTicketLocal, protoLocal]) {
    for (const item of res.opened) {
      assert.equal(item.member.worktree_path, localFx.homeWsPath);
    }
    assert.equal(res.task_worktree, undefined);
  }
});

test("worktree create and managed task worktree creation close Orca's auto-opened blank terminal", (t) => {
  const fx = createGitFixture(t);
  const st0 = JSON.parse(fs.readFileSync(fx.statePath, "utf8"));
  st0.autoOpenDefaultTerminalOnCreate = true;
  fs.writeFileSync(fx.statePath, JSON.stringify(st0, null, 2));

  runCli(["setup", "init", "--scope", "global", "--pack", "mattpocock", "--apply"], fx.secEnv);
  runCli(["router", "bind", "--workspace", fx.homeWsPath], fx.secEnv);
  runCli([
    "roster", "kickoff-confirm", "--workspace", fx.homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], fx.secEnv);

  // 1. Standalone `worktree create` leaves ZERO terminals and ZERO agents in the new worktree
  const created = runCli([
    "worktree", "create",
    "--workspace", fx.homeWsPath,
    "--repo", "repo_stella",
    "--name", "clean-wt",
    "--no-parent",
    "--approval-ref", "repo=repo_stella;name=clean-wt;parent=none"
  ], fx.secEnv).result;
  const createdWtId = created.result.worktreeId;
  const stAfterCreate = JSON.parse(fs.readFileSync(fx.statePath, "utf8"));
  const cleanWtTerms = stAfterCreate.terminals.filter((x) => x.worktreeId === createdWtId);
  const cleanWtAgents = stAfterCreate.agents.filter((x) => x.worktreeId === createdWtId);
  assert.equal(cleanWtTerms.length, 0, "standalone worktree create must leave zero open terminals");
  assert.equal(cleanWtAgents.length, 0, "standalone worktree create must leave zero open agents");

  // 2. Managed task worktree creation for a worker leaves ONLY the launched agent terminal (no leftover blank shell)
  const opened = runCli([
    "router", "open", "--workspace", fx.homeWsPath, "--role", "backend", "--task", "t-clean"
  ], fx.secEnv).result;
  const taskWtId = opened.task_worktree.worktree_id;
  const stAfterOpen = JSON.parse(fs.readFileSync(fx.statePath, "utf8"));
  const taskWtTerms = stAfterOpen.terminals.filter((x) => x.worktreeId === taskWtId);
  assert.equal(taskWtTerms.length, 1, "managed worktree open must not leave an extra blank default shell");
  assert.equal(taskWtTerms[0].agentIdentity, "codex");
});

test("linked-worktree handoff save-snapshot, close-old, replace, complete (terminal & chat), and finalize-stop resolve member worktree", (t) => {
  const fx = createGitFixture(t);
  const readState = () => JSON.parse(fs.readFileSync(fx.statePath, "utf8"));
  const writeState = (s) => fs.writeFileSync(fx.statePath, JSON.stringify(s, null, 2));

  runCli(["setup", "init", "--scope", "global", "--pack", "mattpocock", "--apply"], fx.secEnv);
  runCli([
    "setup", "set-role", "--scope", "global", "--pack", "mattpocock",
    "--role", "backend", "--candidate", "chat_bak", "--agent", "claude", "--surface", "chat", "--apply"
  ], fx.secEnv);
  runCli(["router", "bind", "--workspace", fx.homeWsPath], fx.secEnv);
  runCli([
    "roster", "kickoff-confirm", "--workspace", fx.homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], fx.secEnv);

  // Open backend worker in a linked task worktree (distinct from homeWsPath)
  const opened = runCli([
    "router", "open", "--workspace", fx.homeWsPath, "--role", "backend", "--task", "t-ho"
  ], fx.secEnv).result;
  const gen1 = opened.opened[0].member;
  const taskWtId = opened.task_worktree.worktree_id;
  assert.notEqual(gen1.worktree_path, fx.homeWsPath);
  assert.equal(gen1.worktree_id, taskWtId);

  // Inject first-time orcaSessionId on gen1's linked-worktree agent so verifyAndPinMemberLiveInstance executes!
  {
    const st = readState();
    const ag = st.agents.find((a) => a.terminalHandle === gen1.address);
    assert.ok(ag);
    ag.orcaSessionId = "sess_be_gen1";
    writeState(st);
  }

  // --- Path A: request -> inbound stop/snapshot mail -> save-snapshot -> close-old -> spawn-successor -> complete ---
  const req1 = runCli([
    "handoff", "request", "--workspace", fx.homeWsPath, "--member", gen1.member_id, "--reason", "linked-wt-step-by-step"
  ], fx.secEnv).result;
  const hoId1 = req1.handoff.handoff_id;
  const stopPkt1 = req1.handoff.stop_packet_id;

  const stopSnapMsg1 = "msg_stop_snap_gen1";
  {
    const st = readState();
    st.messages.push({
      id: stopSnapMsg1,
      from: "orca_session_id:sess_be_gen1",
      to: "term_sec_1",
      type: "status",
      subject: `Re: handoff:${hoId1}`,
      body: [
        `handoff_id: ${hoId1}`,
        `in_reply_to_packet: ${stopPkt1}`,
        "phase: completed",
        "writes_frozen: true",
        "detached_writers_stopped: true",
        "",
        "# Handoff Gen 1",
        "## Completed",
        "- Paused P0-1 cleanly on linked worktree.",
        "## Pending",
        "- Continue P0-1 verification.",
        "## Modified Files",
        "- src/shared.txt",
        "## Detached Writers",
        "- None; all background jobs stopped.",
        "## Risks",
        "- None.",
        "## Next Steps",
        "- Run tests on linked worktree."
      ].join("\n")
    });
    writeState(st);
  }

  // save-snapshot must inspect & pin gen1 in taskWtId (NOT homeWsPath)
  const saved1 = runCli([
    "handoff", "save-snapshot", "--workspace", fx.homeWsPath, "--handoff-id", hoId1, "--source-msg-id", stopSnapMsg1
  ], fx.secEnv).result;
  assert.equal(saved1.old_orca_session_id, "sess_be_gen1");

  // close-old must verify & pin gen1 in taskWtId and physically close gen1's terminal!
  const closed1 = runCli([
    "handoff", "close-old", "--workspace", fx.homeWsPath, "--handoff-id", hoId1, "--stop-msg-id", stopSnapMsg1
  ], fx.secEnv).result;
  assert.equal(closed1.stage, "closed_old");
  assert.equal(closed1.exit_evidence?.confirmed, true);
  assert.equal(readState().terminals.some((x) => x.handle === gen1.address), false, "gen1 terminal must be closed");

  // spawn-successor in the same linked worktree
  const spawned2 = runCli([
    "handoff", "spawn-successor", "--workspace", fx.homeWsPath, "--handoff-id", hoId1
  ], fx.secEnv).result;
  const gen2 = spawned2.member;
  assert.equal(gen2.gen, 2);
  assert.equal(gen2.worktree_id, taskWtId);

  // Inject first-time orcaSessionId on gen2's linked-worktree agent & push verification reply
  const verifyMsg2 = "msg_verify_gen2";
  {
    const st = readState();
    const ag2 = st.agents.find((a) => a.terminalHandle === gen2.address);
    assert.ok(ag2);
    ag2.orcaSessionId = "sess_be_gen2";
    st.messages.push({
      id: verifyMsg2,
      from: "orca_session_id:sess_be_gen2",
      to: "term_sec_1",
      type: "status",
      subject: "Re: handoff_verify",
      body: [
        `handoff_id: ${hoId1}`,
        `in_reply_to_packet: ${spawned2.verify_packet_id}`,
        "phase: completed",
        "handoff_verified: true",
        "pending_item: Continue P0-1",
        "next_step: Run tests on linked worktree",
        "",
        "Verified gen1 snapshot."
      ].join("\n")
    });
    writeState(st);
  }

  // complete must inspect & pin gen2 in taskWtId and activate it!
  const comp1 = runCli([
    "handoff", "complete", "--workspace", fx.homeWsPath, "--handoff-id", hoId1, "--verify-msg-id", verifyMsg2, "--no-notify"
  ], fx.secEnv).result;
  assert.equal(comp1.new_member.status, "active");
  assert.equal(comp1.new_member.orca_session_id, "sess_be_gen2");

  // --- Path B: gen2 `handoff submit` -> router single-command `handoff replace` (to chat successor!) -> `handoff complete` ---
  const handoffDoc2 = path.join(fx.root, "handoff-gen2.md");
  fs.writeFileSync(handoffDoc2, "# Handoff Gen 2\n\n## Current State\nCompleted P0-1 on linked worktree.\n\n## Next Actions\nContinue P0-3.", "utf8");
  const sub2 = runCli([
    "handoff", "submit", "--workspace", fx.homeWsPath, "--handoff-file", handoffDoc2, "--reason", "token-limit-replace"
  ], fx.envForMember(gen2)).result;
  const hoId2 = sub2.handoff.handoff_id;

  // Replace gen2 with chat successor (tests both replace close-old in linked worktree AND chat successor complete in linked worktree!)
  const rep2 = runCli([
    "handoff", "replace", "--workspace", fx.homeWsPath, "--handoff-id", hoId2, "--candidate", "chat_bak"
  ], fx.secEnv).result;
  assert.equal(rep2.replaced, true);
  assert.equal(rep2.closed_old, true);
  assert.equal(readState().terminals.some((x) => x.handle === gen2.address), false, "gen2 terminal must be closed by replace");
  const gen3Chat = rep2.member;
  assert.equal(gen3Chat.surface, "chat");
  assert.equal(gen3Chat.worktree_id, taskWtId);

  const verifyMsg3 = "msg_verify_gen3_chat";
  {
    const st = readState();
    st.messages.push({
      id: verifyMsg3,
      from: gen3Chat.address,
      to: "term_sec_1",
      type: "status",
      subject: "Re: handoff_verify",
      body: [
        `handoff_id: ${hoId2}`,
        `in_reply_to_packet: ${rep2.verify_packet_id}`,
        "phase: completed",
        "handoff_verified: true",
        "pending_item: Finish P0-3",
        "next_step: Verify chat successor in linked worktree",
        "",
        "Verified gen2 snapshot."
      ].join("\n")
    });
    writeState(st);
  }

  // Negative check: if chat successor were moved to home workspace, complete MUST reject it!
  {
    const st = readState();
    const ag3 = st.agents.find((a) => a.orcaSessionId === gen3Chat.orca_session_id);
    assert.ok(ag3);
    const savedWtId = ag3.worktreeId;
    const savedWtPath = ag3.worktreePath;
    ag3.worktreeId = st.worktrees[0].worktreeId;
    ag3.worktreePath = st.worktrees[0].path;
    writeState(st);

    const badComp = runCli(
      ["handoff", "complete", "--workspace", fx.homeWsPath, "--handoff-id", hoId2, "--verify-msg-id", verifyMsg3, "--no-notify"],
      fx.secEnv,
      { expectOk: false }
    );
    assert.equal(badComp.error.code, "ERR_HANDOFF_SUCCESSOR_NOT_LIVE");

    // Restore chat successor back to its true linked worktree
    const stRestore = readState();
    const ag3Restore = stRestore.agents.find((a) => a.orcaSessionId === gen3Chat.orca_session_id);
    ag3Restore.worktreeId = savedWtId;
    ag3Restore.worktreePath = savedWtPath;
    writeState(stRestore);
  }

  const comp2 = runCli([
    "handoff", "complete", "--workspace", fx.homeWsPath, "--handoff-id", hoId2, "--verify-msg-id", verifyMsg3, "--no-notify"
  ], fx.secEnv).result;
  assert.equal(comp2.new_member.status, "active");
  assert.equal(comp2.new_member.surface, "chat");

  // --- Path C: linked-worktree terminal member `handoff finalize-stop` (save-snapshot + close-old without reopen) ---
  const openedStop = runCli([
    "router", "open", "--workspace", fx.homeWsPath, "--role", "backend", "--task", "t-ho-stop"
  ], fx.secEnv).result;
  const stopMem = openedStop.opened[0].member;
  assert.notEqual(stopMem.worktree_path, fx.homeWsPath);
  {
    const st = readState();
    const ag = st.agents.find((a) => a.terminalHandle === stopMem.address);
    ag.orcaSessionId = "sess_be_stop_1";
    writeState(st);
  }

  const reqStop = runCli([
    "handoff", "request", "--workspace", fx.homeWsPath, "--member", stopMem.member_id, "--no-reopen", "--reason", "stop-linked-wt"
  ], fx.secEnv).result;
  const hoIdStop = reqStop.handoff.handoff_id;
  const stopPktStop = reqStop.handoff.stop_packet_id;

  const stopOnlyMsg = "msg_stop_only_linked";
  {
    const st = readState();
    st.messages.push({
      id: stopOnlyMsg,
      from: "orca_session_id:sess_be_stop_1",
      to: "term_sec_1",
      type: "status",
      subject: `Re: handoff:${hoIdStop}`,
      body: [
        `handoff_id: ${hoIdStop}`,
        `in_reply_to_packet: ${stopPktStop}`,
        "phase: completed",
        "writes_frozen: true",
        "detached_writers_stopped: true",
        "",
        "# Final Stop Handoff",
        "## Completed",
        "- All linked-worktree work saved and stopped.",
        "## Pending",
        "- None.",
        "## Modified Files",
        "- None.",
        "## Detached Writers",
        "- None.",
        "## Risks",
        "- None.",
        "## Next Steps",
        "- Archive branch when ready."
      ].join("\n")
    });
    writeState(st);
  }

  const finStop = runCli([
    "handoff", "finalize-stop", "--workspace", fx.homeWsPath, "--handoff-id", hoIdStop, "--stop-msg-id", stopOnlyMsg
  ], fx.secEnv).result;
  assert.equal(finStop.stopped, true);
  assert.equal(finStop.finalized_count, 1);
  assert.equal(readState().terminals.some((x) => x.handle === stopMem.address), false, "finalize-stop must close linked-worktree terminal");
});
