import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  routerBind,
  routerTransfer,
  routerTakeover,
  assignPmTask,
  spawnMember,
  closeMember,
  listRoster,
  readRoster,
  startRound,
  listRounds,
  resolveWorkspacePackId,
  syncRosterSessionLog,
  labelUnmanaged,
  reconcileRoster,
  reclaimMember,
  syncMemberSessionFromHost
} from "../skills/orca-team/lib/roster.mjs";
import {
  bindTranslator,
  markReviewSummarized,
  readReviewRound,
  recordReviewOpinion,
  resolveTranslatorRelay,
  startReview
} from "../skills/orca-team/lib/domain/review.mjs";
import {
  prepareHandoff,
  saveHandoffSnapshot,
  closeOldMember,
  readHandoffState,
  spawnSuccessor,
  completeHandoff
} from "../skills/orca-team/lib/handoff.mjs";
import { assertSessionIdentity } from "../skills/orca-team/lib/domain/policy.mjs";
import { recordPacketDelivery } from "../skills/orca-team/lib/protocol/delivery.mjs";
import { allocateSessionLogPath, getSessionLogDir } from "../skills/orca-team/lib/runtime/session-log.mjs";
import { teamStatus } from "../skills/orca-team/lib/domain/status.mjs";
import {
  beginLockedMailDelivery,
  finishLockedMailDelivery,
  formatPacket,
  parsePacket,
  saveImmutablePacketSnapshot,
  verifyPacketBeforeSend
} from "../skills/orca-team/lib/packet.mjs";
import { runCommand } from "../skills/orca-team/lib/commands/router.mjs";
import { readPendingOps, atomicWriteJson } from "../skills/orca-team/lib/lock.mjs";
import { OrcaTeamError } from "../skills/orca-team/lib/errors.mjs";
import { loadBuiltinPack } from "../skills/orca-team/lib/packs/registry.mjs";
import { confirmKickoffSchedule } from "../skills/orca-team/lib/domain/kickoff.mjs";
import { validateLaunchPreferences } from "../skills/orca-team/lib/orca/capabilities.mjs";

function makeFakeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-ho-"));
  const wsRoot = path.join(root, "ws");
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(path.join(wsRoot, "src"), { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  const wtId = "r1::" + wsRoot;

  const state = {
    nextTerm: 10,
    defaultSurface: "terminal",
    terminals: [
      { handle: "term_sec_1", worktreeId: wtId, worktreePath: wsRoot, executionHostId: "h1", agentIdentity: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", paneKey: "pane_sec", tabId: "tab_s1", leafId: "leaf_s1", connected: true },
      { handle: "term_sec_2", worktreeId: wtId, worktreePath: wsRoot, executionHostId: "h1", agentIdentity: "claude", ptyId: "pty_sec2", incarnationId: "inc_sec2", paneKey: "pane_sec2", tabId: "tab_s2", leafId: "leaf_s2", connected: true },
      { handle: "term_user_manual", worktreeId: wtId, worktreePath: wsRoot, executionHostId: "h1", agentIdentity: "codex", ptyId: "pty_man", incarnationId: "inc_man_1", paneKey: "pane_man", tabId: "tab_m", leafId: "leaf_m", connected: true },
      { handle: "term_plain_shell", worktreeId: wtId, worktreePath: wsRoot, executionHostId: "h1", agentIdentity: null, ptyId: "pty_sh", incarnationId: "inc_sh", paneKey: "pane_sh", tabId: "tab_sh", leafId: "leaf_sh", connected: true }
    ],
    agents: [
      { orcaSessionId: "sess_chat_1", worktreeId: wtId, executionHostId: "h1", agent: "claude", kind: "chat", state: "done" },
      { orcaSessionId: "sess_hermes", worktreeId: wtId, executionHostId: "h1", agent: "hermes", kind: "chat", state: "done" }
    ],
    closeBehavior: "killed",
    renameCalls: [],
    closeCalls: [],
    launchCalls: [],
    mail: []
  };

  const orcaClient = {
    terminalShow: async (h) => {
      const found = state.terminals.find((t) => t.handle === h);
      return found ? { ok: true, result: { terminal: found } } : { ok: false, error: { code: "terminal_not_found" } };
    },
    terminalList: async () => ({ ok: true, result: { terminals: [...state.terminals] } }),
    agentList: async () => ({ ok: true, result: { agents: [...state.agents] } }),
    launchAgent: async (opts) => {
      state.launchCalls.push(opts);
      const n = state.nextTerm++;
      if ((opts.surface ?? state.defaultSurface) === "chat") {
        const sid = `sess_new_${n}`;
        state.agents.push({ orcaSessionId: sid, worktreeId: wtId, executionHostId: "h1", agent: opts.agent, kind: "chat", state: "done" });
        return {
          ok: true,
          result: {
            worktreeId: wtId,
            operationId: `op_launch_${n}`,
            outcome: { kind: "structured", handle: `chat_${n}`, sessionId: sid },
            receipt: { mode: "chat", detail: "explicit" },
            prompt: opts.prompt ? { outcome: "journaled" } : undefined
          }
        };
      }
      const handle = `term_m_${n}`;
      const t = { handle, worktreeId: wtId, worktreePath: wsRoot, executionHostId: "h1", agentIdentity: opts.agent, ptyId: `pty_${n}`, incarnationId: `inc_${n}`, paneKey: `pane_${n}`, tabId: `tab_${n}`, leafId: `leaf_${n}`, connected: true };
      state.terminals.push(t);
      // Real v1.4.290 terminal outcome gives handle & paneKey (NO ptyId/incarnationId — enriched via terminalShow!)
      return {
        ok: true,
        result: {
          worktreeId: wtId,
          operationId: `op_launch_${n}`,
          outcome: { kind: "terminal", handle, paneKey: t.paneKey },
          receipt: { mode: "terminal", detail: "explicit" },
          prompt: opts.prompt ? { outcome: "handed-to-terminal" } : undefined
        }
      };
    },
    sendMail: async ({ to, bodyFile }) => {
      const id = `msg_verify_${state.mail.length + 1}`;
      state.mail.push({ id, to, body: fs.readFileSync(bodyFile, "utf8") });
      return { ok: true, result: { messageId: id } };
    },
    renameMember: async (opts) => {
      state.renameCalls.push(opts);
      if (opts.surface === "chat") return { ok: true, result: { name: opts.title, applied: true } };
      return { ok: true, result: { rename: { handle: opts.handle, tabId: "tab_1", title: opts.title } } };
    },
    closeTerminal: async (handle) => {
      state.closeCalls.push(handle);
      if (state.closeBehavior === "unverifiable_zero") {
        return { ok: true, result: { close: { handle, ptyKilled: false } } };
      }
      state.terminals = state.terminals.filter((t) => t.handle !== handle);
      return { ok: true, result: { close: { handle, ptyKilled: true } } };
    }
  };

  const workspace = {
    key: "ws_abcdef1234567890",
    worktreeId: wtId,
    workspaceRoot: wsRoot,
    hostId: "h1",
    address: { environment: "local", worktree: "id:" + wtId }
  };

  return { root, wsRoot, runtimeDir, state, orcaClient, workspace };
}

const VALID_SNAPSHOT_BODY = `## 已完成
完成登录表单组件。

## 未完成
待补充错误提示单测。

## 已改文件与未提交状态
已修改 src/login.tsx，未提交。

## 已停后台写者
已停止本地 vite watch 进程，无后台写者运行。

## 已知风险与阻塞
接口返回码待后端确认。

## 下一步与验证命令
运行 npm test 验证表单校验。
`;

function approveSchedule({ runtimeDir, caller, pack = loadBuiltinPack("default"), homeDir = null, roles = {}, phase = "all" }) {
  const effectivePack = (pack?.roles || pack?.manifest?.roles)
    ? { ...pack, roles: pack.roles || pack.manifest.roles }
    : loadBuiltinPack(pack?.pack_id || "default");
  const baseRoles = {};
  for (const roleName of Object.keys(effectivePack.roles || {})) {
    baseRoles[roleName] = {
      enabled: true,
      default_candidate: "c_default",
      default_skills: [],
      candidates: {
        c_default: { candidate_id: "c_default", enabled: true, agent: "codex", surface: "terminal" },
        c_auto: { candidate_id: "c_auto", enabled: true, agent: "codex" }
      }
    };
  }
  for (const [roleName, spec] of Object.entries(roles)) {
    const existing = baseRoles[roleName]?.candidates || {};
    baseRoles[roleName] = {
      enabled: true,
      default_candidate: spec.default_candidate || Object.keys(spec.candidates)[0],
      default_skills: spec.default_skills || [],
      candidates: {
        ...existing,
        ...spec.candidates
      }
    };
  }
  return confirmKickoffSchedule({
    runtimeDir,
    homeDir,
    caller,
    effective: { pack: effectivePack, roles: baseRoles, fresh_worker_per_task: false },
    pack: effectivePack,
    phase: effectivePack.manifest?.phases ? phase : null
  });
}

function boundTeam(t, packId = "default", withLog = false) {
  const env = makeFakeEnv();
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  if (withLog) env.homeDir = path.join(env.root, "home");
  const caller = { address: "term_sec_1", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec:inc_sec" };
  const pack = loadBuiltinPack(packId);
  routerBind({ ...env, caller, orchestration: { id: packId } });
  approveSchedule({ runtimeDir: env.runtimeDir, caller, pack, homeDir: env.homeDir || null });
  const spawn = (role, options = {}) => {
    const targetPack = options.pack || pack;
    const cand = options.candidate || { agent: "codex", surface: "terminal" };
    if (options.pack || options.candidate) {
      let valid = true;
      try {
        validateLaunchPreferences(cand);
      } catch {
        valid = false;
      }
      if (valid && cand.enabled !== false) {
        approveSchedule({
          runtimeDir: env.runtimeDir,
          caller: options.caller || caller,
          pack: targetPack,
          homeDir: env.homeDir || null,
          roles: {
            [role]: {
              candidates: {
                [cand.candidate_id || "c_custom"]: {
                  candidate_id: cand.candidate_id || "c_custom",
                  enabled: true,
                  ...cand
                }
              }
            }
          }
        });
      }
    }
    return spawnMember({ ...env, caller, pack, role, candidate: cand, ...options });
  };
  return { ...env, caller, pack, spawn };
}

test("concurrent PM launches reserve one primary and replay the original reservation during recovery", async t => {
  const team = boundTeam(t);
  let entered, finish;
  const launching = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  const delayed = { ...team.orcaClient, launchAgent: async () => {
    entered();
    await hold;
    throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "Host reply was lost", { orcaData: { operationId: "op_primary" } });
  }};
  const options = { taskId: "one", autoTier: true };
  const first = team.spawn("pm", { ...options, orcaClient: delayed });
  await launching;
  const [reservation] = Object.values(readPendingOps(team.runtimeDir).ops);
  assert.equal(reservation.seat_role_tier, "primary");
  const duplicate = () => team.spawn("pm", { taskId: "one", seatTier: "primary" });
  await assert.rejects(duplicate, { code: "ERR_DUPLICATE_PRIMARY" });
  assert.equal((await team.spawn("pm", options)).seat.seat_role_tier, "co");
  assert.equal((await team.spawn("pm", { ...options, taskId: "two" })).seat.seat_role_tier, "primary");
  finish();
  await assert.rejects(first, { code: "ERR_ORCA_CLI_FAILED", details: {
    orcaData: { operationId: "op_primary" }, operationId: "op_primary", launch_status: "unknown"
  } });
  await assert.rejects(duplicate, { code: "ERR_DUPLICATE_PRIMARY" });
  const restored = await team.spawn("pm", { ...options, retryLaunch: "op_primary" });
  assert.equal(restored.seat.seat_id, reservation.seat_id);
  assert.equal(restored.seat.seat_role_tier, "primary");
  prepareHandoff({ ...team, seatId: restored.seat.seat_id });
  await assert.rejects(duplicate, { code: "ERR_DUPLICATE_PRIMARY" });
  assert.equal((await team.spawn("pm", options)).seat.seat_role_tier, "co");
});

test("a resident PM assigned to a task and an unscoped grill reserve leadership for their tasks", async t => {
  const team = boundTeam(t);
  const resident = await team.spawn("pm");
  assignPmTask({ ...team, taskId: "one", memberId: resident.member.member_id });
  await assert.rejects(team.spawn("pm", { taskId: "one", seatTier: "primary" }), { code: "ERR_DUPLICATE_PRIMARY" });
  assert.equal((await team.spawn("pm", { taskId: "one", autoTier: true })).seat.seat_role_tier, "co");

  const interviews = boundTeam(t, "mattpocock");
  const scoped = await interviews.spawn("grill", { taskId: "one", seatTier: "lead" });
  await assert.rejects(interviews.spawn("grill", { seatTier: "lead" }), { code: "ERR_INVALID_LEAD" });
  const second = await interviews.spawn("grill", { taskId: "two", autoTier: true });
  assert.equal(second.seat.seat_role_tier, "lead");
  for (const current of [scoped, second]) await closeMember({ ...interviews, memberId: current.member.member_id });
  const lead = await interviews.spawn("grill", { autoTier: true });
  prepareHandoff({ ...interviews, seatId: lead.seat.seat_id });
  await assert.rejects(interviews.spawn("grill", { taskId: "two", seatTier: "lead" }), { code: "ERR_INVALID_LEAD" });
  assert.equal((await interviews.spawn("grill", { taskId: "two", autoTier: true })).seat.seat_role_tier, "member");
});

test("a host pre-launch refusal clears the reservation; a window with an undelivered prompt stays registered", async t => {
  const team = boundTeam(t);
  const refused = { ...team.orcaClient, launchAgent: async () => {
    throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "Candidate unavailable", { orcaCode: "agent_not_available" });
  }};
  await assert.rejects(team.spawn("pm", { orcaClient: refused, autoTier: true }),
    { code: "ERR_ORCA_CLI_FAILED", details: { launch_status: "failed", orcaCode: "agent_not_available" } });
  assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
  const unverified = { ...team.orcaClient, launchAgent: async opts => {
    const receipt = await team.orcaClient.launchAgent(opts);
    receipt.result.prompt = { outcome: "not-delivered" };
    return receipt;
  }};
  await assert.rejects(team.spawn("pm", { orcaClient: unverified, autoTier: true }), err => {
    assert.equal(err.code, "ERR_LAUNCH_PROMPT_FAILED");
    assert.equal(err.details.launch_status, "unverified");
    assert.equal(err.details.member.status, "unverified");
    assert.equal(err.details.seat.seat_role_tier, "primary");
    return true;
  });
  assert.equal(team.state.launchCalls.length, 1);
  await assert.rejects(team.spawn("pm", { seatTier: "primary" }), { code: "ERR_DUPLICATE_PRIMARY" });
});

test("bad launch preferences never reserve the workspace's single PM or reach the host", async t => {
  const team = boundTeam(t, "mattpocock");
  for (const [candidate, code] of [
    [{ agent: "codex", surface: "window" }, "ERR_INVALID_SURFACE"],
    [{ agent: "muse", surface: "chat", model: "m" }, "ERR_UNSUPPORTED_MODEL_SURFACE"],
    [{ agent: "codex", model: "m", effort: "invalid" }, "ERR_UNSUPPORTED_EFFORT"],
    [{ agent: "antigravity", model: "m-high", effort: "low" }, "ERR_CONFLICTING_EFFORT"],
    [{ agent: 42 }, "ERR_INVALID_AGENT"],
    [{ agent: "pi", model: "no-provider" }, "ERR_INVALID_MODEL_FORMAT"],
    [{ agent: "aider", model: "m" }, "ERR_UNSUPPORTED_MODEL"]
  ]) {
    await assert.rejects(team.spawn("pm", { candidate }), err => {
      assert.equal(err.code, code);
      assert.equal(err.details.launch_status, "failed");
      return true;
    });
    assert.equal(fs.existsSync(path.join(team.runtimeDir, "pending-ops.json")), false);
  }
  assert.equal(team.state.launchCalls.length, 0);
  for (const code of ["ERR_INVALID_MODEL", "ERR_MISSING_HOST_CAPABILITY", "ERR_UNSUPPORTED_EFFORT"]) {
    const orcaClient = { ...team.orcaClient, launchAgent: async () => { throw new OrcaTeamError(code, "Refused before launch"); } };
    await assert.rejects(team.spawn("pm", { orcaClient }), { code, details: { launch_status: "failed" } });
    assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
  }
  assert.equal((await team.spawn("pm")).member.status, "active");
  assert.equal(team.state.launchCalls.length, 1);
});

test("member close --dead retires a terminal already closed by the user without closing any window", async t => {
  const team = boundTeam(t);
  const { member, seat } = await team.spawn("backend");
  team.state.terminals = team.state.terminals.filter(term => term.handle !== member.address);
  assert.deepEqual((await reconcileRoster(team)).marked_unverified, [member.member_id]);
  const options = { ...team, memberId: member.member_id };
  await assert.rejects(closeMember(options), { code: "ERR_TARGET_INSTANCE_UNVERIFIED" });
  await closeMember({ ...options, dead: true });
  const roster = readRoster(team.runtimeDir);
  assert.equal(roster.members[member.member_id].status, "retired");
  assert.equal(roster.seats[seat.seat_id].current_member_id, null);
  assert.deepEqual(team.state.closeCalls, []);
  assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
});

test("batch --dead checks every handle and shares one fresh verified listing and one packet scan", async t => {
  const team = boundTeam(t);
  const members = [];
  for (const role of ["pm", "backend", "frontend"]) members.push((await team.spawn(role)).member);
  team.state.terminals = team.state.terminals.filter(row => !members.slice(0, 2).some(m => m.address === row.handle));
  const calls = { terminalShow: 0, terminalList: 0, agentList: 0 };
  const orcaClient = { ...team.orcaClient };
  for (const method of Object.keys(calls)) {
    orcaClient[method] = async (...args) => {
      calls[method]++;
      if (method !== "terminalShow") assert.equal(calls.terminalShow, 3);
      return team.orcaClient[method](...args);
    };
  }
  const packetsDir = path.join(team.runtimeDir, "packets");
  fs.mkdirSync(packetsDir, { recursive: true });
  const scan = t.mock.method(fs, "readdirSync");
  const result = await runCommand(["member", "close", "--dead", ...members.flatMap(m => ["--member", m.member_id])],
    { homeDir: team.root, context: { ...team, orcaClient } });
  assert.deepEqual(result.results.map(r => r.outcome), ["retired", "retired", "blocked"]);
  assert.equal(result.results[2].code, "ERR_MEMBER_STILL_PRESENT");
  assert.deepEqual(calls, { terminalShow: 3, terminalList: 1, agentList: 1 });
  assert.equal(scan.mock.calls.filter(c => c.arguments[0] === packetsDir).length, 1);
  assert.deepEqual(team.state.closeCalls, []);
});

test("member close --dead recognizes operator_close only for the exact disconnected PTY", async t => {
  const team = boundTeam(t);
  const { member } = await team.spawn("pm");
  const row = team.state.terminals.pop();
  const close = () => closeMember({ ...team, memberId: member.member_id, dead: true,
    orcaClient: { ...team.orcaClient, terminalShow: async () => ({ ok: true, result: { terminal: row } }) } });
  Object.assign(row, { orphaned: true, connected: false, writable: false });
  await assert.rejects(close(), { code: "ERR_MEMBER_STILL_PRESENT" });
  row.exitCause = { kind: "operator_close" };
  row.incarnationId = "different";
  await assert.rejects(close(), { code: "ERR_MEMBER_STILL_PRESENT" });
  row.incarnationId = member.incarnation_id;
  const result = await close();
  assert.equal(result.member.absence_evidence.terminal_evidence, "operator_close");
  assert.deepEqual(team.state.closeCalls, []);
});

test("member close --dead rejects missing or partial host data and a readdressed PTY", async t => {
  const team = boundTeam(t);
  const { member } = await team.spawn("backend");
  const row = team.state.terminals.pop();
  const before = readRoster(team.runtimeDir);
  const close = overrides => closeMember({ ...team, memberId: member.member_id, dead: true,
    orcaClient: { ...team.orcaClient, ...overrides } });
  for (const overrides of [
    { terminalShow: async () => ({ ok: false, error: { code: "timeout" } }) },
    { terminalList: async () => ({ ok: true, result: {} }) },
    { terminalList: async () => ({ ok: true, result: { terminals: [], truncated: true } }) },
    { agentList: async () => ({ ok: true, result: { agents: [], hostScope: { hostIds: [], omittedHostIds: ["h1"] } } }) }
  ]) await assert.rejects(close(overrides), { code: "ERR_HOST_UNAVAILABLE" });
  const stale = { terminalShow: async () => ({ ok: false, error: { code: "terminal_handle_stale" } }) };
  team.state.terminals.push({ ...row, handle: "term_readdressed" });
  await assert.rejects(close(stale), { code: "ERR_MEMBER_STILL_PRESENT" });
  team.state.terminals.pop();
  assert.deepEqual(readRoster(team.runtimeDir), before);
  assert.equal((await close(stale)).member.absence_evidence.terminal_evidence, "terminal_handle_stale");
});

test("member close --dead protects sleeping chats and uncertain tasks", async t => {
  const team = boundTeam(t);
  const { member } = await team.spawn("backend", { candidate: { agent: "codex", surface: "chat" } });
  const close = () => closeMember({ ...team, memberId: member.member_id, dead: true, standbyCheck: { discardReadonly: true } });
  const chat = team.state.agents.at(-1);
  chat.sleeping = true;
  await reconcileRoster(team);
  await assert.rejects(close(), { code: "ERR_MEMBER_STILL_PRESENT" });
  team.state.agents.pop();
  const roster = readRoster(team.runtimeDir);
  const target = roster.members[member.member_id];
  target.forwarded_tasks = [{ forward_id: "fwd_chat", status: "unknown" }];
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), roster);
  await assert.rejects(close(), { code: "ERR_MEMBER_MAIL_IN_FLIGHT" });
  assert.deepEqual(readRoster(team.runtimeDir), roster);
  target.forwarded_tasks[0].status = "held";
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), roster);
  const closed = await close();
  assert.equal(closed.member.status, "retired");
  assert.deepEqual(closed.discarded_forwarded_task_ids, ["fwd_chat"]);
  assert.deepEqual(team.state.closeCalls, []);
});

test("member close --dead respects controller/handoff guards and retires dead joined windows without closing host windows", async t => {
  const team = boundTeam(t);
  const { member, seat } = await team.spawn("backend");
  const options = { ...team, memberId: member.member_id, dead: true };
  const liveRow = team.state.terminals.pop();
  await assert.rejects(closeMember({ ...options, caller: { address: "term_user_manual" } }), { code: "ERR_NOT_ON_DUTY_ROUTER" });
  const roster = readRoster(team.runtimeDir);
  const file = path.join(team.runtimeDir, "roster.json");
  roster.seats[seat.seat_id].handoff_id = "ho_active";
  atomicWriteJson(file, roster);
  await assert.rejects(closeMember(options), { code: "ERR_HANDOFF_IN_PROGRESS" });
  roster.seats[seat.seat_id].handoff_id = null;
  roster.members[member.member_id].origin = "joined";
  atomicWriteJson(file, roster);
  // While the joined terminal is still live on host, --dead MUST refuse.
  team.state.terminals.push(liveRow);
  await assert.rejects(closeMember(options), { code: "ERR_MEMBER_STILL_PRESENT" });
  // Once the joined window is closed/absent, --dead logically retires it without invoking terminal close.
  team.state.terminals.pop();
  const closed = await closeMember(options);
  assert.equal(closed.member.status, "retired");
  assert.equal(closed.retirement_kind, "joined_window_already_closed");
  assert.equal(readRoster(team.runtimeDir).seats[seat.seat_id].current_member_id, null);
  assert.deepEqual(team.state.closeCalls, []);
});

test("member close --dead retires a pane replaced by a new OS incarnation after reboot while blocking same-incarnation readdressed PTY", async t => {
  const team = boundTeam(t);
  const { member, seat } = await team.spawn("pm", { candidate: { agent: "antigravity", surface: "terminal" } });
  team.state.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    paneKey: member.pane_key,
    orcaSessionId: "sess_pm_before_reboot"
  });
  await syncMemberSessionFromHost({ ...team, memberId: member.member_id });

  const oldTerm = team.state.terminals.pop();
  const staleShow = {
    ...team.orcaClient,
    terminalShow: async (h) =>
      h === member.address
        ? { ok: false, error: { code: "terminal_handle_stale" } }
        : team.orcaClient.terminalShow(h)
  };
  const close = () => closeMember({ ...team, orcaClient: staleShow, memberId: member.member_id, dead: true });

  // 1. Same incarnationId with a new handle is a live readdressed PTY -> MUST still refuse.
  team.state.terminals.push({ ...oldTerm, handle: "term_pm_readdressed" });
  await assert.rejects(close(), { code: "ERR_MEMBER_STILL_PRESENT" });
  team.state.terminals.pop();

  // 2. After reboot, same ptyId/paneKey gets a new handle + new incarnationId, and a new agent session reports on that pane.
  //    While old orcaSessionId is still reported on another pane, refuse --dead.
  team.state.terminals.push({
    ...oldTerm,
    handle: "term_pm_rebooted",
    incarnationId: "inc_after_reboot"
  });
  await assert.rejects(close(), { code: "ERR_MEMBER_STILL_PRESENT" });

  // 3. Once the old session is gone and the pane holds a new session under the new incarnation, --dead succeeds.
  team.state.agents = team.state.agents.filter((a) => a.orcaSessionId !== "sess_pm_before_reboot");
  team.state.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    paneKey: member.pane_key,
    orcaSessionId: "sess_pm_after_reboot"
  });
  const closed = await close();
  assert.equal(closed.member.status, "retired");
  assert.equal(closed.member.absence_evidence.terminal_evidence, "pty_incarnation_replaced");
  assert.equal(closed.member.absence_evidence.replaced_by_handle, "term_pm_rebooted");
  assert.equal(closed.member.absence_evidence.replaced_by_incarnation_id, "inc_after_reboot");
  assert.equal(readRoster(team.runtimeDir).seats[seat.seat_id].current_member_id, null);
  assert.deepEqual(team.state.closeCalls, []);
});

test("member close --dead rechecks the member after unlocked host queries", async t => {
  const team = boundTeam(t);
  const { member } = await team.spawn("backend");
  team.state.terminals.pop();
  const orcaClient = { ...team.orcaClient, agentList: async () => {
    const roster = readRoster(team.runtimeDir);
    roster.members[member.member_id].work_epoch++;
    atomicWriteJson(path.join(team.runtimeDir, "roster.json"), roster);
    return team.orcaClient.agentList();
  } };
  await assert.rejects(closeMember({ ...team, memberId: member.member_id, dead: true, orcaClient }),
    { code: "ERR_TARGET_INSTANCE_MISMATCH" });
  assert.equal(readRoster(team.runtimeDir).members[member.member_id].status, "active");
});

test("reconcile restores a previously active terminal or chat, not a window missing its standby prompt", async t => {
  const team = boundTeam(t);
  const missingPrompt = { ...team.orcaClient, launchAgent: async opts => {
    const receipt = await team.orcaClient.launchAgent(opts);
    receipt.result.prompt = { outcome: "not-delivered" };
    return receipt;
  } };
  for (const surface of ["terminal", "chat"]) {
    const candidate = { agent: "codex", surface };
    let emptyId;
    await assert.rejects(team.spawn("backend", { candidate, orcaClient: missingPrompt }), err => {
      assert.equal(err.code, "ERR_LAUNCH_PROMPT_FAILED");
      emptyId = err.details.member.member_id;
      return true;
    });
    const { member } = await team.spawn("backend", { candidate });
    const live = surface === "terminal"
      ? team.state.terminals.find(row => row.handle === member.address)
      : team.state.agents.find(row => row.orcaSessionId === member.orca_session_id);
    const property = surface === "terminal" ? "connected" : "sleeping";
    live[property] = surface === "chat";
    const offline = await reconcileRoster(team);
    assert.ok(offline.still_unverified.includes(emptyId));
    assert.ok(offline.marked_unverified.includes(member.member_id));
    live[property] = surface === "terminal";
    const online = await reconcileRoster(team);
    assert.ok(online.still_unverified.includes(emptyId));
    assert.deepEqual(online.restored, [member.member_id]);
    const stored = readRoster(team.runtimeDir);
    const { members } = stored;
    assert.equal(members[emptyId].status, "unverified");
    assert.equal(members[emptyId].prompt_delivered, false);
    assert.equal(members[member.member_id].status, "active");
    // Older rosters did not distinguish an unconfirmed launch from a lost connection.
    delete members[emptyId].prompt_delivered;
    atomicWriteJson(path.join(team.runtimeDir, "roster.json"), stored);
    assert.ok((await reconcileRoster(team)).still_unverified.includes(emptyId));
  }
});

test("role filters in either pack find historical merge and merger seats and manual labels", async t => {
  const team = boundTeam(t);
  const otherPack = loadBuiltinPack("mattpocock");
  const old = await team.spawn("merge");
  const current = await team.spawn("merger", { pack: otherPack });
  await team.spawn("backend");
  await labelUnmanaged({ ...team, address: "term_user_manual", role: "merge" });
  for (const pack of [team.pack, otherPack]) {
    for (const role of ["merge", "merger"]) {
      const view = await listRoster({ ...team, pack, role });
      assert.deepEqual(view.seats.map(seat => seat.seat_id), [old.seat.seat_id, current.seat.seat_id]);
      assert.deepEqual(view.unmanaged.map(member => member.address), ["term_user_manual"]);
    }
  }
});

test("reconcile and session sync preserve a member identity through handoff", async t => {
  const team = boundTeam(t);
  const { member, seat } = await team.spawn("backend", { taskId: "task" });
  team.state.agents.push({ kind: "terminal", agent: member.agent, worktreeId: team.workspace.worktreeId,
    paneKey: member.pane_key, orcaSessionId: "first_report" });
  const writer = { address: member.address, terminalHandle: member.address, orcaSessionId: "first_report",
    sessionRef: member.session_ref + "|sess:first_report" };
  await reconcileRoster(team);
  const synced = await syncMemberSessionFromHost({ ...team, memberId: member.member_id });
  assert.equal(synced.pinned, false);
  prepareHandoff({ ...team, seatId: seat.seat_id });
  await reconcileRoster(team);
  assert.equal(readRoster(team.runtimeDir).members[member.member_id].session_ref, writer.sessionRef);
});

function sendHandoffStop(team, { seat, member }, handoffId) {
  const { runtimeDir, workspace, caller } = team;
  const packetId = "pkt_stop_" + handoffId;
  const stop = formatPacket({ kind: "handoff", packet_id: packetId, workspace_key: workspace.key,
    handoff_id: handoffId, seat_id: seat.seat_id, from_role: "router", from_address: caller.address,
    to_role: member.role, to_member: member.member_id, to_gen: member.gen, to_address: member.address, body: "Stop editing." });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: packetId, kind: "handoff", raw_packet: stop });
  const gate = beginLockedMailDelivery({ runtimeDir, workspaceRoot: team.wsRoot, caller: caller.address,
    callerInfo: caller, verifySend: { rawText: stop } });
  finishLockedMailDelivery({ runtimeDir, packetId, stage: "dispatch", caller: caller.address, callerInfo: caller,
    callerKey: gate.callerKey, opId: gate.opId, msgId: "msg_stop", status: "sent", handoffControlId: handoffId });
  return { id: "msg_frozen", from: member.address, to: caller.address,
    body: `handoff_id: ${handoffId}\nin_reply_to_packet: ${packetId}\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n${VALID_SNAPSHOT_BODY}` };
}

async function closeHandoffSeat(team, target) {
  const { handoff_id: handoffId } = prepareHandoff({ ...team, seatId: target.seat.seat_id });
  const reply = sendHandoffStop(team, target, handoffId);
  saveHandoffSnapshot({ ...team, handoffId, sourceMsgId: reply.id, verifiedSourceMessage: reply });
  await closeOldMember({ ...team, handoffId, stopMsgId: reply.id, verifiedStopMessage: reply });
  return handoffId;
}

test("successor launch rejects a disabled candidate and preserves its original merge role and pack after a switch", async t => {
  const team = boundTeam(t);
  const handoffId = await closeHandoffSeat(team, await team.spawn("merge"));
  const next = { ...team, handoffId, pack: loadBuiltinPack("mattpocock") };
  const candidate = { candidate_id: "cli", agent: "codex", surface: "terminal" };
  approveSchedule({
    runtimeDir: team.runtimeDir,
    caller: team.caller,
    pack: team.pack,
    roles: { merge: { candidates: { cli: { ...candidate, enabled: true } } } }
  });
  await assert.rejects(spawnSuccessor({ ...next, candidate: { ...candidate, enabled: false } }), { code: "ERR_CANDIDATE_DISABLED" });
  assert.equal(team.state.launchCalls.length, 1);
  assert.equal(readHandoffState(team.runtimeDir, handoffId).stage, "closed_old");
  assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
  const successor = await spawnSuccessor({ ...next, candidate });
  const identity = JSON.parse(team.state.launchCalls.at(-1).prompt.split("\n")[1]);
  assert.equal(identity.pack, "default");
  assert.equal(identity.role, "merge");
  assert.equal(identity.member, successor.member.member_id);
  assert.equal(team.state.mail.length, 1);
});

test("a legacy seat without a recorded pack uses the target pack's role alias for its successor", async t => {
  const team = boundTeam(t);
  const handoffId = await closeHandoffSeat(team, await team.spawn("merge"));
  const { seat_id } = readHandoffState(team.runtimeDir, handoffId);
  const rosterFile = path.join(team.runtimeDir, "roster.json");
  const roster = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  delete roster.seats[seat_id].pack_id;
  atomicWriteJson(rosterFile, roster);
  const mpPack = loadBuiltinPack("mattpocock");
  approveSchedule({ runtimeDir: team.runtimeDir, caller: team.caller, pack: mpPack });
  const next = await spawnSuccessor({ ...team, handoffId, candidate: { agent: "codex" }, pack: mpPack });
  const identity = JSON.parse(team.state.launchCalls.at(-1).prompt.split("\n")[1]);
  assert.equal(identity.pack, "mattpocock");
  assert.equal(identity.role, "merger");
  assert.equal(next.member.role, identity.role);
  assert.match(team.state.mail[0].body, /^to_role: merger$/m);
});

test("reconcile preserves a live verification send and recovers a dead one without relaunching or sending fresh mail", async t => {
  const team = boundTeam(t);
  const handoffId = await closeHandoffSeat(team, await team.spawn("backend"));
  const { runtimeDir, orcaClient } = team;
  const snapshots = [];
  const next = { ...team, handoffId, candidate: { agent: "codex" }, orcaClient: { ...orcaClient, sendMail: async opts => {
    snapshots.push({ handoff: readHandoffState(runtimeDir, handoffId), pending: readPendingOps(runtimeDir), retry: opts.retryRequest });
    if (!opts.retryRequest) throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "No receipt", { orchestrationRequestId: "retry_verify" });
    return orcaClient.sendMail(opts);
  } } };
  await assert.rejects(spawnSuccessor(next), { code: "ERR_ORCA_CLI_FAILED" });
  const confirmed = await spawnSuccessor(next);
  assert.deepEqual(snapshots.map(s => s.retry), [undefined, "retry_verify"]);
  assert.equal(team.state.mail.length, 1);

  for (const { handoff, pending, retry } of snapshots) {
    // Restore exactly what was durable while the host call was outstanding.
    atomicWriteJson(path.join(runtimeDir, "handoffs", handoffId + ".state.json"), handoff);
    atomicWriteJson(path.join(runtimeDir, "pending-ops.json"), pending);
    const [operation] = Object.values(pending.ops);
    assert.equal(operation.kind, "handoff_verify_mail");
    assert.equal(operation.op_id, handoff.verify_mail_op_id);
    await reconcileRoster({ ...team, isPidAlive: () => "alive" });
    assert.equal(readHandoffState(runtimeDir, handoffId).stage, "verify_mail_sending");
    const reconciled = await reconcileRoster({ ...team, isPidAlive: () => "dead" });
    assert.deepEqual(reconciled.cleared_dead_ops, [operation.op_id]);
    const recovered = readHandoffState(runtimeDir, handoffId);
    assert.equal(recovered.stage, "verify_mail_unknown");
    assert.equal(recovered.verify_retry_request_id, retry ?? null);
    if (!retry) {
      await assert.rejects(spawnSuccessor(next), { code: "ERR_HANDOFF_VERIFY_DELIVERY_PENDING" });
    } else {
      const replay = { ...orcaClient, sendMail: async opts => {
        assert.equal(opts.retryRequest, retry);
        return { ok: true, result: { messageId: confirmed.verify_message_id } };
      } };
      const result = await spawnSuccessor({ ...next, orcaClient: replay });
      assert.equal(result.verify_message_id, confirmed.verify_message_id);
      assert.equal(result.member.member_id, confirmed.member.member_id);
    }
    assert.deepEqual(readPendingOps(runtimeDir).ops, {});
    assert.equal(team.state.launchCalls.length, 2);
    assert.equal(team.state.mail.length, 1);
  }
});

test("an authenticated successor reply can recover the first verification send without a host receipt or retry ID", async t => {
  const team = boundTeam(t);
  const { runtimeDir, wsRoot, orcaClient, caller } = team;
  const taskId = "login";
  const { member: pm } = await team.spawn("pm", { taskId });
  const backend = await team.spawn("backend", { taskId });
  const handoffId = await closeHandoffSeat(team, backend);
  const stateFile = path.join(runtimeDir, "handoffs", handoffId + ".state.json");
  let atCrash;
  const next = { ...team, handoffId, candidate: { agent: "codex" }, orcaClient: { ...orcaClient, sendMail: async opts => {
    await orcaClient.sendMail(opts);
    atCrash = { handoff: readHandoffState(runtimeDir, handoffId), pending: readPendingOps(runtimeDir) };
    throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "Connection lost after the host accepted the first send");
  } } };
  await assert.rejects(spawnSuccessor(next), { code: "ERR_ORCA_CLI_FAILED" });
  // Restore the disk state a process death would leave before the catch block ran.
  atomicWriteJson(stateFile, atCrash.handoff);
  atomicWriteJson(path.join(runtimeDir, "pending-ops.json"), atCrash.pending);
  await reconcileRoster({ ...team, isPidAlive: () => "dead" });
  const unknown = readHandoffState(runtimeDir, handoffId);
  assert.equal(unknown.stage, "verify_mail_unknown");
  assert.equal(unknown.verify_retry_request_id, null);
  assert.equal(unknown.verify_message_id ?? null, null);
  await assert.rejects(spawnSuccessor(next), { code: "ERR_HANDOFF_VERIFY_DELIVERY_PENDING" });

  const [mail] = team.state.mail;
  const packet = parsePacket(mail.body).header;
  const live = team.state.terminals.find(terminal => terminal.handle === mail.to);
  const reply = { id: "msg_successor_proof", from: mail.to, to: caller.address, body: [
    `handoff_id: ${packet.handoff_id}`, `in_reply_to_packet: ${packet.packet_id}`, "phase: completed",
    "handoff_verified: true", "pending_item: Finish login validation", "next_step: Run the login tests"
  ].join("\n") };
  const complete = (message = reply, instance = live) => completeHandoff({ ...team, handoffId,
    verifyMsgId: reply.id, verifiedVerifyMessage: message, liveSuccessorInstance: instance });

  for (const invalidState of [{ stage: "verify_mail_ready" }, { stage: "verify_mail_sending" }, { verify_packet_id: null }]) {
    atomicWriteJson(stateFile, { ...unknown, ...invalidState });
    assert.throws(() => complete(), { code: "ERR_HANDOFF_VERIFY_DELIVERY_PENDING" });
  }
  atomicWriteJson(stateFile, unknown);
  for (const [changes, code] of [
    [{ id: "msg_other" }, "ERR_EVIDENCE_MISMATCH"],
    [{ from: backend.member.address }, "ERR_HANDOFF_WRONG_SENDER"],
    [{ to: pm.address }, "ERR_HANDOFF_WRONG_RECIPIENT"],
    [{ body: reply.body.replace(packet.handoff_id, "other_handoff") }, "ERR_HANDOFF_VERIFY_MISMATCH"],
    [{ body: reply.body.replace(packet.packet_id, "other_packet") }, "ERR_HANDOFF_VERIFY_MISMATCH"]
  ]) {
    assert.throws(() => complete({ ...reply, ...changes }), { code });
  }
  assert.throws(() => complete(reply, { ...live, connected: false }), { code: "ERR_HANDOFF_SUCCESSOR_NOT_LIVE" });
  assert.throws(() => complete(reply, { ...live, ptyId: "another_pty" }), { code: "ERR_TARGET_INSTANCE_MISMATCH" });
  assert.equal(readHandoffState(runtimeDir, handoffId).stage, "verify_mail_unknown");

  const result = complete();
  assert.equal(result.new_member.status, "active");
  const finished = readHandoffState(runtimeDir, handoffId);
  assert.equal(finished.stage, "completed");
  assert.equal(finished.verify_msg_id, reply.id);
  assert.equal(finished.verify_message_id ?? null, null);
  assert.deepEqual(finished.verify_delivery_evidence, { kind: "successor_reply", msg_id: reply.id,
    in_reply_to_packet: packet.packet_id, from: reply.from, to: reply.to });
  assert.equal(team.state.mail.length, 1);
});

async function spawnTaskPm({ runtimeDir, orcaClient, workspace, caller, taskId }) {
  const { member } = await spawnMember({
    runtimeDir, orcaClient, workspace, caller, taskId, role: "pm",
    candidate: { agent: "codex", surface: "terminal" }
  });
  return { address: member.address, terminalHandle: member.address, sessionRef: member.session_ref };
}

test("old roster retains the same router, confirmation and tenure without rewriting stored evidence", async t => {
  const team = boundTeam(t);
  const file = path.join(team.runtimeDir, "roster.json");
  const current = readRoster(team.runtimeDir);
  const legacy = JSON.parse(JSON.stringify(current).replaceAll('"router', '"secretary'));
  legacy.kickoff_confirmation.note = "secretary is quoted user text";
  atomicWriteJson(file, legacy);
  const before = fs.readFileSync(file, "utf8");
  const loaded = readRoster(team.runtimeDir);
  assert.deepEqual(loaded.router, current.router);
  assert.equal(loaded.members[current.router.member_id].role, "router");
  assert.deepEqual(loaded.rounds, current.rounds);
  assert.equal(loaded.kickoff_confirmation.note, legacy.kickoff_confirmation.note);
  assert.equal(loaded.kickoff_confirmation.recorded_by, "router_record");
  assert.equal((await listRoster(team)).router_status, "active");
  assert.throws(() => routerBind(team), { code: "ERR_ROUTER_ALREADY_BOUND" });
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("router bind rejects hermes chat, discovers unmanaged workspace agents (real kind:chat + terminal), detects /clear session change, and blocks closing unmanaged/chat/router", async () => {
  const { runtimeDir, state, orcaClient, workspace } = makeFakeEnv();

  assert.throws(
    () => routerBind({
      runtimeDir,
      workspace,
      caller: { address: "orca_session_id:sess_hermes", surface: "chat", agent: "hermes", sessionRef: "sess:sess_hermes" }
    }),
    (err) => err.code === "ERR_HERMES_CHAT_UNSUPPORTED"
  );

  const secCaller = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  const bound = routerBind({ runtimeDir, workspace, caller: secCaller });
  assert.equal(bound.router.address, "term_sec_1");
  approveSchedule({
    runtimeDir,
    caller: secCaller,
    roles: {
      reviewer: {
        candidates: { c_chat: { candidate_id: "c_chat", enabled: true, agent: "claude", surface: "chat" } }
      }
    }
  });

  const listed = await listRoster({ runtimeDir, orcaClient, workspace });
  assert.equal(listed.unmanaged.length, 4);
  assert.ok(listed.unmanaged.some((u) => u.address === "term_user_manual" && u.deliverable === true));
  assert.ok(listed.unmanaged.some((u) => u.address === "orca_session_id:sess_chat_1" && u.deliverable === true));
  assert.ok(listed.unmanaged.some((u) => u.address === "orca_session_id:sess_hermes" && u.deliverable === false));
  assert.ok(!listed.unmanaged.some((u) => u.address === "term_plain_shell"));

  await labelUnmanaged({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    address: "term_user_manual",
    role: "backend",
    taskId: "task_1"
  });

  // Simulate /clear swapping session incarnation on same handle -> label becomes stale, NOT blindly inherited!
  state.terminals.find((t) => t.handle === "term_user_manual").incarnationId = "inc_man_2_after_clear";
  const afterClear = await listRoster({ runtimeDir, orcaClient, workspace });
  const manEntry = afterClear.unmanaged.find((u) => u.address === "term_user_manual");
  assert.equal(manEntry.label_stale, true);
  assert.equal(manEntry.role, null);

  const chatSpawn = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "reviewer",
    candidate: { candidate_id: "c_chat", agent: "claude", surface: "chat" },
    displayName: "评审-chat"
  });
  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: chatSpawn.member.member_id }),
    (err) => err.code === "ERR_NO_CHAT_CLOSE"
  );

  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: bound.router.member_id }),
    (err) => err.code === "ERR_CANNOT_CLOSE_ROUTER"
  );
});

test("full handoff lifecycle verifies real inbound messages, enforces exclusive successor spawn (no 5th terminal), and handles writable & read-only transfers", async () => {
  const { runtimeDir, wsRoot, state, orcaClient, workspace } = makeFakeEnv();
  const secCaller = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  routerBind({ runtimeDir, workspace, caller: secCaller });
  approveSchedule({
    runtimeDir,
    caller: secCaller,
    roles: {
      frontend: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", model: "gpt-6.2-astra", surface: "terminal" } } },
      reviewer: { candidates: { c_agy: { candidate_id: "c_agy", enabled: true, agent: "antigravity", model: "gemini-4-neon-xhigh", surface: "terminal" } } },
      searcher: { candidates: { c_s: { candidate_id: "c_s", enabled: true, agent: "codex", surface: "terminal" } } }
    }
  });

  const fe = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "frontend",
    taskId: "task_login",
    candidate: { candidate_id: "c_codex", agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
    displayName: "登录页-前端"
  });
  assert.ok(fe.member.session_ref.startsWith("pty:"), "terminal show must enrich unified pty: session_ref");

  const rev = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "reviewer",
    taskId: "task_login",
    candidate: { candidate_id: "c_agy", agent: "antigravity", model: "gemini-4-neon-xhigh", surface: "terminal" }
  });

  // Save historical noise packets (completed skill_check + unsent draft) targeting fe -> MUST NOT pollute handoff required_skills!
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_noise_skill_check",
    kind: "skill_check",
    raw_packet: formatPacket({
      kind: "skill_check",
      packet_id: "pkt_noise_skill_check",
      to_member: fe.member.member_id,
      seat_id: fe.seat.seat_id,
      active_skills_mode: "replace",
      active_skills: ["noise-skill-should-not-leak"],
      body: "Just checking noise skill"
    }),
    effective_skills: ["noise-skill-should-not-leak"]
  });

  // Save delivered task packet snapshot for pkt_fe_w1 with TWO required skills & sealed orchestration!
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_fe_w1",
    kind: "dispatch",
    raw_packet: formatPacket({
      kind: "dispatch",
      packet_id: "pkt_fe_w1",
      to_member: fe.member.member_id,
      to_gen: 1,
      to_address: fe.member.address,
      seat_id: fe.seat.seat_id,
      active_skills_mode: "replace",
      active_skills: ["tdd", "oil-tone"],
      body: "Implement login"
    }),
    effective_skills: ["tdd", "oil-tone"],
    orchestration: { id: "custom-orch", source: "workspace", content: "# Sealed custom orchestration v1\n" }
  });

  const pmCaller = await spawnTaskPm({ runtimeDir, orcaClient, workspace, caller: secCaller, taskId: "task_login" });
  recordPacketDelivery(runtimeDir, { packetId: "pkt_fe_w1", stage: "dispatch", caller: pmCaller.address, msgId: "msg_fe_w1" });

  const ho = prepareHandoff({ runtimeDir, caller: secCaller, seatId: fe.seat.seat_id, reason: "context_near_limit" });
  assert.deepEqual(ho.source_packet_ids, ["pkt_fe_w1"]);
  // ONLY unfinished pkt_fe_w1's skills inherited — historical skill_check noise is NOT leaked!
  assert.deepEqual(ho.required_skills, ["tdd", "oil-tone"]);
  assert.equal(ho.inherited_orchestration?.id, "custom-orch");

  // Save snapshot first, then verify closeOldMember MUST reject before kind:handoff control mail is reserved & sent!
  const snap = saveHandoffSnapshot({
    runtimeDir,
    caller: secCaller,
    handoffId: ho.handoff_id,
    sourceMsgId: "msg_snap_fe",
    verifiedSourceMessage: {
      id: "msg_snap_fe",
      from: fe.member.address,
      to: secCaller.address,
      body: `handoff_id: ${ho.handoff_id}\n\n` + VALID_SNAPSHOT_BODY + "\nToken sk-1234567890abcdefghijklmnop"
    }
  });
  assert.ok(fs.existsSync(snap.snapshot_path));
  assert.ok(!fs.readFileSync(snap.snapshot_path, "utf8").includes("sk-1234567890"));

  // Before kind:handoff control mail is sent -> closeOldMember MUST reject with ERR_HANDOFF_STOP_NOT_SENT!
  await assert.rejects(
    () => closeOldMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      stopMsgId: "msg_too_early",
      verifiedStopMessage: {
        id: "msg_too_early",
        from: fe.member.address,
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\ndone`
      }
    }),
    (err) => err.code === "ERR_HANDOFF_STOP_NOT_SENT"
  );

  // Reserve & confirm the UNIQUE kind:handoff control packet `pkt_ho_stop_fe`
  const stopCtrlRaw = formatPacket({
    kind: "handoff",
    packet_id: "pkt_ho_stop_fe",
    workspace_key: workspace.key,
    seat_id: fe.seat.seat_id,
    handoff_id: ho.handoff_id,
    from_role: "router",
    from_address: secCaller.address,
    to_role: "frontend",
    to_member: fe.member.member_id,
    to_gen: 1,
    to_address: fe.member.address,
    body: "Stop writes and send 6-section handoff."
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_ho_stop_fe", kind: "handoff", raw_packet: stopCtrlRaw });
  const hoCtrlGate = beginLockedMailDelivery({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: secCaller.address,
    callerInfo: secCaller,
    verifySend: { rawText: stopCtrlRaw }
  });
  assert.equal(hoCtrlGate.alreadySent, false);

  // While first handoff stop packet is in_flight: a SECOND handoff control packet MUST be rejected (cannot overwrite stop_packet_id!)
  const stopCtrlDupRaw = formatPacket({
    kind: "handoff",
    packet_id: "pkt_ho_stop_fe_2",
    workspace_key: workspace.key,
    seat_id: fe.seat.seat_id,
    handoff_id: ho.handoff_id,
    from_role: "router",
    from_address: secCaller.address,
    to_role: "frontend",
    to_member: fe.member.member_id,
    to_gen: 1,
    to_address: fe.member.address,
    body: "Second conflicting stop packet"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_ho_stop_fe_2", kind: "handoff", raw_packet: stopCtrlDupRaw });
  assert.throws(
    () => beginLockedMailDelivery({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: secCaller.address,
      callerInfo: secCaller,
      verifySend: { rawText: stopCtrlDupRaw }
    }),
    (err) => err.code === "ERR_HANDOFF_STOP_PACKET_ALREADY_RESERVED"
  );

  // While stop control mail is still in_flight (not confirmed sent) -> closeOldMember STILL rejects!
  await assert.rejects(
    () => closeOldMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      stopMsgId: "msg_while_inflight",
      verifiedStopMessage: {
        id: "msg_while_inflight",
        from: fe.member.address,
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_ho_stop_fe\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\ndone`
      }
    }),
    (err) => err.code === "ERR_HANDOFF_STOP_NOT_SENT"
  );

  // Finish stop control delivery -> now stop_packet_id is confirmed sent!
  finishLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_ho_stop_fe",
    stage: "dispatch",
    caller: secCaller.address,
    opId: hoCtrlGate.opId,
    msgId: "msg_ho_ctrl_sent_1",
    status: "sent",
    handoffControlId: ho.handoff_id
  });

  // Heading-spoofing stop message (mentions "## 已停后台写者" heading WITHOUT structured writes_frozen/detached_writers_stopped) MUST FAIL!
  const headingSpoofStopMsg = {
    id: "msg_stop_spoof",
    from: fe.member.address,
    to: secCaller.address,
    body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_ho_stop_fe\nphase: completed\n\n## 已停后台写者\n我还没停完。`
  };
  const stopMsg = {
    id: "msg_stop_1",
    from: fe.member.address,
    to: secCaller.address,
    body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_ho_stop_fe\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n已停写，无后台写者运行。`
  };
  const stillWritingMsg = {
    id: "msg_still_1",
    from: fe.member.address,
    to: secCaller.address,
    body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_ho_stop_fe\nphase: blocked\nwrites_frozen: false\ndetached_writers_stopped: false\n\n仍在写代码，后台写者仍在运行。`
  };

  // Router trying to fabricate snapshot without old member's inbound message -> blocked!
  assert.throws(
    () => saveHandoffSnapshot({ runtimeDir, caller: secCaller, handoffId: ho.handoff_id, body: VALID_SNAPSHOT_BODY }),
    (err) => err.code === "ERR_HANDOFF_MISSING_SOURCE_MAIL"
  );

  // Heading-spoof stop message MUST fail with ERR_HANDOFF_STOP_CONTENT_INVALID!
  await assert.rejects(
    () => closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_stop_spoof", verifiedStopMessage: headingSpoofStopMsg }),
    (err) => err.code === "ERR_HANDOFF_STOP_CONTENT_INVALID"
  );

  // Old member saying writes_frozen: false MUST block closing!
  await assert.rejects(
    () => closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_still_1", verifiedStopMessage: stillWritingMsg }),
    (err) => err.code === "ERR_HANDOFF_OLD_STILL_WRITING"
  );

  // Wrong workspace on closeOldMember MUST reject and NOT close!
  await assert.rejects(
    () => closeOldMember({
      runtimeDir,
      orcaClient,
      workspace: { ...workspace, worktreeId: "other::/tmp/other", address: { worktree: "id:other::/tmp/other" } },
      caller: secCaller,
      handoffId: ho.handoff_id,
      stopMsgId: "msg_stop_1",
      verifiedStopMessage: stopMsg
    }),
    (err) => err.code === "ERR_TARGET_WRONG_WORKSPACE"
  );

  // Close with ptyKilled:false & no independent exited verdict -> MUST BLOCK!
  state.closeBehavior = "unverifiable_zero";
  await assert.rejects(
    () => closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_stop_1", verifiedStopMessage: stopMsg }),
    (err) => err.code === "ERR_HANDOFF_EXIT_UNCONFIRMED"
  );

  // Concurrent closeOldMember while closing_old is in-flight MUST reject with ERR_HANDOFF_CLOSE_IN_PROGRESS!
  let releaseCloseBarrier;
  const barrierPromise = new Promise((res) => { releaseCloseBarrier = res; });
  const slowCloseClient = {
    ...orcaClient,
    closeTerminal: async (handle) => {
      await barrierPromise;
      return orcaClient.closeTerminal(handle);
    }
  };
  state.closeBehavior = "killed";
  const closeInFlight = closeOldMember({ runtimeDir, orcaClient: slowCloseClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_stop_1", verifiedStopMessage: stopMsg });
  // Wait a microtask tick for closeOldMember to reach slow closeTerminal after releasing first lock
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(
    () => closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_stop_1", verifiedStopMessage: stopMsg }),
    (err) => err.code === "ERR_HANDOFF_CLOSE_IN_PROGRESS"
  );
  releaseCloseBarrier();
  const closed = await closeInFlight;
  assert.equal(closed.exit_evidence.confirmed, true);
  assert.equal(closed.stage, "closed_old");

  // Retrying closeOldMember AFTER confirmed exit is idempotent (stays closed_old!)
  const retriedClosed = await closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_stop_1", verifiedStopMessage: stopMsg });
  assert.equal(retriedClosed.stage, "closed_old");

  const succ = await spawnSuccessor({
    runtimeDir,
    orcaClient,
    roleDocContent: "MUST_NOT_APPEAR_IN_LAUNCH",
    workspace,
    caller: secCaller,
    handoffId: ho.handoff_id,
    candidate: { candidate_id: "c_codex", agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
    inlineSnapshot: true
  });
  assert.equal(succ.member.gen, 2);
  assert.equal(succ.member.status, "pending_verification");
  assert.ok(succ.member.session_ref.startsWith("pty:"));
  const launch = state.launchCalls.at(-1).prompt;
  assert.match(launch, /orca-team/);
  assert.doesNotMatch(launch, /MUST_NOT_APPEAR_IN_LAUNCH|orchestration_sha256:|交接文件路径|kind: handoff_verify/);
  assert.ok(launch.split("\n").length <= 6);
  const verifyMail = state.mail.at(-1);
  assert.equal(verifyMail.to, succ.member.address);
  assert.equal(verifyMail.id, succ.verify_message_id);
  assert.ok(verifyMail.body.includes("kind: handoff_verify"));
  assert.ok(verifyMail.body.includes("orchestration_id: custom-orch"), "verify packet must preserve sealed orchestration_id");
  assert.ok(verifyMail.body.includes(`orchestration_sha256: ${ho.inherited_orchestration.sha256}`), "verify packet must preserve sealed orchestration_sha256");

  // Duplicate spawnSuccessor MUST fail (exclusive stage gate prevents spawning a 5th terminal!)
  await assert.rejects(
    () => spawnSuccessor({
      runtimeDir,
      orcaClient,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      candidate: { candidate_id: "c_codex", agent: "codex", model: "gpt-6.2-astra", surface: "terminal" }
    }),
    (err) => err.code === "ERR_HANDOFF_SUCCESSOR_ALREADY_SPAWNING"
  );

  // Successor reporting blocked/missing skill MUST keep the successor inactive!
  const succLivePre = {
    handle: succ.member.address,
    worktreeId: workspace.worktreeId,
    hostId: workspace.hostId,
    ptyId: succ.member.pty_id,
    incarnationId: succ.member.incarnation_id,
    paneKey: succ.member.pane_key,
    connected: true,
    orphaned: false,
    orcaSessionId: null,
    sessionRef: succ.member.session_ref
  };
  assert.throws(
    () => completeHandoff({
      runtimeDir,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      verifyMsgId: "msg_verify_blocked",
      verifiedVerifyMessage: {
        id: "msg_verify_blocked",
        from: succ.member.address,
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: blocked\nhandoff_verified: false\nskills_verified: false\n\n缺技能，无法继续。`
      },
      liveSuccessorInstance: succLivePre,
    }),
    (err) => err.code === "ERR_HANDOFF_SUCCESSOR_BLOCKED"
  );

  // Successor providing evidence for ONLY 1 of 2 required skills MUST be rejected!
  assert.throws(
    () => completeHandoff({
      runtimeDir,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      verifyMsgId: "msg_verify_partial_skills",
      verifiedVerifyMessage: {
        id: "msg_verify_partial_skills",
        from: succ.member.address,
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待补充错误提示单测\nnext_step: 运行 npm test 验证\nskills_verified: true\nskill_evidence: [{"skill":"tdd","source":"tdd/SKILL.md","rule":"write failing test first"}]\n\n只核对了一个技能。`
      },
      liveSuccessorInstance: succLivePre,
    }),
    (err) => err.code === "ERR_HANDOFF_SKILL_UNVERIFIED"
  );

  // Complete handoff with verified successor structured reply covering ALL required skills + concrete pending_item & next_step!
  const fullSkillEv = JSON.stringify([
    { skill: "tdd", source: "/skills/tdd/SKILL.md", rule: "write failing test before production code" },
    { skill: "oil-tone", source: "/skills/oil-tone/SKILL.md", rule: "use clear direct plain phrasing" }
  ]);
  // Missing/offline liveSuccessorInstance MUST block completeHandoff!
  assert.throws(
    () => completeHandoff({
      runtimeDir,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      verifyMsgId: "msg_verify_gen2",
      verifiedVerifyMessage: {
        id: "msg_verify_gen2",
        from: succ.member.address,
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待补充错误提示单测\nnext_step: 交接完成后补充单测并运行 npm test\nskills_verified: true\nskill_evidence: ${fullSkillEv}\n\n全部核对完成，等待交接完成。`
      },
      liveSuccessorInstance: null,
    }),
    (err) => err.code === "ERR_HANDOFF_SUCCESSOR_NOT_LIVE"
  );

  const succLiveInst = {
    handle: succ.member.address,
    worktreeId: workspace.worktreeId,
    hostId: workspace.hostId,
    ptyId: succ.member.pty_id,
    incarnationId: succ.member.incarnation_id,
    paneKey: succ.member.pane_key,
    connected: true,
    orphaned: false,
    orcaSessionId: null,
    sessionRef: succ.member.session_ref
  };
  const done = completeHandoff({
    runtimeDir,
    workspace,
    caller: secCaller,
    handoffId: ho.handoff_id,
    verifyMsgId: "msg_verify_gen2",
    verifiedVerifyMessage: {
      id: "msg_verify_gen2",
      from: succ.member.address,
      to: secCaller.address,
      body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待补充错误提示单测\nnext_step: 交接完成后补充单测并运行 npm test\nskills_verified: true\nskill_evidence: ${fullSkillEv}\n\n全部核对完成，等待交接完成。`
    },
    liveSuccessorInstance: succLiveInst,
  });
  assert.equal(done.new_member.status, "active");
  assert.equal(done.transferred_claims, undefined);
  // First verify bad --source-packet-id input fails cleanly WITHOUT polluting pending-ops.json or freezing workspace!
  assert.throws(
    () => prepareHandoff({ runtimeDir, caller: secCaller, seatId: rev.seat.seat_id, reason: "rotate", sourcePacketIds: ["pkt_typo_nonexistent"] }),
    (err) => err.code === "ERR_SOURCE_PACKET_NOT_FOUND"
  );
  assert.equal(Object.keys(readPendingOps(runtimeDir).ops).length, 0, "bad input must NEVER leave orphaned pending op");

  // Same seat immediately retries with valid args -> SUCCEEDS!
  const hoRev = prepareHandoff({ runtimeDir, caller: secCaller, seatId: rev.seat.seat_id, reason: "rotate" });
  // Normal closeMember on a read-only seat IN HANDOFF MUST be rejected!
  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: rev.member.member_id }),
    (err) => err.code === "ERR_HANDOFF_IN_PROGRESS"
  );

  const stopRevRaw = formatPacket({
    kind: "handoff",
    packet_id: "pkt_ho_stop_rev",
    workspace_key: workspace.key,
    seat_id: rev.seat.seat_id,
    handoff_id: hoRev.handoff_id,
    from_role: "router",
    from_address: secCaller.address,
    to_role: "reviewer",
    to_member: rev.member.member_id,
    to_gen: 1,
    to_address: rev.member.address,
    body: "Freeze read-only seat."
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_ho_stop_rev", kind: "handoff", raw_packet: stopRevRaw });
  const revGate = beginLockedMailDelivery({ runtimeDir, workspaceRoot: wsRoot, caller: secCaller.address, callerInfo: secCaller, verifySend: { rawText: stopRevRaw } });
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_ho_stop_rev", stage: "dispatch", caller: secCaller.address, opId: revGate.opId, msgId: "msg_ho_rev_sent", status: "sent", handoffControlId: hoRev.handoff_id });

  // Closing old BEFORE snapshot -> blocked
  await assert.rejects(
    () => closeOldMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller: secCaller,
      handoffId: hoRev.handoff_id,
      stopMsgId: "msg_rev_stop",
      verifiedStopMessage: { id: "msg_rev_stop", from: rev.member.address, to: secCaller.address, body: `handoff_id: ${hoRev.handoff_id}\nin_reply_to_packet: pkt_ho_stop_rev\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n已停写` }
    }),
    (err) => err.code === "ERR_HANDOFF_MISSING_SNAPSHOT"
  );

  saveHandoffSnapshot({
    runtimeDir,
    caller: secCaller,
    handoffId: hoRev.handoff_id,
    sourceMsgId: "msg_rev_snap",
    verifiedSourceMessage: { id: "msg_rev_snap", from: rev.member.address, to: secCaller.address, body: `handoff_id: ${hoRev.handoff_id}\nin_reply_to_packet: pkt_ho_stop_rev\n\n` + VALID_SNAPSHOT_BODY }
  });
  await closeOldMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    handoffId: hoRev.handoff_id,
    stopMsgId: "msg_rev_stop",
    verifiedStopMessage: { id: "msg_rev_stop", from: rev.member.address, to: secCaller.address, body: `handoff_id: ${hoRev.handoff_id}\nin_reply_to_packet: pkt_ho_stop_rev\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n已停写，无后台写者运行` }
  });
  const succRev = await spawnSuccessor({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    handoffId: hoRev.handoff_id,
    candidate: { candidate_id: "c_agy", agent: "antigravity", model: "gemini-4-neon-xhigh", surface: "terminal" }
  });
  const doneRev = completeHandoff({
    runtimeDir,
    workspace,
    caller: secCaller,
    handoffId: hoRev.handoff_id,
    verifyMsgId: "msg_rev_verify",
    verifiedVerifyMessage: {
      id: "msg_rev_verify",
      from: succRev.member.address,
      to: secCaller.address,
      body: `handoff_id: ${hoRev.handoff_id}\nin_reply_to_packet: ${succRev.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 核对只读评审清单\nnext_step: 等待新评审任务派发\nskills_verified: true\n\n核对完毕。`
    },
    liveSuccessorInstance: {
      handle: succRev.member.address,
      worktreeId: workspace.worktreeId,
      hostId: workspace.hostId,
      ptyId: succRev.member.pty_id,
      incarnationId: succRev.member.incarnation_id,
      paneKey: succRev.member.pane_key,
      connected: true,
      orphaned: false,
      orcaSessionId: null,
      sessionRef: succRev.member.session_ref
    }
  });
  assert.equal(doneRev.new_member.status, "active");

  // Concurrent closeMember reserves "closing" inside lock -> concurrent second closeMember MUST both be blocked!
  let releaseNormClose;
  const normBarrier = new Promise((res) => { releaseNormClose = res; });
  const slowNormCloseOrca = {
    ...orcaClient,
    closeTerminal: async (handle) => {
      await normBarrier;
      return orcaClient.closeTerminal(handle);
    }
  };
  const closingRev = closeMember({ runtimeDir, orcaClient: slowNormCloseOrca, workspace, caller: secCaller, memberId: doneRev.new_member.member_id });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: doneRev.new_member.member_id }),
    (err) => err.code === "ERR_MEMBER_CLOSING_IN_PROGRESS"
  );
  releaseNormClose();
  const closedRev = await closingRev;
  assert.equal(closedRev.member.status, "retired");

  // Next workspace operation works cleanly (no ERR_RUNTIME_INCONSISTENT!)
  const afterCloseSpawn = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "searcher",
    candidate: { candidate_id: "c_s", agent: "codex", surface: "terminal" }
  });
  assert.equal(afterCloseSpawn.member.status, "active");
});

test("dropped launch reply retains recovery operationId, freezes unrelated mutations, and recovers exact original seat/member via --retry-launch without duplicate launch", async () => {
  const { runtimeDir, state, orcaClient, workspace } = makeFakeEnv();
  const secCaller = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  routerBind({ runtimeDir, workspace, caller: secCaller });
  approveSchedule({
    runtimeDir,
    caller: secCaller,
    roles: {
      backend: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", model: "gpt-6.2-astra", surface: "terminal" } } },
      frontend: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", surface: "terminal" } } }
    }
  });

  let launchAttempts = 0;
  let freshLaunchCount = 0;
  let replayLaunchCount = 0;
  const flakyOrca = {
    ...orcaClient,
    launchAgent: async (opts) => {
      launchAttempts++;
      if (!opts.retryLaunch) {
        freshLaunchCount++;
        // Simulate Orca returning agent_session_operation_unknown with operationId after starting terminal
        throw new OrcaTeamError("ERR_ORCA_EXEC_FAILED", "unknown launch outcome", {
          orcaCode: "agent_session_operation_unknown",
          orcaData: { launchOutcome: "unknown", operationId: "op_lost_reply_77" }
        });
      }
      replayLaunchCount++;
      assert.equal(opts.retryLaunch, "op_lost_reply_77");
      return orcaClient.launchAgent(opts);
    }
  };

  // 1. Initial launch drops reply -> throws and persists recovery_operation_id
  await assert.rejects(
    () => spawnMember({
      runtimeDir,
      orcaClient: flakyOrca,
      workspace,
      caller: secCaller,
      role: "backend",
      taskId: "task_r",
      candidate: { candidate_id: "c_codex", agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
      displayName: "后端-恢复"
    }),
    (err) => err.code === "ERR_ORCA_EXEC_FAILED"
  );

  // Simulate old CLI process having exited (mark pending op PID dead!)
  const pend = readPendingOps(runtimeDir);
  const [savedOpId, savedOp] = Object.entries(pend.ops)[0];
  assert.equal(savedOp.recovery_operation_id, "op_lost_reply_77");
  savedOp.pid = 2147483001; // dead PID
  atomicWriteJson(path.join(runtimeDir, "pending-ops.json"), pend);

  // 2. Unrelated fresh spawn MUST be frozen (ERR_RUNTIME_INCONSISTENT) — never silently opens a second terminal!
  await assert.rejects(
    () => spawnMember({
      runtimeDir,
      orcaClient: flakyOrca,
      workspace,
      caller: secCaller,
      role: "frontend",
      candidate: { candidate_id: "c_codex", agent: "codex", surface: "terminal" }
    }),
    (err) => err.code === "ERR_RUNTIME_INCONSISTENT"
  );

  // 3. Replaying with --retry-launch but DIFFERENT params MUST fail (ERR_RETRY_PARAMS_MISMATCH)!
  await assert.rejects(
    () => spawnMember({
      runtimeDir,
      orcaClient: flakyOrca,
      workspace,
      caller: secCaller,
      role: "backend",
      taskId: "task_r",
      candidate: { candidate_id: "c_codex", agent: "claude", model: "sonnet", surface: "terminal" },
      displayName: "后端-恢复",
      retryLaunch: "op_lost_reply_77"
    }),
    (err) => err.code === "ERR_RETRY_PARAMS_MISMATCH"
  );

  // 4. Replaying with exact SAME params & --retry-launch recovers exact original seat_id + member_id and unfreezes workspace!
  const recovered = await spawnMember({
    runtimeDir,
    orcaClient: flakyOrca,
    workspace,
    caller: secCaller,
    role: "backend",
    taskId: "task_r",
    candidate: { candidate_id: "c_codex", agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
    displayName: "后端-恢复",
    retryLaunch: "op_lost_reply_77"
  });
  assert.equal(recovered.seat.seat_id, savedOp.seat_id);
  assert.equal(recovered.member.member_id, savedOp.member_id);
  assert.equal(recovered.seat.display_name, "后端-恢复");
  assert.equal(freshLaunchCount, 1, "must NEVER issue a second fresh launch");
  assert.equal(replayLaunchCount, 1, "must issue exactly one same-operationId replay");
  assert.equal(launchAttempts, 2);
  assert.equal(Object.keys(readPendingOps(runtimeDir).ops).length, 0, "pending op cleared cleanly on recovery");
});

test("in-flight normal mail blocks prepareHandoff and closeMember; injected session ID pins generation and detects same-PTY /clear", async () => {
  const { runtimeDir, wsRoot, state, orcaClient, workspace } = makeFakeEnv();
  const secCaller = { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  routerBind({ runtimeDir, workspace, caller: secCaller });
  approveSchedule({
    runtimeDir,
    caller: secCaller,
    roles: {
      backend: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", surface: "terminal" } } },
      searcher: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", surface: "terminal" } } }
    }
  });

  const be = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "backend",
    taskId: "task_inj",
    candidate: { candidate_id: "c_codex", agent: "codex", surface: "terminal" }
  });
  // Spawned before any agent session ID registered -> orca_session_id starts null, address is deliverable term_ handle!
  assert.equal(be.member.orca_session_id, null);
  assert.ok(be.member.address.startsWith("term_"));

  // 1. Simulate paused in-flight normal mail delivery to be!
  const pmCaller = await spawnTaskPm({ runtimeDir, orcaClient, workspace, caller: secCaller, taskId: "task_inj" });
  const dispRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_inj_1",
    workspace_key: workspace.key,
    task_id: "task_inj",
    seat_id: be.seat.seat_id,
    from_role: "pm",
    from_address: pmCaller.address,
    to_role: "backend",
    to_member: be.member.member_id,
    to_gen: 1,
    to_address: be.member.address,
    body: "Work on src/api.ts"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_inj_1", kind: "dispatch", raw_packet: dispRaw });
  const inFlightGate = beginLockedMailDelivery({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller.address,
    callerInfo: pmCaller,
    verifySend: { rawText: dispRaw }
  });

  // While normal mail is paused in-flight -> prepareHandoff MUST reject (ERR_SEAT_MAIL_IN_FLIGHT)!
  assert.throws(
    () => prepareHandoff({ runtimeDir, caller: secCaller, seatId: be.seat.seat_id, reason: "race_test" }),
    (err) => err.code === "ERR_SEAT_MAIL_IN_FLIGHT"
  );
  // Spawn a separate read-only member and simulate in-flight mail to it -> closeMember MUST reject (ERR_MEMBER_MAIL_IN_FLIGHT)!
  const ro = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "searcher",
    candidate: { candidate_id: "c_codex", agent: "codex", surface: "terminal" }
  });
  const roRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_ro_inflight",
    workspace_key: workspace.key,
    seat_id: ro.seat.seat_id,
    from_role: "router",
    from_address: secCaller.address,
    to_role: "searcher",
    to_member: ro.member.member_id,
    to_gen: 1,
    to_address: ro.member.address,
    body: "Search docs"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_ro_inflight", kind: "dispatch", raw_packet: roRaw });
  const roGate = beginLockedMailDelivery({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: secCaller.address,
    callerInfo: secCaller,
    verifySend: { rawText: roRaw }
  });
  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: ro.member.member_id }),
    (err) => err.code === "ERR_MEMBER_MAIL_IN_FLIGHT"
  );
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_ro_inflight", stage: "dispatch", caller: secCaller.address, opId: roGate.opId, msgId: "msg_ro_1", status: "sent" });
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_inj_1", stage: "dispatch", caller: pmCaller.address, opId: inFlightGate.opId, msgId: "msg_inj_1", status: "sent" });

  // 2. Managed terminal caller WITH newly-appeared ORCA_AGENT_SESSION_ID BEFORE router sync:
  //    assertSessionIdentity MUST refuse silent unpinned inheritance (ERR_SESSION_SYNC_REQUIRED) AND stay 100% READ-ONLY!
  const rosterPath = path.join(runtimeDir, "roster.json");
  const rosterBeforeCheck = fs.readFileSync(rosterPath, "utf8");

  const beCallerSessA = {
    verified: true,
    surface: "terminal",
    address: "orca_session_id:sess_a",
    deliverableAddress: be.member.address,
    terminalHandle: be.member.address,
    mailSenderAddress: "orca_session_id:sess_a",
    ptyId: be.member.pty_id,
    incarnationId: be.member.incarnation_id,
    orcaSessionId: "sess_a",
    sessionRef: `${be.member.session_ref}|sess:sess_a`
  };
  assert.throws(
    () => assertSessionIdentity(beCallerSessA, be.member),
    (err) => err.code === "ERR_SESSION_SYNC_REQUIRED"
  );
  assert.equal(fs.readFileSync(rosterPath, "utf8"), rosterBeforeCheck, "session check MUST NOT write roster.json");

  // 3. ONLY on-duty router pins first observed host orcaSessionId onto the generation via syncMemberSessionFromHost!
  const termRow = state.terminals.find((t) => t.handle === be.member.address);
  state.agents.push({
    kind: "terminal",
    agent: "codex",
    worktreeId: workspace.worktreeId,
    paneKey: termRow.paneKey,
    tabId: termRow.tabId,
    leafId: termRow.leafId,
    orcaSessionId: "sess_a"
  });
  const synced = await syncMemberSessionFromHost({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    memberId: be.member.member_id
  });
  assert.equal(synced.pinned, true);
  assert.equal(synced.member.orca_session_id, "sess_a");

  // 4. Same PTY after `/clear`: orcaSessionId changes from sess_a -> sess_b (SAME ptyId & incarnationId!)
  //    MUST BE REJECTED by assertSessionIdentity, syncMemberSessionFromHost, AND marked unverified by reconcileRoster!
  const beCallerSessB = {
    ...beCallerSessA,
    address: "orca_session_id:sess_b",
    mailSenderAddress: "orca_session_id:sess_b",
    orcaSessionId: "sess_b",
    sessionRef: `${be.member.session_ref}|sess:sess_b`
  };
  assert.throws(
    () => assertSessionIdentity(beCallerSessB, synced.member),
    (err) => err.code === "ERR_SESSION_IDENTITY_DRIFT"
  );

  state.agents[state.agents.length - 1].orcaSessionId = "sess_b";
  await assert.rejects(
    () => syncMemberSessionFromHost({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: be.member.member_id }),
    (err) => err.code === "ERR_SESSION_IDENTITY_DRIFT"
  );
  const rec = await reconcileRoster({ runtimeDir, orcaClient, workspace, caller: secCaller });
  assert.ok(rec.marked_unverified.includes(be.member.member_id), "reconcile must detect same-PTY /clear session swap");
});

test("handoff complete pins successor's first host orcaSessionId without manual reconcile and freezes if already-pinned session swaps via /clear", async () => {
  const { runtimeDir, wsRoot, state, orcaClient, workspace } = makeFakeEnv();
  const secCaller = { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  routerBind({ runtimeDir, workspace, caller: secCaller });
  approveSchedule({
    runtimeDir,
    caller: secCaller,
    roles: {
      backend: { candidates: { c_codex: { candidate_id: "c_codex", enabled: true, agent: "codex", surface: "terminal" } } }
    }
  });

  const dev = await spawnMember({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    role: "backend",
    taskId: "task_h4",
    candidate: { candidate_id: "c_codex", agent: "codex", surface: "terminal" }
  });
  const ho = prepareHandoff({ runtimeDir, caller: secCaller, seatId: dev.seat.seat_id, reason: "full" });
  const stopCtrl = formatPacket({
    kind: "handoff",
    packet_id: "pkt_h4_stop",
    workspace_key: workspace.key,
    seat_id: dev.seat.seat_id,
    handoff_id: ho.handoff_id,
    from_role: "router",
    from_address: secCaller.address,
    to_role: "backend",
    to_member: dev.member.member_id,
    to_gen: 1,
    to_address: dev.member.address,
    body: "Stop and snapshot"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_h4_stop", kind: "handoff", raw_packet: stopCtrl });
  const gStop = beginLockedMailDelivery({ runtimeDir, workspaceRoot: wsRoot, caller: secCaller.address, callerInfo: secCaller, verifySend: { rawText: stopCtrl } });
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_h4_stop", stage: "dispatch", caller: secCaller.address, callerInfo: secCaller, callerKey: gStop.callerKey, opId: gStop.opId, msgId: "msg_h4_stop_sent", status: "sent", handoffControlId: ho.handoff_id });

  const oldMsg = {
    id: "msg_h4_old",
    from: dev.member.address,
    to: secCaller.address,
    body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_h4_stop\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n` + VALID_SNAPSHOT_BODY
  };
  saveHandoffSnapshot({ runtimeDir, workspace, caller: secCaller, handoffId: ho.handoff_id, sourceMsgId: "msg_h4_old", verifiedSourceMessage: oldMsg });
  await closeOldMember({ runtimeDir, orcaClient, workspace, caller: secCaller, handoffId: ho.handoff_id, stopMsgId: "msg_h4_old", verifiedStopMessage: oldMsg });

  const succ = await spawnSuccessor({
    runtimeDir,
    orcaClient,
    workspace,
    caller: secCaller,
    handoffId: ho.handoff_id,
    candidate: { candidate_id: "c_codex", agent: "codex", surface: "terminal" }
  });
  assert.equal(succ.member.orca_session_id, null);

  // Case A: Successor ALREADY had a pinned session `sess_pinned_1`, then `/clear` swapped it to `sess_swapped_2` -> MUST stay FROZEN!
  const rosterPath = path.join(runtimeDir, "roster.json");
  const rTmp = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  rTmp.members[succ.member.member_id].orca_session_id = "sess_pinned_1";
  rTmp.members[succ.member.member_id].session_ref = `${succ.member.session_ref}|sess:sess_pinned_1`;
  atomicWriteJson(rosterPath, rTmp);

  assert.throws(
    () => completeHandoff({
      runtimeDir,
      workspace,
      caller: secCaller,
      handoffId: ho.handoff_id,
      verifyMsgId: "msg_swapped",
      verifiedVerifyMessage: {
        id: "msg_swapped",
        from: "orca_session_id:sess_swapped_2",
        to: secCaller.address,
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: line 2\nnext_step: write line 2\nskills_verified: true\n\nok`
      },
      liveSuccessorInstance: {
        handle: succ.member.address,
        worktreeId: workspace.worktreeId,
        hostId: workspace.hostId,
        ptyId: succ.member.pty_id,
        incarnationId: succ.member.incarnation_id,
        paneKey: succ.member.pane_key,
        orcaSessionId: "sess_swapped_2",
        sessionRef: `${succ.member.session_ref}|sess:sess_swapped_2`
      },
    }),
    (err) => err.code === "ERR_SESSION_IDENTITY_DRIFT"
  );

  // Case B: Unpinned successor (`orca_session_id: null`) reports first session `sess_first_ok` on same PTY -> pins & completes cleanly!
  rTmp.members[succ.member.member_id].orca_session_id = null;
  rTmp.members[succ.member.member_id].session_ref = succ.member.session_ref;
  atomicWriteJson(rosterPath, rTmp);

  const done = completeHandoff({
    runtimeDir,
    workspace,
    caller: secCaller,
    handoffId: ho.handoff_id,
    verifyMsgId: "msg_first_ok",
    verifiedVerifyMessage: {
      id: "msg_first_ok",
      from: "orca_session_id:sess_first_ok",
      to: secCaller.address,
      body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: line 2\nnext_step: write line 2\nskills_verified: true\n\nok`
    },
    liveSuccessorInstance: {
      handle: succ.member.address,
      worktreeId: workspace.worktreeId,
      hostId: workspace.hostId,
      ptyId: succ.member.pty_id,
      incarnationId: succ.member.incarnation_id,
      paneKey: succ.member.pane_key,
      orcaSessionId: "sess_first_ok",
      sessionRef: `${succ.member.session_ref}|sess:sess_first_ok`
    },
  });
  assert.equal(done.new_member.status, "active");
  assert.equal(done.new_member.orca_session_id, "sess_first_ok");
});

test("router takeover and transfer retire the previous tenure in every round it served", async t => {
  const { root, runtimeDir, state, orcaClient, workspace } = makeFakeEnv();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const sec1 = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  const sec2 = { address: "term_sec_2", surface: "terminal", agent: "claude", ptyId: "pty_sec2", incarnationId: "inc_sec2", sessionRef: "pty:pty_sec2:inc_sec2" };

  const b = routerBind({ runtimeDir, workspace, caller: sec1, homeDir });
  const oldTenure = b.router.tenure_id;
  const firstFile = b.rounds[b.active_round_id].session_log_path;
  const second = startRound({ runtimeDir, caller: sec1, homeDir, title: "second" });

  // While sec1 is still live & connected -> takeover MUST be rejected!
  await assert.rejects(
    () => routerTakeover({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec2,
      approvalRef: "user-takeover-premature"
    }),
    (err) => err.code === "ERR_OLD_ROUTER_STILL_LIVE"
  );

  // Even when still-connected sec1 later reports its FIRST orcaSessionId on host (session_ref enriched from pty:...:... to pty:...:...|sess:sec1_first),
  // identity enrichment on a live connected terminal MUST NOT be misclassified as unreachable!
  const sec1Term = state.terminals.find((t) => t.handle === "term_sec_1");
  state.agents.push({
    kind: "terminal",
    agent: "claude",
    worktreeId: workspace.worktreeId,
    paneKey: sec1Term.paneKey,
    tabId: sec1Term.tabId,
    leafId: sec1Term.leafId,
    orcaSessionId: "sec1_first"
  });
  await assert.rejects(
    () => routerTakeover({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec2,
      approvalRef: "user-takeover-while-enriched"
    }),
    (err) => err.code === "ERR_OLD_ROUTER_STILL_LIVE"
  );
  state.agents = state.agents.filter((a) => a.orcaSessionId !== "sec1_first");

  // Now sec1 drops offline -> sec2 takeover succeeds!
  state.terminals = state.terminals.filter((t) => t.handle !== "term_sec_1");
  const taken = await routerTakeover({
    runtimeDir,
    orcaClient,
    workspace,
    caller: sec2,
    approvalRef: "user-explicit-takeover-001", homeDir
  });
  assert.notEqual(taken.router.tenure_id, oldTenure);
  assert.equal(taken.router.address, "term_sec_2");
  assert.match(fs.readFileSync(firstFile, "utf8"), /term_sec_1 \| retired \|/);
  assert.doesNotMatch(fs.readFileSync(firstFile, "utf8"), /term_sec_2/);
  assert.match(fs.readFileSync(second.session_log_path, "utf8"), /term_sec_2 \| active \|/);

  // Old router's late management command MUST fail!
  await assert.rejects(
    () => spawnMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec1,
      role: "backend",
      candidate: { candidate_id: "c1", agent: "codex", surface: "terminal" }
    }),
    (err) => err.code === "ERR_NOT_ON_DUTY_ROUTER"
  );

  const third = startRound({ runtimeDir, caller: sec2, homeDir, title: "third" });
  const transferred = routerTransfer({
    runtimeDir,
    caller: sec2,
    toSession: sec1,
    handoffId: "ho_sec_01",
    approvalRef: "user-explicit-transfer-002", homeDir
  });
  assert.equal(transferred.router.address, "term_sec_1");
  assert.match(fs.readFileSync(second.session_log_path, "utf8"), /term_sec_2 \| retired \|/);
  const activeLog = fs.readFileSync(third.session_log_path, "utf8");
  assert.match(activeLog, /term_sec_2 \| retired \|/);
  assert.match(activeLog, /term_sec_1 \| active \|/);
});

test("mattpocock reserves its single PM before calling Orca, retains it across retries, and keeps the same seat during handoff", async () => {
  const { runtimeDir, workspace, wsRoot, state, orcaClient } = makeFakeEnv();
  const caller = { address: "term_sec_1", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec:inc_sec" };
  const pack = { pack_id: "mattpocock", manifest: { allow_multi_pm: false } };
  routerBind({ runtimeDir, workspace, caller, orchestration: { id: pack.pack_id } });
  approveSchedule({ runtimeDir, caller, pack });
  let allowResponse;
  const delayedResponse = new Promise(resolve => { allowResponse = resolve; });
  let attempts = 0;
  const delayed = { ...orcaClient, launchAgent: async options => {
    attempts++;
    if (options.retryLaunch) return orcaClient.launchAgent(options);
    await delayedResponse;
    throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "Launch result was lost", { orcaData: { operationId: "lost_pm", launchOutcome: "unknown" } });
  }};
  const options = { runtimeDir, workspace, caller, orcaClient: delayed, role: "pm", taskId: "task_single", pack, seatTier: "primary",
    candidate: { agent: "codex", surface: "terminal" }, roleDocContent: "DO_NOT_PASTE_ROLE", prompt: "DO_NOT_START_TASK" };
  const starting = spawnMember(options);
  await assert.rejects(spawnMember(options), { code: "ERR_SINGLE_PM_ONLY" });
  assert.equal(attempts, 1);
  const reservation = Object.values(readPendingOps(runtimeDir).ops)[0];
  assert.equal(reservation.role, "pm");
  allowResponse();
  await assert.rejects(starting, { code: "ERR_ORCA_CLI_FAILED" });
  await assert.rejects(spawnMember(options), { code: "ERR_SINGLE_PM_ONLY" });
  const original = await spawnMember({ ...options, retryLaunch: "lost_pm" });
  assert.equal(original.seat.seat_id, reservation.seat_id);
  assert.equal(state.launchCalls.length, 1);
  assert.doesNotMatch(state.launchCalls[0].prompt, /DO_NOT_PASTE_ROLE|DO_NOT_START_TASK/);
  assert.match(state.launchCalls[0].prompt, /orca-team/);
  await assert.rejects(spawnMember(options), { code: "ERR_SINGLE_PM_ONLY" });

  const ho = prepareHandoff({ runtimeDir, caller, seatId: original.seat.seat_id, reason: "context" });
  const stop = formatPacket({ kind: "handoff", packet_id: "pkt_single_stop", workspace_key: workspace.key,
    handoff_id: ho.handoff_id, seat_id: original.seat.seat_id, from_role: "router", from_address: caller.address,
    to_role: "pm", to_member: original.member.member_id, to_gen: 1, to_address: original.member.address, body: "Stop editing." });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_single_stop", kind: "handoff", raw_packet: stop });
  const gate = beginLockedMailDelivery({ runtimeDir, workspaceRoot: wsRoot, caller: caller.address, callerInfo: caller, verifySend: { rawText: stop } });
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_single_stop", stage: "dispatch", caller: caller.address, callerInfo: caller,
    callerKey: gate.callerKey, opId: gate.opId, msgId: "msg_single_stop", status: "sent", handoffControlId: ho.handoff_id });
  const stopped = { id: "msg_single_frozen", from: original.member.address, to: caller.address,
    body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: pkt_single_stop\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n${VALID_SNAPSHOT_BODY}` };
  saveHandoffSnapshot({ runtimeDir, workspace, caller, handoffId: ho.handoff_id, sourceMsgId: stopped.id, verifiedSourceMessage: stopped });
  await closeOldMember({ runtimeDir, orcaClient, workspace, caller, handoffId: ho.handoff_id, stopMsgId: stopped.id, verifiedStopMessage: stopped });
  await assert.rejects(spawnMember(options), { code: "ERR_SINGLE_PM_ONLY" });
  let sends = 0;
  const mailReplay = { ...orcaClient, sendMail: async options => {
    sends++;
    if (!options.retryRequest) throw new OrcaTeamError("ERR_ORCA_CLI_FAILED", "Mail result was lost", { orchestrationRequestId: "retry_verify" });
    assert.equal(options.retryRequest, "retry_verify");
    return orcaClient.sendMail(options);
  }};
  const next = { runtimeDir, workspace, orcaClient: mailReplay, caller, handoffId: ho.handoff_id, pack, candidate: options.candidate };
  await assert.rejects(spawnSuccessor(next), { code: "ERR_ORCA_CLI_FAILED" });
  const successor = await spawnSuccessor(next);
  assert.equal(sends, 2);
  assert.equal(state.launchCalls.length, 2);
  assert.equal(successor.member.gen, 2);
  assert.equal(successor.member.seat_id, original.seat.seat_id);
  assert.equal(successor.member.status, "pending_verification");
  assert.equal(successor.verify_message_id, state.mail[0].id);
  assert.ok(state.mail[0].body.includes(`to_member: ${successor.member.member_id}`));
  assert.ok(!state.launchCalls[1].prompt.includes("kind: handoff_verify"));
});

test("a router bound before the first host session report can pin the active tenure as well as its member", async () => {
  const { runtimeDir, workspace, state, orcaClient } = makeFakeEnv();
  const caller = { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", sessionRef: "pty:pty_sec:inc_sec" };
  const roster = routerBind({ runtimeDir, workspace, caller });
  const terminal = state.terminals.find(row => row.handle === caller.address);
  state.agents.push({ kind: "terminal", agent: "claude", orcaSessionId: "reported", terminalHandle: terminal.handle,
    worktreeId: terminal.worktreeId, paneKey: terminal.paneKey });
  const liveCaller = { ...caller, orcaSessionId: "reported", sessionRef: caller.sessionRef + "|sess:reported" };
  const result = await syncMemberSessionFromHost({ runtimeDir, workspace, caller: liveCaller, orcaClient, memberId: roster.router.member_id });
  assert.equal(result.pinned, true);
  const updated = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));
  assert.equal(updated.router.orca_session_id, "reported");
  assert.equal(updated.router.session_ref, updated.members[roster.router.member_id].session_ref);
});

test("roster reconcile pins the first terminal session of the unmanaged on-duty router", async t => {
  const team = boundTeam(t);
  const before = readRoster(team.runtimeDir);
  const memberId = before.router.member_id;
  assert.equal(before.members[memberId].managed, false);
  assert.equal(before.router.orca_session_id, null);
  const terminal = team.state.terminals.find(row => row.handle === team.caller.address);
  team.state.agents.push({ kind: "terminal", terminalHandle: terminal.handle, paneKey: terminal.paneKey,
    orcaSessionId: "router_first", worktreeId: terminal.worktreeId });
  const caller = { ...team.caller, orcaSessionId: "router_first", sessionRef: team.caller.sessionRef + "|sess:router_first" };
  await reconcileRoster({ ...team, caller });
  const updated = readRoster(team.runtimeDir);
  for (const record of [updated.router, updated.members[memberId]]) {
    assert.equal(record.orca_session_id, caller.orcaSessionId);
    assert.equal(record.session_ref, caller.sessionRef);
    assert.equal(record.mail_sender_address, "orca_session_id:router_first");
  }
  assert.equal(updated.members[memberId].managed, false);
  assert.equal(updated.router.tenure_id, before.router.tenure_id);
});

test("spawn registers the actual chat or terminal selected by Orca, including an undelivered standby prompt", async t => {
  const team = boundTeam(t);
  for (const [requested, actual] of [[null, "chat"], ["chat", "chat"], [null, "terminal"], ["CLI", "terminal"]]) {
    team.state.defaultSurface = actual;
    const candidate = { agent: "codex", model: "m", effort: "high", surface: requested };
    const result = await team.spawn("backend", { candidate });
    assert.equal(team.state.launchCalls.at(-1).surface, requested === "CLI" ? "terminal" : requested);
    const member = readRoster(team.runtimeDir).members[result.member.member_id];
    assert.equal(member.surface, actual);
    assert.equal(team.state.renameCalls.at(-1).surface, actual);
    assert.equal(member.effort, "high");
    assert.equal(member.pack_id, team.pack.pack_id);
    assert.equal(member.round_id, result.round_id);
    assert.ok(Number.isFinite(Date.parse(member.started_at)));
    assert.equal(member.terminal_handle, actual === "chat" ? null : member.address);
    assert.equal(result.session_log_path, null);
  }
  team.state.defaultSurface = "chat";
  const orcaClient = { ...team.orcaClient, launchAgent: async opts => {
    const result = await team.orcaClient.launchAgent(opts);
    delete result.result.prompt;
    return result;
  } };
  await assert.rejects(team.spawn("backend", { candidate: { agent: "codex" }, orcaClient }), err => {
    const member = readRoster(team.runtimeDir).members[err.details.member.member_id];
    assert.equal(member.surface, "chat");
    assert.equal(member.address, "orca_session_id:" + member.orca_session_id);
    assert.equal(member.status, "unverified");
    return err.code === "ERR_LAUNCH_PROMPT_FAILED";
  });
});

test("custom role names preserve design leadership and single or parallel PM grouping", async t => {
  const team = boundTeam(t);
  const base = loadBuiltinPack("mattpocock").manifest;
  function studio(id, multiple) {
    return { pack_id: id, manifest: { ...base, pack_id: id, allow_multi_pm: multiple,
      roles: { ...base.roles, architect: base.roles.grill, coordinator: base.roles.pm },
      pm_role: "coordinator", design_lead_role: "architect" } };
  }
  const single = studio("studio", false);
  const multi = studio("studio_multi", true);
  const taskId = "project";
  const open = (pack, role, opts = {}) => team.spawn(role, { pack, taskId, autoTier: true, ...opts });
  const first = await open(single, "architect");
  const other = await open(single, "architect");
  assert.equal(first.seat.seat_role_tier, "lead");
  assert.equal(other.seat.seat_role_tier, "member");
  const dev = await open(single, "coordinator");
  await assert.rejects(open(single, "coordinator"), { code: "ERR_SINGLE_PM_ONLY" });
  const primary = await open(multi, "coordinator");
  const co = await open(multi, "coordinator");
  assert.equal(primary.seat.seat_role_tier, "primary");
  assert.equal(co.seat.seat_role_tier, "co");
  const resident = await open(multi, "coordinator", { taskId: null });
  assignPmTask({ ...team, pack: multi, taskId, memberId: resident.member.member_id });
  assert.equal(readRoster(team.runtimeDir).pm_assignments[taskId], resident.seat.seat_id);
});

test("the ledger follows a seat through sync, close and handoff in its original round after a pack switch", async t => {
  const team = boundTeam(t, "default", true);
  const { runtimeDir, homeDir } = team;
  const initial = listRounds({ runtimeDir }).rounds[0];
  const firstFile = initial.session_log_path;
  const read = file => fs.readFileSync(file, "utf8");
  function row(file, address) {
    const rows = read(file).split("\n").filter(line => line.startsWith("| ") && line.includes(" | " + address + " | "));
    assert.equal(rows.length, 1, "one row for " + address);
    return rows[0];
  }
  assert.equal(path.dirname(firstFile), fs.realpathSync(getSessionLogDir(homeDir)));
  assert.match(path.basename(firstFile), /^\d{8}-\d{6}-ws\.md$/);
  assert.match(read(firstFile), /\| 身份 \| 模式 \| 显示名 \| Agent \| 模型 \| 思考等级 \| 载体 \| 会话 ID \| 地址 \| 状态 \|/);
  assert.match(row(firstFile, team.caller.address), /router .*CLI 默认 .*默认 /);
  assert.deepEqual(resolveWorkspacePackId({ runtimeDir }), { packId: null, source: "config" });

  const backend = await team.spawn("backend", { candidate: { agent: "codex", model: "m", effort: "high" },
    displayName: "接口|登录\n组" });
  assert.equal(backend.session_log_path, firstFile);
  assert.ok(row(firstFile, backend.member.address).includes("接口\\|登录<br>组"));
  assert.match(row(firstFile, backend.member.address), /m \| high \| terminal \| 未核实/);
  team.state.agents.push({ kind: "terminal", worktreeId: team.workspace.worktreeId,
    terminalHandle: backend.member.address, orcaSessionId: "sess_writer" });
  await syncMemberSessionFromHost({ ...team, memberId: backend.member.member_id });
  assert.match(row(firstFile, backend.member.address), /terminal \| sess_writer/);
  const manual = "term_user_manual";
  await labelUnmanaged({ ...team, address: manual, role: "reviewer" });
  assert.match(row(firstFile, manual), /reviewer .*手开/);

  const route = path.join(team.wsRoot, ".agents", "orca-team", "routing.json");
  fs.mkdirSync(path.dirname(route), { recursive: true });
  fs.writeFileSync(route, '{"active_pack":"default"}\n');
  const second = startRound({ ...team, pack: loadBuiltinPack("mattpocock"), title: "设计/评审" });
  const secondFile = second.session_log_path;
  assert.equal(read(route), '{"active_pack":"default"}\n');
  assert.notEqual(firstFile, secondFile);
  assert.match(path.basename(secondFile), /-ws-设计-评审\.md$/);
  assert.deepEqual(resolveWorkspacePackId({ runtimeDir }), { packId: "mattpocock", source: "round" });
  assert.deepEqual(resolveWorkspacePackId({ runtimeDir, explicitPackId: "default" }), { packId: "default", source: "cli" });
  assert.ok(!read(secondFile).includes(backend.member.address));
  const original = read(firstFile);
  await labelUnmanaged({ ...team, pack: loadBuiltinPack("mattpocock"), address: manual, role: "designer" });
  assert.equal(read(firstFile), original);
  assert.match(row(secondFile, manual), /designer .*手开/);
  const current = await team.spawn("reviewer", { pack: loadBuiltinPack("mattpocock") });
  await closeMember({ ...team, memberId: current.member.member_id });
  assert.match(row(secondFile, current.member.address), /retired/);
  const activeLog = read(secondFile);

  const handoffId = await closeHandoffSeat(team, backend);
  assert.match(row(firstFile, backend.member.address), /retired/);
  approveSchedule({
    runtimeDir,
    caller: team.caller,
    pack: team.pack,
    homeDir,
    roles: {
      backend: { candidates: { c_next: { candidate_id: "c_next", enabled: true, agent: "codex", model: "next", effort: "low" } } }
    }
  });
  const next = await spawnSuccessor({ ...team, handoffId, candidate: { agent: "codex", model: "next", effort: "low" } });
  assert.equal(next.member.round_id, initial.round_id);
  assert.equal(next.member.pack_id, "default");
  assert.match(row(firstFile, next.member.address), /backend \(g2\).*next \| low.*pending_verification/);
  const verify = { id: "msg_ledger_verify", from: next.member.address, to: team.caller.address,
    body: [`handoff_id: ${handoffId}`, `in_reply_to_packet: ${next.verify_packet_id}`, "handoff_verified: true",
      "phase: completed", "pending_item: Verify login", "next_step: Run the login tests"].join("\n") };
  completeHandoff({ ...team, handoffId, verifiedVerifyMessage: verify, verifyMsgId: verify.id,
    liveSuccessorInstance: team.state.terminals.find(terminal => terminal.handle === next.member.address) });
  assert.match(row(firstFile, next.member.address), /active/);
  assert.match(row(firstFile, manual), /reviewer .*手开/);
  assert.equal(read(secondFile), activeLog);
  const { rounds, active_round_id } = listRounds({ runtimeDir });
  assert.equal(active_round_id, second.round.round_id);
  assert.equal(rounds[0].member_count, 4);
  assert.ok(rounds[0].ended_at);
  assert.equal(rounds[1].member_count, 3);
  const status = await teamStatus({ ...team, pack: loadBuiltinPack("mattpocock") });
  assert.equal(status.active_pack_source, "round");
  assert.equal(status.active_round.round_id, active_round_id);
  assert.equal(status.session_log_path, secondFile);
  assert.deepEqual(status.available_packs, []);
  assert.ok(status.preset_templates.some(candidate => candidate.pack_id === "mattpocock"));
  assert.equal(fs.readdirSync(getSessionLogDir(homeDir)).length, 2);
});

test("starting the first round of a legacy roster includes earlier members and manual labels", async t => {
  const team = boundTeam(t);
  const worker = await team.spawn("backend");
  await closeMember({ ...team, memberId: worker.member.member_id });
  const label = await labelUnmanaged({ ...team, address: "term_user_manual", role: "reviewer" });
  const legacy = readRoster(team.runtimeDir);
  delete legacy.rounds;
  delete legacy.active_round_id;
  for (const member of Object.values(legacy.members)) delete member.round_id;
  delete legacy.unmanaged_labels[label.address].round_id;
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), legacy);

  const homeDir = path.join(team.root, "home");
  const { round, session_log_path } = startRound({ ...team, homeDir, title: "升级" });
  const saved = readRoster(team.runtimeDir);
  assert.equal(saved.members[worker.member.member_id].round_id, round.round_id);
  assert.equal(saved.unmanaged_labels[label.address].round_id, round.round_id);
  assert.deepEqual(listRounds(team).rounds.map(r => r.member_count), [3]);
  const log = fs.readFileSync(session_log_path, "utf8");
  assert.ok(log.includes(worker.member.address + " | retired |"));
  assert.ok(log.includes(label.address + " | 手开 |"));
  assert.ok(log.includes(team.caller.address + " | active |"));
});

test("log paths reserve unique names, refuse an escaping path, and require an explicit destination to update", async t => {
  const team = boundTeam(t);
  const { runtimeDir } = team;
  const folder = path.join(team.root, "logs");
  const args = { sessionDir: folder, workspaceRoot: team.wsRoot, title: "版本../一", startedAt: new Date(2025, 0, 2, 3, 4, 5) };
  const first = allocateSessionLogPath(args);
  const second = allocateSessionLogPath(args);
  assert.equal(path.basename(first), "20250102-030405-ws-版本-一.md");
  assert.equal(second, first.replace(/\.md$/, "-2.md"));
  const roster = readRoster(runtimeDir);
  const round = roster.rounds[roster.active_round_id];
  assert.equal(round.session_log_path, null);
  round.session_log_path = second;
  assert.equal(syncRosterSessionLog({ roster }), null);
  assert.equal(fs.readFileSync(second, "utf8"), "");
  const victim = path.join(team.root, "outside.md");
  fs.writeFileSync(victim, "unrelated file");
  round.session_log_path = victim;
  assert.throws(() => syncRosterSessionLog({ roster, sessionDir: folder }), { code: "ERR_PATH_ESCAPE" });
  round.session_log_path = path.join(folder, "linked.md");
  fs.symlinkSync(victim, round.session_log_path);
  assert.throws(() => syncRosterSessionLog({ roster, sessionDir: folder }), { code: "ERR_PATH_ESCAPE" });
  assert.equal(fs.readFileSync(victim, "utf8"), "unrelated file");
});

test("v2.1 invalid successor preferences leave the closed handoff and generation untouched", async t => {
  const team = boundTeam(t);
  const handoffId = await closeHandoffSeat(team, await team.spawn("backend"));
  const before = readRoster(team.runtimeDir);
  const ho = readHandoffState(team.runtimeDir, handoffId);
  for (const [candidate, code] of [
    [{ agent: "codex", surface: "window" }, "ERR_INVALID_SURFACE"],
    [{ agent: "codex", surface: "CHAT" }, "ERR_KICKOFF_PLAN_MISMATCH"],
    [{ agent: "dsh", surface: "terminal", model: "chat-model" }, "ERR_UNSUPPORTED_MODEL_SURFACE"]
  ]) {
    await assert.rejects(spawnSuccessor({ ...team, handoffId, candidate }), { code });
    assert.deepEqual(readHandoffState(team.runtimeDir, handoffId), ho);
    assert.equal(readRoster(team.runtimeDir).seats[ho.seat_id].next_gen, before.seats[ho.seat_id].next_gen);
    assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
    assert.equal(team.state.launchCalls.length, 1);
  }
  const next = await spawnSuccessor({ ...team, handoffId, candidate: { agent: "codex", surface: "terminal" } });
  assert.equal(next.member.gen, before.seats[ho.seat_id].next_gen);
  assert.equal(team.state.launchCalls.length, 2);
  const verified = { id: "msg_valid_successor", from: next.member.address, to: team.caller.address,
    body: [`handoff_id: ${handoffId}`, `in_reply_to_packet: ${next.verify_packet_id}`, "handoff_verified: true",
      "phase: completed", "pending_item: Verify launch", "next_step: Resume the task"].join("\n") };
  completeHandoff({ ...team, handoffId, verifyMsgId: verified.id, verifiedVerifyMessage: verified,
    liveSuccessorInstance: team.state.terminals.find(term => term.handle === next.member.address) });
  assert.equal(readRoster(team.runtimeDir).members[next.member.member_id].status, "active");
});

test("v2.1 snapshot session pin refreshes the old round ledger immediately", async t => {
  const team = boundTeam(t, "default", true);
  const { seat, member } = await team.spawn("backend");
  const file = readRoster(team.runtimeDir).rounds[member.round_id].session_log_path;
  const row = () => fs.readFileSync(file, "utf8").split("\n").find(line => line.includes(" | " + member.address + " | "));
  assert.match(row(), /terminal \| 未核实/);
  const ho = prepareHandoff({ ...team, seatId: seat.seat_id });
  const live = team.state.terminals.find(term => term.handle === member.address);
  const msg = { id: "msg_snapshot_pin", from: "orca_session_id:first_snapshot", to: team.caller.address,
    body: `handoff_id: ${ho.handoff_id}\n\n${VALID_SNAPSHOT_BODY}` };
  saveHandoffSnapshot({ ...team, handoffId: ho.handoff_id, sourceMsgId: msg.id, verifiedSourceMessage: msg,
    liveOldInstance: { handle: member.address, ptyId: live.ptyId, incarnationId: live.incarnationId,
      worktreeId: live.worktreeId, hostId: "h1", orcaSessionId: "first_snapshot" } });
  assert.equal(readRoster(team.runtimeDir).members[member.member_id].orca_session_id, "first_snapshot");
  assert.match(row(), /terminal \| first_snapshot/);
});

test("v2.1 close-old refreshes the first session pin before asking the host to close", async t => {
  const team = boundTeam(t, "default", true);
  const { seat, member } = await team.spawn("backend");
  const file = readRoster(team.runtimeDir).rounds[member.round_id].session_log_path;
  const { handoff_id: handoffId } = prepareHandoff({ ...team, seatId: seat.seat_id });
  const packetId = "close_old_pin";
  const stop = formatPacket({ kind: "handoff", packet_id: packetId, workspace_key: team.workspace.key,
    handoff_id: handoffId, seat_id: seat.seat_id, from_role: "router", from_address: team.caller.address,
    to_role: member.role, to_member: member.member_id, to_gen: member.gen, to_address: member.address, body: "Stop editing." });
  saveImmutablePacketSnapshot(team.runtimeDir, { packet_id: packetId, kind: "handoff", raw_packet: stop });
  const gate = beginLockedMailDelivery({ ...team, workspaceRoot: team.wsRoot, caller: team.caller.address,
    callerInfo: team.caller, verifySend: { rawText: stop } });
  finishLockedMailDelivery({ ...team, packetId, stage: "dispatch", caller: team.caller.address, callerInfo: team.caller,
    callerKey: gate.callerKey, opId: gate.opId, msgId: "msg_stop_pin", status: "sent", handoffControlId: handoffId });
  const reply = { id: "msg_closed_pin", from: member.address, to: team.caller.address,
    body: `handoff_id: ${handoffId}\nin_reply_to_packet: ${packetId}\nphase: completed\nwrites_frozen: true\ndetached_writers_stopped: true\n\n${VALID_SNAPSHOT_BODY}` };
  saveHandoffSnapshot({ ...team, handoffId, sourceMsgId: reply.id, verifiedSourceMessage: reply });
  team.state.agents.push({ kind: "terminal", terminalHandle: member.address, worktreeId: team.workspace.worktreeId,
    orcaSessionId: "first_close" });
  let closeChecked = false;
  const orcaClient = { ...team.orcaClient, closeTerminal: async (...args) => {
    const row = fs.readFileSync(file, "utf8").split("\n").find(line => line.includes(" | " + member.address + " | "));
    assert.match(row, /terminal \| first_close/);
    closeChecked = true;
    return team.orcaClient.closeTerminal(...args);
  } };
  const closed = await closeOldMember({ ...team, orcaClient, handoffId, stopMsgId: reply.id, verifiedStopMessage: reply });
  assert.equal(closeChecked, true);
  assert.equal(closed.stage, "closed_old");
});

test("v2.1 derived ledger errors never suppress path escape validation", async t => {
  const { saveRosterWithSessionLogs } = await import("../skills/orca-team/lib/domain/rounds.mjs");
  const team = boundTeam(t, "default", true);
  const roster = readRoster(team.runtimeDir);
  const file = path.join(team.root, "outside.md");
  fs.writeFileSync(file, "untouched");
  roster.rounds[roster.active_round_id].session_log_path = file;
  assert.throws(() => saveRosterWithSessionLogs({ ...team, roster }), { code: "ERR_PATH_ESCAPE" });
  assert.equal(fs.readFileSync(file, "utf8"), "untouched");
});

function blockSessionLogDirectory(homeDir) {
  const dir = getSessionLogDir(homeDir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (fs.existsSync(dir)) fs.renameSync(dir, dir + ".saved");
  fs.writeFileSync(dir, "not a directory");
  return dir;
}

function assertSessionLogWarning(result) {
  assert.ok(["ENOTDIR", "EEXIST"].includes(result?.session_log_error?.code),
    "expected a session directory error, got " + JSON.stringify(result?.session_log_error));
  assert.equal(typeof result.session_log_error.message, "string");
}

test("session ledger warnings accompany committed round, member and roster changes", async t => {
  const team = boundTeam(t, "default", true);
  const { member, seat } = await team.spawn("backend");
  const { runtimeDir } = team;
  const disk = () => readRoster(runtimeDir);
  const dir = blockSessionLogDirectory(team.homeDir);
  const started = startRound({ ...team, title: "blocked ledger" });
  assert.equal(disk().active_round_id, started.round.round_id);
  assertSessionLogWarning(started);
  team.state.agents.push({ kind: "terminal", terminalHandle: member.address,
    worktreeId: team.workspace.worktreeId, orcaSessionId: "first_pin" });
  const synced = await syncMemberSessionFromHost({ ...team, memberId: member.member_id });
  assert.equal(disk().members[member.member_id].orca_session_id, "first_pin");
  assertSessionLogWarning(synced);
  const label = await labelUnmanaged({ ...team, address: "term_user_manual", role: "reviewer" });
  assert.equal(disk().unmanaged_labels.term_user_manual.role, "reviewer");
  assertSessionLogWarning(label);
  assertSessionLogWarning(await reconcileRoster(team));
  const closed = await closeMember({ ...team, memberId: member.member_id });
  assert.equal(disk().members[member.member_id].status, "retired");
  assert.equal(disk().seats[seat.seat_id].current_member_id, null);
  assertSessionLogWarning(closed);
  assert.doesNotMatch(JSON.stringify(disk()), /"session_log_error":/);
  assert.deepEqual(readPendingOps(runtimeDir).ops, {});
  fs.unlinkSync(dir);
  fs.renameSync(dir + ".saved", dir);
  assert.equal(Object.hasOwn(await reconcileRoster(team), "session_log_error"), false);
});

test("session ledger warnings stay out of stored router and handoff records", async t => {
  const env = makeFakeEnv();
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  const homeDir = path.join(env.root, "home");
  blockSessionLogDirectory(homeDir);
  const caller = { address: "term_sec_1", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec:inc_sec" };
  const peer = { address: "term_sec_2", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec2:inc_sec2" };
  const team = { ...env, homeDir, caller };
  const bound = routerBind(team);
  assertSessionLogWarning(bound);
  const transfer = routerTransfer({ ...team, toSession: peer, handoffId: "sec_transfer", approvalRef: "authorized" });
  assertSessionLogWarning(transfer);
  env.state.terminals = env.state.terminals.filter(term => term.handle !== peer.address);
  const taken = await routerTakeover({ ...team, approvalRef: "authorized" });
  assertSessionLogWarning(taken);
  const kcf = approveSchedule({ runtimeDir: env.runtimeDir, caller, homeDir });
  assertSessionLogWarning(kcf);
  const { seat, member } = await spawnMember({ ...team, role: "backend", candidate: { agent: "codex", surface: "terminal" } });
  const prepared = prepareHandoff({ ...team, seatId: seat.seat_id });
  const handoffId = prepared.handoff_id;
  assertSessionLogWarning(prepared);
  const live = env.state.terminals.find(term => term.handle === member.address);
  const msg = { id: "msg_snapshot", from: "orca_session_id:first_snapshot", to: caller.address,
    body: `handoff_id: ${handoffId}\n\n${VALID_SNAPSHOT_BODY}` };
  const snap = saveHandoffSnapshot({ ...team, handoffId, sourceMsgId: msg.id, verifiedSourceMessage: msg,
    liveOldInstance: { handle: member.address, ptyId: live.ptyId, incarnationId: live.incarnationId,
      worktreeId: live.worktreeId, hostId: "h1", orcaSessionId: "first_snapshot" } });
  assertSessionLogWarning(snap);
  const stored = readHandoffState(env.runtimeDir, handoffId);
  assert.equal(stored.snapshot_sha256, snap.snapshot_sha256);
  assert.equal(stored.old_orca_session_id, "first_snapshot");
  assert.doesNotMatch(JSON.stringify(stored), /"session_log_error":/);
  assert.doesNotMatch(JSON.stringify(readRoster(env.runtimeDir)), /"session_log_error":/);
});

test("session ledger warnings survive a later successful close-old save and successor verification", async t => {
  const team = boundTeam(t, "default", true);
  const target = await team.spawn("backend");
  const { member, seat } = target;
  const { handoff_id: handoffId } = prepareHandoff({ ...team, seatId: seat.seat_id });
  const reply = sendHandoffStop(team, target, handoffId);
  saveHandoffSnapshot({ ...team, handoffId, sourceMsgId: reply.id, verifiedSourceMessage: reply });
  const dir = blockSessionLogDirectory(team.homeDir);
  team.state.agents.push({ kind: "terminal", terminalHandle: member.address, worktreeId: team.workspace.worktreeId,
    orcaSessionId: "session_at_close" });
  const orcaClient = { ...team.orcaClient, closeTerminal: async handle => {
    fs.unlinkSync(dir);
    fs.renameSync(dir + ".saved", dir);
    return team.orcaClient.closeTerminal(handle);
  } };
  const closed = await closeOldMember({ ...team, orcaClient, handoffId, stopMsgId: reply.id, verifiedStopMessage: reply });
  assertSessionLogWarning(closed);
  assert.equal(readHandoffState(team.runtimeDir, handoffId).stage, "closed_old");
  assert.match(fs.readFileSync(target.session_log_path, "utf8"), /session_at_close.*retired/);
  blockSessionLogDirectory(team.homeDir);
  const next = await spawnSuccessor({ ...team, handoffId, candidate: { agent: "codex", surface: "terminal" } });
  assertSessionLogWarning(next);
  assert.equal(next.handoff.stage, "verifying_new");
  assert.equal(team.state.mail.length, 1);
  const verified = { id: "msg_ledger_verify", from: next.member.address, to: team.caller.address,
    body: [`handoff_id: ${handoffId}`, `in_reply_to_packet: ${next.verify_packet_id}`, "handoff_verified: true",
      "phase: completed", "pending_item: Verify launch", "next_step: Resume the task"].join("\n") };
  const completed = completeHandoff({ ...team, handoffId, verifyMsgId: verified.id, verifiedVerifyMessage: verified,
    liveSuccessorInstance: team.state.terminals.find(term => term.handle === next.member.address) });
  assertSessionLogWarning(completed);
  const stored = readHandoffState(team.runtimeDir, handoffId);
  assert.equal(stored.stage, "completed");
  assert.doesNotMatch(JSON.stringify(stored), /"session_log_error":/);
  const roster = readRoster(team.runtimeDir);
  assert.equal(roster.members[next.member.member_id].status, "active");
  assert.doesNotMatch(JSON.stringify(roster), /"session_log_error":/);
});

test("session ledger warnings preserve member close failures and their committed status", async t => {
  const team = boundTeam(t, "default", true);
  const { member } = await team.spawn("backend");
  blockSessionLogDirectory(team.homeDir);
  const close = (orcaClient = team.orcaClient) => closeMember({ ...team, orcaClient, memberId: member.member_id });
  const checkFailure = (code, status) => err => {
    assert.equal(err.code, code);
    assertSessionLogWarning(err.details);
    assert.equal(readRoster(team.runtimeDir).members[member.member_id].status, status);
    assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
    return true;
  };
  const term = team.state.terminals.find(term => term.handle === member.address);
  const original = term.incarnationId;
  term.incarnationId = "different_instance";
  await assert.rejects(close(), checkFailure("ERR_TARGET_INSTANCE_MISMATCH", "active"));
  term.incarnationId = original;
  const unavailable = { ...team.orcaClient, closeTerminal: async () => {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "no host reply", { host: "fake" });
  } };
  await assert.rejects(close(unavailable), err => {
    assert.equal(err.details.host, "fake");
    return checkFailure("ERR_HOST_UNAVAILABLE", "unverified")(err);
  });
  team.state.closeBehavior = "unverifiable_zero";
  await assert.rejects(close(), checkFailure("ERR_STOP_UNCONFIRMED", "unverified"));
});

test("background orphaned-but-connected terminals stay deliverable in roster, reconcile, takeover guard, and handoff completion", async t => {
  const team = boundTeam(t, "default", true);
  const { seat, member } = await team.spawn("backend");
  const term = team.state.terminals.find(entry => entry.handle === member.address);
  term.connected = true;
  term.writable = true;
  term.orphaned = true;

  const listed = await listRoster({ runtimeDir: team.runtimeDir, orcaClient: team.orcaClient, workspace: team.workspace });
  const backendSeat = listed.seats.find(s => s.seat_id === seat.seat_id);
  assert.equal(backendSeat.current_member.live_on_host, true);

  // Orphaned background tab with synthetic pty:... tabId/leafId and real recordedPaneKey still correlates its pinned agent session,
  // while a genuine /clear session swap still triggers identity drift!
  const origTabId = term.tabId;
  const origLeafId = term.leafId;
  const origPaneKey = term.paneKey;
  team.state.agents.push({ kind: "terminal", worktreeId: team.workspace.worktreeId, paneKey: origPaneKey, orcaSessionId: "sess_bg_pinned" });
  await syncMemberSessionFromHost({ ...team, memberId: member.member_id });
  term.tabId = `pty:${term.ptyId}`;
  term.leafId = `pty:${term.ptyId}`;
  term.paneKey = null;
  term.recordedPaneKey = origPaneKey;
  const listedBg = await listRoster({ runtimeDir: team.runtimeDir, orcaClient: team.orcaClient, workspace: team.workspace });
  const bgMem = listedBg.seats.find(s => s.seat_id === seat.seat_id).current_member;
  assert.equal(bgMem.live_orca_session_id, "sess_bg_pinned");
  assert.equal(bgMem.live_on_host, true);
  assert.equal(Boolean(bgMem.identity_drift), false);
  // Restore original tab metadata for the remainder of the test
  term.tabId = origTabId;
  term.leafId = origLeafId;
  term.paneKey = origPaneKey;
  delete term.recordedPaneKey;
  team.state.agents = team.state.agents.filter(a => a.orcaSessionId !== "sess_bg_pinned");
  const rReset = JSON.parse(fs.readFileSync(path.join(team.runtimeDir, "roster.json"), "utf8"));
  rReset.members[member.member_id].orca_session_id = null;
  rReset.members[member.member_id].session_ref = member.session_ref;
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), rReset);

  const rec = await reconcileRoster({ ...team });
  assert.deepEqual(rec.marked_unverified, []);
  assert.equal(readRoster(team.runtimeDir).members[member.member_id].status, "active");

  // Background router terminal with connected:true + orphaned:true still blocks hostile takeover
  const secTerm = team.state.terminals.find(entry => entry.handle === team.caller.address);
  secTerm.connected = true;
  secTerm.writable = true;
  secTerm.orphaned = true;
  const challenger = { address: "term_sec_2", terminalHandle: "term_sec_2", surface: "terminal", agent: "claude", sessionRef: "pty:p2:i2" };
  await assert.rejects(
    () => routerTakeover({ ...team, caller: challenger, approvalRef: "user_ok" }),
    { code: "ERR_OLD_ROUTER_STILL_LIVE" }
  );

  // Handoff completion accepts a connected background successor tab, still rejects disconnected/unwritable ones
  const { handoff_id: handoffId } = prepareHandoff({ ...team, seatId: seat.seat_id });
  const stopReply = sendHandoffStop(team, { seat, member }, handoffId);
  saveHandoffSnapshot({ ...team, handoffId, sourceMsgId: stopReply.id, verifiedSourceMessage: stopReply });
  await closeOldMember({ ...team, handoffId, stopMsgId: stopReply.id, verifiedStopMessage: stopReply });
  const next = await spawnSuccessor({ ...team, handoffId, candidate: { agent: "codex", surface: "terminal" } });
  const nextTerm = team.state.terminals.find(entry => entry.handle === next.member.address);
  const verifyMsg = {
    id: "msg_bg_verify",
    from: next.member.address,
    to: team.caller.address,
    body: [`handoff_id: ${handoffId}`, `in_reply_to_packet: ${next.verify_packet_id}`, "handoff_verified: true",
      "phase: completed", "pending_item: Continue", "next_step: Verify"].join("\n")
  };

  assert.throws(
    () => completeHandoff({ ...team, handoffId, verifyMsgId: verifyMsg.id, verifiedVerifyMessage: verifyMsg,
      liveSuccessorInstance: { ...nextTerm, connected: true, writable: false, orphaned: true } }),
    { code: "ERR_HANDOFF_SUCCESSOR_NOT_LIVE" }
  );
  const done = completeHandoff({ ...team, handoffId, verifyMsgId: verifyMsg.id, verifiedVerifyMessage: verifyMsg,
    liveSuccessorInstance: { ...nextTerm, connected: true, writable: true, orphaned: true } });
  assert.equal(done.handoff.stage, "completed");
});

test("listRoster and reconcileRoster avoid N*2 CLI fan-out via environment-wide listing and bounded fallback", async t => {
  const team = boundTeam(t);
  const roster = readRoster(team.runtimeDir);
  roster.managed_worktrees = roster.managed_worktrees || {};
  for (let i = 1; i <= 5; i++) {
    const wtPath = `/tmp/wt-fanout-${i}`;
    const wtId = `repo_demo::${wtPath}`;
    roster.managed_worktrees[wtId] = {
      worktree_id: wtId,
      address_worktree: `id:${wtId}`,
      environment: "local",
      name: `wt-${i}`,
      path: wtPath,
      branch: `orca-team/t${i}`,
      repo_id: "repo_demo",
      host_id: "host_1",
      task_id: `t${i}`,
      status: "active",
      created_at: new Date().toISOString(),
      closed_at: null
    };
  }
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), roster);

  // Add an external terminal from an unrelated repo that MUST be filtered out
  team.state.terminals.push({
    handle: "term_foreign_1",
    worktreeId: "repo_other::/tmp/unrelated",
    worktreePath: "/tmp/unrelated",
    agentIdentity: "codex",
    ptyId: "pty_foreign",
    incarnationId: "inc_foreign",
    connected: true,
    writable: true
  });

  // 1. Happy path: 6 team workspaces -> only 1 environment-wide terminalList + 1 agentList call each
  const wideCalls = { t: [], a: [] };
  const wideClient = {
    ...team.orcaClient,
    terminalList: async (opts = {}) => {
      wideCalls.t.push(opts);
      return { ok: true, result: { terminals: [...team.state.terminals], truncated: false } };
    },
    agentList: async (opts = {}) => {
      wideCalls.a.push(opts);
      return { ok: true, result: { agents: [...team.state.agents], truncated: false } };
    }
  };

  const listed = await listRoster({ ...team, orcaClient: wideClient });
  assert.equal(wideCalls.t.length, 1, "listRoster should make 1 environment-wide terminalList call");
  assert.equal(wideCalls.a.length, 1, "listRoster should make 1 environment-wide agentList call");
  assert.equal(wideCalls.t[0].worktree, undefined);
  assert.equal(wideCalls.t[0].environment, "local");
  assert.ok(!listed.unmanaged.some((u) => u.address === "term_foreign_1"), "foreign workspace terminal must be excluded");

  wideCalls.t.length = 0;
  wideCalls.a.length = 0;
  await reconcileRoster({ ...team, orcaClient: wideClient });
  assert.equal(wideCalls.t.length, 1, "reconcileRoster should make 1 environment-wide terminalList call");
  assert.equal(wideCalls.a.length, 1, "reconcileRoster should make 1 environment-wide agentList call");

  // 2. Truncated environment-wide response falls back to per-worktree calls with bounded concurrency (<= 2)
  let inFlight = 0;
  let peakInFlight = 0;
  const fallbackWorktrees = [];
  const truncatedClient = {
    ...team.orcaClient,
    terminalList: async (opts = {}) => {
      if (!opts.worktree) return { ok: true, result: { terminals: [], truncated: true } };
      fallbackWorktrees.push(opts.worktree);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { ok: true, result: { terminals: team.state.terminals.filter((x) => `id:${x.worktreeId}` === opts.worktree) } };
    },
    agentList: async (opts = {}) => {
      return { ok: true, result: { agents: [...team.state.agents], truncated: false } };
    }
  };

  await listRoster({ ...team, orcaClient: truncatedClient });
  assert.equal(fallbackWorktrees.length, 6, "truncated fallback should query all 6 team workspaces");
  assert.ok(peakInFlight <= 2, `per-worktree fallback concurrency must stay <= 2 (got ${peakInFlight})`);
});

test("reclaimMember rebinds a same-pane restarted terminal in place and cascades reviews, translators and dispatches", async t => {
  const team = boundTeam(t);
  const { member: pm, seat: pmSeat } = await team.spawn("pm", {
    candidate: { agent: "antigravity", surface: "terminal" }
  });
  const { member: tr } = await team.spawn("translator", {
    candidate: { agent: "codex", surface: "terminal" }
  });
  team.state.agents.push(
    { kind: "terminal", agent: "antigravity", worktreeId: team.workspace.worktreeId, paneKey: pm.pane_key, orcaSessionId: "sess_pm_1" },
    { kind: "terminal", agent: "codex", worktreeId: team.workspace.worktreeId, paneKey: tr.pane_key, orcaSessionId: "sess_tr_1" }
  );
  await syncMemberSessionFromHost({ ...team, memberId: pm.member_id });
  await syncMemberSessionFromHost({ ...team, memberId: tr.member_id });

  // Seed an unfinished dispatch, an active review round (pm as lead), and an active translator binding (pm as speaker).
  const dispRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_pre_reboot_1",
    workspace_key: team.workspace.key,
    seat_id: pmSeat.seat_id,
    from_role: "router",
    from_address: team.caller.address,
    to_role: "pm",
    to_member: pm.member_id,
    to_gen: 1,
    to_address: pm.address
  }, "继续推进需求。");
  saveImmutablePacketSnapshot(team.runtimeDir, { packet_id: "pkt_pre_reboot_1", kind: "dispatch", raw_packet: dispRaw, effective_skills: [] });
  recordPacketDelivery(team.runtimeDir, { packetId: "pkt_pre_reboot_1", stage: "dispatch", caller: team.caller.address, msgId: "msg_disp_1", status: "sent" });

  const pmPinned = readRoster(team.runtimeDir).members[pm.member_id];
  const revRound = startReview({
    runtimeDir: team.runtimeDir,
    roleConfig: {
      role: "reviewer",
      default_candidate: "agy",
      candidates: { agy: { agent: "antigravity", surface: "terminal", enabled: true } }
    },
    roundId: "rev_reboot_1",
    sessionMap: {
      agy: {
        address: pmPinned.address,
        agent: "antigravity",
        surface: "terminal",
        sessionRef: pmPinned.session_ref,
        memberId: pmPinned.member_id
      }
    }
  });
  const revPktRaw = formatPacket({
    kind: "review",
    packet_id: "pkt_rev_reboot_1",
    round_id: revRound.round_id,
    workspace_key: team.workspace.key,
    from_role: "pm",
    from_address: team.caller.address,
    to_role: "reviewer",
    to_member: pmPinned.member_id,
    to_gen: 1,
    to_address: pmPinned.address
  }, "Review this plan.");
  saveImmutablePacketSnapshot(team.runtimeDir, { packet_id: "pkt_rev_reboot_1", kind: "review", raw_packet: revPktRaw, effective_skills: [] });

  await bindTranslator({
    runtimeDir: team.runtimeDir,
    orcaClient: team.orcaClient,
    workspace: team.workspace,
    caller: team.caller,
    speakerAddress: pmPinned.address,
    translatorAddress: tr.address,
    roundId: "tr_round_1",
    questionIds: ["Q1"]
  });

  // Simulate OS reboot: Orca restores the exact same PM pane with a new handle, new incarnationId, and new orcaSessionId (agy --resume).
  const oldPmTerm = team.state.terminals.find((row) => row.handle === pm.address);
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== pm.address);
  team.state.agents = team.state.agents.filter((a) => a.orcaSessionId !== "sess_pm_1");
  const rebootedPmTerm = {
    ...oldPmTerm,
    handle: "term_pm_rebooted_1",
    incarnationId: "inc_pm_rebooted_1"
  };
  team.state.terminals.push(rebootedPmTerm);
  team.state.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    paneKey: rebootedPmTerm.paneKey,
    orcaSessionId: "sess_pm_resumed_2"
  });

  // 1. status, listRoster, and reconcileRoster ALL surface the same-pane reclaim candidate.
  const preStatus = await teamStatus({ ...team, pack: team.pack });
  assert.equal(preStatus.reclaim_candidates.length, 1);
  assert.equal(preStatus.reclaim_candidates[0].member_id, pm.member_id);
  assert.equal(preStatus.reclaim_candidates[0].candidate_address, "term_pm_rebooted_1");
  assert.equal(preStatus.reclaim_candidates[0].match_reason, "same_pane_restart");
  assert.equal(preStatus.reclaim_candidates[0].requires_approval, false);

  const rec = await reconcileRoster(team);
  assert.deepEqual(rec.marked_unverified, [pm.member_id]);
  assert.equal(rec.reclaim_candidates.length, 1);
  assert.equal(rec.reclaim_candidates[0].candidate_address, "term_pm_rebooted_1");

  // 2. Resumed PM self-reclaims WITHOUT passing --member/--seat/--role/--approval-ref!
  const resumedCaller = {
    verified: true,
    surface: "terminal",
    address: "orca_session_id:sess_pm_resumed_2",
    deliverableAddress: "term_pm_rebooted_1",
    terminalHandle: "term_pm_rebooted_1",
    mailSenderAddress: "orca_session_id:sess_pm_resumed_2",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    hostId: "h1",
    ptyId: rebootedPmTerm.ptyId,
    incarnationId: rebootedPmTerm.incarnationId,
    paneKey: rebootedPmTerm.paneKey,
    tabId: rebootedPmTerm.tabId,
    leafId: rebootedPmTerm.leafId,
    orcaSessionId: "sess_pm_resumed_2",
    sessionRef: `pty:${rebootedPmTerm.ptyId}:${rebootedPmTerm.incarnationId}|sess:sess_pm_resumed_2`
  };
  const reclaimed = await reclaimMember({
    runtimeDir: team.runtimeDir,
    orcaClient: team.orcaClient,
    workspace: team.workspace,
    caller: resumedCaller,
    homeDir: team.homeDir
  });
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.self_reclaimed, true);
  assert.equal(reclaimed.reclaim_reason, "same_pane_restart");
  assert.equal(reclaimed.previous_address, pm.address);
  assert.equal(reclaimed.member.member_id, pm.member_id);
  assert.equal(reclaimed.member.seat_id, pmSeat.seat_id);
  assert.equal(reclaimed.member.gen, 1);
  assert.equal(reclaimed.member.status, "active");
  assert.equal(reclaimed.member.address, "term_pm_rebooted_1");
  assert.equal(reclaimed.member.orca_session_id, "sess_pm_resumed_2");
  assert.equal(reclaimed.member.previous_endpoints.length, 1);
  assert.equal(reclaimed.member.previous_endpoints[0].address, pm.address);
  assert.equal(reclaimed.member.previous_endpoints[0].orca_session_id, "sess_pm_1");
  assert.deepEqual(reclaimed.unfinished_dispatches, ["pkt_pre_reboot_1"]);
  assert.deepEqual(reclaimed.updated_review_rounds, ["rev_reboot_1"]);
  assert.equal(reclaimed.updated_translator_bindings, 1);
  assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});

  // 3. Idempotent retry returns already_bound: true without mutating previous_endpoints.
  const again = await reclaimMember({
    runtimeDir: team.runtimeDir,
    orcaClient: team.orcaClient,
    workspace: team.workspace,
    caller: resumedCaller,
    memberId: pm.member_id
  });
  assert.equal(again.reclaimed, false);
  assert.equal(again.already_bound, true);
  assert.equal(readRoster(team.runtimeDir).members[pm.member_id].previous_endpoints.length, 1);

  // 4. Reclaimed reviewer can still submit opinions on the pre-reboot review packet addressed to its old handle.
  const updatedRev = readReviewRound(team.runtimeDir, "rev_reboot_1");
  assert.equal(updatedRev.lead_address, "term_pm_rebooted_1");
  assert.deepEqual(updatedRev.participant_details.agy.previous_addresses, [pm.address]);
  const liveAfter = await listRoster(team);
  assert.equal(liveAfter.reclaim_candidates.length, 0);
  const recorded = recordReviewOpinion({
    runtimeDir: team.runtimeDir,
    roundId: "rev_reboot_1",
    candidateId: "agy",
    packetId: "pkt_rev_reboot_1",
    senderAddress: "term_pm_rebooted_1",
    senderSessionRef: resumedCaller.sessionRef,
    caller: resumedCaller,
    liveRosterSnapshot: liveAfter,
    summary: "LGTM after reboot"
  });
  assert.equal(recorded.receipts.agy.summary, "LGTM after reboot");

  // 5. Translator relay now routes to the reclaimed PM's new terminal handle.
  const trPinned = readRoster(team.runtimeDir).members[tr.member_id];
  const relay = resolveTranslatorRelay({
    runtimeDir: team.runtimeDir,
    translatorAddress: trPinned.address,
    translatorSessionRef: trPinned.session_ref,
    liveRosterSnapshot: liveAfter,
    roundId: "tr_round_1",
    questionId: "Q1",
    userReply: "同意方案"
  });
  assert.equal(relay.speaker_address, "term_pm_rebooted_1");
});

test("reclaimMember handles cross-pane --approval-ref, same-session resume, and rejects live instances, /clear, wrong worktree and handoff", async t => {
  const team = boundTeam(t);
  const { member: pm, seat: pmSeat } = await team.spawn("pm", {
    candidate: { agent: "antigravity", surface: "terminal" }
  });
  const { member: dev } = await team.spawn("backend", {
    candidate: { agent: "claude", surface: "terminal" }
  });
  team.state.agents.push(
    { kind: "terminal", agent: "antigravity", worktreeId: team.workspace.worktreeId, paneKey: pm.pane_key, orcaSessionId: "sess_pm_live" },
    { kind: "terminal", agent: "claude", worktreeId: team.workspace.worktreeId, paneKey: dev.pane_key, orcaSessionId: "sess_dev_shared" }
  );
  await syncMemberSessionFromHost({ ...team, memberId: pm.member_id });
  await syncMemberSessionFromHost({ ...team, memberId: dev.member_id });

  // 1. Live /clear in the same PTY (same handle & incarnationId, different orcaSessionId) MUST be rejected.
  team.state.agents = team.state.agents.filter((a) => a.orcaSessionId !== "sess_pm_live");
  team.state.agents.push({
    kind: "terminal",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    paneKey: pm.pane_key,
    orcaSessionId: "sess_pm_after_clear"
  });
  const clearedCaller = {
    verified: true,
    surface: "terminal",
    address: "orca_session_id:sess_pm_after_clear",
    deliverableAddress: pm.address,
    terminalHandle: pm.address,
    mailSenderAddress: "orca_session_id:sess_pm_after_clear",
    agent: "antigravity",
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    hostId: "h1",
    ptyId: pm.pty_id,
    incarnationId: pm.incarnation_id,
    paneKey: pm.pane_key,
    orcaSessionId: "sess_pm_after_clear",
    sessionRef: `pty:${pm.pty_id}:${pm.incarnation_id}|sess:sess_pm_after_clear`
  };
  await assert.rejects(
    reclaimMember({ ...team, caller: clearedCaller, memberId: pm.member_id, approvalRef: "try bypass clear" }),
    { code: "ERR_MEMBER_STILL_LIVE" }
  );

  // 2. Stealing a still-live member from another pane MUST be rejected even with --approval-ref.
  const newTabPm = {
    handle: "term_new_tab_pm",
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    executionHostId: "h1",
    agentIdentity: "antigravity",
    ptyId: "pty_new_tab_pm",
    incarnationId: "inc_new_tab_pm",
    paneKey: "pane_new_tab_pm",
    tabId: "tab_new_tab_pm",
    leafId: "leaf_new_tab_pm",
    connected: true
  };
  team.state.terminals.push(newTabPm);
  await assert.rejects(
    reclaimMember({ ...team, memberId: pm.member_id, targetAddress: newTabPm.handle, approvalRef: "user ok" }),
    { code: "ERR_MEMBER_STILL_LIVE" }
  );

  // 3. Router cannot self-reclaim a business seat or reclaim router role via member reclaim.
  await assert.rejects(reclaimMember({ ...team, memberId: pm.member_id }), { code: "ERR_MISSING_ARG" });
  await assert.rejects(reclaimMember({ ...team, role: "router", targetAddress: newTabPm.handle }), { code: "ERR_USE_ROUTER_TAKEOVER" });

  // 4. Close old PM pane completely -> cross-pane reclaim requires --approval-ref, then succeeds via router.
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== pm.address);
  team.state.agents = team.state.agents.filter((a) => a.paneKey !== pm.pane_key);
  await assert.rejects(
    reclaimMember({ ...team, memberId: pm.member_id, targetAddress: newTabPm.handle }),
    { code: "ERR_MISSING_APPROVAL" }
  );
  // Unauthorized non-router cannot reclaim someone else's pane.
  await assert.rejects(
    reclaimMember({
      ...team,
      caller: { address: "term_user_manual", terminalHandle: "term_user_manual", surface: "terminal" },
      memberId: pm.member_id,
      targetAddress: newTabPm.handle,
      approvalRef: "spoofed"
    }),
    { code: "ERR_NOT_ON_DUTY_ROUTER" }
  );
  // Active handoff blocks reclaim.
  const r1 = readRoster(team.runtimeDir);
  r1.seats[pmSeat.seat_id].handoff_id = "ho_block_reclaim";
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), r1);
  await assert.rejects(
    reclaimMember({ ...team, memberId: pm.member_id, targetAddress: newTabPm.handle, approvalRef: "user ok" }),
    { code: "ERR_HANDOFF_IN_PROGRESS" }
  );
  r1.seats[pmSeat.seat_id].handoff_id = null;
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), r1);

  const crossPane = await reclaimMember({
    ...team,
    memberId: pm.member_id,
    targetAddress: newTabPm.handle,
    approvalRef: "用户确认在新标签页恢复主PM"
  });
  assert.equal(crossPane.reclaimed, true);
  assert.equal(crossPane.reclaim_reason, "explicit_approval");
  assert.equal(crossPane.member.address, newTabPm.handle);
  assert.equal(crossPane.member.last_reclaim_approval_ref, "用户确认在新标签页恢复主PM");

  // 5. Same-session resume (claude --resume keeping orcaSessionId on a brand-new pane):
  //    blocked if duplicated across 2 panes, succeeds WITHOUT --approval-ref once unique!
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== dev.address);
  team.state.agents = team.state.agents.filter((a) => a.paneKey !== dev.pane_key);
  const newDevPane1 = {
    handle: "term_dev_resumed_1",
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    executionHostId: "h1",
    agentIdentity: "claude",
    ptyId: "pty_dev_new_1",
    incarnationId: "inc_dev_new_1",
    paneKey: "pane_dev_new_1",
    tabId: "tab_dev_new_1",
    leafId: "leaf_dev_new_1",
    connected: true
  };
  const newDevPane2 = {
    handle: "term_dev_resumed_2",
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    executionHostId: "h1",
    agentIdentity: "claude",
    ptyId: "pty_dev_new_2",
    incarnationId: "inc_dev_new_2",
    paneKey: "pane_dev_new_2",
    tabId: "tab_dev_new_2",
    leafId: "leaf_dev_new_2",
    connected: true
  };
  team.state.terminals.push(newDevPane1, newDevPane2);
  team.state.agents.push(
    { kind: "terminal", agent: "claude", worktreeId: team.workspace.worktreeId, paneKey: newDevPane1.paneKey, orcaSessionId: "sess_dev_shared" },
    { kind: "terminal", agent: "claude", worktreeId: team.workspace.worktreeId, paneKey: newDevPane2.paneKey, orcaSessionId: "sess_dev_shared" }
  );
  // Resumed in 2 panes -> rejected because the other pane still holds sess_dev_shared!
  await assert.rejects(
    reclaimMember({ ...team, memberId: dev.member_id, targetAddress: newDevPane1.handle }),
    { code: "ERR_MEMBER_STILL_LIVE" }
  );
  // Close duplicate pane -> unique same_session_restart succeeds WITHOUT --approval-ref!
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== newDevPane2.handle);
  team.state.agents = team.state.agents.filter((a) => a.paneKey !== newDevPane2.paneKey);
  const sameSess = await reclaimMember({ ...team, memberId: dev.member_id, targetAddress: newDevPane1.handle });
  assert.equal(sameSess.reclaimed, true);
  assert.equal(sameSess.reclaim_reason, "same_session_restart");
  assert.equal(sameSess.member.address, newDevPane1.handle);
  assert.equal(sameSess.member.orca_session_id, "sess_dev_shared");

  // 6. Cross-worktree reclaim MUST be rejected.
  const childWtPath = path.join(path.dirname(team.workspace.workspaceRoot), "wt_child_reclaim");
  fs.mkdirSync(childWtPath, { recursive: true });
  const childWtId = `r1::${childWtPath}`;
  const r2 = readRoster(team.runtimeDir);
  r2.managed_worktrees = {
    [childWtId]: {
      worktree_id: childWtId,
      address_worktree: `id:${childWtId}`,
      path: childWtPath,
      branch: "orca-team/t1",
      host_id: "h1",
      status: "active",
      task_id: "t1"
    }
  };
  r2.members[dev.member_id].worktree_id = childWtId;
  r2.members[dev.member_id].worktree_address = `id:${childWtId}`;
  r2.members[dev.member_id].worktree_path = childWtPath;
  r2.seats[dev.seat_id].worktree_id = childWtId;
  r2.seats[dev.seat_id].worktree_address = `id:${childWtId}`;
  r2.seats[dev.seat_id].worktree_path = childWtPath;
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), r2);
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== newDevPane1.handle);
  team.state.agents = team.state.agents.filter((a) => a.paneKey !== newDevPane1.paneKey);
  await assert.rejects(
    reclaimMember({ ...team, memberId: dev.member_id, targetAddress: "term_user_manual", approvalRef: "wrong wt" }),
    { code: "ERR_TARGET_WRONG_WORKSPACE" }
  );
});

test("1,300+ vacant_closed seats are omitted by default in CLI roster list and status (< 15 KB) while --include-closed, --verbose, handoff, and reclaim stay intact", async (t) => {
  const team = boundTeam(t);
  const homeDir = path.join(team.root, "home-scale");

  // Spawn 4 live seats + 3 seats that will become dead/offline + 1 seat with an in-flight handoff
  const liveSpawns = [];
  for (let i = 0; i < 4; i++) {
    liveSpawns.push(await team.spawn(i === 0 ? "pm" : "backend", { taskId: `task_live_${i}` }));
  }
  const deadSpawns = [];
  for (let i = 0; i < 3; i++) {
    const sp = await team.spawn("frontend", { taskId: `task_dead_${i}` });
    deadSpawns.push(sp);
    team.state.terminals = team.state.terminals.filter((row) => row.handle !== sp.member.address);
  }
  const hoTarget = await team.spawn("reviewer", { taskId: "task_ho" });
  const hoPrep = prepareHandoff({
    runtimeDir: team.runtimeDir,
    caller: team.caller,
    seatId: hoTarget.seat.seat_id,
    reason: "context_near_limit"
  });
  await runCommand(["setup", "init", "--scope", "global", "--pack", "default", "--apply"], { homeDir, context: team });

  // Inject 1,367 historical closed vacant seats + retired members into roster.json (Stella scale: 1,375 total seats)
  const roster = readRoster(team.runtimeDir);
  for (let i = 1; i <= 1367; i++) {
    const sid = `seat_hist_${String(i).padStart(4, "0")}`;
    const mid = `mem_hist_${String(i).padStart(4, "0")}`;
    roster.seats[sid] = {
      seat_id: sid,
      role: "backend",
      display_name: i === 1 ? "后端-01" : `后端-hist-${i}`,
      pack_id: "default",
      round_id: roster.active_round_id,
      task_id: `task_old_${i}`,
      spec_path: null,
      current_member_id: null,
      next_gen: 2,
      handoff_id: null
    };
    roster.members[mid] = {
      member_id: mid,
      seat_id: sid,
      managed: true,
      gen: 1,
      role: "backend",
      candidate_id: "c1",
      agent: "codex",
      surface: "terminal",
      address: `term_hist_${i}`,
      status: "retired",
      retired_at: "2026-01-01T00:00:00.000Z"
    };
  }
  // Also simulate a mid-handoff seat where old member already closed (current_member_id === null, handoff_id !== null)
  roster.seats[hoTarget.seat.seat_id].current_member_id = null;
  roster.members[hoTarget.member.member_id].status = "retired";
  team.state.terminals = team.state.terminals.filter((row) => row.handle !== hoTarget.member.address);
  atomicWriteJson(path.join(team.runtimeDir, "roster.json"), roster);

  // 1. Internal domain listRoster() keeps full backward compatibility (includeClosed = true by default)
  const internalFull = await listRoster(team);
  assert.equal(internalFull.seats.length, 1375);
  assert.equal(internalFull.total_seat_count, 1375);
  assert.equal(internalFull.archived_seat_count, 1367);
  assert.equal(internalFull.omitted_vacant_seat_count, 0);

  // 2. CLI `roster list --json` omits pure vacant_closed seats by default and stays well under 15 KB
  const cliRoster = await runCommand(["roster", "list", "--json"], { homeDir, context: team });
  assert.equal(cliRoster.seats.length, 8, "Must retain 4 live + 3 dead + 1 active-handoff seat");
  assert.equal(cliRoster.total_seat_count, 1375);
  assert.equal(cliRoster.archived_seat_count, 1367);
  assert.equal(cliRoster.omitted_vacant_seat_count, 1367);
  assert.ok(cliRoster.seats.some((s) => s.seat_id === hoTarget.seat.seat_id && s.handoff_id === hoPrep.handoff_id));
  const rosterBytes = Buffer.byteLength(JSON.stringify({ ok: true, result: cliRoster }, null, 2), "utf8");
  assert.ok(rosterBytes < 15 * 1024, `Expected pretty roster list JSON < 15 KB, got ${rosterBytes} bytes`);

  // 3. CLI `status --json` omits vacant_closed seats AND slims available_packs / preset_templates (< 15 KB)
  const cliStatus = await runCommand(["status", "--json"], { homeDir, context: team });
  assert.equal(cliStatus.seats.length, 8);
  assert.equal(cliStatus.total_seat_count, 1375);
  assert.equal(cliStatus.archived_seat_count, 1367);
  assert.equal(cliStatus.omitted_vacant_seat_count, 1367);
  assert.deepEqual(cliStatus.available_packs, [{ pack_id: "default", source: "global", configured: true }]);
  assert.ok(cliStatus.preset_templates.every((p) => Object.keys(p).sort().join(",") === "configured,pack_id,source"));
  const statusBytes = Buffer.byteLength(JSON.stringify({ ok: true, result: cliStatus }, null, 2), "utf8");
  assert.ok(statusBytes < 15 * 1024, `Expected pretty status JSON < 15 KB, got ${statusBytes} bytes`);

  // 4. `--include-closed` (and `--all-seats`) returns all 1,375 seats; `--verbose` expands full role matrices
  const cliRosterAll = await runCommand(["roster", "list", "--include-closed", "--json"], { homeDir, context: team });
  assert.equal(cliRosterAll.seats.length, 1375);
  assert.equal(cliRosterAll.omitted_vacant_seat_count, 0);

  const cliStatusVerbose = await runCommand(["status", "--all-seats", "--verbose", "--json"], { homeDir, context: team });
  assert.equal(cliStatusVerbose.seats.length, 1375);
  assert.equal(cliStatusVerbose.omitted_vacant_seat_count, 0);
  assert.ok(cliStatusVerbose.available_packs[0].roles?.pm, "--verbose must expand role definitions on available_packs");
  assert.ok(cliStatusVerbose.preset_templates.find((p) => p.pack_id === "mattpocock")?.roles?.grill, "--verbose must expand role definitions on preset_templates");

  // 5. Historical display_name collision guard & reclaim on dead seat still work seamlessly
  const newBackend = await team.spawn("backend");
  assert.notEqual(newBackend.seat.display_name, "后端-01", "Historical closed seat display_name must still prevent collisions");

  const deadTarget = deadSpawns[0].member;
  const resumedHandle = "term_fe_resumed_scale";
  team.state.terminals.push({
    handle: resumedHandle,
    worktreeId: team.workspace.worktreeId,
    worktreePath: team.workspace.workspaceRoot,
    executionHostId: "h1",
    agentIdentity: deadTarget.agent,
    ptyId: deadTarget.pty_id,
    incarnationId: "inc_restarted_scale",
    paneKey: deadTarget.pane_key,
    tabId: deadTarget.tab_id,
    leafId: deadTarget.leaf_id,
    connected: true
  });
  const reclaimed = await reclaimMember({ ...team, memberId: deadTarget.member_id, targetAddress: resumedHandle });
  assert.equal(reclaimed.reclaimed, true);
});

test("actionable error hints guide callers on ERR_NOT_ON_DUTY_ROUTER and ERR_REVIEW_NOT_LEAD", async (t) => {
  const team = boundTeam(t);
  const pm = await team.spawn("pm");
  const pmCaller = { address: pm.member.address, surface: "terminal", sessionRef: pm.member.session_ref };

  await assert.rejects(
    () => syncMemberSessionFromHost({ ...team, caller: pmCaller, memberId: pm.member.member_id }),
    (err) => {
      assert.equal(err.code, "ERR_NOT_ON_DUTY_ROUTER");
      const json = err.toJSON();
      assert.match(err.message, /member sync-session/);
      assert.match(json.error.hint, /router/);
      return true;
    }
  );

  const rLead = await team.spawn("reviewer", { candidate: { candidate_id: "lead_rev", agent: "codex", surface: "terminal" } });
  const rSub = await team.spawn("reviewer", { candidate: { candidate_id: "sub_rev", agent: "claude", surface: "terminal" } });
  const revRound = startReview({
    runtimeDir: team.runtimeDir,
    roleConfig: {
      role: "reviewer",
      enabled: true,
      candidates: {
        lead_rev: { enabled: true, agent: "codex" },
        sub_rev: { enabled: true, agent: "claude" }
      }
    },
    overrideLead: "lead_rev",
    overrideParticipants: ["lead_rev", "sub_rev"],
    sessionMap: {
      lead_rev: { address: rLead.member.address, agent: "codex", sessionRef: rLead.member.session_ref },
      sub_rev: { address: rSub.member.address, agent: "claude", sessionRef: rSub.member.session_ref }
    }
  });
  assert.throws(
    () => markReviewSummarized({
      runtimeDir: team.runtimeDir,
      caller: { address: rSub.member.address, sessionRef: rSub.member.session_ref },
      roundId: revRound.round_id
    }),
    (err) => {
      assert.equal(err.code, "ERR_REVIEW_NOT_LEAD");
      const json = err.toJSON();
      assert.match(err.message, /review record/);
      assert.match(json.error.hint, /review summarize 仅由主审执行/);
      return true;
    }
  );
});
