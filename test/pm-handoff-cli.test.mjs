import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI_SCRIPT = fileURLToPath(new URL("../skills/orca-team/scripts/orca-team.mjs", import.meta.url));

function createHandoffFixture({ allowMultiPm = true } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-pm-handoff-"));
  const homeDir = path.join(tmpRoot, "home");
  const wsDir = path.join(tmpRoot, "workspace");
  const childDir = path.join(tmpRoot, "workspace-t01");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(childDir, { recursive: true });

  const realWs = fs.realpathSync(wsDir);
  const realChild = fs.realpathSync(childDir);
  const homeWtId = `repo_ho::${realWs}`;
  const childWtId = `repo_ho::${realChild}`;
  const statePath = path.join(tmpRoot, "fake-orca-state.json");
  const binPath = path.join(tmpRoot, "fake-orca.mjs");

  const initialState = {
    nextTerm: 10,
    nextMsg: 100,
    installationId: "inst_ho_e2e",
    closedTerminals: [],
    worktrees: [
      {
        workspaceKind: "git-worktree",
        worktreeId: homeWtId,
        repoId: "repo_ho",
        worktreePath: realWs,
        path: realWs,
        branch: "refs/heads/main",
        isMainWorktree: true,
        hostId: "host_local",
        identity: { key: "wt2:host_local:wt_home" },
        address: { environment: "local", worktree: `id:${homeWtId}` }
      },
      {
        workspaceKind: "git-worktree",
        worktreeId: childWtId,
        repoId: "repo_ho",
        worktreePath: realChild,
        path: realChild,
        branch: "refs/heads/orca-team/t01",
        isMainWorktree: false,
        hostId: "host_local",
        identity: { key: "wt2:host_local:wt_child" },
        address: { environment: "local", worktree: `id:${childWtId}` }
      }
    ],
    terminals: [
      {
        handle: "term_router",
        worktreeId: homeWtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "claude",
        ptyId: "pty_router",
        incarnationId: "inc_router",
        tabId: "tab_r",
        leafId: "leaf_r",
        connected: true,
        writable: true
      },
      {
        handle: "term_pm_joined",
        worktreeId: homeWtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "antigravity",
        ptyId: "pty_pm_1",
        incarnationId: "inc_pm_1",
        tabId: "tab_pm1",
        leafId: "leaf_pm1",
        connected: true,
        writable: true
      },
      {
        handle: "term_pm_2",
        worktreeId: homeWtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "antigravity",
        ptyId: "pty_pm_2",
        incarnationId: "inc_pm_2",
        tabId: "tab_pm2",
        leafId: "leaf_pm2",
        connected: true,
        writable: true
      },
      {
        handle: "term_grill_child",
        worktreeId: childWtId,
        worktreePath: realChild,
        executionHostId: "host_local",
        agentIdentity: "codex",
        ptyId: "pty_grill",
        incarnationId: "inc_grill",
        tabId: "tab_g",
        leafId: "leaf_g",
        connected: true,
        writable: true
      },
      {
        handle: "term_fe_home",
        worktreeId: homeWtId,
        worktreePath: realWs,
        executionHostId: "host_local",
        agentIdentity: "codex",
        ptyId: "pty_fe",
        incarnationId: "inc_fe",
        tabId: "tab_fe",
        leafId: "leaf_fe",
        connected: true,
        writable: true
      }
    ],
    agents: [
      { kind: "terminal", agent: "claude", orcaSessionId: "sess_router", state: "done", worktreeId: homeWtId, executionHostId: "host_local", paneKey: "tab_r:leaf_r" },
      { kind: "terminal", agent: "antigravity", orcaSessionId: "sess_pm_1", state: "done", worktreeId: homeWtId, executionHostId: "host_local", paneKey: "tab_pm1:leaf_pm1" },
      { kind: "terminal", agent: "antigravity", orcaSessionId: "sess_pm_2", state: "done", worktreeId: homeWtId, executionHostId: "host_local", paneKey: "tab_pm2:leaf_pm2" },
      { kind: "terminal", agent: "codex", orcaSessionId: "sess_grill", state: "done", worktreeId: childWtId, executionHostId: "host_local", paneKey: "tab_g:leaf_g" },
      { kind: "terminal", agent: "codex", orcaSessionId: "sess_fe", state: "done", worktreeId: homeWtId, executionHostId: "host_local", paneKey: "tab_fe:leaf_fe" }
    ],
    messages: []
  };
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2));

  const fakeScript = `#!/usr/bin/env node
import fs from "node:fs";
import crypto from "node:crypto";
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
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
      runtime: { state: "running", runtimeId: "rt_ho" },
      ...(inj ? { caller: { live: true, orcaSessionId: inj } } : {})
    }
  }));
  process.exit(0);
}
if (cmd === "worktree" && sub === "ps") {
  console.log(JSON.stringify({ ok: true, result: { installationId: state.installationId, totalCount: state.worktrees.length, truncated: false, worktrees: state.worktrees } }));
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
if (cmd === "terminal" && sub === "rename") {
  console.log(JSON.stringify({ ok: true, result: { rename: { handle: argVal("--terminal"), tabId: "tab_1", title: argVal("--title") } } }));
  process.exit(0);
}
if (cmd === "terminal" && sub === "close") {
  const h = argVal("--terminal");
  const idx = state.terminals.findIndex((t) => t.handle === h);
  const removed = idx >= 0 ? state.terminals[idx] : null;
  state.terminals = state.terminals.filter((t) => t.handle !== h);
  if (removed) {
    const pk = removed.tabId + ":" + removed.leafId;
    state.agents = state.agents.filter((a) => a.paneKey !== pk);
  }
  state.closedTerminals.push(h);
  save();
  console.log(JSON.stringify({ ok: true, result: { close: { handle: h, ptyKilled: true, ptyId: removed?.ptyId, incarnationId: removed?.incarnationId } } }));
  process.exit(0);
}
if (cmd === "agent" && sub === "launch") {
  const n = state.nextTerm++;
  const wtSel = argVal("--worktree");
  const wt = state.worktrees.find((w) => w.address.worktree === wtSel || w.worktreeId === wtSel) || state.worktrees[0];
  const agent = argVal("--agent");
  const handle = "term_new_" + n;
  const sessId = "sess_new_" + n;
  const t = {
    handle,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    executionHostId: "host_local",
    agentIdentity: agent,
    ptyId: "pty_new_" + n,
    incarnationId: "inc_new_" + n,
    tabId: "tab_new_" + n,
    leafId: "leaf_new_" + n,
    connected: true,
    writable: true
  };
  state.terminals.push(t);
  state.agents.push({
    kind: "terminal",
    agent,
    orcaSessionId: sessId,
    state: "done",
    worktreeId: wt.worktreeId,
    executionHostId: "host_local",
    paneKey: t.tabId + ":" + t.leafId
  });
  save();
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktreeId: wt.worktreeId,
      operationId: "op_launch_" + n,
      outcome: { kind: "terminal", handle, paneKey: t.tabId + ":" + t.leafId },
      receipt: { mode: "terminal", detail: "explicit" },
      prompt: argVal("--prompt") ? { outcome: "handed-to-terminal" } : undefined
    }
  }));
  process.exit(0);
}
function senderAddr() {
  const inj = process.env.ORCA_AGENT_SESSION_ID ? process.env.ORCA_AGENT_SESSION_ID.trim() : null;
  if (inj) return "orca_session_id:" + inj;
  return process.env.ORCA_TERMINAL_HANDLE || "unknown";
}
if (cmd === "orchestration" && sub === "send") {
  const id = "msg_" + (state.nextMsg++);
  const body = argVal("--body-file") ? fs.readFileSync(argVal("--body-file"), "utf8") : (argVal("--body") || "");
  const msg = {
    id,
    type: argVal("--type") || "status",
    from_handle: argVal("--from") || senderAddr(),
    to_handle: argVal("--to"),
    subject: argVal("--subject") || "",
    body,
    read: 0
  };
  state.messages.push(msg);
  save();
  console.log(JSON.stringify({ ok: true, result: { message: { id }, warnings: [] } }));
  process.exit(0);
}
if (cmd === "orchestration" && sub === "check") {
  const term = argVal("--terminal");
  const selfSess = process.env.ORCA_AGENT_SESSION_ID ? ("orca_session_id:" + process.env.ORCA_AGENT_SESSION_ID.trim()) : null;
  const selfTerm = process.env.ORCA_TERMINAL_HANDLE || null;
  const targets = new Set([term, selfTerm, selfSess].filter(Boolean));
  const msgs = state.messages.filter((m) => targets.has(m.to_handle));
  console.log(JSON.stringify({ ok: true, result: { messages: msgs } }));
  process.exit(0);
}
if (cmd === "orchestration" && sub === "read") {
  const mid = argVal("--id");
  const found = state.messages.find((m) => m.id === mid);
  if (!found) {
    console.log(JSON.stringify({ ok: false, error: { code: "message_not_found", message: "missing" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { message: found } }));
  process.exit(0);
}
console.error("Unsupported fake orca args:", args);
process.exit(1);
`;
  fs.writeFileSync(binPath, fakeScript, { mode: 0o755 });

  const makeEnv = (handle, paneKey, tabId, sessId, wtId = homeWtId) => ({
    ...process.env,
    HOME: homeDir,
    ORCA_CLI_COMMAND: binPath,
    ORCA_TERMINAL_HANDLE: handle,
    ORCA_PANE_KEY: paneKey,
    ORCA_TAB_ID: tabId,
    ORCA_WORKTREE_ID: wtId,
    ORCA_AGENT_SESSION_ID: sessId
  });

  const envRouter = makeEnv("term_router", "tab_r:leaf_r", "tab_r", "sess_router");
  const envPm1 = makeEnv("term_pm_joined", "tab_pm1:leaf_pm1", "tab_pm1", "sess_pm_1");
  const envPm2 = makeEnv("term_pm_2", "tab_pm2:leaf_pm2", "tab_pm2", "sess_pm_2");
  const envFe = makeEnv("term_fe_home", "tab_fe:leaf_fe", "tab_fe", "sess_fe");
  const envGrill = makeEnv("term_grill_child", "tab_g:leaf_g", "tab_g", "sess_grill", childWtId);

  function runCli(args, env = envRouter, { expectFail = false } = {}) {
    try {
      const stdout = execFileSync(process.execPath, [CLI_SCRIPT, ...args], { env, encoding: "utf8" });
      const parsed = JSON.parse(stdout);
      if (expectFail) throw new Error(`Expected failure but succeeded: ${stdout}`);
      return parsed;
    } catch (err) {
      if (!expectFail) throw new Error(`CLI failed (${args.join(" ")}): ${err.stderr || err.stdout || err.message}`);
      const raw = String(err.stderr || err.stdout || "");
      return JSON.parse(raw);
    }
  }

  // Initialize mattpocock pack + bind router + kickoff confirm
  runCli(["setup", "init", "--scope", "global", "--pack", "mattpocock", "--apply", "--json"], envRouter);
  if (allowMultiPm) {
    runCli(["setup", "set-policy", "--scope", "global", "--pack", "mattpocock", "--allow-multi-pm", "true", "--apply", "--json"], envRouter);
  }
  runCli(["router", "bind", "--workspace", wsDir, "--pack", "mattpocock", "--json"], envRouter);
  const plan = runCli(["roster", "kickoff-plan", "--workspace", wsDir, "--pack", "mattpocock", "--json"], envRouter);
  runCli([
    "roster", "kickoff-confirm",
    "--workspace", wsDir, "--pack", "mattpocock",
    "--plan-hash", plan.result.plan_hash,
    "--worktree-choice", "local",
    "--phase", "all",
    "--json"
  ], envRouter);

  const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2));

  return { tmpRoot, homeDir, wsDir, childDir, homeWtId, childWtId, envRouter, envPm1, envPm2, envFe, envGrill, runCli, readState, writeState };
}

test("PM-initiated /handoff flow: joined PM runs handoff submit -> router runs 1-shot handoff replace (closes joined PM, spawns gen-2 with doc) -> handoff complete auto-broadcasts new PM to all live teammates", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  // 1. Joined PM (`origin: "joined"`) + live frontend teammate + live deputy PM + an offline zombie member
  const pmJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  assert.equal(pmJoin.ok, true);
  assert.equal(pmJoin.result.member.origin, "joined");

  const feJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);
  assert.equal(feJoin.ok, true);

  const pm2Join = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"], fx.envPm2);
  assert.equal(pm2Join.ok, true);

  // Add an offline teammate in roster to confirm broadcast cleanly skips offline zombies without failing
  const statusRes = fx.runCli(["status", "--workspace", fx.wsDir, "--json"], fx.envRouter);
  const wsKey = statusRes.result.workspace_key;
  const rosterFile = path.join(fx.homeDir, ".agents", "orca-team", "runtime", wsKey, "roster.json");
  const rDoc = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  rDoc.seats.seat_dead_be = { seat_id: "seat_dead_be", role: "backend", display_name: "后端-dead", current_member_id: "mem_dead_be" };
  rDoc.members.mem_dead_be = {
    member_id: "mem_dead_be", seat_id: "seat_dead_be", managed: true, gen: 1, role: "backend", agent: "codex",
    surface: "terminal", address: "term_gone_offline", terminal_handle: "term_gone_offline", status: "active", retired_at: null
  };
  fs.writeFileSync(rosterFile, JSON.stringify(rDoc, null, 2));

  // 2. User tells PM "让 pm orca-team handoff": PM writes free-form /handoff doc to /tmp (no 6 hardcoded headings!) with a token to redact
  const tmpDoc = path.join(fx.tmpRoot, "pm-handoff-skill.md");
  fs.writeFileSync(tmpDoc, [
    "# PM Session Handoff (Issue #966 & #975)",
    "",
    "## Summary",
    "Completed multi-arch import spec and started prototype review. User approved Option B.",
    "Accidentally pasted sk-testsecret1234567890 which must be redacted.",
    "",
    "## Suggested Skills",
    "- orca-team",
    "- oil-ui-pro",
    "",
    "## Next Actions",
    "Wait for frontend completion receipt on t01 and run integration checks."
  ].join("\n"), "utf8");

  const submitRes = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--handoff-file", tmpDoc, "--reason", "工作步骤过多主动换代", "--json"],
    fx.envPm1
  );
  assert.equal(submitRes.ok, true);
  assert.equal(submitRes.result.submitted, true);
  assert.equal(submitRes.result.router_notified, true);
  assert.ok(submitRes.result.message_id);
  const hoId = submitRes.result.handoff.handoff_id;
  const snapContent = fs.readFileSync(submitRes.result.snapshot_path, "utf8");
  assert.match(snapContent, /handoff_source: skill_handoff/);
  assert.match(snapContent, /\[REDACTED_TOKEN\]/);
  assert.doesNotMatch(snapContent, /sk-testsecret1234567890/);

  // 3. Router runs ONE command `handoff replace` (even omitting --handoff-id and --source-msg-id!)
  const repRes = fx.runCli(["handoff", "replace", "--workspace", fx.wsDir, "--json"], fx.envRouter);
  assert.equal(repRes.ok, true);
  assert.equal(repRes.result.replaced, true);
  assert.equal(repRes.result.closed_old, true);
  assert.equal(repRes.result.member.gen, 2);
  const newPm = repRes.result.member;

  // Confirm old JOINED PM terminal was physically closed by router!
  const stAfterRep = fx.readState();
  assert.ok(stAfterRep.closedTerminals.includes("term_pm_joined"), "Router must close joined PM terminal during handoff");

  // Confirm new PM received handoff_verify mail pointing to the archived /handoff document
  const verifyMail = stAfterRep.messages.find((m) => m.to_handle === newPm.address && m.subject.includes("handoff_verify"));
  assert.ok(verifyMail, "New PM must receive handoff_verify mail");
  assert.match(verifyMail.body, /\/handoff/);
  assert.ok(verifyMail.body.includes(submitRes.result.snapshot_path));

  // 4. New PM replies with handoff_verified: true
  const stForVerify = fx.readState();
  const verifyReplyId = "msg_verify_pm_gen2";
  stForVerify.messages.push({
    id: verifyReplyId,
    from_handle: newPm.mail_sender_address,
    to_handle: "orca_session_id:sess_router",
    type: "status",
    subject: "Re: handoff_verify",
    body: [
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${repRes.result.verify_packet_id}`,
      "phase: completed",
      "handoff_verified: true",
      "pending_item: Wait for frontend t01 completion receipt",
      "next_step: Sync with frontend teammate and run integration checks",
      "",
      "已完整核对 /handoff 交接文档。"
    ].join("\n")
  });
  fx.writeState(stForVerify);

  // 5. Router runs `handoff complete` -> activates gen-2 PM AND automatically broadcasts to all live teammates!
  const compRes = fx.runCli(
    ["handoff", "complete", "--workspace", fx.wsDir, "--verify-msg-id", verifyReplyId, "--json"],
    fx.envRouter
  );
  assert.equal(compRes.ok, true);
  assert.equal(compRes.result.new_member.status, "active");
  assert.ok(compRes.result.notifications);
  assert.equal(compRes.result.notifications.sent_count, 2);
  assert.deepEqual(
    compRes.result.notifications.recipients.map((r) => r.address).sort(),
    ["term_fe_home", "term_pm_2"]
  );
  assert.equal(compRes.result.notifications.skipped_offline.length, 1);
  assert.equal(compRes.result.notifications.skipped_offline[0].address, "term_gone_offline");

  // Verify the actual broadcast messages delivered to teammates contain old & new PM addresses
  const finalState = fx.readState();
  const feNotice = finalState.messages.find((m) => m.to_handle === "term_fe_home" && m.subject.includes("成员换代通知"));
  assert.ok(feNotice, "Frontend teammate must receive PM identity update mail");
  assert.ok(feNotice.body.includes("term_pm_joined"));
  assert.ok(feNotice.body.includes(newPm.address));
  assert.match(feNotice.body, /#g2/);
});

test("Router-initiated flow (--role pm disambiguation, handoff request -> submit -> replace -> complete --no-notify -> handoff notify) and --keep-window opt-out", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"], fx.envPm2);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);

  // 1. Ambiguous --role pm with 2 PMs rejects cleanly listing both candidates
  const ambig = fx.runCli(["handoff", "request", "--workspace", fx.wsDir, "--role", "pm", "--json"], fx.envRouter, { expectFail: true });
  assert.equal(ambig.error.code, "ERR_SEAT_AMBIGUOUS");
  assert.equal(ambig.error.details.candidates.length, 2);

  // 2. Router cannot call `handoff submit` itself
  const routerSubmit = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--body", "Router should not submit its own business handoff doc.", "--json"],
    fx.envRouter,
    { expectFail: true }
  );
  assert.equal(routerSubmit.error.code, "ERR_USE_ROUTER_TRANSFER");

  // 3. Disambiguated `handoff request --role pm --task t01` sends /handoff prompt to PM1
  const req = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--reason", "步骤过多", "--json"],
    fx.envRouter
  );
  assert.equal(req.ok, true);
  const hoId = req.result.handoff.handoff_id;
  const reqMail = fx.readState().messages.find((m) => m.to_handle === "term_pm_joined" && m.subject === `handoff:${hoId}`);
  assert.ok(reqMail);
  assert.match(reqMail.body, /\/handoff/);
  assert.match(reqMail.body, /handoff submit/);

  // 4. PM1 submits via `handoff submit` binding automatically to router's handoff_id & stop_packet_id
  const sub = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--body", "# Handoff for t01\n\nCompleted API plan. Next: wait for frontend PR and verify tests.", "--json"],
    fx.envPm1
  );
  assert.equal(sub.ok, true);
  assert.equal(sub.result.handoff.handoff_id, hoId);

  // 5. Router runs `handoff replace --keep-window` -> preserves old window when explicitly requested!
  const rep = fx.runCli(
    ["handoff", "replace", "--workspace", fx.wsDir, "--handoff-id", hoId, "--keep-window", "--json"],
    fx.envRouter
  );
  assert.equal(rep.ok, true);
  assert.ok(!fx.readState().closedTerminals.includes("term_pm_joined"), "--keep-window should preserve old terminal");

  // 6. Gen-2 PM verifies, router completes with `--no-notify`, then broadcasts via standalone `handoff notify`
  const newPm = rep.result.member;
  const st = fx.readState();
  st.messages.push({
    id: "msg_v_2",
    from_handle: newPm.mail_sender_address,
    to_handle: "orca_session_id:sess_router",
    type: "status",
    subject: "Re: handoff_verify",
    body: [
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${rep.result.verify_packet_id}`,
      "phase: completed",
      "handoff_verified: true",
      "pending_item: Wait for frontend PR",
      "next_step: Verify frontend tests after PR arrives"
    ].join("\n")
  });
  fx.writeState(st);

  const compNoNotify = fx.runCli(
    ["handoff", "complete", "--workspace", fx.wsDir, "--handoff-id", hoId, "--verify-msg-id", "msg_v_2", "--no-notify", "--json"],
    fx.envRouter
  );
  assert.equal(compNoNotify.ok, true);
  assert.equal(compNoNotify.result.notifications, undefined);
  assert.equal(fx.readState().messages.filter((m) => m.subject.includes("成员换代通知")).length, 0);

  // Standalone `handoff notify` broadcasts to live teammates (term_pm_2 + term_fe_home)
  const notifyRes = fx.runCli(["handoff", "notify", "--workspace", fx.wsDir, "--handoff-id", hoId, "--json"], fx.envRouter);
  assert.equal(notifyRes.ok, true);
  assert.equal(notifyRes.result.sent_count, 2);
  assert.equal(fx.readState().messages.filter((m) => m.subject.includes("成员换代通知")).length, 2);
});

test("PM hands off router end-to-end: PM handoff request --role router -> router /handoff submit -> PM replace -> complete switches roster.router and broadcasts to teammates", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"], fx.envPm2);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);

  // Router cannot handoff request itself
  const selfReq = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "router", "--json"],
    fx.envRouter,
    { expectFail: true }
  );
  assert.equal(selfReq.error.code, "ERR_USE_ROUTER_TRANSFER");

  // Unmanaged intruder cannot handoff router
  const st0 = fx.readState();
  st0.terminals.push({
    handle: "term_intruder",
    worktreeId: fx.homeWtId,
    worktreePath: fs.realpathSync(fx.wsDir),
    executionHostId: "host_local",
    agentIdentity: "claude",
    ptyId: "pty_intr",
    incarnationId: "inc_intr",
    tabId: "tab_intr",
    leafId: "leaf_intr",
    connected: true,
    writable: true
  });
  st0.agents.push({
    orcaSessionId: "sess_intr",
    kind: "terminal",
    terminalHandle: "term_intruder",
    worktreeId: fx.homeWtId,
    worktreePath: fs.realpathSync(fx.wsDir),
    executionHostId: "host_local",
    agentIdentity: "claude"
  });
  fx.writeState(st0);
  const envIntruder = {
    ...fx.envRouter,
    ORCA_TERMINAL_HANDLE: "term_intruder",
    ORCA_PANE_KEY: "tab_intr:leaf_intr",
    ORCA_TAB_ID: "tab_intr",
    ORCA_AGENT_SESSION_ID: "sess_intr"
  };
  const intrReq = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "router", "--json"],
    envIntruder,
    { expectFail: true }
  );
  assert.equal(intrReq.error.code, "ERR_NOT_ON_DUTY_ROUTER");

  // 1. Active PM requests router handoff
  const req = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "router", "--reason", "router 上下文过长", "--json"],
    fx.envPm1
  );
  assert.equal(req.ok, true);
  assert.equal(req.result.target_kind, "router");
  const hoId = req.result.handoff.handoff_id;
  const reqMail = fx.readState().messages.find((m) => m.to_handle === "term_router" && m.subject === `handoff:${hoId}`);
  assert.ok(reqMail, "Router must receive stop handoff mail from PM");
  assert.match(reqMail.body, /\/handoff/);
  assert.match(reqMail.body, /handoff submit/);

  // 2. Router runs /handoff and submits to PM (NOT back to router itself!)
  const routerDocPath = path.join(fx.tmpRoot, "router-handoff.md");
  fs.writeFileSync(routerDocPath, [
    "# Router Session Handoff",
    "",
    "## Active Team Roster",
    "- pm1 (t01): term_pm_joined",
    "- pm2 (t02): term_pm_2",
    "- frontend (t01): term_fe_home",
    "",
    "## Next Steps",
    "- Monitor frontend completion and assist with merge window when PM requests."
  ].join("\n"), "utf8");
  const sub = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--handoff-file", routerDocPath, "--json"],
    fx.envRouter
  );
  assert.equal(sub.ok, true);
  assert.equal(sub.result.target_kind, "router");
  assert.equal(sub.result.handler_notified, true);
  assert.equal(sub.result.handler_address, "term_pm_joined", "Router submit MUST notify PM handler, not router itself");

  // 3. PM runs `handoff replace --role router` -> closes old router, spawns fresh dedicated router window with /handoff doc
  const rep = fx.runCli(
    ["handoff", "replace", "--workspace", fx.wsDir, "--role", "router", "--json"],
    fx.envPm1
  );
  assert.equal(rep.ok, true);
  assert.equal(rep.result.target_kind, "router");
  assert.equal(rep.result.closed_old, true);
  assert.ok(fx.readState().closedTerminals.includes("term_router"), "Old router terminal must be closed");
  const newRouter = rep.result.member;
  assert.equal(newRouter.role, "router");
  assert.equal(newRouter.seat_id, null);
  assert.equal(newRouter.managed, false);
  assert.equal(newRouter.gen, 2);
  const verifyMail = fx.readState().messages.find((m) => m.to_handle === newRouter.address && m.subject === `handoff_verify:${hoId}`);
  assert.ok(verifyMail, "New router must receive handoff_verify mail pointing to /handoff snapshot");
  assert.match(verifyMail.body, /前任 Router 已通过 \/handoff/);

  // 4. New router replies verification to PM -> PM runs `handoff complete --role router`
  const st1 = fx.readState();
  st1.messages.push({
    id: "msg_v_router",
    from_handle: newRouter.mail_sender_address,
    to_handle: "orca_session_id:sess_pm_1",
    type: "status",
    subject: "Re: handoff_verify",
    body: [
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${rep.result.verify_packet_id}`,
      "phase: completed",
      "handoff_verified: true",
      "pending_item: Track pm1, pm2, and frontend active windows",
      "next_step: Take over router tenure and monitor incoming window requests"
    ].join("\n")
  });
  fx.writeState(st1);

  const comp = fx.runCli(
    ["handoff", "complete", "--workspace", fx.wsDir, "--role", "router", "--verify-msg-id", "msg_v_router", "--json"],
    fx.envPm1
  );
  assert.equal(comp.ok, true);
  assert.equal(comp.result.handoff.stage, "completed");
  assert.equal(comp.result.new_router.member_id, newRouter.member_id);
  assert.equal(comp.result.new_router.address, newRouter.address);
  assert.equal(comp.result.notifications.sent_count, 2, "Must notify pm2 and frontend (excluding PM caller & new/old router)");
  const notifiedAddrs = comp.result.notifications.recipients.map((r) => r.address).sort();
  assert.deepEqual(notifiedAddrs, ["term_fe_home", "term_pm_2"]);

  // Verify roster.router switched cleanly & status reflects new router
  const stAfter = fx.runCli(["status", "--workspace", fx.wsDir, "--json"], fx.envPm1);
  assert.equal(stAfter.result.router_address, newRouter.address);
  const rosterPath = path.join(fx.homeDir, ".agents", "orca-team", "runtime", stAfter.result.workspace_key, "roster.json");
  const rosterDoc = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  assert.equal(rosterDoc.router.member_id, newRouter.member_id);
  assert.equal(rosterDoc.router_handoff_id, null);
  assert.ok(rosterDoc.tenure_history.some((e) => e.kind === "pm_router_handoff" && e.member_id === newRouter.member_id));

  // Verify retired old router is closed (ERR_CALLER_UNVERIFIED) and even if still live on host would be blocked (ERR_NOT_ON_DUTY_ROUTER)
  const oldRouterClosed = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "frontend", "--json"],
    fx.envRouter,
    { expectFail: true }
  );
  assert.equal(oldRouterClosed.error.code, "ERR_CALLER_UNVERIFIED");

  // Re-attach old router handle to host to prove roster tenure guard STILL blocks a retired previous router
  const stLiveOld = fx.readState();
  stLiveOld.terminals.push({
    handle: "term_router",
    worktreeId: fx.homeWtId,
    worktreePath: fs.realpathSync(fx.wsDir),
    executionHostId: "host_local",
    agentIdentity: "claude",
    ptyId: "pty_router",
    incarnationId: "inc_router",
    tabId: "tab_r",
    leafId: "leaf_r",
    connected: true,
    writable: true
  });
  stLiveOld.agents.push({
    orcaSessionId: "sess_router",
    kind: "terminal",
    terminalHandle: "term_router",
    worktreeId: fx.homeWtId,
    worktreePath: fs.realpathSync(fx.wsDir),
    executionHostId: "host_local",
    agentIdentity: "claude"
  });
  fx.writeState(stLiveOld);
  const oldRouterBlocked = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "frontend", "--json"],
    fx.envRouter,
    { expectFail: true }
  );
  assert.equal(oldRouterBlocked.error.code, "ERR_NOT_ON_DUTY_ROUTER");
});

test("Universal /handoff for worker roles + PM replacing frontend notifies router and other teammates", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"], fx.envPm2);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);

  // PM requests frontend handoff -> prompt MUST default to /handoff skill for non-PM roles too!
  const req = fx.runCli(
    ["handoff", "request", "--workspace", fx.wsDir, "--role", "frontend", "--reason", "上下文过长", "--json"],
    fx.envPm1
  );
  assert.equal(req.ok, true);
  assert.equal(req.result.handoff.use_handoff_skill, true);
  const hoId = req.result.handoff.handoff_id;
  const feReqMail = fx.readState().messages.find((m) => m.to_handle === "term_fe_home" && m.subject === `handoff:${hoId}`);
  assert.match(feReqMail.body, /\/handoff/);

  // Frontend submits /handoff doc -> delivered to PM handler
  const sub = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--body", "# Frontend Handoff\n\nCompleted modal layout. Remaining: hook up API error toast and verify CSS.", "--json"],
    fx.envFe
  );
  assert.equal(sub.ok, true);
  assert.equal(sub.result.handler_address, "term_pm_joined");

  // PM replaces frontend -> completes -> broadcasts to router AND pm2!
  const rep = fx.runCli(["handoff", "replace", "--workspace", fx.wsDir, "--role", "frontend", "--json"], fx.envPm1);
  assert.equal(rep.ok, true);
  const newFe = rep.result.member;
  const st = fx.readState();
  st.messages.push({
    id: "msg_v_fe",
    from_handle: newFe.mail_sender_address,
    to_handle: "orca_session_id:sess_pm_1",
    type: "status",
    subject: "Re: handoff_verify",
    body: [
      `handoff_id: ${hoId}`,
      `in_reply_to_packet: ${rep.result.verify_packet_id}`,
      "phase: completed",
      "handoff_verified: true",
      "pending_item: Hook up API error toast",
      "next_step: Edit error banner and run UI tests"
    ].join("\n")
  });
  fx.writeState(st);

  const comp = fx.runCli(
    ["handoff", "complete", "--workspace", fx.wsDir, "--role", "frontend", "--verify-msg-id", "msg_v_fe", "--json"],
    fx.envPm1
  );
  assert.equal(comp.ok, true);
  const notifiedAddrs = comp.result.notifications.recipients.map((r) => r.address).sort();
  assert.deepEqual(notifiedAddrs, ["term_pm_2", "term_router"], "PM replacing a worker must notify router and other active teammates");
});

test("Selective subset stop-without-reopen: handoff stop --role frontend --role grill -> partial & final finalize-stop --all with zero reopen", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  const feJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);
  const grillJoin = fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "grill", "--task", "t01", "--json"], fx.envPm2);

  const beforeTermCount = fx.readState().terminals.length;

  // PM orders ONLY frontend and grill to stop and handoff WITHOUT reopening
  const stopReq = fx.runCli(
    ["handoff", "stop", "--workspace", fx.wsDir, "--role", "frontend", "--role", "grill", "--reason", "阶段暂停", "--json"],
    fx.envPm1
  );
  assert.equal(stopReq.ok, true);
  assert.equal(stopReq.result.batch, true);
  assert.equal(stopReq.result.no_reopen, true);
  assert.equal(stopReq.result.requested_count, 2);

  // Only frontend submits first
  const feSub = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--no-reopen", "--body", "# Frontend Pause Handoff\n\nPaused cleanly before phase 2. All files committed on branch.", "--json"],
    fx.envFe
  );
  assert.equal(feSub.ok, true);
  assert.equal(feSub.result.no_reopen, true);
  assert.match(feSub.result.next_controller_command, /handoff finalize-stop/);

  // PM runs finalize-stop --all while grill hasn't submitted yet -> closes frontend, keeps grill pending!
  const fin1 = fx.runCli(["handoff", "finalize-stop", "--workspace", fx.wsDir, "--all", "--json"], fx.envPm1);
  assert.equal(fin1.ok, true);
  assert.equal(fin1.result.no_reopen, true);
  assert.equal(fin1.result.finalized_count, 1);
  assert.equal(fin1.result.retired[0].role, "frontend");
  assert.equal(fin1.result.retired[0].handoff.stage, "retired_no_reopen");
  assert.equal(fin1.result.pending.length, 1);
  assert.equal(fin1.result.pending[0].role, "grill");
  assert.ok(fx.readState().closedTerminals.includes("term_fe_home"));
  assert.ok(!fx.readState().closedTerminals.includes("term_pm_2"));

  // Grill now submits its /handoff doc -> PM runs finalize-stop --all again
  const grillSub = fx.runCli(
    ["handoff", "submit", "--workspace", fx.wsDir, "--no-reopen", "--body", "# Grill Pause Handoff\n\nCaptured decisions D1-D4 in decision-map.md. Resume with D5.", "--json"],
    fx.envPm2
  );
  assert.equal(grillSub.ok, true);

  const fin2 = fx.runCli(["handoff", "finalize-stop", "--workspace", fx.wsDir, "--all", "--json"], fx.envPm1);
  assert.equal(fin2.ok, true);
  assert.equal(fin2.result.finalized_count, 1);
  assert.equal(fin2.result.pending.length, 0);
  assert.ok(fx.readState().closedTerminals.includes("term_pm_2"));
  assert.ok(fin2.result.stop_summary_path && fs.existsSync(fin2.result.stop_summary_path));

  // Verify ZERO successors spawned, seats cleared, router & PM untouched!
  assert.equal(fx.readState().terminals.length, beforeTermCount - 2, "Must close 2 terminals and spawn ZERO successors");
  const stAfter = fx.runCli(["status", "--workspace", fx.wsDir, "--json"], fx.envPm1);
  const rosterPath = path.join(fx.homeDir, ".agents", "orca-team", "runtime", stAfter.result.workspace_key, "roster.json");
  const rosterDoc = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  assert.equal(rosterDoc.seats[feJoin.result.seat.seat_id].current_member_id, null);
  assert.equal(rosterDoc.seats[feJoin.result.seat.seat_id].handoff_id, null);
  assert.equal(rosterDoc.seats[grillJoin.result.seat.seat_id].current_member_id, null);
  assert.equal(rosterDoc.seats[grillJoin.result.seat.seat_id].handoff_id, null);
  assert.equal(rosterDoc.router.address, "term_router", "Router must remain active when not targeted");
});

test("Full-team stop-without-reopen (--all --include-router) and member-initiated --no-reopen pause", (t) => {
  const fx = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx.tmpRoot, { recursive: true, force: true }));

  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t01", "--json"], fx.envPm1);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "pm", "--task", "t02", "--json"], fx.envPm2);
  fx.runCli(["member", "join", "--workspace", fx.wsDir, "--role", "frontend", "--task", "t01", "--json"], fx.envFe);

  const beforeTermCount = fx.readState().terminals.length;

  // PM orders EVERYONE else (including router!) to stop and handoff with zero reopen
  const stopAll = fx.runCli(
    ["handoff", "stop", "--workspace", fx.wsDir, "--all", "--include-router", "--reason", "今日收工，全部停工", "--json"],
    fx.envPm1
  );
  assert.equal(stopAll.ok, true);
  assert.equal(stopAll.result.batch, true);
  assert.equal(stopAll.result.no_reopen, true);
  assert.equal(stopAll.result.requested_count, 3, "Must target pm2, frontend, and router (excluding caller pm1)");

  // All 3 submit their /handoff docs to PM
  fx.runCli(["handoff", "submit", "--workspace", fx.wsDir, "--no-reopen", "--body", "# PM2 Handoff\n\nPaused task t02 spec cleanly. Resume from section 3.", "--json"], fx.envPm2);
  fx.runCli(["handoff", "submit", "--workspace", fx.wsDir, "--no-reopen", "--body", "# FE Handoff\n\nPaused UI refactor on branch main. Tests green.", "--json"], fx.envFe);
  fx.runCli(["handoff", "submit", "--workspace", fx.wsDir, "--no-reopen", "--body", "# Router Handoff\n\nAll tasks paused cleanly. Ready for next session bind.", "--json"], fx.envRouter);

  // PM finalizes all stops in one command -> closes all 3 windows, unbinds router, writes consolidated stop summary
  const fin = fx.runCli(["handoff", "finalize-stop", "--workspace", fx.wsDir, "--all", "--json"], fx.envPm1);
  assert.equal(fin.ok, true);
  assert.equal(fin.result.finalized_count, 3);
  assert.equal(fin.result.pending.length, 0);
  assert.equal(fx.readState().terminals.length, beforeTermCount - 3, "Must close 3 terminals and spawn ZERO successors");
  assert.ok(fx.readState().closedTerminals.includes("term_router"));
  assert.ok(fx.readState().closedTerminals.includes("term_pm_2"));
  assert.ok(fx.readState().closedTerminals.includes("term_fe_home"));

  const summaryText = fs.readFileSync(fin.result.stop_summary_path, "utf8");
  assert.match(summaryText, /停工交接汇总/);
  assert.match(summaryText, /router/);
  assert.match(summaryText, /frontend/);
  assert.match(summaryText, /pm/);
  for (const r of fin.result.retired) {
    assert.ok(r.snapshot_path && fs.existsSync(r.snapshot_path));
    assert.ok(summaryText.includes(r.snapshot_path));
  }

  // Verify roster state is completely consistent with router unbound!
  const stAfter = fx.runCli(["status", "--workspace", fx.wsDir, "--json"], fx.envPm1);
  assert.equal(stAfter.ok, true);
  assert.equal(stAfter.result.router_status, "unbound");
  const rosterPath = path.join(fx.homeDir, ".agents", "orca-team", "runtime", stAfter.result.workspace_key, "roster.json");
  const rosterDoc = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  assert.equal(rosterDoc.router, null);
  assert.equal(rosterDoc.router_handoff_id, null);
  assert.ok(rosterDoc.tenure_history.some((e) => e.kind === "router_retired_no_reopen"));

  // Also verify agent-initiated --no-reopen submit in a fresh fixture
  const fx2 = createHandoffFixture({ allowMultiPm: true });
  t.after(() => fs.rmSync(fx2.tmpRoot, { recursive: true, force: true }));
  fx2.runCli(["member", "join", "--workspace", fx2.wsDir, "--role", "pm", "--task", "t01", "--json"], fx2.envPm1);
  const selfPause = fx2.runCli(
    ["handoff", "submit", "--workspace", fx2.wsDir, "--no-reopen", "--body", "# Self-paused PM Handoff\n\nUser asked me to pause and handoff without reopening.", "--json"],
    fx2.envPm1
  );
  assert.equal(selfPause.ok, true);
  assert.equal(selfPause.result.no_reopen, true);
  const termsBefore2 = fx2.readState().terminals.length;
  const routerStop = fx2.runCli(["handoff", "finalize-stop", "--workspace", fx2.wsDir, "--json"], fx2.envRouter);
  assert.equal(routerStop.ok, true);
  assert.equal(routerStop.result.finalized_count, 1);
  assert.equal(fx2.readState().terminals.length, termsBefore2 - 1, "Zero successor spawned on self-initiated --no-reopen");
  assert.ok(fx2.readState().closedTerminals.includes("term_pm_joined"));
});
