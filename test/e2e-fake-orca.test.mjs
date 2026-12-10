import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parsePacket } from "../skills/orca-team/lib/protocol/packet.mjs";
import { ENVELOPE_BANNER, extractInnerBody } from "../skills/orca-team/lib/protocol/envelope.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "skills", "orca-team", "scripts", "orca-team.mjs");

function createOfficialSchemaFakeOrca(rootDir, wsDir) {
  const statePath = path.join(rootDir, "fake-orca-state.json");
  const logPath = path.join(rootDir, "fake-orca-log.ndjson");
  const binPath = path.join(rootDir, "fake-orca-ide.mjs");
  const realWs = fs.realpathSync(wsDir);
  const worktreeId = `repo_demo::${realWs}`;
  const worktreeAddr = `id:${worktreeId}`;

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      nextTerm: 2,
      nextMsg: 1,
      installationId: "inst_v290_e2e",
      holdNextSend: false,
      failNextReply: null,
      worktrees: [
        {
          workspaceKind: "git-worktree",
          worktreeId,
          repoId: "repo_demo",
          worktreePath: realWs,
          isMainWorktree: true,
          hostId: "host_local_test",
          identity: { key: "wt2:host_local_test:wt_demo_1" },
          address: { environment: "local", worktree: worktreeAddr }
        }
      ],
      terminals: [
        {
          handle: "term_sec_1",
          worktreeId,
          worktreePath: realWs,
          executionHostId: "host_local_test",
          agentIdentity: "claude",
          ptyId: "pty_sec_1",
          incarnationId: "inc_sec_1",
          tabId: "tab_1",
          leafId: "leaf_1",
          connected: true
        }
      ],
      agents: [],
      messages: [
        {
          id: "msg_foreign_other_ws",
          type: "status",
          from_handle: "term_other_sender",
          to_handle: "term_other_ws_recipient",
          subject: "foreign",
          body: "Secret message belonging to another workspace mailbox."
        }
      ]
    }, null, 2)
  );

  const script = `#!/usr/bin/env node
import fs from "node:fs";
import crypto from "node:crypto";
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");

function save() {
  const tmp = statePath + "." + process.pid + "." + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}
function argVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

const cmd = args[0];
const sub = args[1];

if (cmd === "status") {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  console.log(JSON.stringify({
    ok: true,
    result: {
      app: { running: true },
      runtime: { state: "running", runtimeId: "ephemeral_rt_99" },
      ...(inj ? { caller: { live: true, orcaSessionId: inj } } : {})
    }
  }));
  process.exit(0);
}
if (cmd === "worktree" && sub === "ps") {
  console.log(JSON.stringify({ ok: true, result: { installationId: state.installationId, totalCount: state.worktrees.length, truncated: false, worktrees: state.worktrees } }));
  process.exit(0);
}
if (cmd === "worktree" && sub === "create") {
  if (!argVal("--name")) { console.error("missing --name"); process.exit(2); }
  if (args.includes("--no-parent") && args.includes("--parent-worktree")) { console.error("mutually exclusive"); process.exit(2); }
  if (argVal("--setup") !== "skip") { console.error("expected --setup skip"); process.exit(2); }
  if (args.includes("--agent") || args.includes("--activate") || args.includes("--run-hooks")) { console.error("forbidden flag"); process.exit(2); }
  console.log(JSON.stringify({ ok: true, result: { worktree: { name: argVal("--name"), branch: argVal("--branch") || argVal("--name"), path: "/tmp/new-wt" } } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "show") {
  const h = argVal("--terminal");
  const found = state.terminals.find((t) => t.handle === h);
  if (!found) {
    console.log(JSON.stringify({ ok: false, error: { code: "terminal_not_found", message: "missing" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { terminal: found } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "list") {
  console.log(JSON.stringify({ ok: true, result: { terminals: state.terminals } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "list") {
  console.log(JSON.stringify({ ok: true, result: { agents: state.agents } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "installed") {
  console.log(JSON.stringify({ ok: true, result: { agents: [{ id: "claude" }, { id: "codex" }, { id: "antigravity" }] } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "launch") {
  if (args.includes("--focus")) { console.error("forbidden --focus"); process.exit(2); }
  if (args.includes("--body-file")) { console.error("agent launch has no --body-file"); process.exit(2); }
  if (state.failLaunchAt === state.nextTerm) {
    console.log(JSON.stringify({ ok: false, error: { code: "agent_not_available", message: "Second launch refused by the fixture." } }));
    process.exit(1);
  }
  const n = state.nextTerm++;
  const wt = state.worktrees[0];
  const agent = argVal("--agent");
  const requested = argVal("--surface");
  const surface = requested ?? state.defaultSurfaceByAgent?.[agent] ?? "terminal";
  if (surface === "chat") {
    const sessionId = "sess_chat_" + n;
    state.agents.push({ kind: "chat", agent, orcaSessionId: sessionId, worktreeId: wt.worktreeId });
    save();
    console.log(JSON.stringify({ ok: true, result: {
      worktreeId: wt.worktreeId, operationId: "op_launch_" + n,
      outcome: { kind: "structured", sessionId, handle: "orca_session_id:" + sessionId },
      receipt: { mode: "structured", detail: requested ? "explicit" : "default" },
      prompt: argVal("--prompt") ? { outcome: "journaled" } : undefined
    } }));
    process.exit(0);
  }
  if (surface !== "terminal") { console.error("unknown surface"); process.exit(2); }
  const handle = "term_w_" + n;
  const t = {
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    executionHostId: "host_local_test",
    agentIdentity: agent,
    ptyId: "pty_" + n,
    incarnationId: "inc_" + n,
    tabId: "tab_" + n,
    leafId: "leaf_" + n,
    connected: true
  };
  state.terminals.push(t);
  save();
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktreeId: wt.worktreeId,
      operationId: "op_launch_" + n,
      outcome: { kind: "terminal", handle, paneKey: t.tabId + ":" + t.leafId },
      receipt: { mode: "terminal", detail: requested ? "explicit" : "default" },
      prompt: argVal("--prompt") ? { outcome: "handed-to-terminal" } : undefined
    }
  }));
  process.exit(0);
}
if (cmd === "chat" && sub === "rename") {
  const chat = state.agents.find(a => a.kind === "chat" && a.orcaSessionId === argVal("--session"));
  if (!chat) { console.error("chat not found"); process.exit(1); }
  chat.title = argVal("--name");
  save();
  console.log(JSON.stringify({ ok: true, result: { applied: true, name: chat.title } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "rename") {
  console.log(JSON.stringify({ ok: true, result: { rename: { handle: argVal("--terminal"), tabId: "tab_1", title: argVal("--title") } } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "close") {
  if (args.includes("--worktree") || args.includes("--tab") || args.includes("--all")) {
    console.error("terminal close forbids --worktree/--tab/--all");
    process.exit(2);
  }
  const h = argVal("--terminal");
  state.terminals = state.terminals.filter((t) => t.handle !== h);
  save();
  console.log(JSON.stringify({ ok: true, result: { close: { handle: h, ptyKilled: true } } }));
  process.exit(0);
}
function resolveFakeSender() {
  // Mirrors official Orca cli/orchestration/identity/terminal-identity.js:21 & agent-session-caller-env.js:84
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  if (inj) {
    const h = process.env.ORCA_TERMINAL_HANDLE || "";
    return /^wrk_/.test(h) ? h : ("orca_session_id:" + inj);
  }
  return process.env.ORCA_TERMINAL_HANDLE || "unknown";
}
if (cmd === "orchestration" && sub === "send") {
  const subj = argVal("--subject");
  if (!subj || !subj.trim()) { console.error("empty --subject"); process.exit(2); }
  const type = argVal("--type");
  if (type === "worker_done" || type === "heartbeat") { console.error("forbidden mail type"); process.exit(2); }
  const id = "msg_" + (state.nextMsg++);
  const body = argVal("--body-file") ? fs.readFileSync(argVal("--body-file"), "utf8") : (argVal("--body") || "");
  const from = resolveFakeSender();
  state.messages.push({ id, type, from_handle: from, to_handle: argVal("--to"), subject: subj, body, read: 0 });
  const warnings = [];
  if (state.holdNextSend) {
    warnings.push({ code: "recipient_delivery_held", message: "Queued. Recipient terminal is busy." });
    state.holdNextSend = false;
  }
  save();
  if (args.includes("--full")) {
    console.log(JSON.stringify({ ok: true, result: { message: { id }, warnings } }));
  } else {
    console.log(JSON.stringify({ ok: true, result: { messageId: id, warnings: warnings.map((w) => w.message) } }));
  }
  process.exit(0);
}
if (cmd === "orchestration" && sub === "reply") {
  if (state.failNextReply) {
    const failCfg = state.failNextReply;
    state.failNextReply = null;
    save();
    console.log(JSON.stringify({
      ok: false,
      error: {
        code: failCfg.code || "delivery_unknown",
        message: failCfg.message || "Reply outcome unknown",
        data: { orchestrationRequestId: failCfg.orchestrationRequestId || null }
      }
    }));
    process.exit(1);
  }
  const origId = argVal("--id");
  const orig = state.messages.find((m) => m.id === origId);
  if (!orig) {
    console.log(JSON.stringify({ ok: false, error: { code: "message_not_found", message: "missing" } }));
    process.exit(1);
  }
  const id = "msg_" + (state.nextMsg++);
  const body = argVal("--body-file") ? fs.readFileSync(argVal("--body-file"), "utf8") : (argVal("--body") || "");
  const from = resolveFakeSender();
  state.messages.push({ id, type: "status", from_handle: from, to_handle: orig.from_handle, subject: "Re: " + orig.subject, body, read: 0 });
  save();
  if (args.includes("--full")) {
    console.log(JSON.stringify({ ok: true, result: { message: { id }, warnings: [] } }));
  } else {
    console.log(JSON.stringify({ ok: true, result: { messageId: id } }));
  }
  process.exit(0);
}
function resolveFakeCallerMailboxes() {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  const h = process.env.ORCA_TERMINAL_HANDLE ? process.env.ORCA_TERMINAL_HANDLE.trim() : null;
  const set = new Set();
  if (inj) set.add("orca_session_id:" + inj);
  if (h) set.add(h);
  return set;
}
if (cmd === "orchestration" && sub === "check") {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  const explicitTerm = argVal("--terminal");
  // Mirrors real Orca v1.4.290 session-caller-flags.js:
  // explicit --terminal is FENCED when ORCA_AGENT_SESSION_ID is injected and does not equal caller's session address (orca_session_id:<id>).
  if (inj && explicitTerm && explicitTerm !== ("orca_session_id:" + inj)) {
    console.log(JSON.stringify({ ok: false, error: { code: "consumer_fenced", message: "Conflicting --terminal when ORCA_AGENT_SESSION_ID is injected." } }));
    process.exit(1);
  }
  const mailboxes = explicitTerm ? new Set([explicitTerm]) : resolveFakeCallerMailboxes();
  const rows = state.messages.filter((m) => mailboxes.has(m.to_handle) && (args.includes("--all") || m.read === 0));
  if (!args.includes("--peek") && !args.includes("--all")) {
    for (const m of rows) m.read = 1;
    save();
  }
  console.log(JSON.stringify({
    ok: true,
    result: {
      messages: rows.map((m) => ({
        id: m.id,
        type: m.type,
        from: m.from_handle,
        ...(args.includes("--full") ? { to: m.to_handle } : {}),
        subject: m.subject,
        body: m.body
      }))
    }
  }));
  process.exit(0);
}
if (cmd === "orchestration" && sub === "inbox") {
  // Mirrors real Orca v1.4.290 cli/specs/orchestration.js:129-132:
  // inbox --terminal is a target filter (ALLOWED even when ORCA_AGENT_SESSION_ID is injected!),
  // whereas omitting --terminal returns ALL messages across ALL mailboxes on the host!
  const explicitTerm = argVal("--terminal");
  const rows = explicitTerm
    ? state.messages.filter((m) => m.to_handle === explicitTerm)
    : state.messages;
  console.log(JSON.stringify({ ok: true, result: { count: rows.length, messages: rows } }));
  process.exit(0);
}
console.error("Unhandled fake orca command:", args.join(" "));
process.exit(2);
`;

  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return { binPath, statePath, logPath, worktreeAddr };
}

// Only the fixture decides which Orca installation and terminal a child sees.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ORCA_")));

function cliOutput(args, env) {
  return execFileSync(process.execPath, [CLI_SCRIPT, ...args], {
    encoding: "utf8", stdio: "pipe", env: { ...childEnv, ...env }
  });
}

function runCli(args, env) {
  return JSON.parse(cliOutput(args, env));
}

function expectCliError(args, env, code) {
  assert.throws(() => runCli(args, env), err => {
    assert.equal(JSON.parse(err.stderr).error.code, code, String(err.stderr));
    return true;
  });
}

function nativeMail(binPath, env, args) {
  return JSON.parse(execFileSync(binPath, ["orchestration", ...args, "--json"], {
    encoding: "utf8", env: { ...childEnv, ...env }
  })).result;
}

function memberEnv(secEnv, member) {
  return { ...secEnv, ORCA_TERMINAL_HANDLE: member.address, ORCA_PANE_KEY: member.pane_key };
}

function hostCalls(logPath) {
  return fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function assertStandby(launch, { seat_id, member_id, gen, role }, pack, isHandoff = false) {
  const promptIndex = launch.indexOf("--prompt");
  assert.notEqual(promptIndex, -1);
  const lines = launch[promptIndex + 1].trimEnd().split("\n");
  assert.ok(lines.length <= 6);
  assert.match(lines[0], /orca-team.*待命/);
  const identity = JSON.parse(lines[1]);
  assert.deepEqual([identity.seat, identity.member, identity.gen, identity.role, identity.pack], [seat_id, member_id, gen, role, pack]);
  assert.match(lines.at(-1), /不读取项目代码.*不开始工作/);
  if (isHandoff) assert.match(lines.at(-1), /handoff_verify/);
  assert.doesNotMatch(launch[promptIndex + 1], /\[Role Instructions\]|^## |schema: orca-team|kind: handoff_verify/m);
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-e2e-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const wsDir = path.join(root, "demo-ws");
  fs.mkdirSync(homeDir);
  fs.mkdirSync(wsDir);
  const host = createOfficialSchemaFakeOrca(root, wsDir);
  const secEnv = { HOME: homeDir, ORCA_CLI_COMMAND: host.binPath, ORCA_TERMINAL_HANDLE: "term_sec_1", ORCA_PANE_KEY: "tab_1:leaf_1" };
  runCli(["setup", "init", "--scope", "workspace", "--workspace", wsDir, "--apply"], secEnv);
  return { root, homeDir, wsDir, secEnv, ...host };
}

test("configured chat and CLI launches override host preferences; omitted and auto follow the host", t => {
  const { wsDir, secEnv, statePath, logPath } = createFixture(t);
  const run = args => runCli([...args, "--workspace", wsDir, "--json"], secEnv).result;
  const host = JSON.parse(fs.readFileSync(statePath, "utf8"));
  host.defaultSurfaceByAgent = { claude: "terminal", codex: "chat" };
  fs.writeFileSync(statePath, JSON.stringify(host));
  run(["setup", "set-role", "--scope=workspace", "--role=backend", "--candidate=claude", "--agent=claude",
    "--surface=chat", "--set-default", "--apply"]);
  run(["setup", "set-role", "--scope=workspace", "--role=frontend", "--candidate=codex", "--surface=cli", "--apply"]);
  const file = path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const before = fs.readFileSync(file, "utf8");
  const form = run(["setup", "form", "--pack=mattpocock"]);
  assert.equal(form.active_pack, "mattpocock");
  assert.ok(form.roles.some(role => role.role === "grill"));
  assert.ok(form.roles.every(role => role.default_active === false));
  assert.match(form.markdown_form, /跟随 Orca/);

  run(["secretary", "bind"]);
  run(["roster", "kickoff-confirm", "--phase=all", "--worktree-choice=local"]);
  const chat = run(["secretary", "open", "--role=backend"]).opened[0];
  const cli = run(["member", "spawn", "--role=frontend"]);
  const inherited = run(["member", "spawn", "--role=reviewer", "--candidate=codex"]);
  run(["roster", "kickoff-confirm", "--schedule-json", JSON.stringify({ frontend: { candidate: "codex", agent: "codex", surface: "auto" } })]);
  const reset = run(["secretary", "open", "--role=frontend", "--surface=auto"]).opened[0];
  const launched = [chat, cli, inherited, reset];
  assert.deepEqual(launched.map(item => item.member.surface), ["chat", "terminal", "chat", "chat"]);
  for (const item of [chat, inherited, reset]) {
    assert.equal(item.display_synced, true);
    assert.equal(item.member.address, "orca_session_id:" + item.member.orca_session_id);
  }
  assert.match(cli.member.address, /^term_/);
  const calls = hostCalls(logPath);
  const launches = calls.filter(args => args[0] === "agent" && args[1] === "launch");
  assert.deepEqual(launches.map(args => args.includes("--surface") ? args[args.indexOf("--surface") + 1] : null),
    ["chat", "terminal", null, null]);
  assert.equal(calls.filter(args => args[0] === "chat" && args[1] === "rename").length, 3);
  const roster = run(["roster", "list"]);
  for (const { member } of launched) {
    const actual = roster.seats.find(seat => seat.current_member_id === member.member_id).current_member;
    assert.equal(actual.surface, member.surface);
    assert.equal(actual.address, member.address);
    assert.equal(actual.live_on_host, true);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a round records its members and surfaces in the temporary home without changing routing or earlier history", t => {
  const { wsDir, secEnv, homeDir } = createFixture(t);
  const run = args => runCli([...args, "--workspace", wsDir, "--json"], secEnv).result;
  run(["setup", "init", "--scope=workspace", "--pack=mattpocock", "--apply"]);
  run(["setup", "set-role", "--scope=workspace", "--pack=mattpocock", "--role=grill", "--candidate=codex",
    "--model=gpt-6.2-astra", "--effort=high", "--surface=chat", "--apply"]);
  const file = path.join(wsDir, ".agents", "orca-team", "orchestrations", "mattpocock", "routing.json");
  const routing = fs.readFileSync(file, "utf8");
  run(["secretary", "bind", "--title=准备轮"]);
  run(["roster", "kickoff-confirm", "--phase=all", "--worktree-choice=local"]);
  const before = run(["member", "spawn", "--role=backend", "--name=准备员"]);
  const next = run(["round", "start", "--pack=mattpocock", "--title=访谈轮"]);
  const { round_id: roundId } = next.round;
  assert.equal(run(["setup", "form"]).active_pack, "mattpocock");
  const log = next.session_log_path;
  assert.equal(path.dirname(log), path.join(fs.realpathSync(homeDir), ".agents", "orca-team", "session"));
  assert.notEqual(log, before.session_log_path);
  const firstRoundText = fs.readFileSync(before.session_log_path, "utf8");
  assert.match(firstRoundText, /准备员/);
  const initial = fs.readFileSync(log, "utf8");
  assert.match(initial, /访谈轮/);
  assert.match(initial, /\| 身份 \| 模式 \| 显示名 \| Agent \| 模型 \| 思考等级 \| 载体 \| 会话 ID \| 地址 \| 状态 \|/);

  run(["roster", "kickoff-confirm", "--pack=mattpocock", "--phase=design", "--worktree-choice=local"]);
  const opened = run(["secretary", "open", "--role=grill"]);
  const member = opened.opened[0].member;
  assert.equal(opened.round_id, roundId);
  assert.equal(opened.session_log_path, log);
  assert.equal(opened.pack_id, "mattpocock");
  const lines = fs.readFileSync(log, "utf8").split("\n");
  const row = lines.find(line => line.startsWith("| grill") && line.includes(member.address));
  assert.ok(row, "the new round contains the launched chat");
  assert.deepEqual(row.split("|").slice(2, -1).map(cell => cell.trim()),
    ["mattpocock", opened.opened[0].seat.display_name, "codex", "gpt-6.2-astra", "high",
      "chat", member.orca_session_id, member.address, "active"]);
  run(["roster", "kickoff-confirm", "--pack=mattpocock", "--phase=implementation",
    "--schedule-json", JSON.stringify({ backend: { candidate: "codex", agent: "codex", surface: "terminal" } })]);
  const worker = run(["member", "spawn", "--role=backend", "--surface=cli"]);
  run(["member", "close", "--member", worker.member.member_id]);
  assert.ok(fs.readFileSync(log, "utf8").split("\n").some(line => line.includes(worker.member.address) && line.includes("retired")));
  assert.ok(!lines.some(line => line.includes("准备员")));
  assert.equal(fs.readFileSync(before.session_log_path, "utf8"), firstRoundText);
  run(["handoff", "prepare", "--seat", before.seat.seat_id, "--reason=交接准备工作"]);
  assert.ok(fs.readFileSync(before.session_log_path, "utf8").split("\n").some(line =>
    line.includes(before.member.address) && line.includes("pending_handoff")));
  assert.equal(run(["round", "list"]).active_round_id, roundId);
  assert.equal(fs.readFileSync(file, "utf8"), routing);
});

test("a PM dispatches a writer, the successor verifies native handoff mail, and the PM releases the completed claim", t => {
  const { root, homeDir, wsDir, secEnv, binPath, statePath, logPath } = createFixture(t);
  const wsRoutingPath = path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const wsRouting = JSON.parse(fs.readFileSync(wsRoutingPath, "utf8"));
  wsRouting.roles.backend.candidates["agy"] = { enabled: true, agent: "antigravity", model: "gemini-4-neon-xhigh", surface: "terminal" };
  fs.writeFileSync(wsRoutingPath, JSON.stringify(wsRouting, null, 2));

  // Bare ORCA_TERMINAL_HANDLE without ORCA_PANE_KEY MUST be rejected by CLI!
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "secretary", "bind", "--workspace", wsDir], {
      env: { ...childEnv, HOME: homeDir, ORCA_CLI_COMMAND: binPath, ORCA_TERMINAL_HANDLE: "term_sec_1" },
      stdio: "pipe"
    })
  );

  // 2. Secretary self-binds with cross-verified ORCA_PANE_KEY and confirms kickoff table
  const bindRes = runCli(["secretary", "bind", "--workspace", wsDir], secEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--phase=all", "--worktree-choice=local"], secEnv);
  assert.equal(bindRes.result.secretary.address, "term_sec_1");

  // 3. Spawn seat A (codex) & seat B (antigravity) under same role `backend`
  const spawnA = runCli(["member", "spawn", "--workspace", wsDir, "--role", "backend", "--candidate", "codex", "--task", "task_demo", "--name", "后端-A"], secEnv);
  const spawnB = runCli(["member", "spawn", "--workspace", wsDir, "--role", "backend", "--candidate", "agy", "--task", "task_demo", "--name", "后端-B"], secEnv);
  assert.equal(spawnA.result.member.status, "active");
  assert.equal(spawnB.result.member.status, "active");

  const pm = runCli(["member", "spawn", "--workspace", wsDir, "--role", "pm", "--task", "task_demo"], secEnv).result.member;
  const pmEnv = memberEnv(secEnv, pm);

  // 4. Acquire write claim for seat A on demo-a.txt, build immutable packet with skill `tdd`, send mail with simulated recipient_delivery_held!
  const originalClaim = runCli([
    "claim", "acquire", "--workspace", wsDir,
    "--packet-id", "pkt_demo_1", "--to", spawnA.result.member.member_id, "--task", "task_demo", "--path", "demo-a.txt"
  ], pmEnv);

  assert.equal(originalClaim.result.issued_by_member_id, pm.member_id);
  const bodyFile = path.join(root, "body1.txt");
  const pktFile = path.join(root, "pkt1.txt");
  fs.writeFileSync(bodyFile, "Write demo-a.txt line 1.");

  // packet build --out MUST refuse writing inside protected .agents/orca-team/ directory!
  assert.throws(() =>
    execFileSync(process.execPath, [
      CLI_SCRIPT, "packet", "build", "--workspace", wsDir,
      "--kind", "dispatch", "--packet-id", "pkt_prot_bad",
      "--body-file", bodyFile, "--out", path.join(wsDir, ".agents", "orca-team", "evil.txt")
    ], { env: { ...childEnv, ...pmEnv }, stdio: "pipe" })
  );

  const built1 = runCli([
    "packet", "build", "--workspace", wsDir,
    "--kind", "dispatch", "--packet-id", "pkt_demo_1", "--task", "task_demo",
    "--seat", spawnA.result.seat.seat_id, "--to-role", "backend",
    "--to-member", spawnA.result.member.member_id, "--to-gen", "1",
    "--to-address", spawnA.result.member.address,
    "--active-skills-mode", "append", "--skill", "tdd",
    "--write-claim-id", "pkt_demo_1", "--write-scope", "demo-a.txt",
    "--body-file", bodyFile, "--out", pktFile
  ], pmEnv);
  const sealedOrchSha1 = built1.result.orchestration.sha256;

  // packet build --out MUST refuse overwriting an existing file!
  assert.throws(() =>
    execFileSync(process.execPath, [
      CLI_SCRIPT, "packet", "build", "--workspace", wsDir,
      "--kind", "dispatch", "--packet-id", "pkt_overwrite_bad",
      "--body-file", bodyFile, "--out", pktFile
    ], { env: { ...childEnv, ...pmEnv }, stdio: "pipe" })
  );

  // Simulate busy terminal -> recipient_delivery_held warning MUST be detected via --full warnings[].code!
  const fakeSt = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fakeSt.holdNextSend = true;
  fs.writeFileSync(statePath, JSON.stringify(fakeSt, null, 2));

  const mailRes = runCli(["mail", "send", "--workspace", wsDir, "--packet-file", pktFile, "--type", "question"], pmEnv);
  assert.equal(mailRes.result.deliveryHeld, true);
  assert.equal(mailRes.result.woken, false);
  const dispMsgId = mailRes.result.messageId;

  // The same PM retries after Orca first reports its session ID.
  const pmState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  pmState.agents.push({ kind: "terminal", agent: pm.agent, worktreeId: pmState.worktrees[0].worktreeId,
    paneKey: pm.pane_key, tabId: pm.tab_id, leafId: pm.leaf_id, orcaSessionId: "sess_pm" });
  fs.writeFileSync(statePath, JSON.stringify(pmState));
  runCli(["member", "sync-session", "--workspace", wsDir, "--member", pm.member_id], secEnv);
  const syncedPmEnv = { ...pmEnv, ORCA_AGENT_SESSION_ID: "sess_pm" };
  const mailDup = runCli(["mail", "send", "--workspace", wsDir, "--packet-file", pktFile, "--type", "question"], syncedPmEnv);
  assert.equal(mailDup.result.reused_existing, true);
  assert.equal(mailDup.result.messageId, dispMsgId);

  // 5. Seat A runs `orchestration check`, passes `claim check` (STRICTLY READ-ONLY — must NOT touch roster.json!), writes line 1 to demo-a.txt
  const envA = {
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: spawnA.result.member.address,
    ORCA_PANE_KEY: spawnA.result.member.pane_key
  };
  const aCheck = JSON.parse(execFileSync(binPath, ["orchestration", "check", "--json"], { encoding: "utf8", env: { ...childEnv, ...envA } }));
  assert.equal(aCheck.result.messages.length, 1);
  assert.equal(aCheck.result.messages[0].id, dispMsgId);

  const rosterFilePath = path.join(homeDir, ".agents", "orca-team", "runtime", bindRes.result.workspace_key, "roster.json");
  const rosterBeforeACheck = fs.readFileSync(rosterFilePath, "utf8");
  const checkA = runCli(["claim", "check", "--workspace", wsDir, "--packet-id", "pkt_demo_1", "--path", "demo-a.txt"], envA);
  assert.equal(checkA.result.allowed, true);
  assert.equal(fs.readFileSync(rosterFilePath, "utf8"), rosterBeforeACheck, "member claim check must NEVER write roster.json");
  fs.writeFileSync(path.join(wsDir, "demo-a.txt"), "line1-by-gen1\n", "utf8");

  // Seat B has 0 messages (anti-crosstalk verified!)
  const envB = {
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: spawnB.result.member.address,
    ORCA_PANE_KEY: spawnB.result.member.pane_key
  };
  const bCheck = JSON.parse(execFileSync(binPath, ["orchestration", "check", "--json"], { encoding: "utf8", env: { ...childEnv, ...envB } }));
  assert.equal(bCheck.result.messages.length, 0);

  // 6. Handoff seat A while demo-a.txt is still unfinished (line 2 remaining)
  const hoPrep = runCli(["handoff", "prepare", "--workspace", wsDir, "--seat", spawnA.result.seat.seat_id, "--reason", "context_full"], secEnv);
  const hoId = hoPrep.result.handoff_id;
  assert.deepEqual(hoPrep.result.required_skills, ["tdd"]);

  // Once handoff has frozen Seat A, Seat A's `claim check` MUST FAIL!
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "claim", "check", "--workspace", wsDir, "--packet-id", "pkt_demo_1", "--path", "demo-a.txt"], {
      env: { ...childEnv, ...envA },
      stdio: "pipe"
    })
  );

  // Normal dispatch packet to frozen pending_handoff A MUST still be rejected (ERR_RECIPIENT_NOT_ACTIVE)!
  const badDispPkt = path.join(root, "bad-disp-frozen.txt");
  runCli([
    "packet", "build", "--workspace", wsDir,
    "--kind", "dispatch", "--packet-id", "pkt_blocked_frozen", "--task", "task_demo",
    "--seat", spawnA.result.seat.seat_id, "--to-role", "backend",
    "--to-member", spawnA.result.member.member_id, "--to-gen", "1",
    "--to-address", spawnA.result.member.address,
    "--body", "Should NOT reach frozen member", "--out", badDispPkt
  ], syncedPmEnv);
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "mail", "send", "--workspace", wsDir, "--packet-file", badDispPkt, "--type", "question"], {
      env: { ...childEnv, ...syncedPmEnv },
      stdio: "pipe"
    })
  );

  // Secretary builds and sends the documented `kind: handoff` control packet to pending_handoff A -> SUCCEEDS!
  const hoCtrlPkt = path.join(root, "handoff-ctrl.txt");
  runCli([
    "packet", "build", "--workspace", wsDir,
    "--kind", "handoff", "--packet-id", "pkt_ho_ctrl_1", "--task", "task_demo",
    "--seat", spawnA.result.seat.seat_id, "--handoff-id", hoId,
    "--to-role", "backend", "--to-member", spawnA.result.member.member_id, "--to-gen", "1",
    "--to-address", spawnA.result.member.address,
    "--body", "Freeze writes, stop detached writers, and reply with 6-section handoff report.",
    "--out", hoCtrlPkt
  ], secEnv);
  const hoMailRes = runCli(["mail", "send", "--workspace", wsDir, "--packet-file", hoCtrlPkt, "--type", "handoff"], secEnv);
  const hoCtrlMsgId = hoMailRes.result.messageId;

  // Seat A receives the handoff control mail via native `orchestration check` and replies natively to THAT handoff mail!
  const aCheckHo = JSON.parse(execFileSync(binPath, ["orchestration", "check", "--json"], { encoding: "utf8", env: { ...childEnv, ...envA } }));
  assert.equal(aCheckHo.result.messages.length, 1);
  assert.equal(aCheckHo.result.messages[0].id, hoCtrlMsgId);

  const snapPkt = path.join(root, "snap-reply.txt");
  fs.writeFileSync(
    snapPkt,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_ho_snap_a\nworkspace_key: ${bindRes.result.workspace_key}\nfrom_address: ${spawnA.result.member.address}\nin_reply_to_packet: pkt_ho_ctrl_1\nhandoff_id: ${hoId}\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n## 已完成\n已写入 demo-a.txt 第一行 (line1-by-gen1)。\n## 未完成\n待写入 demo-a.txt 第二行 (line2-by-gen2)。\n## 已改文件与未提交状态\ndemo-a.txt 已修改未提交。\n## 已停后台写者\n无后台写者运行。\n## 已知风险与阻塞\n无。\n## 下一步与验证命令\n追加 line2-by-gen2 并运行 cat demo-a.txt 验证两行。\n`
  );
  const aReply = runCli(["mail", "reply", "--workspace", wsDir, "--msg-id", hoCtrlMsgId, "--packet-file", snapPkt], envA);
  const aMsgId = aReply.result.messageId;

  // Secretary saves verified snapshot, closes A (and verifies idempotent retry!), spawns gen=2
  runCli(["handoff", "save-snapshot", "--workspace", wsDir, "--handoff-id", hoId, "--source-msg-id", aMsgId], secEnv);
  runCli(["handoff", "close-old", "--workspace", wsDir, "--handoff-id", hoId, "--stop-msg-id", aMsgId], secEnv);
  const closeRetry = runCli(["handoff", "close-old", "--workspace", wsDir, "--handoff-id", hoId, "--stop-msg-id", aMsgId], secEnv);
  assert.equal(closeRetry.result.stage, "closed_old");

  const patchFile = path.join(root, "disabled-candidate.json");
  fs.writeFileSync(patchFile, JSON.stringify({ backend: { candidates: { paused: { agent: "codex", enabled: false } } } }));
  runCli(["setup", "set-role", "--scope", "workspace", "--workspace", wsDir, "--from-json", patchFile, "--apply"], secEnv);
  const launchesBefore = hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch").length;
  // Mid-round disk edit is NOT injected into active Session Schedule until re-confirmed
  expectCliError(["handoff", "spawn-successor", "--workspace", wsDir, "--handoff-id", hoId, "--candidate", "paused"],
    secEnv, "ERR_CANDIDATE_NOT_FOUND");
  runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--phase=all", "--worktree-choice=local"], secEnv);
  expectCliError(["handoff", "spawn-successor", "--workspace", wsDir, "--handoff-id", hoId, "--candidate", "paused"],
    secEnv, "ERR_CANDIDATE_DISABLED");
  assert.equal(hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch").length, launchesBefore);
  const succ = runCli(["handoff", "spawn-successor", "--workspace", wsDir, "--handoff-id", hoId, "--inline-snapshot"], secEnv);
  assert.equal(succ.result.member.gen, 2);
  // Mirrors real Orca agent-conversations.js:70-73: successor starts with NO orcaSessionId at launch time,
  // then registers its first session ID on host and replies from its host-resolved `orca_session_id:...` mailbox!
  assert.equal(succ.result.member.orca_session_id, null);
  const fakeStGen2 = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fakeStGen2.agents.push({
    kind: "terminal",
    agent: "codex",
    worktreeId: fakeStGen2.worktrees[0].worktreeId,
    paneKey: succ.result.member.pane_key,
    tabId: succ.result.member.tab_id,
    leafId: succ.result.member.leaf_id,
    orcaSessionId: "sess_gen2_first"
  });
  fs.writeFileSync(statePath, JSON.stringify(fakeStGen2, null, 2));

  // Gen=2 sends fresh structured verification reply FROM its host-confirmed injected session mailbox (`orca_session_id:sess_gen2_first`)!
  const envGen2 = {
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: succ.result.member.address,
    ORCA_PANE_KEY: succ.result.member.pane_key,
    ORCA_AGENT_SESSION_ID: "sess_gen2_first"
  };
  const lastLaunch = hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch").at(-1);
  assertStandby(lastLaunch, succ.result.member, "default", true);
  const verifyInbox = nativeMail(binPath, envGen2, ["check", "--full"]).messages;
  assert.equal(verifyInbox.length, 1);
  const [verifyMail] = verifyInbox;
  assert.equal(verifyMail.id, succ.result.verify_message_id);
  assert.equal(verifyMail.to, succ.result.member.address);
  assert.equal(verifyMail.from, secEnv.ORCA_TERMINAL_HANDLE);
  const { header, body: verifyBody } = parsePacket(verifyMail.body);
  assert.equal(header.kind, "handoff_verify");
  assert.equal(header.handoff_id, hoId);
  assert.equal(header.packet_id, succ.result.verify_packet_id);
  assert.equal(header.to_member, succ.result.member.member_id);
  assert.deepEqual(header.active_skills, ["tdd"]);
  assert.match(verifyBody, /line1-by-gen1/);
  assert.equal(header.write_claim_id, undefined);
  const vBodyFile = path.join(root, "verify2.md");
  fs.writeFileSync(
    vBodyFile,
    `handoff_id: ${hoId}\nin_reply_to_packet: ${succ.result.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待写入 demo-a.txt 第二行 (line2-by-gen2)\nnext_step: 收到新写单后追加第二行并验证\nskills_verified: true\nskill_evidence: [{"skill":"tdd","source":"/skills/tdd/SKILL.md","rule":"write failing test before implementation"}]\n\n只读核对完毕，等待新写单。`
  );
  const g2VerifyMsgId = nativeMail(binPath, envGen2, ["reply", "--id", verifyMail.id, "--body-file", vBodyFile]).messageId;

  // Secretary runs `handoff complete` WITHOUT manual reconcile -> inspects live gen=2 host instance,
  // verifies same PTY/pane/workspace, pins `sess_gen2_first`, accepts `orca_session_id:sess_gen2_first` reply, and transfers write claim!
  const doneHo = runCli([
    "handoff", "complete", "--workspace", wsDir,
    "--handoff-id", hoId, "--verify-msg-id", g2VerifyMsgId, "--new-packet-id", "pkt_demo_2"
  ], secEnv);
  assert.equal(doneHo.result.new_member.orca_session_id, "sess_gen2_first");
  assert.equal(doneHo.result.transferred_claims.length, 1);
  const [transfer] = doneHo.result.transferred_claims;
  assert.equal(transfer.old_packet_id, "pkt_demo_1");
  assert.equal(transfer.new_claim.packet_id, "pkt_demo_2");
  assert.equal(transfer.new_claim.issued_by_member_id, pm.member_id);
  assert.equal(transfer.new_claim.recipient_orca_session_id, "sess_gen2_first");

  // A pack switch does not change the frozen orchestration of an existing assignment.
  runCli(["setup", "init", "--scope", "workspace", "--workspace", wsDir, "--pack", "mattpocock", "--apply"], secEnv);
  const switched = runCli(["setup", "pack", "use", "mattpocock", "--workspace", wsDir], secEnv);
  assert.equal(switched.result.active_pack, "mattpocock");

  // The original issuing PM dispatches the transferred claim to generation 2.
  const body2File = path.join(root, "body2.txt");
  const pkt2File = path.join(root, "pkt2.txt");
  fs.writeFileSync(body2File, "Finish demo-a.txt by appending line2-by-gen2.");
  // Omit --seat and --write-scope intentionally to verify packet build auto-fills them from active write claim pkt_demo_2!
  const built2 = runCli([
    "packet", "build", "--workspace", wsDir,
    "--kind", "dispatch", "--packet-id", "pkt_demo_2",
    "--to-member", succ.result.member.member_id,
    "--write-claim-id", "pkt_demo_2",
    "--body-file", body2File, "--out", pkt2File
  ], syncedPmEnv);
  assert.match(built2.result.raw_packet, new RegExp(`seat_id: ${spawnA.result.seat.seat_id}`), "packet build must auto-fill seat_id from write claim");
  assert.match(built2.result.raw_packet, /write_scope: \["demo-a\.txt"\]/, "packet build must auto-fill write_scope from write claim");
  assert.equal(built2.result.orchestration.sha256, sealedOrchSha1, "continuation packet must keep sealed orchestration version");
  assert.deepEqual(built2.result.effective_skills, ["tdd"], "continuation packet must keep sealed required skills");

  const mail2Res = runCli(["mail", "send", "--workspace", wsDir, "--packet-file", pkt2File, "--type", "question"], syncedPmEnv);
  const disp2MsgId = mail2Res.result.messageId;

  // Generation 2 receives the dispatch at its terminal handle and replies from its pinned session.
  //    calls default-caller `orchestration check --json` (NO --terminal flag, matching real v1.4.290 fence!),
  //    receives dispatch addressed to its terminal handle, passes read-only `claim check`, appends line 2, and replies!
  const g2Check = JSON.parse(execFileSync(binPath, ["orchestration", "check", "--json"], { encoding: "utf8", env: { ...childEnv, ...envGen2 } }));
  assert.equal(g2Check.result.messages[0].id, disp2MsgId);

  const checkGen2 = runCli(["claim", "check", "--workspace", wsDir, "--packet-id", "pkt_demo_2", "--path", "demo-a.txt"], envGen2);
  assert.equal(checkGen2.result.allowed, true);
  // Same PTY after `/clear` (different ORCA_AGENT_SESSION_ID) MUST fail `claim check`!
  const fakeStClear = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fakeStClear.agents.push({
    kind: "terminal",
    agent: "codex",
    worktreeId: fakeStClear.worktrees[0].worktreeId,
    paneKey: succ.result.member.pane_key,
    tabId: succ.result.member.tab_id,
    leafId: succ.result.member.leaf_id,
    orcaSessionId: "sess_gen2_cleared"
  });
  fs.writeFileSync(statePath, JSON.stringify(fakeStClear, null, 2));
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "claim", "check", "--workspace", wsDir, "--packet-id", "pkt_demo_2", "--path", "demo-a.txt"], {
      env: { ...childEnv, ...envGen2, ORCA_AGENT_SESSION_ID: "sess_gen2_cleared" },
      stdio: "pipe"
    })
  );
  // Restore agent list to pinned sess_gen2_first
  fakeStClear.agents = fakeStClear.agents.filter((a) => a.orcaSessionId !== "sess_gen2_cleared");
  fs.writeFileSync(statePath, JSON.stringify(fakeStClear, null, 2));

  fs.appendFileSync(path.join(wsDir, "demo-a.txt"), "line2-by-gen2\n", "utf8");
  assert.equal(fs.readFileSync(path.join(wsDir, "demo-a.txt"), "utf8"), "line1-by-gen1\nline2-by-gen2\n");

  // Negative check: a `phase: blocked` reply CANNOT release `pkt_demo_2`!
  const blockedPkt = path.join(root, "blocked2.txt");
  fs.writeFileSync(
    blockedPkt,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_blk_2\nworkspace_key: ${bindRes.result.workspace_key}\nfrom_address: orca_session_id:sess_gen2_first\nin_reply_to_packet: pkt_demo_2\nphase: blocked\n\n缺技能，无法完成。`
  );
  const blkReply = runCli(["mail", "reply", "--workspace", wsDir, "--msg-id", disp2MsgId, "--packet-file", blockedPkt], envGen2);
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "claim", "release", "--workspace", wsDir, "--packet-id", "pkt_demo_2", "--reason", "completed", "--evidence-msg-id", blkReply.result.messageId], {
      env: { ...childEnv, ...syncedPmEnv },
      stdio: "pipe"
    })
  );

  // Foreign mailbox message (`msg_foreign_other_ws`) MUST NEVER be adopted by stage-early-receipt!
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "mail", "stage-early-receipt", "--workspace", wsDir, "--packet-id", "pkt_demo_1", "--member-id", spawnA.result.member.member_id, "--msg-id", "msg_foreign_other_ws"], {
      env: { ...childEnv, ...secEnv },
      stdio: "pipe"
    })
  );

  // Genuine `phase: completed` reply from gen=2's host-resolved `orca_session_id:sess_gen2_first`:
  // First simulate a native `orchestration reply` failure with orchestrationRequestId -> MUST preserve original error (NO ReferenceError!),
  // record status="unknown" + retry_request_id in deliveries/pkt_demo_2.json, and succeed on replay with the SAME --retry-request!
  const donePkt = path.join(root, "done2.txt");
  fs.writeFileSync(
    donePkt,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_done_2\nworkspace_key: ${bindRes.result.workspace_key}\nfrom_address: orca_session_id:sess_gen2_first\nin_reply_to_packet: pkt_demo_2\nphase: completed\n\npkt_demo_2 已完成：已追加 line2-by-gen2 并核验 demo-a.txt 两行内容。`
  );
  const retryReplyUuid = "11111111-2222-4333-8444-555555555555";
  const fakeStFailReply = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fakeStFailReply.failNextReply = { code: "delivery_unknown", message: "Reply transport timeout", orchestrationRequestId: retryReplyUuid };
  fs.writeFileSync(statePath, JSON.stringify(fakeStFailReply, null, 2));

  let replyFailStderr = "";
  try {
    execFileSync(process.execPath, [CLI_SCRIPT, "mail", "reply", "--workspace", wsDir, "--msg-id", disp2MsgId, "--packet-file", donePkt], {
      env: { ...childEnv, ...envGen2 },
      encoding: "utf8",
      stdio: "pipe"
    });
    assert.fail("expected mail reply failure");
  } catch (err) {
    replyFailStderr = String(err.stderr || "");
  }
  const failEnvelope = JSON.parse(replyFailStderr);
  assert.equal(failEnvelope.error.code, "ERR_ORCA_CLI_FAILED", "must preserve original host error, never ReferenceError");
  assert.match(failEnvelope.error.message, /Reply transport timeout/);

  const delivPkt2Path = path.join(homeDir, ".agents", "orca-team", "runtime", bindRes.result.workspace_key, "deliveries", "pkt_demo_2.json");
  const delivPkt2 = JSON.parse(fs.readFileSync(delivPkt2Path, "utf8"));
  const gen2CompletedStage = Object.values(delivPkt2.stages).find((s) => s.stage === "completed");
  assert.equal(gen2CompletedStage.status, "unknown", "failed reply must settle to unknown, not stay in_flight");
  assert.equal(gen2CompletedStage.retry_request_id, retryReplyUuid, "failed reply must preserve host orchestrationRequestId");
  assert.equal(gen2CompletedStage.reply_target_msg_id, disp2MsgId, "failed reply must persist original reply_target_msg_id");
  assert.ok(gen2CompletedStage.body_sha256, "failed reply must persist original body_sha256");

  // Replaying with modified body MUST be rejected by ERR_RETRY_PAYLOAD_MISMATCH!
  const tamperedDonePkt = path.join(root, "done2-tampered.txt");
  fs.writeFileSync(
    tamperedDonePkt,
    `schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_done_2\nworkspace_key: ${bindRes.result.workspace_key}\nfrom_address: orca_session_id:sess_gen2_first\nin_reply_to_packet: pkt_demo_2\nphase: completed\n\nTAMPERED BODY`
  );
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "mail", "reply", "--workspace", wsDir, "--msg-id", disp2MsgId, "--packet-file", tamperedDonePkt, "--retry-request", retryReplyUuid], {
      env: { ...childEnv, ...envGen2 },
      stdio: "pipe"
    })
  );

  const doneReply = runCli(["mail", "reply", "--workspace", wsDir, "--msg-id", disp2MsgId, "--packet-file", donePkt, "--retry-request", retryReplyUuid], envGen2);
  const relRes = runCli(["claim", "release", "--workspace", wsDir, "--packet-id", "pkt_demo_2", "--reason", "completed", "--evidence-msg-id", doneReply.result.messageId], syncedPmEnv);
  assert.equal(relRes.result.status, "released");
  assert.equal(relRes.result.release_evidence.released_by, pm.member_id);

  // 9. Worktree create requires exact bound approval matching repo, name, branch, base, AND parent mode!
  assert.throws(() =>
    execFileSync(process.execPath, [CLI_SCRIPT, "worktree", "create", "--workspace", wsDir, "--repo", "repo_demo", "--name", "demo-sub", "--branch", "feat/x", "--base-branch", "main", "--no-parent", "--approval-ref", "user-approved:repo_demo:demo-sub"], {
      env: { ...childEnv, ...secEnv },
      stdio: "pipe"
    })
  );
  const wtRes = runCli([
    "worktree", "create", "--workspace", wsDir,
    "--repo", "repo_demo", "--name", "demo-sub", "--branch", "feat/x", "--base-branch", "main", "--no-parent",
    "--approval-ref", "repo=repo_demo;name=demo-sub;branch=feat/x;base=main;parent=none"
  ], secEnv);
  assert.equal(wtRes.ok, true);

  const recRes = runCli(["roster", "reconcile", "--workspace", wsDir], secEnv);
  assert.equal(recRes.ok, true);

  const loggedArgs = hostCalls(logPath);
  assert.ok(loggedArgs.some((a) => a[0] === "terminal" && a[1] === "close" && !a.includes("--worktree")));
  assert.ok(loggedArgs.some((a) => a[0] === "orchestration" && a[1] === "send" && a.includes("--full")));
  // One send each for dispatch, freeze, verification and successor dispatch. The PM retry did not send twice.
  const sendCalls = loggedArgs.filter((a) => a[0] === "orchestration" && a[1] === "send");
  assert.equal(sendCalls.length, 4);
});

test("one secretary command opens two standby PMs and reports the count when only one window opens", t => {
  const fixture = createFixture(t);
  const { wsDir, secEnv, logPath, statePath } = fixture;
  runCli(["secretary", "bind", "--workspace", wsDir], secEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--phase=all", "--worktree-choice=local"], secEnv);
  const request = ["secretary", "open", "--workspace", wsDir, "--role", "pm", "--count", "2", "--candidate", "codex"];
  assert.equal(cliOutput([...request, "--task", "launch_both"], secEnv).trimEnd(), "2个PM开启成功");
  const seats = runCli(["status", "--workspace", wsDir], secEnv).result.seats;
  const launches = hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch");
  assert.equal(launches.length, 2);
  assert.equal(seats.length, 2);
  for (const seat of seats) {
    const matching = launches.filter(args => args[args.indexOf("--prompt") + 1].includes(seat.current_member_id));
    assert.equal(matching.length, 1);
    assertStandby(matching[0], seat.current_member, "default");
  }
  assert.deepEqual(seats.map(seat => seat.seat_role_tier).sort(), ["co", "primary"]);
  assert.ok(!hostCalls(logPath).some(args => args[0] === "orchestration" && args[1] === "send"));

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.failLaunchAt = state.nextTerm + 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  const partial = runCli([...request, "--task", "launch_partial", "--json"], secEnv).result;
  assert.equal(partial.summary, "1个PM开启成功，其余 1 个未能开启");
  assert.equal(partial.requested_count, 2);
  assert.equal(partial.opened_count, 1);
  assert.equal(partial.failed.length, 1);
  const live = JSON.parse(fs.readFileSync(statePath, "utf8")).terminals;
  assert.equal(live.length, state.terminals.length + 1);
  assert.ok(live.some(term => term.handle === partial.opened[0].member.address));
});

test("secretary open launches a standby grill and forwards the user's original text in a separate native message", t => {
  const { wsDir, secEnv, binPath, logPath } = createFixture(t);
  runCli(["setup", "init", "--scope", "workspace", "--workspace", wsDir, "--pack", "mattpocock", "--apply"], secEnv);
  runCli(["setup", "pack", "use", "mattpocock", "--workspace", wsDir], secEnv);
  runCli(["secretary", "bind", "--workspace", wsDir], secEnv);
  runCli(["roster", "kickoff-confirm", "--workspace", wsDir, "--phase=design", "--worktree-choice=local"], secEnv);
  const original = "  先确认原型的范围。\r\n\n第二行保留 \"A:B\" 和结尾空格。  \n";
  const result = runCli(["secretary", "open", "--workspace", wsDir, "--role", "grill", "--candidate", "codex",
    "--forward-text", original, "--json"], secEnv).result;
  assert.equal(result.summary, "已开启并已投递");
  assert.equal(result.opened_count, 1);
  assert.equal(result.delivered_count, 1);
  const [item] = result.opened;
  assert.equal(item.delivery_status, "delivered");
  const calls = hostCalls(logPath).filter(args =>
    (args[0] === "agent" && args[1] === "launch") || (args[0] === "orchestration" && args[1] === "send"));
  assert.deepEqual(calls.map(args => args[1]), ["launch", "send"]);
  assertStandby(calls[0], item.member, "mattpocock");
  assert.ok(!calls[0].some(arg => arg.includes("先确认原型的范围")));
  const messages = nativeMail(binPath, memberEnv(secEnv, item.member), ["check", "--full"]).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, item.receipt.messageId);
  assert.equal(messages[0].to, item.member.address);
  assert.ok(messages[0].body.startsWith(ENVELOPE_BANNER));
  assert.equal(extractInnerBody(messages[0].body), original);
  assert.equal(runCli(["status", "--workspace", wsDir], secEnv).result.active_claims.length, 0);
});

test("roster finds the same merger seat by both names after a pack switch without rebinding", t => {
  const { wsDir, secEnv } = createFixture(t);
  const run = args => runCli([...args, "--workspace", wsDir, "--json"], secEnv).result;
  run(["secretary", "bind"]);
  run(["roster", "kickoff-confirm", "--phase=all", "--worktree-choice=local"]);
  const seat = run(["member", "spawn", "--role", "merge"]).seat;
  run(["setup", "init", "--scope=workspace", "--pack=mattpocock", "--apply"]);
  run(["setup", "pack", "use", "mattpocock"]);
  for (const alias of ["merger", "merge"]) {
    const found = run(["roster", "list", "--role", alias]);
    assert.equal(found.disambiguation, "unique");
    assert.deepEqual(found.seats.map(entry => entry.seat_id), [seat.seat_id]);
  }
});

test("ordinary and sealed mail resolve a third pack's alias, and exact addresses survive invalid routing", t => {
  const { root, wsDir, secEnv } = createFixture(t);
  const install = path.join(root, "installed-skill");
  fs.cpSync(path.join(REPO_ROOT, "skills", "orca-team"), install, { recursive: true });
  const packs = path.join(install, "orchestrations");
  const custom = path.join(packs, "editing");
  fs.cpSync(path.join(packs, "default"), custom, { recursive: true });
  const file = path.join(custom, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  manifest.pack_id = "editing";
  manifest.role_aliases.scribe = "backend";
  fs.writeFileSync(file, JSON.stringify(manifest));
  const script = path.join(install, "scripts", "orca-team.mjs");
  const run = args => JSON.parse(execFileSync(process.execPath, [script, ...args, "--workspace", wsDir, "--json"],
    { encoding: "utf8", stdio: "pipe", env: { ...childEnv, ...secEnv } })).result;
  const send = (target, ...options) => run(["mail", "quick-send", "--to", target, "--subject=Review", "--body=Read the brief", ...options]);
  run(["setup", "init", "--scope=workspace", "--pack=editing", "--apply"]);
  run(["secretary", "bind", "--pack=editing"]);
  run(["roster", "kickoff-confirm", "--pack=editing", "--phase=all", "--worktree-choice=local"]);
  const { member } = run(["member", "spawn", "--role=backend"]);
  assert.equal(send("scribe").to, member.address);
  run(["round", "start", "--pack=default"]);
  assert.throws(() => send("scribe"), err => JSON.parse(err.stderr).error.code === "ERR_RECIPIENT_NOT_DELIVERABLE");
  assert.equal(send("scribe", "--pack=editing").to, member.address);
  const build = id => {
    const out = path.join(root, id + ".txt");
    run(["packet", "build", "--to-member", member.member_id, "--packet-id", id, "--body=Review", "--out", out]);
    return out;
  };
  const byAlias = build("by_alias");
  const byId = build("by_id");
  assert.ok(run(["mail", "send", "--to=scribe", "--pack=editing", "--packet-file", byAlias]).messageId);
  run(["setup", "pack", "use", "editing"]);
  run(["round", "start"]);
  assert.equal(send("scribe").to, member.address);
  fs.writeFileSync(path.join(wsDir, ".agents", "orca-team", "config.json"), "{");
  for (const target of [member.member_id, member.seat_id, member.address]) assert.equal(send(target).to, member.address);
  assert.equal(send(member.address, "--pack=removed").to, member.address);
  assert.throws(() => send("scribe", "--pack=removed"), err => JSON.parse(err.stderr).error.code === "ERR_UNKNOWN_PACK");
  assert.ok(run(["mail", "send", "--to", member.member_id, "--packet-file", byId]).messageId);
  assert.throws(() => send("scribe"), err => JSON.parse(err.stderr).error.code === "ERR_CONFIG_INVALID_JSON");
});

test("mattpocock CLI moves from lead-grill design work to single-PM implementation and verified release", t => {
  const { root, wsDir, secEnv, binPath, logPath } = createFixture(t);
  const run = (args, env = secEnv) => runCli([...args, "--workspace", wsDir, "--json"], env).result;
  const rejects = (args, env, code) => expectCliError([...args, "--workspace", wsDir, "--json"], env, code);
  run(["setup", "init", "--scope", "workspace", "--pack", "mattpocock", "--apply"]);
  assert.equal(run(["setup", "pack", "use", "mattpocock"]).active_pack, "mattpocock");
  run(["setup", "set-role", "--scope", "workspace", "--pack", "mattpocock", "--role", "grill", "--candidate", "second", "--agent", "claude", "--apply"]);
  const { workspace_key: key } = run(["secretary", "bind"]);
  run(["roster", "kickoff-confirm", "--phase=design", "--worktree-choice=local"]);
  const task = "task_delivery";
  const interviews = ["secretary", "open", "--role", "grill", "--task", task, "--candidate", "codex", "--candidate", "second"];
  rejects(interviews, secEnv, "ERR_MISSING_LEAD");
  const { opened } = run([...interviews, "--lead", "second"]);
  assert.equal(opened.length, 2);
  assert.deepEqual(opened.map(item => item.seat.seat_role_tier), ["member", "lead"]);
  const [writer, lead] = opened.map(item => item.member);
  const leadEnv = memberEnv(secEnv, lead);
  const design = ["dispatch", "--task", task, "--to", writer.member_id, "--scope-kind", "design_artifacts", "--body", "记录验收条件。"];
  rejects([...design, "--packet-id", "pkt_outside", "--path", "skills/app.mjs"], leadEnv, "ERR_DESIGN_SCOPE_VIOLATION");
  rejects([...design, "--packet-id", "pkt_nonlead", "--path", "docs/spec.md"], memberEnv(secEnv, writer), "ERR_DESIGN_SCOPE_VIOLATION");

  function receiveAndComplete(dispatch, member, manager, file, content) {
    const env = memberEnv(secEnv, member);
    const mail = nativeMail(binPath, env, ["check", "--full"]).messages;
    assert.equal(mail.length, 1);
    assert.equal(mail[0].id, dispatch.messageId);
    assert.equal(mail[0].from, manager.address);
    assert.equal(mail[0].to, member.address);
    const { header } = parsePacket(mail[0].body);
    assert.equal(header.write_claim_id, dispatch.packet_id);
    assert.deepEqual(header.write_scope, [file]);
    const check = run(["claim", "check", "--packet-id", dispatch.packet_id, "--path", file], env);
    assert.equal(check.allowed, true);
    const target = path.join(wsDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    const receiptFile = path.join(root, dispatch.packet_id + "-receipt.txt");
    fs.writeFileSync(receiptFile, [
      "schema: orca-team/packet/v1", "kind: receipt", `packet_id: receipt_${dispatch.packet_id}`,
      `workspace_key: ${key}`, `from_address: ${member.address}`, `in_reply_to_packet: ${dispatch.packet_id}`,
      "phase: completed", "writes_stopped: true", "", "文件已写完。"
    ].join("\n"));
    const reply = run(["mail", "reply", "--msg-id", mail[0].id, "--packet-file", receiptFile], env);
    return { replyId: reply.messageId, claim: check.claim };
  }

  const designPacket = run([...design, "--packet-id", "pkt_design", "--path", "docs/spec.md"], leadEnv);
  const designDone = receiveAndComplete(designPacket, writer, lead, "docs/spec.md", "确认订单后发送通知。\n");
  assert.equal(designDone.claim.claim_scope_kind, "design_artifacts");
  assert.equal(designDone.claim.issued_by_seat_id, lead.seat_id);
  const designRelease = run(["claim", "release", "--packet-id", designPacket.packet_id, "--reason", "completed", "--evidence-msg-id", designDone.replyId], leadEnv);
  assert.equal(designRelease.release_evidence.released_by, lead.member_id);

  // Alias "searcher" opens canonical "research" role in mattpocock, and lead grill can issue research/ design claims.
  const researcherOpen = run(["secretary", "open", "--role", "searcher", "--task", task]);
  assert.equal(researcherOpen.opened.length, 1);
  assert.equal(researcherOpen.opened[0].seat.role, "research");
  const researcher = researcherOpen.opened[0].member;
  const researchPacket = run([
    "dispatch", "--task", task, "--to", researcher.member_id, "--scope-kind", "design_artifacts",
    "--packet-id", "pkt_research", "--path", "research/api-notes.md", "--body", "核查外部通知接口官方文档并沉淀笔记。"
  ], leadEnv);
  const researchDone = receiveAndComplete(researchPacket, researcher, lead, "research/api-notes.md", "# API 调研结论\n");
  assert.equal(researchDone.claim.claim_scope_kind, "design_artifacts");
  run(["claim", "release", "--packet-id", researchPacket.packet_id, "--reason", "completed", "--evidence-msg-id", researchDone.replyId], leadEnv);

  const pmOpen = ["secretary", "open", "--role", "pm", "--task", task];
  // Entering implementation phase in mattpocock must require explicit implementation confirmation!
  rejects(pmOpen, secEnv, "ERR_KICKOFF_PHASE_CONFIRMATION_REQUIRED");
  run(["roster", "kickoff-confirm", "--phase=implementation"]);
  const pm = run(pmOpen).opened[0].member;
  const launchesBefore = hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch").length;
  rejects(pmOpen, secEnv, "ERR_SINGLE_PM_ONLY");
  const launchesAfter = hostCalls(logPath).filter(args => args[0] === "agent" && args[1] === "launch").length;
  assert.equal(launchesAfter, launchesBefore);
  const developer = run(["secretary", "open", "--role", "backend", "--task", task]).opened[0].member;
  const pmEnv = memberEnv(secEnv, pm);
  const delivery = run(["dispatch", "--packet-id", "pkt_implementation", "--task", task, "--to", developer.member_id,
    "--path", "src/notify.mjs", "--body", "实现通知功能。"], pmEnv);
  const active = run(["status"]);
  assert.deepEqual(active.active_claims.map(claim => [claim.packet_id, claim.issued_by_seat_id]), [[delivery.packet_id, pm.seat_id]]);
  const implementation = receiveAndComplete(delivery, developer, pm, "src/notify.mjs", "export const notify = true;\n");
  assert.equal(implementation.claim.claim_scope_kind, "implementation");
  run(["round", "start", "--pack=default"]);
  const record = run(["claim", "record-receipt", "--packet-id", delivery.packet_id, "--evidence-msg-id", implementation.replyId], pmEnv);
  assert.deepEqual(JSON.parse(fs.readFileSync(record.receipt_path, "utf8")), record.receipt);
  assert.equal(record.receipt.from_member_id, developer.member_id);
  assert.equal(record.receipt.writes_stopped, true);
  const closed = run(["claim", "release", "--packet-id", delivery.packet_id, "--reason", "completed"], pmEnv);
  assert.equal(closed.release_evidence.evidence_msg_id, implementation.replyId);
  const status = run(["status"]);
  assert.equal(status.active_pack, "default");
  assert.equal(status.seats.filter(seat => seat.role === "pm").length, 1);
  assert.deepEqual(status.active_claims, []);
  assert.deepEqual(status.pending_operations, []);
  assert.deepEqual(status.handoffs, []);
  assert.equal(fs.readFileSync(path.join(wsDir, "src/notify.mjs"), "utf8"), "export const notify = true;\n");
  assert.ok(hostCalls(logPath).filter(args => args[0] === "orchestration" && args[1] === "inbox").every(args => args.includes("--terminal")));
});
