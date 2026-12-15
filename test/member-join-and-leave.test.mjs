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

const baseEnv = { ...process.env };
for (const key of ["ORCA_TAB_ID", "ORCA_WORKTREE_ID", "ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY", "ORCA_AGENT_SESSION_ID"]) {
  delete baseEnv[key];
}

function runGit(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...baseEnv,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim();
}

function createFakeOrca(binPath, statePath) {
  const script = `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const writeState = (s) => {
  const tmp = statePath + "." + process.pid + "." + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, statePath);
};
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
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  ok({
    installationId: state.installationId,
    caller: inj ? { live: true, orcaSessionId: inj } : null,
    app: { running: true }
  });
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
  }
  state.worktrees.splice(idx, 1);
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
  if (!found) fail("terminal_not_found", "Not found: " + handle);
  ok({ terminal: found });
}
if (g === "terminal" && s === "close") {
  const handle = flag("--terminal");
  state.closedTerminals.push(handle);
  const idx = state.terminals.findIndex((t) => t.handle === handle);
  if (idx < 0) fail("terminal_not_found", "Not found: " + handle);
  const [removed] = state.terminals.splice(idx, 1);
  writeState(state);
  ok({ close: { closed: true, handle, ptyKilled: true, ptyId: removed.ptyId, incarnationId: removed.incarnationId } });
}
if (g === "terminal" && s === "rename") {
  ok({ renamed: true, handle: flag("--terminal"), title: flag("--title") });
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
  if (!wt) fail("worktree_not_found", "Unknown worktree: " + wtSel);
  const n = ++state.nextTerm;
  if (surface === "chat") {
    const sessId = "sess_spawn_chat_" + n;
    state.agents.push({
      kind: "chat",
      agent,
      model: flag("--model") || null,
      orcaSessionId: sessId,
      worktreeId: wt.worktreeId,
      worktreePath: wt.path,
      executionHostId: "host_local",
      sleeping: false
    });
    writeState(state);
    ok({
      worktreeId: wt.worktreeId,
      operationId: "op_launch_" + n,
      outcome: { kind: "structured", sessionId: sessId, handle: "orca_session_id:" + sessId },
      prompt: { outcome: "journaled" }
    });
  }
  const handle = "term_spawn_" + n;
  const sessId = "sess_spawn_" + n;
  state.terminals.push({
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.path,
    executionHostId: "host_local",
    agentIdentity: agent,
    ptyId: "pty_spawn_" + n,
    incarnationId: "inc_spawn_" + n,
    tabId: "tab_s_" + n,
    leafId: "leaf_s_" + n,
    connected: true,
    writable: true
  });
  state.agents.push({
    kind: "terminal",
    agent,
    model: flag("--model") || null,
    orcaSessionId: sessId,
    terminalHandle: handle,
    tabId: "tab_s_" + n,
    leafId: "leaf_s_" + n,
    worktreeId: wt.worktreeId,
    worktreePath: wt.path,
    executionHostId: "host_local"
  });
  writeState(state);
  ok({
    worktreeId: wt.worktreeId,
    operationId: "op_launch_" + n,
    outcome: { kind: "terminal", handle, paneKey: "tab_s_" + n + ":leaf_s_" + n },
    prompt: { outcome: "handed-to-terminal" }
  });
}
if (g === "orchestration" && s === "send") {
  const to = flag("--to");
  const subject = flag("--subject") || "";
  const type = flag("--type") || "question";
  const bodyFile = flag("--body-file");
  const body = bodyFile ? fs.readFileSync(bodyFile, "utf8") : (flag("--body") || "");
  const from = process.env.ORCA_AGENT_SESSION_ID
    ? "orca_session_id:" + process.env.ORCA_AGENT_SESSION_ID.trim()
    : (process.env.ORCA_TERMINAL_HANDLE || "unknown");
  const id = "msg_" + (++state.nextMsg);
  state.messages.push({ id, from_handle: from, to_handle: to, type, subject, body });
  writeState(state);
  ok({ message: { id }, deliveryHeld: false, warnings: [] });
}
if (g === "orchestration" && s === "reply") {
  const targetId = flag("--id") || flag("--message");
  const bodyFile = flag("--body-file");
  const body = bodyFile ? fs.readFileSync(bodyFile, "utf8") : (flag("--body") || "");
  const orig = state.messages.find((m) => m.id === targetId);
  if (!orig) fail("message_not_found", "Unknown message: " + targetId);
  const from = process.env.ORCA_AGENT_SESSION_ID
    ? "orca_session_id:" + process.env.ORCA_AGENT_SESSION_ID.trim()
    : (process.env.ORCA_TERMINAL_HANDLE || "unknown");
  const id = "msg_" + (++state.nextMsg);
  state.messages.push({ id, from_handle: from, to_handle: orig.from_handle, type: "status", subject: "Re: " + orig.subject, body });
  writeState(state);
  ok({ message: { id }, deliveryHeld: false, warnings: [] });
}
if (g === "orchestration" && (s === "inbox" || s === "check")) {
  const termFilter = flag("--terminal");
  const msgs = termFilter ? state.messages.filter((m) => m.to_handle === termFilter) : state.messages;
  ok({ messages: msgs });
}
fail("unsupported", "Unsupported fake orca args: " + JSON.stringify(args));
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function setupFixture({ pack = "mattpocock", allowMultiPm = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-join-test-"));
  const homeDir = path.join(tmpRoot, "home");
  const wsDir = path.join(tmpRoot, "repo");
  const worktreesDir = path.join(tmpRoot, "wts");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  runGit(wsDir, ["init", "-b", "dev"]);
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "src", "api.ts"), "export const v = 1;\n");
  runGit(wsDir, ["add", "."]);
  runGit(wsDir, ["commit", "-m", "init"]);

  const realWs = fs.realpathSync(wsDir);
  const wtId = `repo_demo::${realWs}`;
  const statePath = path.join(tmpRoot, "fake-orca-state.json");
  const binPath = path.join(tmpRoot, "fake-orca.mjs");

  const initialState = {
    installationId: "inst_join_test",
    repoId: "repo_demo",
    gitRepoRoot: realWs,
    worktreesDir,
    nextWt: 1,
    nextTerm: 1,
    nextMsg: 1,
    closedTerminals: [],
    worktrees: [
      {
        worktreeId: wtId,
        worktreeInstanceId: "inst_home",
        repoId: "repo_demo",
        hostId: "host_local",
        path: realWs,
        branch: "refs/heads/dev",
        isMainWorktree: true,
        address: { environment: "local", worktree: `id:${wtId}` }
      }
    ],
    terminals: [
      {
        handle: "term_user_pm",
        title: "My Manual Claude Pane",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "claude",
        ptyId: "pty_upm",
        incarnationId: "inc_upm",
        tabId: "tab_upm",
        leafId: "leaf_upm",
        connected: true,
        writable: true
      },
      {
        handle: "term_sec_1",
        title: "Router Pane",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "codex",
        ptyId: "pty_sec",
        incarnationId: "inc_sec",
        tabId: "tab_sec",
        leafId: "leaf_sec",
        connected: true,
        writable: true
      },
      {
        handle: "term_user_2",
        title: "Manual Pane 2",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "codex",
        ptyId: "pty_u2",
        incarnationId: "inc_u2",
        tabId: "tab_u2",
        leafId: "leaf_u2",
        connected: true,
        writable: true
      },
      {
        handle: "term_plain_shell",
        title: "Plain Bash Shell",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: null,
        ptyId: "pty_sh",
        incarnationId: "inc_sh",
        tabId: "tab_sh",
        leafId: "leaf_sh",
        connected: true,
        writable: true
      }
    ],
    agents: [
      {
        kind: "terminal",
        agent: "claude",
        model: "claude-opus-4-6",
        orcaSessionId: "sess_upm_1",
        terminalHandle: "term_user_pm",
        tabId: "tab_upm",
        leafId: "leaf_upm",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local"
      },
      {
        kind: "terminal",
        agent: "codex",
        orcaSessionId: "sess_sec_1",
        terminalHandle: "term_sec_1",
        tabId: "tab_sec",
        leafId: "leaf_sec",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local"
      },
      {
        kind: "terminal",
        agent: "codex",
        orcaSessionId: "sess_u2_1",
        terminalHandle: "term_user_2",
        tabId: "tab_u2",
        leafId: "leaf_u2",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local"
      },
      {
        kind: "chat",
        agent: "claude",
        model: "claude-sonnet-4-6",
        orcaSessionId: "sess_chat_rev",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        sleeping: false
      },
      {
        kind: "chat",
        agent: "hermes",
        orcaSessionId: "sess_chat_hermes",
        worktreeId: wtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        sleeping: false
      }
    ],
    messages: []
  };
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2));
  createFakeOrca(binPath, statePath);

  const runCli = (args, callerEnv = {}, { expectFail = false } = {}) => {
    try {
      const out = execFileSync(process.execPath, [CLI_PATH, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...baseEnv,
          HOME: homeDir,
          ORCA_CLI_COMMAND: binPath,
          ...callerEnv
        }
      });
      if (expectFail) throw new Error(`Expected command to fail: ${args.join(" ")}`);
      return JSON.parse(out);
    } catch (err) {
      if (!expectFail) {
        throw new Error(`CLI failed (${args.join(" ")}): ${err.stdout || ""}\n${err.stderr || err.message}`);
      }
      const raw = String(err.stdout || err.stderr || "");
      try {
        return JSON.parse(raw);
      } catch {
        return { ok: false, raw };
      }
    }
  };

  // Initialize configured pack under homeDir
  runCli(["setup", "init", "--scope", "global", "--pack", pack, "--apply", "--json"]);
  runCli(["setup", "pack", "use", pack, "--global", "--json"]);
  runCli(["setup", "set-role", "--scope", "global", "--pack", pack, "--role", "pm", "--candidate", "codex", "--agent", "codex", "--set-default", "--apply", "--json"]);
  runCli(["setup", "set-role", "--scope", "global", "--pack", pack, "--role", "backend", "--candidate", "codex", "--agent", "codex", "--set-default", "--apply", "--json"]);
  runCli(["setup", "set-role", "--scope", "global", "--pack", pack, "--role", "reviewer", "--candidate", "claude", "--agent", "claude", "--set-default", "--apply", "--json"]);
  if (pack === "mattpocock") {
    runCli(["setup", "set-role", "--scope", "global", "--pack", pack, "--role", "grill", "--candidate", "claude", "--agent", "claude", "--set-default", "--apply", "--json"]);
  }
  if (allowMultiPm) {
    runCli(["setup", "set-policy", "--scope", "global", "--pack", pack, "--allow-multi-pm", "true", "--apply", "--json"]);
  }

  const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2));

  const envUserPm = {
    ORCA_TERMINAL_HANDLE: "term_user_pm",
    ORCA_PANE_KEY: "tab_upm:leaf_upm",
    ORCA_AGENT_SESSION_ID: "sess_upm_1"
  };
  const envSec = {
    ORCA_TERMINAL_HANDLE: "term_sec_1",
    ORCA_PANE_KEY: "tab_sec:leaf_sec",
    ORCA_AGENT_SESSION_ID: "sess_sec_1"
  };
  const envUser2 = {
    ORCA_TERMINAL_HANDLE: "term_user_2",
    ORCA_PANE_KEY: "tab_u2:leaf_u2",
    ORCA_AGENT_SESSION_ID: "sess_u2_1"
  };

  return { tmpRoot, homeDir, wsDir: realWs, wtId, runCli, readState, writeState, envUserPm, envSec, envUser2 };
}

test("user-opened pane self-joins as PM (cold-start, different agent than routing), dispatches work, survives late router bind & roster reset, and leaves cleanly to switch roles", (t) => {
  const fx = setupFixture({ pack: "mattpocock", allowMultiPm: false });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  // 1. User's manual Claude pane cold-starts directly into PM for A4-P2-T01 with --worktree-mode local
  //    (no prior router bind, no kickoff-confirm yet, and routing.json configured PM as codex!)
  const joined = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "A4-P2-T01", "--worktree-mode", "local", "--json"],
    fx.envUserPm
  );
  assert.equal(joined.ok, true);
  assert.equal(joined.result.joined, true);
  assert.equal(joined.result.self_joined, true);
  assert.equal(joined.result.cold_started, true);
  assert.equal(joined.result.member.role, "pm");
  assert.equal(joined.result.member.origin, "joined");
  assert.equal(joined.result.member.managed, true);
  assert.equal(joined.result.member.agent, "claude");
  assert.equal(joined.result.member.model, "claude-opus-4-6");
  assert.equal(joined.result.seat.seat_role_tier, "primary");
  assert.equal(joined.result.seat.task_id, "A4-P2-T01");
  assert.equal(joined.result.task_policy.worktree_mode, "local");
  assert.ok(joined.result.orchestration_path?.endsWith("orchestration.md"));
  assert.ok(joined.result.role_doc_path?.endsWith("pm.md"));

  const pmMemberId = joined.result.member.member_id;

  // 2. Status & roster list show joined PM in seats (NOT unmanaged), and session log marks 手开加入
  const st = fx.runCli(["status", "--workspace", fx.wsDir, "--json"]);
  assert.equal(st.result.seats.length, 1);
  assert.equal(st.result.seats[0].current_member.member_id, pmMemberId);
  assert.equal(st.result.seats[0].current_member.origin, "joined");
  assert.ok(!st.result.unmanaged.some((u) => u.address === "term_user_pm"));
  assert.match(fs.readFileSync(joined.result.session_log_path, "utf8"), /pm \(primary, 手开加入\)/);

  // 3. Kickoff plan shows joined PM online, then confirm round with default --worktree-choice new --base-branch dev
  const plan = fx.runCli(["roster", "kickoff-plan", "--workspace", fx.wsDir, "--json"]);
  assert.match(plan.result.markdown_plan, /claude·已加入/);

  const conf = fx.runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", fx.wsDir,
      "--plan-hash", plan.result.plan_hash,
      "--worktree-choice", "new",
      "--base-branch", "dev",
      "--phase", "implementation",
      "--user-reply", "ok",
      "--json"
    ],
    fx.envUserPm
  );
  assert.equal(conf.ok, true);

  // 4. Joined PM opens backend for A4-P2-T01 -> respects tasks["A4-P2-T01"].worktree_mode="local" (does NOT create a new worktree)
  const openedBe = fx.runCli(
    ["member", "open", "--workspace", fx.wsDir, "--role", "backend", "--task", "A4-P2-T01", "--json"],
    fx.envUserPm
  );
  assert.equal(openedBe.ok, true);
  assert.equal(openedBe.result.task_worktree, undefined);
  const beMember = openedBe.result.opened[0].member;
  assert.equal(beMember.worktree_id, fx.wtId);

  // 5. Joined PM dispatches a task to backend -> succeeds & sends verified from_role: pm envelope!
  const dispatched = fx.runCli(
    [
      "dispatch",
      "--workspace", fx.wsDir,
      "--to", beMember.member_id,
      "--task", "A4-P2-T01",
      "--path", "src/api.ts",
      "--body", "Implement endpoint in src/api.ts",
      "--json"
    ],
    fx.envUserPm
  );
  assert.equal(dispatched.ok, true);
  const packetId = dispatched.result.packet_id;
  assert.equal(dispatched.result.write_claim_id, undefined);

  const stateAfterDisp = fx.readState();
  const dispMsg = stateAfterDisp.messages.find((m) => m.id === dispatched.result.messageId);
  assert.match(dispMsg.body, /from_role: pm/);
  assert.match(dispMsg.body, /发件方：pm（/);

  const beEnv = {
    ORCA_TERMINAL_HANDLE: beMember.address,
    ORCA_PANE_KEY: beMember.pane_key,
    ORCA_AGENT_SESSION_ID: beMember.orca_session_id
  };
  const replyFile = path.join(fx.tmpRoot, "be-reply.txt");
  fs.writeFileSync(
    replyFile,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_rcpt_1\nin_reply_to_packet: ${packetId}\nphase: completed\nwrites_stopped: true\n\nDone.`
  );
  const replyRes = fx.runCli(
    ["mail", "reply", "--workspace", fx.wsDir, "--msg-id", dispMsg.id, "--packet-file", replyFile, "--json"],
    beEnv
  );
  assert.equal(replyRes.ok, true);

  // 9. Late router bind in term_sec_1 preserves joined PM seat & task policy!
  const secBound = fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--json"], fx.envSec);
  assert.equal(secBound.ok, true);
  assert.equal(secBound.result.late_bound, true);

  // 10. Router opens a standby reviewer then runs roster reset -> closes standby reviewer, NEVER touches joined PM!
  const standbyRev = fx.runCli(["router", "open", "--workspace", fx.wsDir, "--role", "reviewer", "--json"], fx.envSec);
  assert.equal(standbyRev.ok, true);
  const resetRes = fx.runCli(["roster", "reset", "--workspace", fx.wsDir, "--json"], fx.envSec);
  assert.equal(resetRes.ok, true);
  assert.ok(!fx.readState().closedTerminals.includes("term_user_pm"));
  const stAfterReset = fx.runCli(["status", "--workspace", fx.wsDir, "--json"]);
  assert.ok(stAfterReset.result.seats.some((s) => s.current_member?.member_id === pmMemberId && s.current_member?.status === "active"));

  // 11. Joined PM cleanly leaves role -> window stays open, returns to unmanaged!
  // Under ADR 0009, while round worktree_choice is "new", Home Workspace blocks joining as "grill" (ERR_HOME_WORKSPACE_ROLE_FORBIDDEN),
  // allows re-joining as "pm" on Home Workspace, and allows joining "grill" once round switches to "local" (or inside a child wt)!
  const left = fx.runCli(["member", "leave", "--workspace", fx.wsDir, "--json"], fx.envUserPm);
  assert.equal(left.ok, true);
  assert.equal(left.result.left, true);
  assert.equal(left.result.retirement_kind, "joined_left");
  assert.equal(left.result.window_still_open, true);
  assert.ok(!fx.readState().closedTerminals.includes("term_user_pm"));

  const afterLeaveList = fx.runCli(["roster", "list", "--workspace", fx.wsDir, "--json"]);
  assert.ok(afterLeaveList.result.unmanaged.some((u) => u.address === "term_user_pm"));

  // Re-confirm kickoff with worktree_choice="new" (roster reset cleared prior kickoff_confirmation),
  // then verify Home Workspace blocks joining "grill" while still allowing "pm"!
  fx.runCli(
    ["roster", "kickoff-confirm", "--workspace", fx.wsDir, "--worktree-choice", "new", "--phase", "implementation", "--json"],
    fx.envSec
  );

  const blockedHomeGrill = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "grill", "--json"],
    fx.envUserPm,
    { expectFail: true }
  );
  assert.equal(blockedHomeGrill.error.code, "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN");

  // Re-joining as PM on Home Workspace STILL succeeds under "new" mode!
  const rejoinedPm = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "A4-P2-T02", "--json"],
    fx.envUserPm
  );
  assert.equal(rejoinedPm.ok, true);
  assert.equal(rejoinedPm.result.member.role, "pm");
  fx.runCli(["member", "leave", "--workspace", fx.wsDir, "--json"], fx.envUserPm);

  // Under "local" mode, Home Workspace permits joining as grill normally
  fx.runCli(
    ["roster", "kickoff-confirm", "--workspace", fx.wsDir, "--worktree-choice", "local", "--phase", "implementation", "--json"],
    fx.envSec
  );
  const rejoinedGrill = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "grill", "--json"],
    fx.envUserPm
  );
  assert.equal(rejoinedGrill.ok, true);
  assert.equal(rejoinedGrill.result.member.role, "grill");
  assert.equal(rejoinedGrill.result.seat.seat_role_tier, "lead");
});

test("enrolling another already-opened terminal (including inside managed worktree) and native chat, with worktree dispatch and close gate", (t) => {
  const fx = setupFixture({ pack: "mattpocock", allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--json"], fx.envSec);
  const plan = fx.runCli(["roster", "kickoff-plan", "--workspace", fx.wsDir, "--json"]);
  fx.runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", fx.wsDir,
      "--plan-hash", plan.result.plan_hash,
      "--worktree-choice", "new",
      "--base-branch", "dev",
      "--phase", "implementation",
      "--json"
    ],
    fx.envSec
  );

  // Enroll manual pane term_user_pm as PM for t02 (new worktree from dev)
  const pmJoin = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "term_user_pm", "--role", "pm", "--task", "t02", "--worktree-mode", "new", "--base-branch", "dev", "--json"],
    fx.envSec
  );
  assert.equal(pmJoin.ok, true);
  assert.equal(pmJoin.result.self_joined, false);
  assert.equal(pmJoin.result.task_policy.worktree_mode, "new");
  assert.equal(pmJoin.result.task_policy.base_branch, "dev");

  // Open a spawned backend for t02 to lazily create managed worktree wt_t02
  const spawnedBe = fx.runCli(["router", "open", "--workspace", fx.wsDir, "--role", "backend", "--task", "t02", "--json"], fx.envSec);
  assert.equal(spawnedBe.ok, true);
  const childWt = spawnedBe.result.task_worktree;
  assert.ok(childWt?.worktree_id);

  // Close the spawned backend so only our user-opened pane in childWt remains later
  fx.runCli(["member", "close", "--workspace", fx.wsDir, "--member", spawnedBe.result.opened[0].member.member_id, "--json"], fx.envSec);

  // User manually opens a terminal inside the child worktree wt_t02
  const st = fx.readState();
  st.terminals.push({
    handle: "term_child_manual",
    title: "User Child Backend",
    worktreeId: childWt.worktree_id,
    worktreePath: childWt.path,
    executionHostId: "host_local",
    agentIdentity: "codex",
    ptyId: "pty_cm",
    incarnationId: "inc_cm",
    tabId: "tab_cm",
    leafId: "leaf_cm",
    connected: true,
    writable: true
  });
  st.agents.push({
    kind: "terminal",
    agent: "codex",
    orcaSessionId: "sess_cm_1",
    terminalHandle: "term_child_manual",
    tabId: "tab_cm",
    leafId: "leaf_cm",
    worktreeId: childWt.worktree_id,
    worktreePath: childWt.path,
    executionHostId: "host_local"
  });
  fx.writeState(st);

  // Router enrolls the user-opened pane inside childWt as backend for t02
  const childJoin = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "term_child_manual", "--role", "backend", "--task", "t02", "--json"],
    fx.envSec
  );
  assert.equal(childJoin.ok, true);
  assert.equal(childJoin.result.member.worktree_id, childWt.worktree_id);
  assert.equal(childJoin.result.member.worktree_path, childWt.path);

  // ADR 0009: Enrolling a native Chat pane located on the Git Home Workspace as reviewer under "new" mode is blocked!
  const homeChatRevFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "orca_session_id:sess_chat_rev", "--role", "reviewer", "--candidate", "claude", "--json"],
    fx.envSec,
    { expectFail: true }
  );
  assert.equal(homeChatRevFail.error.code, "ERR_HOME_WORKSPACE_ROLE_FORBIDDEN");

  // A native Chat pane opened INSIDE childWt joins cleanly as reviewer (even auto-inheriting task_id="t02"!)
  const stWithChildChat = fx.readState();
  stWithChildChat.agents.push({
    kind: "chat",
    agent: "claude",
    model: "claude-sonnet-4-6",
    orcaSessionId: "sess_child_chat_rev",
    worktreeId: childWt.worktree_id,
    worktreePath: childWt.path,
    executionHostId: "host_local",
    sleeping: false
  });
  fx.writeState(stWithChildChat);

  const chatJoin = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "orca_session_id:sess_child_chat_rev", "--role", "reviewer", "--candidate", "claude", "--json"],
    fx.envSec
  );
  assert.equal(chatJoin.ok, true);
  assert.equal(chatJoin.result.member.surface, "chat");
  assert.equal(chatJoin.result.member.address, "orca_session_id:sess_child_chat_rev");
  assert.equal(chatJoin.result.member.candidate_id, "claude");
  assert.equal(chatJoin.result.member.worktree_id, childWt.worktree_id);
  assert.equal(chatJoin.result.seat.task_id, "t02");

  // Plain shell & Hermes chat are rejected
  const shellFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "term_plain_shell", "--role", "backend", "--json"],
    fx.envSec,
    { expectFail: true }
  );
  assert.equal(shellFail.error.code, "ERR_UNMANAGED_NOT_AGENT");

  const hermesFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--address", "orca_session_id:sess_chat_hermes", "--role", "reviewer", "--json"],
    fx.envSec,
    { expectFail: true }
  );
  assert.equal(hermesFail.error.code, "ERR_HERMES_CHAT_UNSUPPORTED");

  // PM dispatches work to joined child-worktree backend -> scoped to childWt!
  const disp = fx.runCli(
    ["dispatch", "--workspace", fx.wsDir, "--to", childJoin.result.member.member_id, "--task", "t02", "--path", "src/api.ts", "--body", "Work in wt", "--json"],
    fx.envUserPm
  );
  assert.equal(disp.ok, true);
  const childEnv = {
    ORCA_TERMINAL_HANDLE: "term_child_manual",
    ORCA_PANE_KEY: "tab_cm:leaf_cm",
    ORCA_AGENT_SESSION_ID: "sess_cm_1"
  };
  const rcptFile = path.join(fx.tmpRoot, "child-rcpt.txt");
  fs.writeFileSync(
    rcptFile,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_cm_r1\nin_reply_to_packet: ${disp.result.packet_id}\nphase: completed\nwrites_stopped: true\n\nDone.`
  );
  const rep = fx.runCli(["mail", "reply", "--workspace", childWt.path, "--msg-id", disp.result.messageId, "--packet-file", rcptFile, "--json"], childEnv);

  const wtBlocked = fx.runCli(["worktree", "close", "--workspace", fx.wsDir, "--task", "t02", "--json"], fx.envSec, { expectFail: true });
  assert.equal(wtBlocked.error.code, "ERR_WORKTREE_HAS_ACTIVE_MEMBERS");

  // Child joined backend & child chat reviewer detach from childWt cleanly!
  const childLeft = fx.runCli(["member", "leave", "--workspace", childWt.path, "--json"], childEnv);
  assert.equal(childLeft.ok, true);
  assert.equal(childLeft.result.window_still_open, true);
  const childRevLeft = fx.runCli(
    ["member", "leave", "--workspace", childWt.path, "--json"],
    { ORCA_AGENT_SESSION_ID: "sess_child_chat_rev" }
  );
  assert.equal(childRevLeft.ok, true);

  // Now worktree close succeeds!
  const wtClosed = fx.runCli(["worktree", "close", "--workspace", fx.wsDir, "--task", "t02", "--json"], fx.envSec);
  assert.equal(wtClosed.ok, true);
  assert.equal(wtClosed.result.closed, true);
});

test("guardrails: dual-identity prevention, single-PM lock, PM group co-PM, retired spawned chat non-rejoin, and pre-kickoff task policy preservation", (t) => {
  const fx = setupFixture({ pack: "mattpocock", allowMultiPm: false });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  // 1. Joining as router points to router bind
  const secRoleFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "router", "--json"],
    fx.envUserPm,
    { expectFail: true }
  );
  assert.equal(secRoleFail.error.code, "ERR_USE_ROUTER_BIND");

  // 2. Joining an unknown role fails
  const unknownRoleFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "nonexistent_role", "--json"],
    fx.envUserPm,
    { expectFail: true }
  );
  assert.equal(unknownRoleFail.error.code, "ERR_UNKNOWN_ROLE");

  // 3. Joining PM with --worktree-mode new without --base-branch defaults to Home Workspace current branch ("dev") when known,
  // and fails with ERR_BASE_BRANCH_REQUIRED when Home Workspace is on detached HEAD (no branch)!
  const detachedFx = setupFixture({ pack: "mattpocock", allowMultiPm: false });
  t.after(() => fs.rmSync(detachedFx.tmpRoot, { recursive: true, force: true }));
  runGit(detachedFx.wsDir, ["checkout", "--detach", "HEAD"]);
  const detSt = detachedFx.readState();
  detSt.worktrees[0].branch = "HEAD";
  detachedFx.writeState(detSt);
  const missingBase = detachedFx.runCli(
    ["member", "join", "--workspace", detachedFx.wsDir, "--role", "pm", "--task", "t01", "--worktree-mode", "new", "--json"],
    detachedFx.envUserPm,
    { expectFail: true }
  );
  assert.equal(missingBase.error.code, "ERR_BASE_BRANCH_REQUIRED");

  // 4. Joining PM with --task t01 BEFORE kickoff-confirm without --worktree-mode does NOT prematurely lock t01 to local!
  const pmJoin = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"],
    fx.envUserPm
  );
  assert.equal(pmJoin.ok, true);
  assert.equal(pmJoin.result.task_policy, undefined);

  // 5. Active joined PM CANNOT bind as router in the same pane!
  const dualSecFail = fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--json"], fx.envUserPm, { expectFail: true });
  assert.equal(dualSecFail.error.code, "ERR_ALREADY_IN_ROSTER");

  // 6. Active joined PM CANNOT join a second role without leaving first!
  const doubleRoleFail = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "backend", "--json"], fx.envUserPm, { expectFail: true });
  assert.equal(doubleRoleFail.error.code, "ERR_ALREADY_IN_ROSTER");

  // 7. Bind router in term_sec_1 -> active router CANNOT join a business role!
  fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--json"], fx.envSec);
  const secJoinFail = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "backend", "--json"], fx.envSec, { expectFail: true });
  assert.equal(secJoinFail.error.code, "ERR_ROUTER_CANNOT_JOIN_ROLE");

  // 8. Router transfer to an active joined PM is blocked!
  const transferFail = fx.runCli(
    ["router", "transfer", "--workspace", fx.wsDir, "--to-address", "term_user_pm", "--handoff-id", "ho_sec_1", "--approval-ref", "user_ok", "--json"],
    fx.envSec,
    { expectFail: true }
  );
  assert.equal(transferFail.error.code, "ERR_ALREADY_IN_ROSTER");

  // 9. Single-PM enforcement: second pane cannot join as primary PM, CAN join as co-PM for same task (and stays read-only)!
  const secondPmFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"],
    fx.envUser2,
    { expectFail: true }
  );
  assert.equal(secondPmFail.error.code, "ERR_SINGLE_PM_ONLY");

  const coPmJoin = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--seat-tier", "co", "--json"],
    fx.envUser2
  );
  assert.equal(coPmJoin.ok, true);
  assert.equal(coPmJoin.result.seat.seat_role_tier, "co");

  // 10. Confirm kickoff with --worktree-choice new --base-branch dev -> opening backend for t01 lazily creates a new worktree!
  const plan = fx.runCli(["roster", "kickoff-plan", "--workspace", fx.wsDir, "--json"]);
  fx.runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", fx.wsDir,
      "--plan-hash", plan.result.plan_hash,
      "--worktree-choice", "new",
      "--base-branch", "dev",
      "--phase", "implementation",
      "--json"
    ],
    fx.envSec
  );
  const spawnedBe = fx.runCli(["router", "open", "--workspace", fx.wsDir, "--role", "backend", "--task", "t01", "--json"], fx.envSec);
  assert.equal(spawnedBe.ok, true);
  assert.ok(spawnedBe.result.task_worktree?.worktree_id, "t01 should honor round's new worktree choice");

  // 11. Spawned member cannot call member leave
  const beMem = spawnedBe.result.opened[0].member;
  const spawnedLeaveFail = fx.runCli(
    ["member", "leave", "--workspace", spawnedBe.result.task_worktree.path, "--json"],
    { ORCA_TERMINAL_HANDLE: beMem.address, ORCA_PANE_KEY: beMem.pane_key, ORCA_AGENT_SESSION_ID: beMem.orca_session_id },
    { expectFail: true }
  );
  assert.equal(spawnedLeaveFail.error.code, "ERR_SPAWNED_MEMBER_USE_CLOSE");

  // 12. Calling member leave --member <someone_else> fails
  const wrongMemberLeave = fx.runCli(
    ["member", "leave", "--workspace", fx.wsDir, "--member", pmJoin.result.member.member_id, "--json"],
    fx.envUser2,
    { expectFail: true }
  );
  assert.equal(wrongMemberLeave.error.code, "ERR_UNAUTHORIZED");

  // 13. Spawned chat member retired via member close CANNOT rejoin via member join!
  fx.runCli(["setup", "set-role", "--scope", "global", "--pack", "mattpocock", "--role", "reviewer", "--candidate", "claude", "--agent", "claude", "--surface", "chat", "--set-default", "--apply", "--json"]);
  const chatPlan = fx.runCli(["roster", "kickoff-plan", "--workspace", fx.wsDir, "--json"]);
  fx.runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", fx.wsDir,
      "--plan-hash", chatPlan.result.plan_hash,
      "--worktree-choice", "new",
      "--base-branch", "dev",
      "--phase", "implementation",
      "--json"
    ],
    fx.envSec
  );
  const chatRev = fx.runCli(["router", "open", "--workspace", fx.wsDir, "--role", "reviewer", "--surface", "chat", "--json"], fx.envSec);
  assert.equal(chatRev.ok, true);
  const chatMem = chatRev.result.opened[0].member;
  const chatEnv = { ORCA_AGENT_SESSION_ID: chatMem.orca_session_id };
  const stopBody = `writes_frozen: true\ndetached_writers_stopped: true\nretire_member: ${chatMem.member_id}\nretire_gen: ${chatMem.gen}\nretire_epoch: 0\n\nStopped.`;
  const stopSend = fx.runCli(
    ["mail", "quick-send", "--workspace", fx.wsDir, "--to", "router", "--subject", "stop", "--body", stopBody, "--json"],
    chatEnv
  );
  // Extract message ID sent from chatMem to router, and send a raw stop-reply to router via fake-orca state
  const stateNow = fx.readState();
  const stopMsgId = "msg_chat_stop_1";
  stateNow.messages.push({
    id: stopMsgId,
    from_handle: chatMem.address,
    to_handle: "orca_session_id:sess_sec_1",
    type: "status",
    subject: "stop",
    body: stopBody
  });
  fx.writeState(stateNow);
  assert.ok(stopSend.ok);

  const chatClosed = fx.runCli(
    ["member", "close", "--workspace", fx.wsDir, "--member", chatMem.member_id, "--stop-msg-id", stopMsgId, "--json"],
    fx.envSec
  );
  assert.equal(chatClosed.ok, true);
  assert.equal(chatClosed.result.retirement_kind, "chat_logical_retired");

  const rejoinSpawnedFail = fx.runCli(
    ["member", "join", "--workspace", fx.wsDir, "--role", "reviewer", "--json"],
    chatEnv,
    { expectFail: true }
  );
  assert.equal(rejoinSpawnedFail.error.code, "ERR_RETIRED_MEMBER_CANNOT_REJOIN");
});

test("member close and full 5-step handoff on user-opened joined terminal perform logical retirement without ever closing the user window", (t) => {
  const fx = setupFixture({ pack: "mattpocock", allowMultiPm: false });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--json"], fx.envSec);
  const plan = fx.runCli(["roster", "kickoff-plan", "--workspace", fx.wsDir, "--json"]);
  fx.runCli(
    [
      "roster", "kickoff-confirm",
      "--workspace", fx.wsDir,
      "--plan-hash", plan.result.plan_hash,
      "--worktree-choice", "local",
      "--phase", "implementation",
      "--json"
    ],
    fx.envSec
  );

  // Join term_user_pm as PM and term_user_2 as backend
  const pmJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envUserPm);
  const beJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "backend", "--task", "t01", "--json"], fx.envUser2);
  assert.equal(pmJoin.ok, true);
  assert.equal(beJoin.ok, true);
  const beMember = beJoin.result.member;
  const beSeat = beJoin.result.seat;

  // 1. Router calling member close on joined pane without --stop-msg-id fails and NEVER calls terminal close!
  const closeNoStop = fx.runCli(
    ["member", "close", "--workspace", fx.wsDir, "--member", beMember.member_id, "--json"],
    fx.envSec,
    { expectFail: true }
  );
  assert.equal(closeNoStop.error.code, "ERR_JOINED_MEMBER_LOGICAL_RETIRE_REQUIRED");
  assert.equal(fx.readState().closedTerminals.length, 0);

  // 2. Dispatch a task to joined backend, then perform full 5-step handoff to gen-2 managed successor!
  const disp = fx.runCli(
    ["dispatch", "--workspace", fx.wsDir, "--to", beMember.member_id, "--task", "t01", "--path", "src/api.ts", "--body", "Build feature", "--json"],
    fx.envUserPm
  );
  assert.equal(disp.ok, true);

  const hoReq = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--seat", beSeat.seat_id, "--reason", "context_near_limit", "--json"],
    fx.envSec
  );
  assert.equal(hoReq.ok, true);
  const hoId = hoReq.result.handoff.handoff_id;
  const stopPktId = hoReq.result.packet_id;

  // Old joined backend replies with stop receipt + 6 required sections
  const stopMsgId = "msg_ho_stop_joined";
  const st1 = fx.readState();
  st1.messages.push({
    id: stopMsgId,
    from_handle: beMember.mail_sender_address,
    to_handle: "orca_session_id:sess_sec_1",
    type: "status",
    subject: "Re: handoff",
    body: [
      "schema: orca-team/packet/v1",
      "kind: receipt",
      "packet_id: pkt_ho_rcpt_1",
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${stopPktId}`,
      "phase: completed",
      "writes_frozen: true",
      "detached_writers_stopped: true",
      "",
      "## 已完成",
      "- Checked api.ts",
      "## 未完成",
      "- Add export v2",
      "## 已改文件与未提交状态",
      "- 无",
      "## 已停后台写者",
      "- 无",
      "## 已知风险与阻塞",
      "- 无",
      "## 下一步与验证命令",
      "- Update src/api.ts and run tests"
    ].join("\n")
  });
  fx.writeState(st1);

  const savedSnap = fx.runCli(
    ["handoff", "save-snapshot", "--workspace", fx.wsDir, "--handoff-id", hoId, "--source-msg-id", stopMsgId, "--json"],
    fx.envSec
  );
  assert.equal(savedSnap.ok, true);

  // close-old logically retires user's joined terminal WITHOUT calling orca terminal close!
  const closedOld = fx.runCli(
    ["handoff", "close-old", "--workspace", fx.wsDir, "--handoff-id", hoId, "--stop-msg-id", stopMsgId, "--json"],
    fx.envSec
  );
  assert.equal(closedOld.ok, true);
  assert.equal(closedOld.result.stage, "closed_old");
  assert.equal(closedOld.result.retirement_evidence.kind, "joined_logical_retired");
  assert.equal(closedOld.result.retirement_evidence.window_still_open, true);
  assert.ok(!fx.readState().closedTerminals.includes("term_user_2"), "MUST NEVER kill user-opened terminal window");

  // spawn-successor spawns gen-2 managed backend
  const succ = fx.runCli(
    ["handoff", "spawn-successor", "--workspace", fx.wsDir, "--handoff-id", hoId, "--json"],
    fx.envSec
  );
  assert.equal(succ.ok, true);
  const newMember = succ.result.member;
  assert.equal(newMember.gen, 2);

  // Successor replies to handoff_verify
  const verifyMsgId = "msg_ho_verify_gen2";
  const st2 = fx.readState();
  st2.messages.push({
    id: verifyMsgId,
    from_handle: newMember.mail_sender_address,
    to_handle: "orca_session_id:sess_sec_1",
    type: "status",
    subject: "Re: handoff_verify",
    body: [
      "schema: orca-team/packet/v1",
      "kind: receipt",
      "packet_id: pkt_ho_v_1",
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${succ.result.verify_packet_id}`,
      "phase: completed",
      "handoff_verified: true",
      "pending_item: Add export v2 in src/api.ts",
      "next_step: Update src/api.ts and run tests",
      "",
      "Verified snapshot."
    ].join("\n")
  });
  fx.writeState(st2);

  const completed = fx.runCli(
    ["handoff", "complete", "--workspace", fx.wsDir, "--handoff-id", hoId, "--verify-msg-id", verifyMsgId, "--json"],
    fx.envSec
  );
  assert.equal(completed.ok, true);
  assert.equal(completed.result.new_member.status, "active");
  assert.deepEqual(completed.result.handoff.source_packet_ids, [disp.result.packet_id]);
  assert.equal(completed.result.transferred_claims, undefined);

  const pmStopMsgId = "msg_pm_stop_1";
  const st4 = fx.readState();
  st4.messages.push({
    id: pmStopMsgId,
    from_handle: pmJoin.result.member.mail_sender_address,
    to_handle: "orca_session_id:sess_sec_1",
    type: "status",
    subject: "stop",
    body: `writes_frozen: true\ndetached_writers_stopped: true\nretire_member: ${pmJoin.result.member.member_id}\nretire_gen: 1\nretire_epoch: 0\n\nStopped.`
  });
  fx.writeState(st4);

  const pmRetired = fx.runCli(
    ["member", "close", "--workspace", fx.wsDir, "--member", pmJoin.result.member.member_id, "--stop-msg-id", pmStopMsgId, "--json"],
    fx.envSec
  );
  assert.equal(pmRetired.ok, true);
  assert.equal(pmRetired.result.retirement_kind, "joined_logical_retired");
  assert.equal(pmRetired.result.window_still_open, true);
  assert.ok(!fx.readState().closedTerminals.includes("term_user_pm"), "MUST NEVER kill user-opened PM terminal window");
});

test("CLI reboot recovery: router takeover + same-pane PM auto-reclaim + cross-pane joined grill reclaim + dead joined cleanup", () => {
  const fx = setupFixture({ pack: "mattpocock" });

  // Add an antigravity PM pane and two hand-opened grill panes to initial host state.
  const initSt = fx.readState();
  const wtId = initSt.worktrees[0].worktreeId;
  const realWs = initSt.worktrees[0].path;
  initSt.terminals.push(
    {
      handle: "term_pm_old",
      title: "pm",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "antigravity",
      ptyId: "pty_pm_1",
      incarnationId: "inc_pm_old",
      tabId: "tab_pm_1",
      leafId: "leaf_pm_1",
      connected: true,
      writable: true
    },
    {
      handle: "term_grill_old_1",
      title: "grill-1",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "antigravity",
      ptyId: "pty_grill_1",
      incarnationId: "inc_grill_old_1",
      tabId: "tab_g1",
      leafId: "leaf_g1",
      connected: true,
      writable: true
    },
    {
      handle: "term_grill_old_2",
      title: "grill-2",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "codex",
      ptyId: "pty_grill_2",
      incarnationId: "inc_grill_old_2",
      tabId: "tab_g2",
      leafId: "leaf_g2",
      connected: true,
      writable: true
    }
  );
  initSt.agents.push(
    { kind: "terminal", agent: "antigravity", worktreeId: wtId, paneKey: "tab_pm_1:leaf_pm_1", orcaSessionId: "sess_pm_old" },
    { kind: "terminal", agent: "antigravity", worktreeId: wtId, paneKey: "tab_g1:leaf_g1", orcaSessionId: "sess_g1_old" },
    { kind: "terminal", agent: "codex", worktreeId: wtId, paneKey: "tab_g2:leaf_g2", orcaSessionId: "sess_g2_old" }
  );
  fx.writeState(initSt);

  assert.equal(fx.runCli(["router", "bind", "--workspace", fx.wsDir, "--pack", "mattpocock", "--json"], fx.envSec).ok, true);

  const envPmOld = {
    ...fx.envSec,
    ORCA_TERMINAL_HANDLE: "term_pm_old",
    ORCA_PANE_KEY: "tab_pm_1:leaf_pm_1",
    ORCA_TAB_ID: "tab_pm_1",
    ORCA_AGENT_SESSION_ID: "sess_pm_old"
  };
  const pmJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--worktree-mode", "local", "--json"], envPmOld);
  assert.equal(pmJoin.ok, true);
  const pmId = pmJoin.result.member.member_id;
  const pmSeatId = pmJoin.result.seat.seat_id;

  const grill1Join = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "grill", "--worktree-mode", "local", "--address", "term_grill_old_1", "--json"], fx.envSec);
  assert.equal(grill1Join.ok, true);
  const grill1Id = grill1Join.result.member.member_id;

  const grill2Join = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "grill", "--worktree-mode", "local", "--address", "term_grill_old_2", "--json"], fx.envSec);
  assert.equal(grill2Join.ok, true);
  const grill2Id = grill2Join.result.member.member_id;

  // Simulate OS reboot:
  // - Router pane gets a new handle/incarnation
  // - PM pane is restored in-place (same ptyId + tabId:leafId, new handle, new incarnationId, new orcaSessionId from agy --resume)
  // - Grill-1 pane was closed and reopened in a brand-new tab with agy --resume
  // - Grill-2 pane was permanently closed (never reopened)
  const rebootSt = fx.readState();
  rebootSt.terminals = [
    {
      handle: "term_sec_rebooted",
      title: "router",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "claude",
      ptyId: "pty_sec",
      incarnationId: "inc_sec_rebooted",
      tabId: "tab_sec",
      leafId: "leaf_sec",
      connected: true,
      writable: true
    },
    {
      handle: "term_pm_rebooted",
      title: "pm",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "antigravity",
      ptyId: "pty_pm_1",
      incarnationId: "inc_pm_rebooted",
      tabId: "tab_pm_1",
      leafId: "leaf_pm_1",
      connected: true,
      writable: true
    },
    {
      handle: "term_grill_brand_new",
      title: "new-tab",
      worktreeId: wtId,
      worktreePath: realWs,
      executionHostId: "host_local",
      agentIdentity: "antigravity",
      ptyId: "pty_grill_brand_new",
      incarnationId: "inc_grill_brand_new",
      tabId: "tab_g_new",
      leafId: "leaf_g_new",
      connected: true,
      writable: true
    }
  ];
  rebootSt.agents = [
    { kind: "terminal", agent: "claude", worktreeId: wtId, paneKey: "tab_sec:leaf_sec", orcaSessionId: "sess_sec_rebooted" },
    { kind: "terminal", agent: "antigravity", worktreeId: wtId, paneKey: "tab_pm_1:leaf_pm_1", orcaSessionId: "sess_pm_resumed" },
    { kind: "terminal", agent: "antigravity", worktreeId: wtId, paneKey: "tab_g_new:leaf_g_new", orcaSessionId: "sess_g1_resumed" }
  ];
  fx.writeState(rebootSt);

  const envSecNew = {
    ...fx.envSec,
    ORCA_TERMINAL_HANDLE: "term_sec_rebooted",
    ORCA_PANE_KEY: "tab_sec:leaf_sec",
    ORCA_TAB_ID: "tab_sec",
    ORCA_AGENT_SESSION_ID: "sess_sec_rebooted"
  };
  const envPmNew = {
    ...fx.envSec,
    ORCA_TERMINAL_HANDLE: "term_pm_rebooted",
    ORCA_PANE_KEY: "tab_pm_1:leaf_pm_1",
    ORCA_TAB_ID: "tab_pm_1",
    ORCA_AGENT_SESSION_ID: "sess_pm_resumed"
  };
  const envGrillNew = {
    ...fx.envSec,
    ORCA_TERMINAL_HANDLE: "term_grill_brand_new",
    ORCA_PANE_KEY: "tab_g_new:leaf_g_new",
    ORCA_TAB_ID: "tab_g_new",
    ORCA_AGENT_SESSION_ID: "sess_g1_resumed"
  };

  // 1. Router takeover succeeds.
  const took = fx.runCli(["router", "takeover", "--workspace", fx.wsDir, "--approval-ref", "用户确认重启后接管router", "--json"], envSecNew);
  assert.equal(took.ok, true);

  // 2. Reconcile marks offline seats unverified and detects PM's same-pane reclaim candidate.
  const rec = fx.runCli(["roster", "reconcile", "--workspace", fx.wsDir, "--json"], envSecNew);
  assert.equal(rec.ok, true);
  assert.equal(rec.result.reclaim_candidates.length, 1);
  assert.equal(rec.result.reclaim_candidates[0].member_id, pmId);
  assert.equal(rec.result.reclaim_candidates[0].candidate_address, "term_pm_rebooted");

  // 3. Restored PM self-reclaims with zero extra flags (same-pane auto-match).
  const pmReclaimed = fx.runCli(["member", "reclaim", "--workspace", fx.wsDir, "--json"], envPmNew);
  assert.equal(pmReclaimed.ok, true);
  assert.equal(pmReclaimed.result.reclaimed, true);
  assert.equal(pmReclaimed.result.reclaim_reason, "same_pane_restart");
  assert.equal(pmReclaimed.result.member.member_id, pmId);
  assert.equal(pmReclaimed.result.seat.seat_id, pmSeatId);
  assert.equal(pmReclaimed.result.member.address, "term_pm_rebooted");
  assert.equal(pmReclaimed.result.member.status, "active");

  // 4. Permanently closed joined grill-2 can be cleaned via member close --dead without closing any host window!
  const deadGrill2 = fx.runCli(["member", "close", "--workspace", fx.wsDir, "--dead", "--member", grill2Id, "--json"], envSecNew);
  assert.equal(deadGrill2.ok, true);
  assert.equal(deadGrill2.result.retirement_kind, "joined_window_already_closed");
  assert.deepEqual(fx.readState().closedTerminals, []);

  // 5. Reopened grill-1 in a brand-new tab reclaims via --role grill + --approval-ref!
  const grillNoApproval = fx.runCli(["member", "reclaim", "--workspace", fx.wsDir, "--role", "grill", "--json"], envGrillNew, { expectFail: true });
  assert.equal(grillNoApproval.ok, false);
  assert.equal(grillNoApproval.error.code, "ERR_MISSING_APPROVAL");

  const grillReclaimed = fx.runCli(
    ["member", "reclaim", "--workspace", fx.wsDir, "--role", "grill", "--approval-ref", "用户确认新标签页恢复原grill", "--json"],
    envGrillNew
  );
  assert.equal(grillReclaimed.ok, true);
  assert.equal(grillReclaimed.result.reclaimed, true);
  assert.equal(grillReclaimed.result.member.member_id, grill1Id);
  assert.equal(grillReclaimed.result.member.origin, "joined");
  assert.equal(grillReclaimed.result.member.address, "term_grill_brand_new");

  // 6. Help text works.
  const help = fx.runCli(["member", "reclaim", "--help", "--json"], envSecNew);
  assert.equal(help.ok, true);
  assert.match(help.usage, /member reclaim/);
});
