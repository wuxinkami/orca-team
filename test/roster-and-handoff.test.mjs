import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  secretaryBind,
  secretaryTransfer,
  secretaryTakeover,
  assignPmTask,
  spawnMember,
  closeMember,
  listRoster,
  readRoster,
  startRound,
  listRounds,
  resolveWorkspacePackId,
  syncRosterSessionLog,
  delegatePmTask,
  labelUnmanaged,
  reconcileRoster,
  syncMemberSessionFromHost
} from "../skills/orca-team/lib/roster.mjs";
import {
  prepareHandoff,
  saveHandoffSnapshot,
  closeOldMember,
  readHandoffState,
  spawnSuccessor,
  completeHandoff
} from "../skills/orca-team/lib/handoff.mjs";
import { acquireWriteClaim, checkWritePermission, readWriteClaims, releaseWriteClaim } from "../skills/orca-team/lib/write-claims.mjs";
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
  secretaryBind({ ...env, caller, orchestration: { id: packId } });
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

test("grill design scopes use the resolved workspace path before the host opens a window", async t => {
  const team = boundTeam(t, "mattpocock");
  fs.mkdirSync(path.join(team.wsRoot, "docs"));
  fs.symlinkSync("docs", path.join(team.wsRoot, "notes"));
  fs.symlinkSync(team.root, path.join(team.wsRoot, "outside"));
  for (const [input, code] of [["outside/file.md", "ERR_PATH_OUTSIDE_WORKSPACE"], [" ", "ERR_INVALID_PATH"]]) {
    await assert.rejects(team.spawn("grill", { autoTier: true, designArtifactPaths: [input] }), { code });
  }
  assert.equal(team.state.launchCalls.length, 0);
  assert.deepEqual(readPendingOps(team.runtimeDir).ops, {});
  const opened = await team.spawn("grill", { autoTier: true, designArtifactPaths: ["notes/new", "./docs/new/"] });
  assert.deepEqual(opened.seat.design_artifact_paths, ["docs/new"]);
  assert.deepEqual((await listRoster(team)).seats[0].design_artifact_paths, ["docs/new"]);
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

test("reconcile pins the writer and its claims; either sync command repairs a previously pinned writer", async t => {
  const team = boundTeam(t);
  const { member: pm } = await team.spawn("pm", { taskId: "task" });
  const { member, seat } = await team.spawn("backend", { taskId: "task" });
  const claim = acquireWriteClaim({ runtimeDir: team.runtimeDir, workspaceRoot: team.wsRoot,
    caller: { address: pm.address, sessionRef: pm.session_ref }, packetId: "pkt_before_session", to: member.member_id,
    taskId: "task", paths: ["src/change"] });
  team.state.agents.push({ kind: "terminal", agent: member.agent, worktreeId: team.workspace.worktreeId,
    paneKey: member.pane_key, orcaSessionId: "first_report" });
  const writer = { address: member.address, terminalHandle: member.address, orcaSessionId: "first_report",
    sessionRef: member.session_ref + "|sess:first_report" };
  const check = () => checkWritePermission({ runtimeDir: team.runtimeDir, workspaceRoot: team.wsRoot,
    caller: writer, packetId: claim.packet_id, paths: claim.paths });
  const liveClaim = () => readWriteClaims(team.runtimeDir).claims[claim.packet_id];
  function restoreOldClaimIdentity() {
    const doc = readWriteClaims(team.runtimeDir);
    Object.assign(doc.claims[claim.packet_id], { recipient_orca_session_id: null,
      recipient_session_ref: claim.recipient_session_ref, recipient_mail_sender: claim.recipient_mail_sender });
    atomicWriteJson(path.join(team.runtimeDir, "write-claims.json"), doc);
  }
  assert.throws(check, { code: "ERR_SESSION_SYNC_REQUIRED" });
  await reconcileRoster(team);
  assert.equal(check().allowed, true);
  assert.equal(liveClaim().recipient_mail_sender, "orca_session_id:first_report");
  restoreOldClaimIdentity();
  assert.throws(check, { code: "ERR_SESSION_SYNC_REQUIRED" });
  const synced = await syncMemberSessionFromHost({ ...team, memberId: member.member_id });
  assert.equal(synced.pinned, false);
  assert.equal(check().allowed, true);
  prepareHandoff({ ...team, seatId: seat.seat_id });
  restoreOldClaimIdentity();
  await reconcileRoster(team);
  assert.equal(liveClaim().status, "handoff_locked");
  assert.equal(liveClaim().recipient_orca_session_id, "first_report");
  assert.equal(liveClaim().recipient_session_ref, writer.sessionRef);
});

function sendHandoffStop(team, { seat, member }, handoffId) {
  const { runtimeDir, workspace, caller } = team;
  const packetId = "pkt_stop_" + handoffId;
  const stop = formatPacket({ kind: "handoff", packet_id: packetId, workspace_key: workspace.key,
    handoff_id: handoffId, seat_id: seat.seat_id, from_role: "secretary", from_address: caller.address,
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
  const oldClaim = acquireWriteClaim({ runtimeDir, workspaceRoot: wsRoot, taskId, to: backend.member.member_id,
    caller: { address: pm.address, sessionRef: pm.session_ref }, packetId: "pkt_before_crash", paths: ["src/login"] });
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
  assert.equal(readWriteClaims(runtimeDir).claims[oldClaim.packet_id].status, "handoff_locked");
  assert.equal(readHandoffState(runtimeDir, handoffId).stage, "verify_mail_unknown");

  const result = complete();
  assert.equal(result.new_member.status, "active");
  assert.equal(result.transferred_claims[0].new_claim.recipient_member_id, result.new_member.member_id);
  assert.equal(readWriteClaims(runtimeDir).claims[oldClaim.packet_id].status, "superseded");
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

test("secretary bind rejects hermes chat, discovers unmanaged workspace agents (real kind:chat + terminal), detects /clear session change, and blocks closing unmanaged/chat/secretary", async () => {
  const { runtimeDir, state, orcaClient, workspace } = makeFakeEnv();

  assert.throws(
    () => secretaryBind({
      runtimeDir,
      workspace,
      caller: { address: "orca_session_id:sess_hermes", surface: "chat", agent: "hermes", sessionRef: "sess:sess_hermes" }
    }),
    (err) => err.code === "ERR_HERMES_CHAT_UNSUPPORTED"
  );

  const secCaller = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  const bound = secretaryBind({ runtimeDir, workspace, caller: secCaller });
  assert.equal(bound.secretary.address, "term_sec_1");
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
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: bound.secretary.member_id }),
    (err) => err.code === "ERR_CANNOT_CLOSE_SECRETARY"
  );
});

test("full handoff lifecycle verifies real inbound messages, enforces exclusive successor spawn (no 5th terminal), and handles writable & read-only transfers", async () => {
  const { runtimeDir, wsRoot, state, orcaClient, workspace } = makeFakeEnv();
  const secCaller = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  secretaryBind({ runtimeDir, workspace, caller: secCaller });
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

  // Save real active write packet snapshot for pkt_fe_w1 with TWO required skills & sealed orchestration!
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
      write_claim_id: "pkt_fe_w1",
      write_scope: ["src/login.tsx"],
      body: "Implement login"
    }),
    effective_skills: ["tdd", "oil-tone"],
    orchestration: { id: "custom-orch", source: "workspace", content: "# Sealed custom orchestration v1\n" }
  });

  const pmCaller = await spawnTaskPm({ runtimeDir, orcaClient, workspace, caller: secCaller, taskId: "task_login" });
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_fe_w1",
    to: fe.member.member_id,
    taskId: "task_login",
    paths: ["src/login.tsx"]
  });

  const ho = prepareHandoff({ runtimeDir, caller: secCaller, seatId: fe.seat.seat_id, reason: "context_near_limit" });
  assert.equal(ho.locked_claim_ids.length, 1);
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
    from_role: "secretary",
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
    from_role: "secretary",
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

  // Secretary trying to fabricate snapshot without old member's inbound message -> blocked!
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

  // Successor reporting blocked/missing skill MUST keep write claims frozen!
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
      newPacketIds: ["pkt_fe_w2"]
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
      newPacketIds: ["pkt_fe_w2"]
    }),
    (err) => err.code === "ERR_HANDOFF_SKILL_UNVERIFIED"
  );

  // Complete handoff with verified successor structured reply covering ALL required skills + concrete pending_item & next_step!
  const fullSkillEv = JSON.stringify([
    { skill: "tdd", source: "/skills/tdd/SKILL.md", rule: "write failing test before production code" },
    { skill: "oil-tone", source: "/skills/oil-tone/SKILL.md", rule: "use clear direct plain phrasing" }
  ]);
  // Missing/offline liveSuccessorInstance MUST block completeHandoff and keep write claims handoff_locked!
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
        body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待补充错误提示单测\nnext_step: 收到新写单后补充单测并运行 npm test\nskills_verified: true\nskill_evidence: ${fullSkillEv}\n\n全部核对完成，等待新写单。`
      },
      liveSuccessorInstance: null,
      newPacketIds: ["pkt_fe_w2"]
    }),
    (err) => err.code === "ERR_HANDOFF_SUCCESSOR_NOT_LIVE"
  );
  assert.equal(readWriteClaims(runtimeDir).claims.pkt_fe_w1.status, "handoff_locked");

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
      body: `handoff_id: ${ho.handoff_id}\nin_reply_to_packet: ${succ.verify_packet_id}\nphase: completed\nhandoff_verified: true\npending_item: 待补充错误提示单测\nnext_step: 收到新写单后补充单测并运行 npm test\nskills_verified: true\nskill_evidence: ${fullSkillEv}\n\n全部核对完成，等待新写单。`
    },
    liveSuccessorInstance: succLiveInst,
    newPacketIds: ["pkt_fe_w2"]
  });
  assert.equal(done.new_member.status, "active");
  assert.equal(done.transferred_claims.length, 1);
  assert.equal(done.transferred_claims[0].new_claim.packet_id, "pkt_fe_w2");

  // Normal closeMember on a member with active write claims MUST block!
  await assert.rejects(
    () => closeMember({ runtimeDir, orcaClient, workspace, caller: secCaller, memberId: done.new_member.member_id }),
    (err) => err.code === "ERR_MEMBER_HAS_ACTIVE_CLAIMS"
  );

  // Read-only seat (0 claims) handoff:
  // First verify bad --source-packet-id input fails cleanly WITHOUT polluting pending-ops.json or freezing workspace!
  assert.throws(
    () => prepareHandoff({ runtimeDir, caller: secCaller, seatId: rev.seat.seat_id, reason: "rotate", sourcePacketIds: ["pkt_typo_nonexistent"] }),
    (err) => err.code === "ERR_SOURCE_PACKET_NOT_FOUND"
  );
  assert.equal(Object.keys(readPendingOps(runtimeDir).ops).length, 0, "bad input must NEVER leave orphaned pending op");

  // Same seat immediately retries with valid args -> SUCCEEDS!
  const hoRev = prepareHandoff({ runtimeDir, caller: secCaller, seatId: rev.seat.seat_id, reason: "rotate" });
  // Normal closeMember on a read-only seat IN HANDOFF (even with 0 claims!) MUST be rejected!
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
    from_role: "secretary",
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
  assert.equal(doneRev.transferred_claims.length, 0);
  const allClaims = readWriteClaims(runtimeDir).claims;
  assert.ok(!Object.values(allClaims).some((c) => c.seat_id === rev.seat.seat_id));

  // Concurrent closeMember reserves "closing" inside lock -> concurrent claim acquire & second closeMember MUST both be blocked!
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
  assert.throws(
    () => acquireWriteClaim({ runtimeDir, workspaceRoot: wsRoot, caller: pmCaller, packetId: "pkt_race_close", to: doneRev.new_member.member_id, paths: ["src/race.ts"] }),
    (err) => err.code === "ERR_RECIPIENT_NOT_ACTIVE"
  );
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
  secretaryBind({ runtimeDir, workspace, caller: secCaller });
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
  secretaryBind({ runtimeDir, workspace, caller: secCaller });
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

  // 1. Register write claim (deliverable handle) & simulate paused in-flight normal mail delivery to be!
  const pmCaller = await spawnTaskPm({ runtimeDir, orcaClient, workspace, caller: secCaller, taskId: "task_inj" });
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_inj_1",
    to: be.member.member_id,
    taskId: "task_inj",
    paths: ["src/api.ts"]
  });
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
    write_claim_id: "pkt_inj_1",
    write_scope: ["src/api.ts"],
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
    from_role: "secretary",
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

  // 2. Managed terminal caller WITH newly-appeared ORCA_AGENT_SESSION_ID BEFORE secretary sync:
  //    checkWritePermission MUST refuse silent unpinned inheritance (ERR_SESSION_SYNC_REQUIRED) AND stay 100% READ-ONLY!
  const rosterPath = path.join(runtimeDir, "roster.json");
  const claimsPath = path.join(runtimeDir, "write-claims.json");
  const rosterBeforeCheck = fs.readFileSync(rosterPath, "utf8");
  const claimsBeforeCheck = fs.readFileSync(claimsPath, "utf8");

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
    () => checkWritePermission({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: beCallerSessA,
      packetId: "pkt_inj_1",
      paths: ["src/api.ts"]
    }),
    (err) => err.code === "ERR_SESSION_SYNC_REQUIRED"
  );
  assert.equal(fs.readFileSync(rosterPath, "utf8"), rosterBeforeCheck, "member claim check MUST NOT write roster.json");
  assert.equal(fs.readFileSync(claimsPath, "utf8"), claimsBeforeCheck, "member claim check MUST NOT write write-claims.json");

  // 3. ONLY on-duty secretary pins first observed host orcaSessionId onto the generation via syncMemberSessionFromHost!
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

  // Now that secretary pinned sess_a, read-only checkWritePermission SUCCEEDS without modifying roster.json!
  const rosterAfterPin = fs.readFileSync(rosterPath, "utf8");
  const okCheck = checkWritePermission({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: beCallerSessA,
    packetId: "pkt_inj_1",
    paths: ["src/api.ts"]
  });
  assert.equal(okCheck.allowed, true);
  assert.equal(fs.readFileSync(rosterPath, "utf8"), rosterAfterPin, "read-only claim check after pin must not touch roster.json");

  // 4. Same PTY after `/clear`: orcaSessionId changes from sess_a -> sess_b (SAME ptyId & incarnationId!)
  //    MUST BE REJECTED by checkWritePermission, syncMemberSessionFromHost, AND marked unverified by reconcileRoster!
  const beCallerSessB = {
    ...beCallerSessA,
    address: "orca_session_id:sess_b",
    mailSenderAddress: "orca_session_id:sess_b",
    orcaSessionId: "sess_b",
    sessionRef: `${be.member.session_ref}|sess:sess_b`
  };
  assert.throws(
    () => checkWritePermission({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: beCallerSessB,
      packetId: "pkt_inj_1",
      paths: ["src/api.ts"]
    }),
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
  secretaryBind({ runtimeDir, workspace, caller: secCaller });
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
  const pmCaller = await spawnTaskPm({ runtimeDir, orcaClient, workspace, caller: secCaller, taskId: "task_h4" });
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_h4_1",
    to: dev.member.member_id,
    taskId: "task_h4",
    paths: ["demo.txt"]
  });
  const ho = prepareHandoff({ runtimeDir, caller: secCaller, seatId: dev.seat.seat_id, reason: "full" });
  const stopCtrl = formatPacket({
    kind: "handoff",
    packet_id: "pkt_h4_stop",
    workspace_key: workspace.key,
    seat_id: dev.seat.seat_id,
    handoff_id: ho.handoff_id,
    from_role: "secretary",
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
      newPacketIds: ["pkt_h4_2"]
    }),
    (err) => err.code === "ERR_SESSION_IDENTITY_DRIFT"
  );
  // Write claim MUST still be handoff_locked!
  assert.equal(readWriteClaims(runtimeDir).claims.pkt_h4_1.status, "handoff_locked");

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
    newPacketIds: ["pkt_h4_2"]
  });
  assert.equal(done.new_member.status, "active");
  assert.equal(done.new_member.orca_session_id, "sess_first_ok");
  assert.equal(done.transferred_claims[0].new_claim.recipient_orca_session_id, "sess_first_ok");
});

test("secretary takeover and transfer retire the previous tenure in every round it served", async t => {
  const { root, runtimeDir, state, orcaClient, workspace } = makeFakeEnv();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const sec1 = { address: "term_sec_1", surface: "terminal", agent: "claude", ptyId: "pty_sec", incarnationId: "inc_sec", sessionRef: "pty:pty_sec:inc_sec" };
  const sec2 = { address: "term_sec_2", surface: "terminal", agent: "claude", ptyId: "pty_sec2", incarnationId: "inc_sec2", sessionRef: "pty:pty_sec2:inc_sec2" };

  const b = secretaryBind({ runtimeDir, workspace, caller: sec1, homeDir });
  const oldTenure = b.secretary.tenure_id;
  const firstFile = b.rounds[b.active_round_id].session_log_path;
  const second = startRound({ runtimeDir, caller: sec1, homeDir, title: "second" });

  // While sec1 is still live & connected -> takeover MUST be rejected!
  await assert.rejects(
    () => secretaryTakeover({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec2,
      approvalRef: "user-takeover-premature"
    }),
    (err) => err.code === "ERR_OLD_SECRETARY_STILL_LIVE"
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
    () => secretaryTakeover({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec2,
      approvalRef: "user-takeover-while-enriched"
    }),
    (err) => err.code === "ERR_OLD_SECRETARY_STILL_LIVE"
  );
  state.agents = state.agents.filter((a) => a.orcaSessionId !== "sec1_first");

  // Now sec1 drops offline -> sec2 takeover succeeds!
  state.terminals = state.terminals.filter((t) => t.handle !== "term_sec_1");
  const taken = await secretaryTakeover({
    runtimeDir,
    orcaClient,
    workspace,
    caller: sec2,
    approvalRef: "user-explicit-takeover-001", homeDir
  });
  assert.notEqual(taken.secretary.tenure_id, oldTenure);
  assert.equal(taken.secretary.address, "term_sec_2");
  assert.match(fs.readFileSync(firstFile, "utf8"), /term_sec_1 \| retired \|/);
  assert.doesNotMatch(fs.readFileSync(firstFile, "utf8"), /term_sec_2/);
  assert.match(fs.readFileSync(second.session_log_path, "utf8"), /term_sec_2 \| active \|/);

  // Old secretary's late management command MUST fail!
  await assert.rejects(
    () => spawnMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller: sec1,
      role: "backend",
      candidate: { candidate_id: "c1", agent: "codex", surface: "terminal" }
    }),
    (err) => err.code === "ERR_NOT_ON_DUTY_SECRETARY"
  );

  const third = startRound({ runtimeDir, caller: sec2, homeDir, title: "third" });
  const transferred = secretaryTransfer({
    runtimeDir,
    caller: sec2,
    toSession: sec1,
    handoffId: "ho_sec_01",
    approvalRef: "user-explicit-transfer-002", homeDir
  });
  assert.equal(transferred.secretary.address, "term_sec_1");
  assert.match(fs.readFileSync(second.session_log_path, "utf8"), /term_sec_2 \| retired \|/);
  const activeLog = fs.readFileSync(third.session_log_path, "utf8");
  assert.match(activeLog, /term_sec_2 \| retired \|/);
  assert.match(activeLog, /term_sec_1 \| active \|/);
});

test("mattpocock reserves its single PM before calling Orca, retains it across retries, and keeps the same seat during handoff", async () => {
  const { runtimeDir, workspace, wsRoot, state, orcaClient } = makeFakeEnv();
  const caller = { address: "term_sec_1", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec:inc_sec" };
  const pack = { pack_id: "mattpocock", manifest: { allow_multi_pm: false } };
  secretaryBind({ runtimeDir, workspace, caller, orchestration: { id: pack.pack_id } });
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
    handoff_id: ho.handoff_id, seat_id: original.seat.seat_id, from_role: "secretary", from_address: caller.address,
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

test("a secretary bound before the first host session report can pin the active tenure as well as its member", async () => {
  const { runtimeDir, workspace, state, orcaClient } = makeFakeEnv();
  const caller = { address: "term_sec_1", terminalHandle: "term_sec_1", surface: "terminal", sessionRef: "pty:pty_sec:inc_sec" };
  const roster = secretaryBind({ runtimeDir, workspace, caller });
  const terminal = state.terminals.find(row => row.handle === caller.address);
  state.agents.push({ kind: "terminal", agent: "claude", orcaSessionId: "reported", terminalHandle: terminal.handle,
    worktreeId: terminal.worktreeId, paneKey: terminal.paneKey });
  const liveCaller = { ...caller, orcaSessionId: "reported", sessionRef: caller.sessionRef + "|sess:reported" };
  const result = await syncMemberSessionFromHost({ runtimeDir, workspace, caller: liveCaller, orcaClient, memberId: roster.secretary.member_id });
  assert.equal(result.pinned, true);
  const updated = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));
  assert.equal(updated.secretary.orca_session_id, "reported");
  assert.equal(updated.secretary.session_ref, updated.members[roster.secretary.member_id].session_ref);
});

test("roster reconcile pins the first terminal session of the unmanaged on-duty secretary", async t => {
  const team = boundTeam(t);
  const before = readRoster(team.runtimeDir);
  const memberId = before.secretary.member_id;
  assert.equal(before.members[memberId].managed, false);
  assert.equal(before.secretary.orca_session_id, null);
  const terminal = team.state.terminals.find(row => row.handle === team.caller.address);
  team.state.agents.push({ kind: "terminal", terminalHandle: terminal.handle, paneKey: terminal.paneKey,
    orcaSessionId: "secretary_first", worktreeId: terminal.worktreeId });
  const caller = { ...team.caller, orcaSessionId: "secretary_first", sessionRef: team.caller.sessionRef + "|sess:secretary_first" };
  await reconcileRoster({ ...team, caller });
  const updated = readRoster(team.runtimeDir);
  for (const record of [updated.secretary, updated.members[memberId]]) {
    assert.equal(record.orca_session_id, caller.orcaSessionId);
    assert.equal(record.session_ref, caller.sessionRef);
    assert.equal(record.mail_sender_address, "orca_session_id:secretary_first");
  }
  assert.equal(updated.members[memberId].managed, false);
  assert.equal(updated.secretary.tenure_id, before.secretary.tenure_id);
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

test("a third manifest names its design and development issuers, scopes, leadership and delegation rules", async t => {
  const team = boundTeam(t);
  const base = loadBuiltinPack("mattpocock").manifest;
  function studio(id, multiple) {
    return { pack_id: id, manifest: { ...base, pack_id: id, allow_multi_pm: multiple,
      roles: { ...base.roles, architect: base.roles.grill, coordinator: base.roles.pm },
      claim_policy: { ...base.claim_policy, dev_phase_issuer_role: "coordinator", design_phase_issuer_role: "architect",
        design_phase_requires_lead: !multiple, design_artifact_allowlist: ["drafts/"], allow_pm_delegation: false } } };
  }
  const single = studio("studio", false);
  const multi = studio("studio_multi", true);
  const taskId = "project";
  const worker = await team.spawn("backend", { taskId });
  const open = (pack, role, opts = {}) => team.spawn(role, { pack, taskId, autoTier: true, ...opts });
  const callerFor = ({ member }) => ({ address: member.address, sessionRef: member.session_ref });
  function issue(pack, issuer, id, file) {
    return acquireWriteClaim({ runtimeDir: team.runtimeDir, workspaceRoot: team.wsRoot, taskId, pack,
      caller: callerFor(issuer), to: worker.member.member_id, packetId: id, paths: [file] });
  }
  const first = await open(single, "architect");
  const other = await open(single, "architect");
  assert.equal(first.seat.seat_role_tier, "lead");
  assert.equal(other.seat.seat_role_tier, "member");
  assert.throws(() => issue(single, other, "pkt_other", "drafts/proposal"), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  assert.throws(() => issue(single, first, "pkt_wrong", "docs/notes"), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  const design = issue(single, first, "pkt_studio", "drafts/proposal");
  assert.equal(design.claim_scope_kind, "design_artifacts");
  assert.equal(design.pack_id, "studio");
  const dev = await open(single, "coordinator");
  await assert.rejects(open(single, "coordinator"), { code: "ERR_SINGLE_PM_ONLY" });
  // ADR 0007: Lead architect/grill can still issue design_artifacts claims even after coordinator/PM enters!
  const afterDesign = issue(single, first, "pkt_after", "drafts/update");
  assert.equal(afterDesign.claim_scope_kind, "design_artifacts");
  assert.equal(issue(single, dev, "pkt_dev", "src/module").claim_scope_kind, "implementation");
  assert.equal(releaseWriteClaim({ runtimeDir: team.runtimeDir, pack: single, caller: callerFor(dev),
    packetId: design.packet_id, reason: "completed", evidenceMsgId: "msg_done", verifiedMessage: {
      id: "msg_done", from: worker.member.address, to: dev.member.address,
      body: "in_reply_to_packet: pkt_studio\nphase: completed\nwrites_stopped: true\n\nFinished."
    } }).status, "released");

  const peer = await open(multi, "architect", { seatTier: "member" });
  assert.equal(issue(multi, peer, "pkt_peer", "drafts/other").issuer_role, "architect");
  const primary = await open(multi, "coordinator");
  const co = await open(multi, "coordinator");
  assert.equal(primary.seat.seat_role_tier, "primary");
  assert.equal(co.seat.seat_role_tier, "co");
  assert.throws(() => issue(multi, co, "pkt_co", "src/co"), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => delegatePmTask({ ...team, caller: callerFor(primary), pack: multi, taskId, seatId: co.seat.seat_id }),
    { code: "ERR_CO_PM_READONLY" });
  const resident = await open(multi, "coordinator", { taskId: null });
  assert.throws(() => issue(multi, resident, "pkt_resident", "src/resident"), { code: "ERR_PM_NOT_ASSIGNED_TO_TASK" });
  assignPmTask({ ...team, pack: multi, taskId, memberId: resident.member.member_id });
  assert.equal(issue(multi, resident, "pkt_resident", "src/resident").issuer_role, "coordinator");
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
  assert.match(row(firstFile, team.caller.address), /secretary .*CLI 默认 .*默认 /);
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
    handoff_id: handoffId, seat_id: seat.seat_id, from_role: "secretary", from_address: team.caller.address,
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

test("session ledger warnings stay out of stored secretary and handoff records", async t => {
  const env = makeFakeEnv();
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  const homeDir = path.join(env.root, "home");
  blockSessionLogDirectory(homeDir);
  const caller = { address: "term_sec_1", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec:inc_sec" };
  const peer = { address: "term_sec_2", surface: "terminal", agent: "claude", sessionRef: "pty:pty_sec2:inc_sec2" };
  const team = { ...env, homeDir, caller };
  const bound = secretaryBind(team);
  assertSessionLogWarning(bound);
  const transfer = secretaryTransfer({ ...team, toSession: peer, handoffId: "sec_transfer", approvalRef: "authorized" });
  assertSessionLogWarning(transfer);
  env.state.terminals = env.state.terminals.filter(term => term.handle !== peer.address);
  const taken = await secretaryTakeover({ ...team, approvalRef: "authorized" });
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

  // Background secretary terminal with connected:true + orphaned:true still blocks hostile takeover
  const secTerm = team.state.terminals.find(entry => entry.handle === team.caller.address);
  secTerm.connected = true;
  secTerm.writable = true;
  secTerm.orphaned = true;
  const challenger = { address: "term_sec_2", terminalHandle: "term_sec_2", surface: "terminal", agent: "claude", sessionRef: "pty:p2:i2" };
  await assert.rejects(
    () => secretaryTakeover({ ...team, caller: challenger, approvalRef: "user_ok" }),
    { code: "ERR_OLD_SECRETARY_STILL_LIVE" }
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
