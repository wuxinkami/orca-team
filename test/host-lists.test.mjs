import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { setImmediate as tick } from "node:timers/promises";
import { withCommandReads } from "../skills/orca-team/lib/core/read-phase.mjs";
import { safeRealpath } from "../skills/orca-team/lib/core/paths.mjs";
import { acquireWorkspaceLock, atomicWriteJson } from "../skills/orca-team/lib/core/lock-store.mjs";
import { readRoster } from "../skills/orca-team/lib/runtime/roster-store.mjs";
import { indexRoundParticipants } from "../skills/orca-team/lib/runtime/session-log.mjs";
import { runCommand } from "../skills/orca-team/lib/commands/router.mjs";
import { fetchHostLists, limitHostReads } from "../skills/orca-team/lib/orca/host-lists.mjs";
import { fetchAllWorktreePsRows, resolveWorkspaceLive, verifyLiveCaller } from "../skills/orca-team/lib/orca/workspace.mjs";
import { findReclaimCandidates } from "../skills/orca-team/lib/domain/reclaim-match.mjs";
import { listRoster, reconcileRoster, resolveJoinTargetLiveInstance } from "../skills/orca-team/lib/domain/roster.mjs";

function fixture(t, n = 30) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-list-"));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const workspaces = Array.from({ length: n }, (_, i) => ({
    worktreeId: "w" + i, hostId: "h1", address: { worktree: "id:w" + i, environment: "local" }
  }));
  const workspace = workspaces[0];
  const roster = { seats: {}, members: {}, managed_worktrees: Object.fromEntries(workspaces.slice(1).map(w =>
    [w.worktreeId, { worktree_id: w.worktreeId, address_worktree: w.address.worktree, status: "active" }])) };
  fs.writeFileSync(path.join(runtimeDir, "roster.json"), JSON.stringify(roster));
  const terminal = { handle: "term_1", hostId: "h1", worktreeId: "w0", connected: true, writable: true,
    tabId: "t", leafId: "l", ptyId: "p", incarnationId: "i", agentIdentity: "codex" };
  const agent = { kind: "terminal", paneKey: "t:l", hostId: "h1", worktreeId: "w0", orcaSessionId: "s" };
  const chat = { kind: "chat", agent: "codex", hostId: "h1", worktreeId: "w" + (n - 1), orcaSessionId: "c" };
  const env = { ORCA_TERMINAL_HANDLE: terminal.handle, ORCA_PANE_KEY: "t:l" };
  const state = { terminals: [terminal], agents: [agent, chat], caller: null, active: 0, peak: 0, calls: [] };
  const read = (key, reply) => async (opts = {}) => {
    state.calls.push({ key, opts });
    state.peak = Math.max(state.peak, ++state.active);
    try {
      await tick();
      return { ok: true, result: reply(opts) };
    } finally { state.active--; }
  };
  const list = key => read(key, opts => ({
    [key]: state[key].filter(r => !opts.worktree || opts.worktree === "id:" + r.worktreeId),
    hostScope: { hostIds: ["h1"], omittedHostIds: [] },
    ...state.page?.(key, opts)
  }));
  const orcaClient = { status: read("status", () => ({ caller: state.caller })),
    terminalShow: read("show", h => ({ terminal: state.terminals.find(row => row.handle === h) })),
    terminalList: list("terminals"), agentList: list("agents") };
  const ctx = { workspace, runtimeDir, roster, orcaClient, caller: { address: "term_caller" } };
  return { ctx, state, env, terminal, agent, chat, workspaces, count: key => state.calls.filter(call => call.key === key).length,
    verify: () => verifyLiveCaller({ orcaClient, env, expectedHostId: "h1", expectedEnvironment: "local", allowedWorkspaces: workspaces }),
    join: (targetAddress = "orca_session_id:c") => resolveJoinTargetLiveInstance({ ...ctx, targetAddress }) };
}

test("30 worktrees: terminal proof skips terminal list, overlaps status/show and pins the agent", async t => {
  const f = fixture(t);
  const caller = await f.verify();
  assert.equal(caller.sessionRef, "pty:p:i|sess:s");
  assert.deepEqual(f.state.calls.map(c => c.key).sort(), ["agents", "show", "status"]);
  assert.equal(f.state.peak, 2);
});

test("30 worktrees: Chat caller and delegated join each need one agent query", async t => {
  const f = fixture(t);
  f.state.caller = { live: true, orcaSessionId: "c" };
  delete f.env.ORCA_TERMINAL_HANDLE;
  assert.equal((await f.verify()).worktreeId, "w29");
  assert.equal(f.count("agents"), 1);
  assert.equal((await f.join()).targetWorkspace.worktreeId, "w29");
  assert.equal(f.count("agents"), 2);
  assert.equal(f.count("terminals"), 0);
  f.state.agents.push({ ...f.chat, worktreeId: "w4", tabId: "other" });
  await assert.rejects(f.verify, { code: "ERR_CALLER_AMBIGUOUS" });
  await assert.rejects(() => f.join(), { code: "ERR_CALLER_AMBIGUOUS" });
});

test("30 worktrees: delegated terminal join locates owner once and bounds missing targets", async t => {
  const f = fixture(t);
  f.terminal.worktreeId = f.agent.worktreeId = "w25";
  const target = await f.join("term_1");
  assert.equal(target.targetWorkspace.worktreeId, "w25");
  assert.equal(target.orcaSessionId, "s");
  assert.equal(f.count("show"), 1);
  f.state.calls.length = 0;
  await assert.rejects(() => f.join("term_absent"), { code: "ERR_UNMANAGED_NOT_FOUND" });
  assert.equal(f.count("show"), 1);
  assert.equal(f.count("terminals"), 1);
});

test("both broad queries truncated: actual CLI peak is two, including simultaneous fallbacks", async t => {
  const f = fixture(t);
  f.state.page = (_, opts) => ({ truncated: !opts.worktree });
  await listRoster(f.ctx);
  assert.equal(f.state.calls.length, 62);
  assert.equal(f.state.peak, 2);
});

test("terminal list expands totalCount once, agent list only falls back by worktree", async t => {
  const f = fixture(t);
  f.state.page = (key, opts) => {
    if (key === "agents") return { truncated: !opts.worktree };
    if (!opts.limit) return { totalCount: 2 };
    return { terminals: [f.terminal, { ...f.terminal, handle: "term_x", worktreeId: "foreign" }], totalCount: 2 };
  };
  const list = await listRoster(f.ctx);
  assert.equal(f.count("terminals"), 2);
  assert.equal(f.state.calls.find(c => c.opts.limit)?.opts.limit, 2);
  assert.equal(f.count("agents"), 31);
  assert.ok(!list.unmanaged.some(row => row.address === "term_x"));
  assert.equal(f.state.peak, 2);
});

test("omitted host, missing host coverage and truncated targeted pages never prove absence or uniqueness", async t => {
  for (const n of [1, 3]) {
    const f = fixture(t, n);
    for (const page of [{ hostScope: { hostIds: ["h1"], omittedHostIds: ["h2"] } },
      { hostScope: { hostIds: ["h2"] } }, { totalCount: 90 }, { truncated: true }, { agents: null }]) {
      f.state.page = key => key === "agents" ? page : {};
      await assert.rejects(f.verify, { code: "ERR_HOST_UNAVAILABLE" });
      await assert.rejects(() => f.join(), { code: "ERR_HOST_UNAVAILABLE" });
      await assert.rejects(() => listRoster(f.ctx), { code: "ERR_HOST_UNAVAILABLE" });
    }
  }
});

test("incomplete show falls back, conflicting pane, host, session and non-live status still fail", async t => {
  const f = fixture(t);
  f.ctx.orcaClient.terminalShow = async () => ({ ok: true, result: { terminal: { handle: "term_1" } } });
  assert.equal((await f.verify()).sessionRef, "pty:p:i|sess:s");
  assert.equal(f.count("terminals"), 1);
  f.env.ORCA_PANE_KEY = "spoof";
  await assert.rejects(f.verify, { code: "ERR_CALLER_CONFLICT" });
  f.env.ORCA_PANE_KEY = "t:l";
  f.terminal.hostId = "other";
  await assert.rejects(f.verify, { code: "ERR_CALLER_WRONG_HOST" });
  f.terminal.hostId = "h1";
  f.env.ORCA_AGENT_SESSION_ID = "s";
  f.agent.worktreeId = "w3";
  await assert.rejects(f.verify, { code: "ERR_CALLER_CONFLICT" });
  f.state.caller = { live: false };
  await assert.rejects(f.verify, { code: "ERR_CALLER_UNVERIFIED" });
});

test("a command reuses worktree ps, status and scoped lists until the next lock or write", async t => {
  const f = fixture(t);
  const { orcaClient, runtimeDir } = f.ctx;
  const rows = f.workspaces.map(w => ({ ...w, worktreeInstanceId: "instance_" + w.worktreeId }));
  const status = orcaClient.status;
  orcaClient.status = async () => {
    const res = await status();
    res.result.installationId = "installation";
    return res;
  };
  orcaClient.worktreePs = async args => {
    f.state.calls.push({ key: "ps", args });
    return { ok: true, result: { worktrees: rows } };
  };
  const resolve = worktreeId => resolveWorkspaceLive({ orcaClient, worktreeId });
  await withCommandReads(false, async () => {
    const [physical, home] = await Promise.all([resolve("w1"), resolve("w0")]);
    assert.notEqual(physical.key, home.key);
    await f.verify();
    await f.join();
    assert.deepEqual(f.state.calls.map(c => c.key), ["ps", "status", "show", "agents"]);
    await listRoster(f.ctx);
    assert.equal(f.count("terminals"), 1);
    assert.equal(f.count("agents"), 1);
    const lock = acquireWorkspaceLock(runtimeDir);
    lock.release();
    await f.join();
    assert.equal(f.count("agents"), 2);
  });
  await withCommandReads(false, f.join);
  assert.equal(f.count("agents"), 3);
});

test("worktree listing expands once on a count gap, retries failed reads and refuses omitted hosts", async () => {
  let calls = 0;
  const client = { worktreePs: async args => {
    calls++;
    if (calls === 1) return { ok: false, result: { worktrees: [] } };
    if (calls === 2) return { ok: true, result: { worktrees: [], totalCount: 2 } };
    if (calls === 3) assert.deepEqual(args, ["--limit", "2"]);
    return { ok: true, result: { worktrees: [{}, {}], hostScope: { omittedHostIds: ["h2"] } } };
  } };
  await withCommandReads(true, async () => {
    await assert.rejects(fetchAllWorktreePsRows(client), { code: "ERR_WORKTREE_PS_FAILED" });
    await assert.rejects(fetchAllWorktreePsRows(client), { code: "ERR_WORKSPACE_LIST_TRUNCATED" });
  });
  assert.equal(calls, 3);
});

test("two clients and overlapping scopes share a command budget at the actual call site", async t => {
  const f = fixture(t, 100);
  const first = limitHostReads(f.ctx.orcaClient);
  const second = { ...first, agentList: f.ctx.orcaClient.agentList };
  const load = orcaClient => fetchHostLists({ orcaClient, workspaces: f.workspaces });
  await withCommandReads(false, () => Promise.all([load(first), load(first), load(second)]));
  assert.equal(f.state.calls.length, 4);
  assert.equal(f.state.peak, 2);
  f.state.calls.length = 0;
  f.state.page = (key, opts) => {
    if (!opts.worktree) return { truncated: true };
    if (key === "agents") throw new Error("unavailable");
  };
  await assert.rejects(() => load(first), /unavailable/);
  assert.equal(f.state.active, 0);
  assert.ok(f.state.calls.length < 12);
});

test("environment groups cannot supply each other's endpoints even if a selector or pane is reused", async t => {
  const f = fixture(t, 3);
  f.ctx.roster.managed_worktrees.w2.environment = "remote";
  atomicWriteJson(path.join(f.ctx.runtimeDir, "roster.json"), f.ctx.roster);
  f.state.page = (kind, opts) => kind === "agents"
    ? { agents: opts.environment === "local" ? [f.agent, f.chat] : [] }
    : {};
  await assert.rejects(() => f.join(), { code: "ERR_UNMANAGED_NOT_FOUND" });
  const result = await listRoster(f.ctx);
  assert.equal(result.unmanaged.some(r => r.address === "orca_session_id:c"), false);
  assert.deepEqual(f.state.calls.filter(c => c.key === "terminals").map(c => c.opts.worktree), [undefined, "id:w2"]);
});

test("complete terminal show selects the correct environment for session proof", async t => {
  const f = fixture(t, 2);
  f.workspaces[1].address.environment = "remote";
  f.env.ORCA_AGENT_SESSION_ID = "s";
  assert.equal((await f.verify()).sessionRef, "pty:p:i|sess:s");
  f.state.page = (kind, opts) => kind === "agents"
    ? { agents: opts.environment === "remote" ? [f.agent] : [] } : {};
  await assert.rejects(f.verify, { code: "ERR_CALLER_CONFLICT" });
});

test("partial show cannot combine two incarnations and session verification requires one location", async t => {
  const f = fixture(t);
  const partial = { ...f.terminal, writable: undefined, incarnationId: "i2" };
  f.ctx.orcaClient.terminalShow = async () => ({ ok: true, result: { terminal: partial } });
  await assert.rejects(f.verify, { code: "ERR_CALLER_CONFLICT" });
  await assert.rejects(() => f.join("term_1"), { code: "ERR_CALLER_CONFLICT" });
  partial.incarnationId = "i";
  f.state.agents.push({ ...f.agent, worktreeId: "w3", paneKey: "elsewhere" });
  await assert.rejects(f.verify, { code: "ERR_CALLER_AMBIGUOUS" });
});

test("status reads one roster and discards path and roster snapshots after a command or write", async t => {
  const f = fixture(t, 1);
  const { runtimeDir } = f.ctx;
  const file = path.join(runtimeDir, "roster.json");
  const reads = t.mock.method(fs, "readFileSync");
  await runCommand(["status"], { context: f.ctx, homeDir: runtimeDir });
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  const realpath = t.mock.method(fs.realpathSync, "native");
  await withCommandReads(true, () => {
    assert.equal(safeRealpath(runtimeDir), safeRealpath(runtimeDir));
    assert.equal(realpath.mock.callCount(), 1);
    assert.equal(readRoster(runtimeDir).active_round_id, undefined);
    atomicWriteJson(file, { active_round_id: "next" });
    assert.equal(readRoster(runtimeDir).active_round_id, "next");
    safeRealpath(runtimeDir);
    assert.equal(realpath.mock.callCount(), 2);
  });
});

test("status marks incomplete evidence unknown, and reconcile never commits it", async t => {
  const f = fixture(t, 1);
  const file = path.join(f.ctx.runtimeDir, "roster.json");
  f.ctx.roster.router = { address: "term_router" };
  f.ctx.roster.seats = { backend: { current_member_id: "m" } };
  f.ctx.roster.members = { m: { address: "term_1", member_id: "m", status: "active" } };
  atomicWriteJson(file, f.ctx.roster);
  f.state.page = () => ({ truncated: true });
  const status = await runCommand(["status"], { context: f.ctx, homeDir: f.ctx.runtimeDir });
  assert.equal(status.router_status, "unverifiable");
  assert.equal(status.seats[0].sync_status, "unverified");
  await assert.rejects(() => reconcileRoster(f.ctx), { code: "ERR_HOST_UNAVAILABLE" });
  assert.deepEqual(readRoster(f.ctx.runtimeDir), f.ctx.roster);
});

test("100 restored terminals keep ambiguous matches out of reclaim without scanning every agent per seat", () => {
  const roster = { members: {}, seats: {} };
  const liveTerminals = [], liveAgents = [];
  let paneReads = 0;
  for (let i = 0; i < 100; i++) {
    const id = "m" + i;
    roster.members[id] = { member_id: id, seat_id: id, role: "backend", surface: "terminal", managed: true,
      status: "active", pane_key: "t:" + i, address: "term_old_" + i, incarnation_id: "old", pty_id: "p" + i };
    roster.seats[id] = { seat_id: id, current_member_id: id };
    liveTerminals.push({ worktreeId: "w0", handle: "term_new_" + i, paneKey: "t:" + i, ptyId: "p" + i,
      incarnationId: "new", agentIdentity: "codex", connected: true, writable: true });
    liveAgents.push({ worktreeId: "w0", kind: "terminal", orcaSessionId: "s" + i,
      get paneKey() { paneReads++; return "t:" + i; } });
  }
  liveTerminals.push({ ...liveTerminals[0], handle: "term_duplicate" });
  const candidates = findReclaimCandidates({ roster, liveTerminals, liveAgents });
  assert.equal(candidates.length, 99);
  assert.ok(!candidates.some(c => c.member_id === "m0"));
  assert.ok(paneReads < 1000, "expected linear pane access, got " + paneReads);
});

test("100 rounds visit members once and preserve router, labels and participant order", () => {
  let visits = 0;
  const roster = { rounds: {}, members: {}, active_round_id: "r99", router: { member_id: "router" },
    unmanaged_labels: { u: { round_id: "r0", address: "u" }, other: { round_id: "r0", address: "a0" } } };
  for (let i = 0; i < 100; i++) {
    roster.rounds["r" + i] = { router_member_ids: ["router"] };
    roster.members["m" + i] = { member_id: "m" + i, address: "a" + i, get round_id() { visits++; return "r" + i; } };
  }
  const participants = indexRoundParticipants(roster, Object.keys(roster.rounds));
  for (let i = 0; i < 100; i++) {
    assert.deepEqual(participants("r" + i).map(m => m.member_id || m.address),
      ["router", "m" + i, ...(i === 0 ? ["u"] : [])]);
  }
  assert.equal(visits, 100);
});
