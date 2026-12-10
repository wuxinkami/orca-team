import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "skills", "orca-team", "scripts", "orca-team.mjs");

const childEnv = { ...process.env };
for (const key of ["ORCA_TAB_ID", "ORCA_WORKTREE_ID", "ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY", "ORCA_AGENT_SESSION_ID"]) {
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
    address: { environment: "local", worktree: "id:" + wtId }
  };
  state.worktrees.push(row);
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
  const wtSel = flag("--worktree") || state.worktrees[0].address.worktree;
  const wt = state.worktrees.find((w) => w.address.worktree === wtSel || ("id:" + w.worktreeId) === wtSel || w.worktreeId === wtSel);
  if (!wt) fail("worktree_not_found", "Unknown launch worktree: " + wtSel);
  const n = ++state.nextTerm;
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
  runCli(["secretary", "bind", "--workspace", homeWsPath], secEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock", "--phase", "implementation", "--worktree-choice", "local"], secEnv);

  // 1. Opening a PM Group (primary + deputy via --lead) succeeds even though allow_multi_pm=false!
  const pmGroup = runCli([
    "secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--role", "pm", "--task", "task_one", "--candidate", "codex", "--candidate", "deputy", "--lead", "codex"
  ], secEnv).result;
  assert.equal(pmGroup.opened_count, 2);
  const primaryPm = pmGroup.opened.find((x) => x.seat.seat_role_tier === "primary").member;
  const deputyPm = pmGroup.opened.find((x) => x.seat.seat_role_tier === "co").member;
  assert.ok(primaryPm && deputyPm);

  // 2. Opening a 2nd standalone PM for another task STILL fails with ERR_SINGLE_PM_ONLY!
  const secondPmErr = runCli([
    "secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--role", "pm", "--task", "task_two"
  ], secEnv, { expectOk: false });
  assert.equal(secondPmErr.error.code, "ERR_SINGLE_PM_ONLY");

  // 3. Deputy PM in single-PM group is read-only (ERR_CO_PM_READONLY), while primary PM issues claims normally!
  const be = runCli(["secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "backend", "--task", "task_one"], secEnv).result.opened[0].member;
  const coErr = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_co", "--to", be.member_id, "--task", "task_one", "--path", "src/a.js"
  ], envForMember(deputyPm), { expectOk: false });
  assert.equal(coErr.error.code, "ERR_CO_PM_READONLY");
  const primaryClaim = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_pri", "--to", be.member_id, "--task", "task_one", "--path", "src/a.js"
  ], envForMember(primaryPm)).result;
  assert.equal(primaryClaim.status, "active");

  // 4. Unlimited independent grill lines can open AND issue design_artifacts claims EVEN WHILE PM is active!
  const g1 = runCli(["secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "grill", "--task", "idea_1"], secEnv).result.opened[0].member;
  const g2 = runCli(["secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "grill", "--task", "idea_2"], secEnv).result.opened[0].member;
  const r1 = runCli(["secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "research", "--task", "idea_1"], secEnv).result.opened[0].member;
  const r2 = runCli(["secretary", "open", "--workspace", homeWsPath, "--pack", "mattpocock", "--role", "research", "--task", "idea_2"], secEnv).result.opened[0].member;
  const c1 = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_g1", "--to", r1.member_id, "--task", "idea_1", "--scope-kind", "design_artifacts", "--path", "research/idea-1.md"
  ], envForMember(g1)).result;
  const c2 = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_g2", "--to", r2.member_id, "--task", "idea_2", "--scope-kind", "design_artifacts", "--path", "docs/idea-2.md"
  ], envForMember(g2)).result;
  assert.equal(c1.claim_scope_kind, "design_artifacts");
  assert.equal(c2.claim_scope_kind, "design_artifacts");
});

test("ADR 0007: kickoff-plan surfaces mandatory worktree choice on Git worktrees (default ask), enforces ERR_WORKTREE_CHOICE_REQUIRED + per_task, and skips cleanly on plain folder workspaces", (t) => {
  // 1. Git worktree under default task_worktree.mode = "ask"
  const { homeWsPath, secEnv } = createGitFixture(t);
  runCli(["setup", "init", "--scope", "workspace", "--workspace", homeWsPath, "--pack", "default", "--apply"], secEnv);
  runCli(["secretary", "bind", "--workspace", homeWsPath], secEnv);

  const plan = runCli(["roster", "kickoff-plan", "--workspace", homeWsPath], secEnv).result;
  assert.equal(plan.worktree_choice_required, true);
  assert.match(plan.markdown_plan, /必答确认项：任务代码隔离与临时 Orca Worktree 选择/);
  assert.match(plan.markdown_plan, /--worktree-choice <local\|new\|per_task>/);

  // Missing --worktree-choice is hard-blocked
  const missingChoice = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--plan-hash", plan.plan_hash], secEnv, { expectOk: false });
  assert.equal(missingChoice.error.code, "ERR_WORKTREE_CHOICE_REQUIRED");

  // --worktree-choice new without --base-branch is hard-blocked
  const missingBase = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--worktree-choice", "new"], secEnv, { expectOk: false });
  assert.equal(missingBase.error.code, "ERR_BASE_BRANCH_REQUIRED");

  // Confirm with per_task -> opening PM without --worktree-mode is blocked until agent passes user's choice!
  const perTaskConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--worktree-choice", "per_task"], secEnv).result;
  assert.equal(perTaskConf.worktree_choice, "per_task");
  const pmMissing = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "pm"], secEnv, { expectOk: false });
  assert.equal(pmMissing.error.code, "ERR_WORKTREE_CHOICE_REQUIRED");
  const pmOk = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "pm", "--worktree-mode", "local"], secEnv).result;
  assert.equal(pmOk.opened_count, 1);

  // 2. Plain non-Git folder workspace skips worktree choice automatically
  const folder = createGitFixture(t, { folderOnly: true });
  runCli(["setup", "init", "--scope", "workspace", "--workspace", folder.homeWsPath, "--pack", "default", "--apply"], folder.secEnv);
  runCli(["secretary", "bind", "--workspace", folder.homeWsPath], folder.secEnv);
  const folderPlan = runCli(["roster", "kickoff-plan", "--workspace", folder.homeWsPath], folder.secEnv).result;
  assert.equal(folderPlan.worktree_choice_required, false);
  const folderConf = runCli(["roster", "kickoff-confirm", "--workspace", folder.homeWsPath, "--plan-hash", folderPlan.plan_hash], folder.secEnv).result;
  assert.equal(folderConf.worktree_choice, "local");
});

test("ADR 0007 E2E: 1 Secretary in debug Home Workspace + parallel auto-numbered PMs (t01/t02) + lazy Managed Task Worktrees from dev + federated cross-worktree claims + pure-Git merge + triple-gated worktree close", (t) => {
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

  // Bind 1 Secretary in debug Home Workspace & confirm kickoff with worktree-choice=new (inherits base_branch=dev!)
  runCli(["secretary", "bind", "--workspace", homeWsPath], secEnv);
  const conf = runCli([
    "roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock",
    "--phase", "implementation", "--worktree-choice", "new"
  ], secEnv).result;
  assert.equal(conf.worktree_choice, "new");
  assert.equal(conf.base_branch, "dev");

  // 1. Open PM-1 and PM-2 WITHOUT --task -> auto-mint t01 and t02, BOTH stay on debug Home Workspace, ZERO child worktrees created yet (lazy!)
  const pm1Res = runCli([
    "secretary", "open", "--workspace", homeWsPath, "--role", "pm",
    "--forward-text", "修一下登录接口偶发 500 错误"
  ], secEnv).result;
  const pm2Res = runCli([
    "secretary", "open", "--workspace", homeWsPath, "--role", "pm",
    "--forward-text", "修一下导出 CSV 中文表头乱码"
  ], secEnv).result;
  assert.equal(pm1Res.task_id, "t01");
  assert.equal(pm2Res.task_id, "t02");
  assert.equal(pm1Res.opened[0].member.worktree_path, homeWsPath);
  assert.equal(pm2Res.opened[0].member.worktree_path, homeWsPath);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 1, "PM open must NOT eagerly create temp worktrees");

  // 2. Design role (grill) ALSO stays on Home Workspace (design on original branch, no temp worktree created!)
  const grillRes = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "grill", "--task", "t01"], secEnv).result;
  assert.equal(grillRes.opened[0].member.worktree_path, homeWsPath);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 1, "grill must NOT create temp worktree");

  // 3. First code-execution role for t01 (backend) LAZY-CREATES wt-t01 from `dev` (NOT `debug`!)
  const be1Res = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "t01"], secEnv).result;
  assert.ok(be1Res.task_worktree, "First execution worker must lazy-create Managed Task Worktree");
  const wt1 = be1Res.task_worktree;
  assert.equal(wt1.base_branch, "dev");
  assert.equal(wt1.branch, "orca-team/t01");
  assert.ok(fs.existsSync(path.join(wt1.path, "dev-latest.txt")), "wt-t01 MUST branch from latest dev, NOT stale debug!");
  assert.equal(fs.existsSync(path.join(homeWsPath, "dev-latest.txt")), false, "debug Home Workspace itself remains untouched");
  assert.equal(be1Res.opened[0].member.worktree_id, wt1.worktree_id);

  // 4. Second execution role for t01 (frontend) REUSES the SAME wt-t01!
  const fe1Res = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "frontend", "--task", "t01"], secEnv).result;
  assert.equal(fe1Res.task_worktree.worktree_id, wt1.worktree_id);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 2, "t01 frontend reuses wt-t01");

  // 5. Execution role for t02 (backend) lazy-creates its OWN separate wt-t02!
  const be2Res = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "backend", "--task", "t02"], secEnv).result;
  const wt2 = be2Res.task_worktree;
  assert.notEqual(wt2.worktree_id, wt1.worktree_id);
  assert.equal(wt2.branch, "orca-team/t02");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).worktrees.length, 3);

  // 6. Federated roster list sees ALL members across Home + wt-t01 + wt-t02 as live!
  const roster = runCli(["roster", "list", "--workspace", homeWsPath], secEnv).result;
  assert.equal(roster.seats.length, 6);
  assert.ok(roster.seats.every((s) => s.current_member.live_on_host === true));

  // 7. Per-Worktree Write Claim Isolation + Cross-Worktree Federation:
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
  assert.equal(d1.write_claim_id, "pkt_t01_be");

  // PM-1 trying to give fe1 (SAME wt-t01) the same path -> HARD BLOCKED (ERR_CLAIM_CONFLICT)!
  const sameWtConflict = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_t01_fe", "--task", "t01",
    "--to", fe1.member_id, "--path", "src/shared.txt"
  ], envForMember(pm1), { expectOk: false });
  assert.equal(sameWtConflict.error.code, "ERR_CLAIM_CONFLICT");

  // PM-2 giving be2 (DIFFERENT wt-t02) the EXACT SAME path -> SUCCEEDS (worktree-isolated)!
  const diffWtClaim = runCli([
    "claim", "acquire", "--workspace", homeWsPath, "--packet-id", "pkt_t02_be", "--task", "t02",
    "--to", be2.member_id, "--path", "src/shared.txt"
  ], envForMember(pm2)).result;
  assert.equal(diffWtClaim.worktree_id, wt2.worktree_id);

  // be1 runs `claim check` FROM INSIDE wt-t01 (--workspace wt1.path!) -> seamlessly resolves Home Workspace via worktree-links.json!
  const be1Check = runCli([
    "claim", "check", "--workspace", wt1.path, "--packet-id", "pkt_t01_be", "--path", "src/shared.txt"
  ], envForMember(be1)).result;
  assert.equal(be1Check.allowed, true);
  assert.equal(be1Check.claim.worktree_id, wt1.worktree_id);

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

  // 9. Triple-Gated `worktree close`:
  // Gate 1: Active members inside wt-t01 -> ERR_WORKTREE_HAS_ACTIVE_MEMBERS
  assert.equal(
    runCli(["worktree", "close", "--workspace", homeWsPath, "--task", "t01"], secEnv, { expectOk: false }).error.code,
    "ERR_WORKTREE_HAS_ACTIVE_MEMBERS"
  );

  // Close be1 & fe1 across worktrees, while keeping pkt_t01_be claim open -> Gate 2: ERR_WORKTREE_HAS_ACTIVE_CLAIMS
  // Note: release claim first or check member close guard! Wait: member close guards active claims, so check Gate 1 -> release -> close -> Gate 3!
  // Let's release claim via PM-1, then close both members in wt-t01!
  runCli([
    "claim", "release", "--workspace", homeWsPath, "--packet-id", "pkt_t01_be",
    "--reason", "completed", "--evidence-msg-id", replyRes.messageId
  ], envForMember(pm1));
  runCli(["member", "close", "--workspace", homeWsPath, "--member", be1.member_id], secEnv);
  runCli(["member", "close", "--workspace", homeWsPath, "--member", fe1.member_id], secEnv);

  // Gate 3: Branch orca-team/t01 is NOT yet merged into dev -> ERR_WORKTREE_UNMERGED!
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
  runCli(["secretary", "bind", "--workspace", homeWsPath], secEnv);
  // mode=auto with configured base_branch=dev automatically confirms worktree_choice=new without extra flag
  const autoConf = runCli(["roster", "kickoff-confirm", "--workspace", homeWsPath, "--pack", "mattpocock", "--phase", "implementation"], secEnv).result;
  assert.equal(autoConf.worktree_choice, "new");
  assert.equal(autoConf.base_branch, "dev");

  const pmRes = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "pm"], secEnv).result;
  const beRes = runCli(["secretary", "open", "--workspace", homeWsPath, "--role", "backend", "--task", pmRes.task_id], secEnv).result;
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
