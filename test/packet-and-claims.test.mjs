import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  beginLockedMailDelivery,
  fetchInboundMessageById,
  finishLockedMailDelivery,
  resolveActiveSkills,
  formatPacket,
  parsePacket,
  saveImmutablePacketSnapshot,
  recordPacketDelivery,
  readPacketDelivery,
  stageEarlyReceipt,
  reconcileEarlyReceipts,
  verifyPacketBeforeSend
} from "../skills/orca-team/lib/packet.mjs";
import { assignPmTask, delegatePmTask, revokePmDelegation } from "../skills/orca-team/lib/roster.mjs";
import {
  normalizeWorkspacePath,
  pathsConflict,
  acquireWriteClaim,
  checkWritePermission,
  authorizeClaimSend,
  recordVerifiedReceipt,
  releaseWriteClaim,
  atomicTransferHandoffClaims
} from "../skills/orca-team/lib/write-claims.mjs";
import { atomicWriteJson, beginPendingOp, finishPendingOp } from "../skills/orca-team/lib/lock.mjs";
import { buildSendMailArgs, validateSendMailArgs } from "../skills/orca-team/lib/orca/client.mjs";

test("mail preflight and the host argument builder reject the same invalid options before a body file exists", () => {
  const valid = { to: " term_one ", subject: " task ", bodyFile: "not-written-yet.txt" };
  const checked = validateSendMailArgs(valid);
  assert.deepEqual(checked, { to: "term_one", subject: "task", type: "question", bodyFile: valid.bodyFile });
  for (const [override, code] of [
    [{ type: "heartbeat" }, "ERR_FORBIDDEN_MAIL_TYPE"], [{ type: "unsupported" }, "ERR_FORBIDDEN_MAIL_TYPE"],
    [{ to: "" }, "ERR_MISSING_RECIPIENT"], [{ subject: " " }, "ERR_EMPTY_SUBJECT"], [{ bodyFile: "" }, "ERR_MISSING_BODY_FILE"]
  ]) {
    for (const validate of [validateSendMailArgs, buildSendMailArgs]) {
      assert.throws(() => validate({ ...valid, ...override }), { code });
    }
  }
});

function setupRuntimeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-claims-"));
  const wsRoot = path.join(root, "ws");
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(path.join(wsRoot, "src", "ui"), { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  const roster = {
    schema_version: 1,
    workspace_key: "ws_1234567890abcdef",
    workspace_root: wsRoot,
    orca_address: { environment: "local", worktree: "id:r1::" + wsRoot },
    secretary: {
      tenure_id: "ten_1",
      member_id: "mem_sec",
      address: "term_sec",
      surface: "terminal",
      agent: "claude",
      session_ref: "pty:sec:1"
    },
    seats: {
      seat_pm: { seat_id: "seat_pm", role: "pm", task_id: "task_login", current_member_id: "mem_pm", next_gen: 2, handoff_id: null },
      seat_fe: { seat_id: "seat_fe", role: "frontend", task_id: "task_login", current_member_id: "mem_fe_1", next_gen: 2, handoff_id: null },
      seat_be: { seat_id: "seat_be", role: "backend", task_id: "task_login", current_member_id: "mem_be_1", next_gen: 2, handoff_id: null }
    },
    members: {
      mem_sec: { member_id: "mem_sec", managed: true, role: "secretary", address: "term_sec", session_ref: "pty:sec:1", status: "active" },
      mem_pm: { member_id: "mem_pm", seat_id: "seat_pm", managed: true, gen: 1, role: "pm", address: "term_pm", session_ref: "pty:pm:1", status: "active" },
      mem_fe_1: { member_id: "mem_fe_1", seat_id: "seat_fe", managed: true, gen: 1, role: "frontend", address: "term_fe_1", session_ref: "pty:fe:1", status: "active" },
      mem_be_1: { member_id: "mem_be_1", seat_id: "seat_be", managed: true, gen: 1, role: "backend", address: "term_be_1", session_ref: "pty:be:1", status: "active" }
    },
    unmanaged_labels: {}
  };
  atomicWriteJson(path.join(runtimeDir, "roster.json"), roster);
  return { root, wsRoot, runtimeDir, roster };
}

test("active_skills four explicit modes and UTF-8 K:V packet round-trip with colons, lists, and duplicate-key rejection", () => {
  assert.deepEqual(resolveActiveSkills({ defaultSkills: ["tdd", "oil-tone"], mode: "inherit" }), ["tdd", "oil-tone"]);
  assert.deepEqual(resolveActiveSkills({ defaultSkills: ["tdd"], mode: "append", skills: ["oil-ui-pro", "tdd"] }), ["tdd", "oil-ui-pro"]);
  assert.deepEqual(resolveActiveSkills({ defaultSkills: ["tdd"], mode: "replace", skills: ["code-review"] }), ["code-review"]);
  assert.deepEqual(resolveActiveSkills({ defaultSkills: ["tdd"], mode: "clear", skills: ["ignored"] }), []);

  const raw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_01",
    workspace_key: "ws_1234567890abcdef",
    task_id: "task_login",
    seat_id: "seat_fe",
    from_role: "pm",
    from_member: "mem_pm",
    from_address: "orca_session_id:pm-123:abc",
    to_role: "frontend",
    to_member: "mem_fe_1",
    to_gen: 1,
    to_address: "term_fe_1",
    active_skills_mode: "append",
    active_skills: ["tdd", "oil-ui-pro"],
    write_claim_id: "pkt_01",
    write_scope: ["src/ui/login", "a,b.txt"],
    require_ack: false,
    body: "Implement login view.\n\nSecond paragraph."
  });

  const parsed = parsePacket(raw);
  assert.equal(parsed.header.schema, "orca-team/packet/v1");
  assert.equal(parsed.header.from_address, "orca_session_id:pm-123:abc");
  assert.deepEqual(parsed.header.active_skills, ["tdd", "oil-ui-pro"]);
  assert.deepEqual(parsed.header.write_scope, ["src/ui/login", "a,b.txt"]);
  assert.equal(parsed.header.to_gen, 1);
  assert.equal(parsed.body, "Implement login view.\n\nSecond paragraph.");

  // Duplicate control key rejected
  assert.throws(
    () => parsePacket("schema: orca-team/packet/v1\npacket_id: p1\npacket_id: p2\n\nbody"),
    (err) => err.code === "ERR_PACKET_DUPLICATE_KEY"
  );
});

test("immutable packet snapshot + content-addressed orchestration text stay separate from per-stage deliveries and support early receipts", () => {
  const { runtimeDir } = setupRuntimeWorkspace();

  const snap = saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_launch_1",
    kind: "dispatch",
    raw_packet: "schema: orca-team/packet/v1\npacket_id: pkt_launch_1\n\nhello",
    effective_skills: ["tdd"],
    orchestration: { id: "default", source: "global", content: "# Default v1\nStep 1" }
  });
  assert.ok(fs.existsSync(snap.packetPath));
  assert.ok(fs.existsSync(snap.orchestrationPath));

  // Re-writing same packet_id must fail (immutable!)
  assert.throws(
    () => saveImmutablePacketSnapshot(runtimeDir, {
      packet_id: "pkt_launch_1",
      kind: "dispatch",
      raw_packet: "mutated",
      effective_skills: [],
      orchestration: { id: "default", source: "global", content: "# Changed v2" }
    }),
    (err) => err.code === "ERR_ALREADY_EXISTS"
  );

  // Per-stage deliveries are stored separately without mutating immutable packet
  recordPacketDelivery(runtimeDir, { packetId: "pkt_launch_1", stage: "dispatch", caller: "mem_pm", msgId: "msg_1", retryRequestId: "rr_disp" });
  recordPacketDelivery(runtimeDir, { packetId: "pkt_launch_1", stage: "accepted", caller: "mem_fe_1", msgId: "msg_2", retryRequestId: "rr_acc" });
  recordPacketDelivery(runtimeDir, { packetId: "pkt_launch_1", stage: "completed", caller: "mem_fe_1", msgId: "msg_3", retryRequestId: "rr_comp" });

  const deliv = readPacketDelivery(runtimeDir, "pkt_launch_1");
  assert.equal(deliv.stages["dispatch:mem_pm"].retry_request_id, "rr_disp");
  assert.equal(deliv.stages["accepted:mem_fe_1"].retry_request_id, "rr_acc");
  assert.equal(deliv.stages["completed:mem_fe_1"].retry_request_id, "rr_comp");

  // Early receipt before launch to_address registered: staged, then accepted only when real address matches
  stageEarlyReceipt(runtimeDir, {
    packetId: "pkt_launch_1",
    preAllocatedMemberId: "mem_fe_1",
    senderAddress: "term_fe_real",
    senderSessionRef: "pty:fe:real",
    phase: "accepted",
    msgId: "msg_early"
  });
  const unmatched = reconcileEarlyReceipts(runtimeDir, {
    packetId: "pkt_launch_1",
    memberId: "mem_fe_1",
    verifiedAddress: "term_someone_else",
    verifiedSessionRef: "pty:other:1"
  });
  assert.equal(unmatched.accepted.length, 0);
  const matched = reconcileEarlyReceipts(runtimeDir, {
    packetId: "pkt_launch_1",
    memberId: "mem_fe_1",
    verifiedAddress: "term_fe_real",
    verifiedSessionRef: "pty:fe:real"
  });
  assert.equal(matched.accepted.length, 1);
  assert.equal(matched.accepted[0].msg_id, "msg_early");
});

test("path normalization resolves in-workspace symlinks, handles non-existent files & commas, and compares by path segments", () => {
  const { wsRoot, root } = setupRuntimeWorkspace();
  // Create symlink inside workspace: src/ui-alias -> src/ui
  fs.symlinkSync(path.join(wsRoot, "src", "ui"), path.join(wsRoot, "src", "ui-alias"));

  const p1 = normalizeWorkspacePath(wsRoot, "src/ui/login,form.tsx");
  const p2 = normalizeWorkspacePath(wsRoot, "src/ui-alias/login,form.tsx");
  assert.deepEqual(p1.segments, ["src", "ui", "login,form.tsx"]);
  assert.deepEqual(p1.segments, p2.segments, "in-workspace symlink alias must resolve identically");

  // Segment comparison: src/a vs src/ab do NOT conflict; src/a vs src/a/x.ts DO conflict
  assert.equal(pathsConflict(["src", "a"], ["src", "ab"]), false);
  assert.equal(pathsConflict(["src", "a"], ["src", "a", "x.ts"]), true);
  assert.equal(pathsConflict(["src", "a", "x.ts"], ["src", "a"]), true);

  // Escaping symlink rejected
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(wsRoot, "src", "escape"));
  assert.throws(
    () => normalizeWorkspacePath(wsRoot, "src/escape/secret.txt"),
    (err) => err.code === "ERR_PATH_OUTSIDE_WORKSPACE"
  );
});

test("write-claims enforce overlap rejection, recipient active check, issuer-bound release, no resurrection, and atomic handoff transfer", () => {
  const { wsRoot, runtimeDir } = setupRuntimeWorkspace();
  const pmCaller = { address: "term_pm", sessionRef: "pty:pm:1" };
  const secCaller = { address: "term_sec", sessionRef: "pty:sec:1" };
  const feCaller = { address: "term_fe_1", sessionRef: "pty:fe:1" };
  const beCaller = { address: "term_be_1", sessionRef: "pty:be:1" };

  // PM scoped to task_login CANNOT issue write claim for another task or bypass by omitting --task on a non-matching seat!
  assert.throws(
    () => acquireWriteClaim({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: pmCaller,
      packetId: "pkt_wrong_task",
      to: "mem_fe_1",
      taskId: "task_other",
      paths: ["src/other.ts"]
    }),
    (err) => err.code === "ERR_TASK_MISMATCH"
  );

  // PM acquires claim for mem_fe_1 on src/ui
  const c1 = acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_fe_1",
    to: "mem_fe_1",
    taskId: "task_login",
    paths: ["src/ui"]
  });
  assert.equal(c1.status, "active");
  assert.equal(c1.issued_by_member_id, "mem_pm");

  // Overlapping child file for mem_be_1 MUST fail
  assert.throws(
    () => acquireWriteClaim({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: pmCaller,
      packetId: "pkt_be_overlap",
      to: "mem_be_1",
      taskId: "task_login",
      paths: ["src/ui/login.tsx"]
    }),
    (err) => err.code === "ERR_CLAIM_CONFLICT"
  );

  // Non-overlapping sibling src/ui-v2 succeeds
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_be_ok",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/ui-v2/api.ts"]
  });

  // Recipient pre-write gate: passes for covered path, fails for out-of-scope path or wrong member
  assert.equal(
    checkWritePermission({ runtimeDir, workspaceRoot: wsRoot, caller: feCaller, packetId: "pkt_fe_1", paths: ["src/ui/button.tsx"] }).allowed,
    true
  );
  assert.throws(
    () => checkWritePermission({ runtimeDir, workspaceRoot: wsRoot, caller: feCaller, packetId: "pkt_fe_1", paths: ["src/api/auth.ts"] }),
    (err) => err.code === "ERR_WRITE_OUT_OF_SCOPE"
  );
  assert.throws(
    () => checkWritePermission({ runtimeDir, workspaceRoot: wsRoot, caller: beCaller, packetId: "pkt_fe_1", paths: ["src/ui/button.tsx"] }),
    (err) => err.code === "ERR_CLAIM_WRONG_RECIPIENT"
  );

  // Unrelated member cannot release pkt_fe_1
  assert.throws(
    () => releaseWriteClaim({
      runtimeDir,
      caller: beCaller,
      packetId: "pkt_fe_1",
      reason: "completed",
      evidenceMsgId: "msg_fake",
      verifiedMessage: { id: "msg_fake", from: "term_fe_1", to: "term_be_1", body: "in_reply_to_packet: pkt_fe_1\nphase: completed\n\ndone" }
    }),
    (err) => err.code === "ERR_UNAUTHORIZED"
  );

  // Release with message from WRONG sender rejected!
  assert.throws(
    () => releaseWriteClaim({
      runtimeDir,
      caller: pmCaller,
      packetId: "pkt_be_ok",
      reason: "completed",
      evidenceMsgId: "msg_spoof",
      verifiedMessage: { id: "msg_spoof", from: "term_fe_1", to: "term_pm", body: "in_reply_to_packet: pkt_be_ok\nphase: completed\n\ndone" }
    }),
    (err) => err.code === "ERR_EVIDENCE_WRONG_SENDER"
  );

  // Original PM releases pkt_be_ok with verified recipient structured completion message -> cannot be resurrected by retry!
  const rel = releaseWriteClaim({
    runtimeDir,
    caller: pmCaller,
    packetId: "pkt_be_ok",
    reason: "completed",
    evidenceMsgId: "msg_be_done",
    verifiedMessage: {
      id: "msg_be_done",
      from: "term_be_1",
      to: "term_pm",
      body: "in_reply_to_packet: pkt_be_ok\nphase: completed\n\npkt_be_ok completed and tests pass."
    }
  });
  assert.equal(rel.status, "released");

  // Legitimate cancellation receipt explaining "原任务未完成，已停止写入" MUST succeed when structured control fields confirm stop!
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_be_cancel",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/ui-v2/cancel-me.ts"]
  });
  assert.throws(
    () => releaseWriteClaim({
      runtimeDir,
      caller: pmCaller,
      packetId: "pkt_be_cancel",
      reason: "cancelled",
      evidenceMsgId: "msg_cancel_no_flag",
      verifiedMessage: {
        id: "msg_cancel_no_flag",
        from: "term_be_1",
        to: "term_pm",
        body: "in_reply_to_packet: pkt_be_cancel\nphase: completed\n\n原任务未完成，已停写。"
      }
    }),
    (err) => err.code === "ERR_EVIDENCE_NO_STOP_CONFIRM"
  );
  const relCancel = releaseWriteClaim({
    runtimeDir,
    caller: pmCaller,
    packetId: "pkt_be_cancel",
    reason: "cancelled",
    evidenceMsgId: "msg_cancel_ok",
    verifiedMessage: {
      id: "msg_cancel_ok",
      from: "term_be_1",
      to: "term_pm",
      body: "in_reply_to_packet: pkt_be_cancel\nphase: completed\nwrites_stopped: true\n\n原任务未完成，收到取消指令后已停止一切写入。"
    }
  });
  assert.equal(relCancel.status, "released");

  // Resident PM (no fixed seat task_id) CANNOT issue write claims merely by knowing a task_id; MUST be assigned via assignPmTask!
  const rosterPath = path.join(runtimeDir, "roster.json");
  const rDoc = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  rDoc.seats.seat_pm_res = { seat_id: "seat_pm_res", role: "pm", task_id: null, current_member_id: "mem_pm_res", next_gen: 2, handoff_id: null };
  rDoc.members.mem_pm_res = { member_id: "mem_pm_res", seat_id: "seat_pm_res", managed: true, gen: 1, role: "pm", status: "active", address: "term_pm_res", session_ref: "pty:pmres:1" };
  atomicWriteJson(rosterPath, rDoc);
  const resPmCaller = { address: "term_pm_res", sessionRef: "pty:pmres:1" };

  assert.throws(
    () => acquireWriteClaim({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: resPmCaller,
      packetId: "pkt_unassigned_pm",
      to: "mem_be_1",
      taskId: "task_login",
      paths: ["src/ui-v2/unassigned.ts"]
    }),
    (err) => err.code === "ERR_PM_NOT_ASSIGNED_TO_TASK"
  );
  assignPmTask({ runtimeDir, caller: secCaller, taskId: "task_login", memberId: "mem_pm_res" });
  const resClaim = acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: resPmCaller,
    packetId: "pkt_assigned_pm",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/ui-v2/assigned.ts"]
  });
  assert.equal(resClaim.issued_by_member_id, "mem_pm_res");
  assignPmTask({ runtimeDir, caller: secCaller, taskId: "task_login", unassign: true });

  assert.throws(
    () => acquireWriteClaim({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: pmCaller,
      packetId: "pkt_be_ok",
      to: "mem_be_1",
      taskId: "task_login",
      paths: ["src/ui-v2/api.ts"]
    }),
    (err) => err.code === "ERR_PACKET_ALREADY_FINALIZED"
  );

  // Simulate handoff_locked on pkt_fe_1 -> normal release MUST reject handoff_locked!
  const claimsFile = path.join(runtimeDir, "write-claims.json");
  const claimsData = JSON.parse(fs.readFileSync(claimsFile, "utf8"));
  claimsData.claims.pkt_fe_1.status = "handoff_locked";
  claimsData.claims.pkt_fe_1.handoff_id = "ho_1";
  atomicWriteJson(claimsFile, claimsData);

  // Sync roster seat handoff_id so consistency passes
  const rosterFile = path.join(runtimeDir, "roster.json");
  const rosterData = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  rosterData.seats.seat_fe.handoff_id = "ho_1";
  atomicWriteJson(rosterFile, rosterData);

  assert.throws(
    () => releaseWriteClaim({
      runtimeDir,
      caller: secCaller,
      packetId: "pkt_fe_1",
      reason: "completed",
      evidenceMsgId: "msg_stop",
      verifiedMessage: { id: "msg_stop", from: "term_fe_1", body: "pkt_fe_1 stopped" }
    }),
    (err) => err.code === "ERR_CLAIM_HANDOFF_LOCKED"
  );

  // Atomic handoff transfer replaces pkt_fe_1 -> pkt_fe_gen2 cleanly without colliding with its own handoff_locked!
  const transferred = atomicTransferHandoffClaims({
    runtimeDir,
    handoffId: "ho_1",
    seatId: "seat_fe",
    newMember: { member_id: "mem_fe_2", gen: 2, address: "term_fe_2", session_ref: "pty:fe:2" },
    newPacketIds: ["pkt_fe_gen2"]
  });
  assert.equal(transferred.length, 1);
  assert.equal(transferred[0].old_packet_id, "pkt_fe_1");
  assert.equal(transferred[0].new_claim.packet_id, "pkt_fe_gen2");
  assert.equal(transferred[0].new_claim.status, "active");
  assert.equal(transferred[0].new_claim.recipient_gen, 2);

  // Old pkt_fe_1 is superseded and can never be resurrected
  const after = JSON.parse(fs.readFileSync(claimsFile, "utf8"));
  assert.equal(after.claims.pkt_fe_1.status, "superseded");
  assert.equal(after.claims.pkt_fe_1.superseded_by_packet_id, "pkt_fe_gen2");
});

test("beginLockedMailDelivery blocks concurrent in_flight send and refuses unknown replay without original retry_request_id", () => {
  const { runtimeDir } = setupRuntimeWorkspace();

  const gate1 = beginLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_1",
    stage: "dispatch",
    caller: "term_sec"
  });
  assert.equal(gate1.alreadySent, false);
  assert.throws(
    () => beginLockedMailDelivery({
      runtimeDir,
      packetId: "pkt_conc_1",
      stage: "dispatch",
      caller: "term_sec"
    }),
    (err) => err.code === "ERR_MAIL_IN_FLIGHT"
  );

  finishLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_1",
    stage: "dispatch",
    caller: "term_sec",
    opId: gate1.opId,
    msgId: null,
    retryRequestId: null,
    status: "unknown"
  });
  assert.throws(
    () => beginLockedMailDelivery({
      runtimeDir,
      packetId: "pkt_conc_1",
      stage: "dispatch",
      caller: "term_sec",
      retryRequestId: "brand_new_made_up_id"
    }),
    (err) => err.code === "ERR_RETRY_ID_UNAVAILABLE"
  );

  const gate2 = beginLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_2",
    stage: "dispatch",
    caller: "term_sec"
  });
  finishLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_2",
    stage: "dispatch",
    caller: "term_sec",
    opId: gate2.opId,
    msgId: null,
    retryRequestId: "orig_retry_42",
    status: "unknown"
  });
  assert.throws(
    () => beginLockedMailDelivery({
      runtimeDir,
      packetId: "pkt_conc_2",
      stage: "dispatch",
      caller: "term_sec",
      retryRequestId: "wrong_retry_99"
    }),
    (err) => err.code === "ERR_RETRY_ID_REQUIRED"
  );
  const replayGate = beginLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_2",
    stage: "dispatch",
    caller: "term_sec",
    retryRequestId: "orig_retry_42"
  });
  assert.equal(replayGate.alreadySent, false);
  finishLockedMailDelivery({
    runtimeDir,
    packetId: "pkt_conc_2",
    stage: "dispatch",
    caller: "term_sec",
    opId: replayGate.opId,
    msgId: "msg_replayed_42",
    retryRequestId: "orig_retry_42",
    status: "sent"
  });
});

test("verifyPacketBeforeSend strictly validates write-claim packet_id, issuer, generation, and scope; fetchInboundMessageById uses check --full", async () => {
  const { wsRoot, runtimeDir } = setupRuntimeWorkspace();
  const pmCaller = { address: "term_pm", terminalHandle: "term_pm", sessionRef: "pty:pm:1" };
  const beCaller = { address: "term_be_1", terminalHandle: "term_be_1", sessionRef: "pty:be:1" };
  const roster = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));

  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_claim_strict",
    to: "mem_fe_1",
    taskId: "task_login",
    paths: ["src/ui"]
  });
  const claimsDoc = JSON.parse(fs.readFileSync(path.join(runtimeDir, "write-claims.json"), "utf8"));

  // 1. Borrowing another packet's write_claim_id -> ERR_CLAIM_PACKET_MISMATCH
  const borrowRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_borrow_other",
    workspace_key: roster.workspace_key,
    task_id: "task_login",
    seat_id: "seat_fe",
    from_address: "term_pm",
    to_member: "mem_fe_1",
    to_gen: 1,
    to_address: "term_fe_1",
    write_claim_id: "pkt_claim_strict",
    write_scope: ["src/ui"],
    body: "Borrow claim"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_borrow_other", kind: "dispatch", raw_packet: borrowRaw });
  assert.throws(
    () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster, claimsDoc, caller: pmCaller, rawText: borrowRaw }),
    (err) => err.code === "ERR_CLAIM_PACKET_MISMATCH"
  );

  // 2. Non-issuer trying to send PM's write claim -> ERR_CLAIM_WRONG_ISSUER
  const spoofIssuerRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_claim_strict",
    workspace_key: roster.workspace_key,
    task_id: "task_login",
    seat_id: "seat_fe",
    from_address: "term_be_1",
    to_member: "mem_fe_1",
    to_gen: 1,
    to_address: "term_fe_1",
    write_claim_id: "pkt_claim_strict",
    write_scope: ["src/ui"],
    body: "Spoof issuer"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_claim_strict", kind: "dispatch", raw_packet: spoofIssuerRaw });
  assert.throws(
    () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster, claimsDoc, caller: beCaller, rawText: spoofIssuerRaw }),
    (err) => err.code === "ERR_CLAIM_WRONG_ISSUER"
  );

  // 2b. Wrong task_id or wrong seat_id in packet header vs write claim -> ERR_CLAIM_TASK_MISMATCH / ERR_CLAIM_SEAT_MISMATCH!
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_bad_task",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/api/t1.ts"]
  });
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_bad_seat",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/api/t2.ts"]
  });
  const claimsDocMeta = JSON.parse(fs.readFileSync(path.join(runtimeDir, "write-claims.json"), "utf8"));
  const badTaskRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_bad_task",
    workspace_key: roster.workspace_key,
    task_id: "task_wrong",
    seat_id: "seat_be",
    from_address: "term_pm",
    to_member: "mem_be_1",
    to_gen: 1,
    to_address: "term_be_1",
    write_claim_id: "pkt_bad_task",
    write_scope: ["src/api/t1.ts"],
    body: "Wrong task"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_bad_task", kind: "dispatch", raw_packet: badTaskRaw });
  assert.throws(
    () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster, claimsDoc: claimsDocMeta, caller: pmCaller, rawText: badTaskRaw }),
    (err) => err.code === "ERR_CLAIM_TASK_MISMATCH"
  );
  const badSeatRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_bad_seat",
    workspace_key: roster.workspace_key,
    task_id: "task_login",
    seat_id: "seat_fe",
    from_address: "term_pm",
    to_member: "mem_be_1",
    to_gen: 1,
    to_address: "term_be_1",
    write_claim_id: "pkt_bad_seat",
    write_scope: ["src/api/t2.ts"],
    body: "Wrong seat"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_bad_seat", kind: "dispatch", raw_packet: badSeatRaw });
  assert.throws(
    () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster, claimsDoc: claimsDocMeta, caller: pmCaller, rawText: badSeatRaw }),
    (err) => err.code === "ERR_CLAIM_SEAT_MISMATCH"
  );

  // 3. write_scope exceeding registered claim.paths -> ERR_WRITE_OUT_OF_SCOPE
  acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_claim_wide",
    to: "mem_be_1",
    taskId: "task_login",
    paths: ["src/api/login.ts"]
  });
  const claimsDoc2 = JSON.parse(fs.readFileSync(path.join(runtimeDir, "write-claims.json"), "utf8"));
  const wideScopeRaw = formatPacket({
    kind: "dispatch",
    packet_id: "pkt_claim_wide",
    workspace_key: roster.workspace_key,
    task_id: "task_login",
    seat_id: "seat_be",
    from_address: "term_pm",
    to_member: "mem_be_1",
    to_gen: 1,
    to_address: "term_be_1",
    write_claim_id: "pkt_claim_wide",
    write_scope: ["src/api/login.ts", "src/secret.ts"],
    body: "Too wide"
  });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: "pkt_claim_wide", kind: "dispatch", raw_packet: wideScopeRaw });
  assert.throws(
    () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster, claimsDoc: claimsDoc2, caller: pmCaller, rawText: wideScopeRaw }),
    (err) => err.code === "ERR_WRITE_OUT_OF_SCOPE"
  );

  // 3b. Stable member/tenure deduplication: same secretary tenure sending via `term_sec` then retrying via `orca_session_id:sess_sec`
  //     reuses the EXACT same receipt (only 1 native send!)
  const secHandleCaller = { surface: "terminal", address: "term_sec", terminalHandle: "term_sec", sessionRef: "pty:sec:1" };
  const secSessCaller = { surface: "terminal", address: "orca_session_id:sess_sec", terminalHandle: "term_sec", orcaSessionId: "sess_sec", sessionRef: "pty:sec:1|sess:sess_sec" };
  const g1 = beginLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secHandleCaller.address, callerInfo: secHandleCaller });
  assert.equal(g1.alreadySent, false);
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secHandleCaller.address, callerInfo: secHandleCaller, callerKey: g1.callerKey, opId: g1.opId, msgId: "msg_dual_1", status: "sent" });
  const g2 = beginLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secSessCaller.address, callerInfo: secSessCaller });
  assert.equal(g2.alreadySent, true, "same tenure retrying with host session mailbox MUST reuse existing receipt");
  assert.equal(g2.delivery.msg_id, "msg_dual_1");

  // 4. fetchInboundMessageById NEVER calls unfiltered inbox without `terminal`, rejects foreign-recipient messages, and uses check --all --full!
  const inboxArgsSeen = [];
  const scopedClient = {
    inbox: async (opts) => {
      inboxArgsSeen.push(opts);
      assert.ok(opts.terminal, "inbox MUST always pass explicit terminal target (never machine-wide unfiltered inbox!)");
      return {
        ok: true,
        result: {
          messages: [
            { id: "msg_foreign_1", from: "term_other", to_handle: "term_other_ws", body: "secret from another workspace" }
          ]
        }
      };
    },
    checkMail: async (opts) => {
      return {
        ok: true,
        result: {
          messages: [
            { id: "msg_foreign_1", from: "term_other", to: opts.full ? "term_other_ws" : undefined, body: "secret" }
          ]
        }
      };
    }
  };
  await assert.rejects(
    () => fetchInboundMessageById({ orcaClient: scopedClient, callerAddress: "term_pm", msgId: "msg_foreign_1" }),
    (err) => err.code === "ERR_MESSAGE_NOT_FOUND"
  );
  assert.ok(inboxArgsSeen.length >= 1 && inboxArgsSeen.every((o) => o.terminal === "term_pm"));

  let capturedCheckOpts = null;
  const fallbackClient = {
    inbox: async () => { throw new Error("inbox unavailable"); },
    checkMail: async (opts) => {
      capturedCheckOpts = opts;
      return { ok: true, result: { messages: [{ id: "msg_fb_1", from: "term_be_1", to: opts.full ? "term_pm" : undefined, body: "ok" }] } };
    }
  };
  const fetched = await fetchInboundMessageById({ orcaClient: fallbackClient, callerAddress: "term_pm", msgId: "msg_fb_1" });
  assert.equal(capturedCheckOpts.all, true);
  assert.equal(capturedCheckOpts.full, true);
  assert.equal(fetched.to, "term_pm");

  // 5. Unmanaged Chat voluntary write claim preserves verified orcaSessionId so Chat owner passes its own checkWritePermission!
  const chatClaim = acquireWriteClaim({
    runtimeDir,
    workspaceRoot: wsRoot,
    caller: pmCaller,
    packetId: "pkt_unmanaged_chat",
    to: "orca_session_id:chat_42",
    taskId: "task_login",
    paths: ["src/chat-doc.md"],
    unmanagedSessionRef: "sess:chat_42"
  });
  assert.equal(chatClaim.recipient_orca_session_id, "chat_42");
  assert.equal(
    checkWritePermission({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: { surface: "chat", address: "orca_session_id:chat_42", orcaSessionId: "chat_42", sessionRef: "sess:chat_42" },
      packetId: "pkt_unmanaged_chat",
      paths: ["src/chat-doc.md"]
    }).allowed,
    true
  );
  assert.throws(
    () => checkWritePermission({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: { surface: "chat", address: "orca_session_id:chat_99", orcaSessionId: "chat_99", sessionRef: "sess:chat_99" },
      packetId: "pkt_unmanaged_chat",
      paths: ["src/chat-doc.md"]
    }),
    (err) => err.code === "ERR_CLAIM_WRONG_RECIPIENT"
  );

  // 6. PM consistency: an unpinned PM with newly-appeared orcaSessionId is consistently rejected at acquireWriteClaim (never occupies path if it cannot send!)
  assert.throws(
    () => acquireWriteClaim({
      runtimeDir,
      workspaceRoot: wsRoot,
      caller: { surface: "terminal", address: "orca_session_id:pm_unpinned", terminalHandle: "term_pm", orcaSessionId: "pm_unpinned", sessionRef: "pty:pm:1|sess:pm_unpinned" },
      packetId: "pkt_pm_unpinned_reject",
      to: "mem_fe_1",
      taskId: "task_login",
      paths: ["src/pm-unpinned.ts"]
    }),
    (err) => err.code === "ERR_SESSION_SYNC_REQUIRED"
  );
});

function callerFor(member) {
  return { address: member.address, terminalHandle: member.address, orcaSessionId: member.orca_session_id, sessionRef: member.session_ref };
}

function addManager(roster, role, id, tier) {
  const seatId = `seat_${id}`;
  const member = { member_id: id, role, managed: true, gen: 1, address: `term_${id}`, session_ref: `pty:${id}:1`, seat_id: seatId, status: "active" };
  roster.seats[seatId] = { seat_id: seatId, role, task_id: "task_login", current_member_id: id, seat_role_tier: tier, next_gen: 2 };
  roster.members[id] = member;
  return member;
}

function completion(claim, manager) {
  return { id: `msg_${claim.packet_id}`, from: claim.recipient_address, to: manager.address,
    body: `in_reply_to_packet: ${claim.packet_id}\nphase: completed\nwrites_stopped: true\n\nFinished editing.` };
}

test("a v1 issuing PM seat may finish its own claim before an upgraded task names a primary", t => {
  const { root, wsRoot, runtimeDir, roster } = setupRuntimeWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rosterFile = path.join(runtimeDir, "roster.json");
  const original = roster.members.mem_pm;
  const other = addManager(roster, "pm", "peer");
  atomicWriteJson(rosterFile, roster);
  const claims = {};
  for (const id of ["old_first", "old_successor"]) {
    claims[id] = { packet_id: id, task_id: "task_login", issued_by_member_id: original.member_id,
      seat_id: "seat_fe", recipient_managed: true, recipient_member_id: "mem_fe_1", recipient_address: "term_fe_1",
      recipient_gen: 1, status: "active", paths: [id] };
  }
  claims.v2_claim = { ...claims.old_first, packet_id: "v2_claim", paths: ["v2_claim"], issued_by_seat_id: original.seat_id };
  atomicWriteJson(path.join(runtimeDir, "write-claims.json"), { schema_version: 1, claims });
  function release(claim, member) {
    const inbound = completion(claim, member);
    return releaseWriteClaim({ runtimeDir, caller: callerFor(member), packetId: claim.packet_id,
      reason: "completed", evidenceMsgId: inbound.id, verifiedMessage: inbound });
  }
  const claim = claims.old_first;
  assert.throws(() => release(claim, other), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => release(claims.v2_claim, original), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => authorizeClaimSend({ roster, caller: callerFor(original), claim }), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => acquireWriteClaim({ runtimeDir, workspaceRoot: wsRoot, caller: callerFor(original),
    packetId: "new_claim", taskId: claim.task_id, to: "mem_fe_1", paths: ["new"] }), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => releaseWriteClaim({ runtimeDir, caller: callerFor(original), packetId: claim.packet_id, reason: "completed" }),
    { code: "ERR_MISSING_RELEASE_EVIDENCE" });
  assert.equal(release(claim, original).status, "released");

  const successor = { ...original, member_id: "mem_next", address: "term_next", gen: 2, session_ref: "pty:next:2" };
  original.status = "retired";
  roster.members.mem_next = successor;
  roster.seats.seat_pm.current_member_id = successor.member_id;
  const peerSeat = roster.seats[other.seat_id];
  peerSeat.seat_role_tier = "primary";
  atomicWriteJson(rosterFile, roster);
  assert.throws(() => release(claims.old_successor, successor), { code: "ERR_CO_PM_READONLY" });
  delete peerSeat.seat_role_tier;
  roster.pm_assignments = { task_login: other.seat_id };
  atomicWriteJson(rosterFile, roster);
  assert.throws(() => release(claims.old_successor, successor), { code: "ERR_CO_PM_READONLY" });
  delete roster.pm_assignments;
  const unavailable = addManager(roster, "pm", "unavailable", "primary");
  unavailable.status = "unverified";
  atomicWriteJson(rosterFile, roster);
  assert.throws(() => release(claims.old_successor, successor), { code: "ERR_CO_PM_READONLY" });
  roster.seats[unavailable.seat_id].task_id = "another_task";
  atomicWriteJson(rosterFile, roster);
  assert.throws(() => release(claims.old_successor, original), { code: "ERR_UNAUTHORIZED" });
  const closed = release(claims.old_successor, successor);
  assert.equal(closed.issued_by_member_id, original.member_id);
  assert.equal(closed.release_evidence.released_by, successor.member_id);
});

test("primary and delegated PMs can manage task claims; revocation does not strand a delegate's claims", () => {
  const { runtimeDir, wsRoot, roster } = setupRuntimeWorkspace();
  const rosterFile = path.join(runtimeDir, "roster.json");
  roster.seats.seat_pm.seat_role_tier = "primary";
  const primary = callerFor(roster.members.mem_pm);
  const co = addManager(roster, "pm", "co", "co");
  const coCaller = callerFor(co);
  atomicWriteJson(rosterFile, roster);
  const args = { runtimeDir, workspaceRoot: wsRoot, caller: coCaller, to: "mem_fe_1", taskId: "task_login", packetId: "pkt_co", paths: ["src/co"] };
  const mandate = { runtimeDir, caller: primary, taskId: args.taskId, seatId: co.seat_id };
  assert.throws(() => acquireWriteClaim(args), { code: "ERR_CO_PM_READONLY" });
  assert.throws(() => delegatePmTask({ ...mandate, caller: coCaller }), { code: "ERR_CO_PM_READONLY" });
  assert.deepEqual(delegatePmTask(mandate).delegated_seat_ids, [co.seat_id]);
  const claim = acquireWriteClaim(args);
  assert.equal(claim.issued_by_seat_id, co.seat_id);
  const currentRoster = () => JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  assert.equal(authorizeClaimSend({ roster: currentRoster(), caller: coCaller, claim }).member_id, co.member_id);
  revokePmDelegation(mandate);
  assert.throws(() => authorizeClaimSend({ roster: currentRoster(), caller: coCaller, claim }), { code: "ERR_CO_PM_READONLY" });
  const inbound = completion(claim, primary);
  const release = { runtimeDir, packetId: claim.packet_id, reason: "completed", evidenceMsgId: inbound.id, verifiedMessage: inbound };
  assert.throws(() => releaseWriteClaim({ ...release, caller: coCaller }), { code: "ERR_CO_PM_READONLY" });
  assert.equal(releaseWriteClaim({ ...release, caller: primary }).status, "released");
});

test("an explicit co-PM is never the implicit primary; unverified and closing PM seats still count", t => {
  const { root, runtimeDir, wsRoot, roster } = setupRuntimeWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rosterFile = path.join(runtimeDir, "roster.json");
  const seat = roster.seats.seat_pm;
  const caller = callerFor(roster.members.mem_pm);
  const args = { runtimeDir, workspaceRoot: wsRoot, caller, to: "mem_fe_1", taskId: seat.task_id,
    packetId: "pkt_co_issue", paths: ["src/co"] };
  seat.seat_role_tier = "co";
  atomicWriteJson(rosterFile, roster);
  assert.throws(() => acquireWriteClaim(args), { code: "ERR_CO_PM_READONLY" });

  const pm = addManager(roster, "pm", "reserved", "primary");
  for (const tier of ["co", null]) {
    seat.seat_role_tier = tier;
    for (const status of ["unverified", "closing"]) {
      pm.status = status;
      atomicWriteJson(rosterFile, roster);
      assert.throws(() => acquireWriteClaim(args), { code: "ERR_CO_PM_READONLY" });
    }
  }
  roster.seats[pm.seat_id].task_id = "another_task";
  atomicWriteJson(rosterFile, roster);
  assert.equal(acquireWriteClaim(args).primary_pm_seat_id, seat.seat_id);
});

test("a pending primary launch blocks implicit issue, dispatch, delegation and release only for its own task", t => {
  const { root, runtimeDir, wsRoot, roster } = setupRuntimeWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const caller = callerFor(roster.members.mem_pm);
  const taskId = roster.seats.seat_pm.task_id;
  const resident = addManager(roster, "pm", "resident", "co");
  roster.seats[resident.seat_id].task_id = null;
  atomicWriteJson(path.join(runtimeDir, "roster.json"), roster);
  const args = { runtimeDir, workspaceRoot: wsRoot, caller, to: "mem_fe_1", taskId };
  const issued = acquireWriteClaim({ ...args, packetId: "pkt_prior", paths: ["src/prior"] });
  const rawText = formatPacket({ kind: "dispatch", packet_id: issued.packet_id, workspace_key: roster.workspace_key,
    task_id: taskId, seat_id: issued.seat_id, from_address: caller.address, to_member: issued.recipient_member_id,
    to_gen: issued.recipient_gen, to_address: issued.recipient_address, write_claim_id: issued.packet_id,
    write_scope: issued.paths, body: "Update the claimed file." });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: issued.packet_id, kind: "dispatch", raw_packet: rawText });
  const issue = () => acquireWriteClaim({ ...args, packetId: "pkt_new", paths: ["src/new"] });
  const send = () => beginLockedMailDelivery({ runtimeDir, workspaceRoot: wsRoot, caller: caller.address,
    callerInfo: caller, verifySend: { rawText } });
  const release = () => releaseWriteClaim({ runtimeDir, caller, packetId: issued.packet_id, reason: "completed" });
  const delegate = () => delegatePmTask({ runtimeDir, caller, taskId, seatId: resident.seat_id });
  const reserve = { op_id: "op_primary", role: "pm", kind: "member_spawn", seat_role_tier: "primary",
    task_id: taskId, seat_id: "seat_pending" };
  for (const status of ["launching", "unknown_launch_outcome"]) {
    beginPendingOp(runtimeDir, { ...reserve, status });
    for (const action of [issue, send, delegate, release]) assert.throws(action, { code: "ERR_CO_PM_READONLY" });
  }
  // v1 release has its own issuer exception. A pending primary must block it too.
  const claimsFile = path.join(runtimeDir, "write-claims.json");
  const doc = JSON.parse(fs.readFileSync(claimsFile, "utf8"));
  delete doc.claims[issued.packet_id].issued_by_seat_id;
  atomicWriteJson(claimsFile, doc);
  assert.throws(release, { code: "ERR_CO_PM_READONLY" });
  beginPendingOp(runtimeDir, { ...reserve, task_id: "another_task", status: "launching" });
  assert.equal(issue().primary_pm_seat_id, "seat_pm");
  assert.throws(release, { code: "ERR_MISSING_RELEASE_EVIDENCE" });
  finishPendingOp(runtimeDir, reserve.op_id);
  assert.deepEqual(delegate().delegated_seat_ids, [resident.seat_id]);
});

test("the design lead can claim only design paths before the PM enters; the PM takes over unfinished design claims", () => {
  const { wsRoot, runtimeDir, roster } = setupRuntimeWorkspace();
  const rosterFile = path.join(runtimeDir, "roster.json");
  roster.active_orchestration = { id: "mattpocock" };
  delete roster.seats.seat_pm;
  delete roster.members.mem_pm;
  const lead = addManager(roster, "grill", "lead", "lead");
  const other = addManager(roster, "grill", "other", "member");
  roster.seats[lead.seat_id].design_artifact_paths = ["docs/specs", "GLOSSARY.md"];
  atomicWriteJson(rosterFile, roster);
  const args = { runtimeDir, workspaceRoot: wsRoot, caller: callerFor(lead), to: "mem_fe_1", taskId: "task_login", packetId: "pkt_design", paths: ["docs/specs/story.md"] };
  for (const paths of [["docs/specs/story.md", "src/app.mjs"], ["docs/unassigned.md"], ["GLOSSARY.md.bak"]]) {
    assert.throws(() => acquireWriteClaim({ ...args, paths }), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  }
  assert.throws(() => acquireWriteClaim({ ...args, caller: callerFor(other) }), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  assert.throws(() => acquireWriteClaim({ ...args, caller: callerFor(roster.secretary) }), { code: "ERR_SECRETARY_NO_BUSINESS_CLAIM" });
  const claim = acquireWriteClaim(args);
  assert.equal(claim.issuer_role, "grill");
  assert.equal(claim.claim_scope_kind, "design_artifacts");
  assert.equal(claim.pack_id, "mattpocock");
  const receipt = completion(claim, lead);
  const pm = addManager(roster, "pm", "dev_pm", "primary");
  roster.seats[pm.seat_id].task_id = "implementation_planning";
  atomicWriteJson(rosterFile, roster);
  // ADR 0007: Active PMs no longer block lead grill from issuing new design_artifacts claims (non-overlapping paths)!
  const followUpDesign = acquireWriteClaim({ ...args, packetId: "pkt_design_followup", paths: ["docs/specs/followup.md"] });
  assert.equal(followUpDesign.claim_scope_kind, "design_artifacts");
  assert.equal(followUpDesign.issuer_role, "grill");
  // Still blocks grill from claiming implementation source paths outside design_artifact_allowlist
  assert.throws(() => acquireWriteClaim({ ...args, packetId: "pkt_bad_src", paths: ["src/app.mjs"] }), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  recordVerifiedReceipt({ runtimeDir, caller: callerFor(lead), packetId: claim.packet_id, evidenceMsgId: receipt.id, verifiedMessage: receipt });
  assert.throws(() => delegatePmTask({ runtimeDir, caller: callerFor(pm), taskId: args.taskId, seatId: pm.seat_id }), { code: "ERR_SINGLE_PM_ONLY" });
  // PM can still take over and release handed-over design claims with verified receipts
  assert.equal(releaseWriteClaim({ runtimeDir, caller: callerFor(pm), packetId: claim.packet_id, reason: "completed" }).release_evidence.released_by, pm.member_id);
  assert.equal(acquireWriteClaim({ ...args, caller: callerFor(pm), packetId: "pkt_dev", paths: ["src/app.mjs"] }).claim_scope_kind, "implementation");
});

test("an explicitly subordinate grill stays read-only even when it is alone", t => {
  const { root, runtimeDir, wsRoot, roster } = setupRuntimeWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  roster.active_orchestration = { id: "mattpocock" };
  delete roster.seats.seat_pm;
  const grill = addManager(roster, "grill", "interview", "member");
  const rosterFile = path.join(runtimeDir, "roster.json");
  atomicWriteJson(rosterFile, roster);
  const args = { runtimeDir, workspaceRoot: wsRoot, caller: callerFor(grill), to: "mem_fe_1",
    taskId: "task_login", packetId: "pkt_design_spec", paths: ["docs/login.md"] };
  assert.throws(() => acquireWriteClaim(args), { code: "ERR_DESIGN_SCOPE_VIOLATION" });
  delete roster.seats[grill.seat_id].seat_role_tier;
  atomicWriteJson(rosterFile, roster);
  assert.equal(acquireWriteClaim(args).claim_scope_kind, "design_artifacts");
});

test("successor PM needs the original seat and a verified executor receipt, never an old PM's summary", () => {
  const { wsRoot, runtimeDir, roster } = setupRuntimeWorkspace();
  const pm = roster.members.mem_pm;
  const args = { runtimeDir, workspaceRoot: wsRoot, caller: callerFor(pm), taskId: "task_login", to: "mem_fe_1", packetId: "pkt_before", paths: ["src/one"] };
  const claim = acquireWriteClaim(args);
  const receipt = completion(claim, pm);
  const record = { runtimeDir, caller: callerFor(pm), packetId: claim.packet_id, evidenceMsgId: receipt.id, verifiedMessage: receipt };
  assert.throws(() => recordVerifiedReceipt({ ...record, verifiedMessage: { ...receipt, to: "term_someone_else" } }), { code: "ERR_EVIDENCE_WRONG_RECIPIENT" });
  assert.throws(() => recordVerifiedReceipt({ ...record, verifiedMessage: { ...receipt, body: "Summary: the writer has stopped." } }));
  const saved = recordVerifiedReceipt(record);
  const bytes = fs.readFileSync(saved.receipt_path, "utf8");
  assert.deepEqual(recordVerifiedReceipt(record), saved);
  assert.equal(saved.receipt.from_member_id, "mem_fe_1");
  assert.equal(saved.receipt.verified_by_member_id, pm.member_id);
  const unverified = acquireWriteClaim({ ...args, packetId: "pkt_no_evidence", paths: ["src/two"] });
  const successor = { ...pm, member_id: "pm2", gen: 2, address: "term_pm2", session_ref: "pty:pm:2" };
  pm.status = "retired";
  roster.members.pm2 = successor;
  roster.seats.seat_pm.current_member_id = successor.member_id;
  atomicWriteJson(path.join(runtimeDir, "roster.json"), roster);
  const release = { runtimeDir, caller: callerFor(successor), packetId: claim.packet_id, reason: "completed" };
  assert.throws(() => releaseWriteClaim({ ...release, caller: callerFor(pm) }), { code: "ERR_UNAUTHORIZED" });
  assert.throws(() => releaseWriteClaim({ ...release, packetId: unverified.packet_id }), { code: "ERR_MISSING_RELEASE_EVIDENCE" });
  assert.throws(() => releaseWriteClaim({ ...release, evidenceMsgId: "msg_other" }), { code: "ERR_EVIDENCE_MISMATCH" });
  const result = releaseWriteClaim(release);
  assert.equal(result.release_evidence.released_by, successor.member_id);
  assert.equal(result.issued_by_member_id, pm.member_id);
  assert.equal(result.release_evidence.evidence_msg_id, receipt.id);
  assert.equal(fs.readFileSync(saved.receipt_path, "utf8"), bytes);
});

test("session diagnostics apply to dispatch and release before checking role authority", () => {
  const { runtimeDir, wsRoot, roster } = setupRuntimeWorkspace();
  const pm = roster.members.mem_pm;
  const claim = acquireWriteClaim({ runtimeDir, workspaceRoot: wsRoot, caller: callerFor(pm), packetId: "pkt_session", to: "mem_fe_1", taskId: "task_login", paths: ["src/check"] });
  const caller = { ...callerFor(pm), orcaSessionId: "second", sessionRef: pm.session_ref + "|sess:second" };
  const rawText = formatPacket({ kind: "dispatch", packet_id: claim.packet_id, workspace_key: roster.workspace_key,
    task_id: claim.task_id, seat_id: claim.seat_id, from_address: pm.address, to_member: claim.recipient_member_id,
    to_gen: claim.recipient_gen, to_address: claim.recipient_address, write_claim_id: claim.packet_id,
    write_scope: claim.paths, body: "Check the session before reserving mail." });
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: claim.packet_id, kind: "dispatch", raw_packet: rawText });
  const release = () => releaseWriteClaim({ runtimeDir, caller, packetId: claim.packet_id, reason: "completed" });
  const send = () => verifyPacketBeforeSend({ runtimeDir, workspaceRoot: wsRoot, roster,
    claimsDoc: { claims: { [claim.packet_id]: claim } }, caller, rawText });
  for (const operation of [release, send]) assert.throws(operation, { code: "ERR_SESSION_SYNC_REQUIRED" });
  pm.orca_session_id = "first";
  pm.session_ref += "|sess:first";
  atomicWriteJson(path.join(runtimeDir, "roster.json"), roster);
  for (const operation of [release, send]) assert.throws(operation, { code: "ERR_SESSION_IDENTITY_DRIFT" });
});

test("v2.1 existing claims use the issuing seat's pack and reject cross-pack early release", async t => {
  const { authorizeClaimRelease } = await import("../skills/orca-team/lib/domain/policy.mjs");
  const { loadBuiltinPack } = await import("../skills/orca-team/lib/packs/registry.mjs");
  const { root, roster } = setupRuntimeWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  roster.seats.seat_pm.pack_id = "default";
  roster.seats.seat_pm.seat_role_tier = "primary";
  const original = roster.members.mem_pm;
  const co = addManager(roster, "pm", "co_pack", "co");
  roster.seats[co.seat_id].pack_id = "default";
  const claim = { task_id: "task_login", status: "active", paths: ["src"], issued_by_member_id: original.member_id };
  const args = { roster, pending: { ops: {} }, claim, pack: loadBuiltinPack("mattpocock") };
  assert.equal(authorizeClaimSend({ ...args, caller: callerFor(original) }).member_id, original.member_id);
  assert.throws(() => authorizeClaimSend({ ...args, caller: callerFor(co) }), { code: "ERR_CO_PM_READONLY" });
  for (const legacy of [true, false]) {
    const cross = { ...claim, pack_id: "mattpocock", ...(legacy ? {} : { issued_by_seat_id: original.seat_id }) };
    assert.throws(() => authorizeClaimRelease({ ...args, claim: cross, caller: callerFor(original) }), { code: "ERR_UNAUTHORIZED" });
    assert.throws(() => authorizeClaimSend({ ...args, claim: cross, caller: callerFor(original) }), { code: "ERR_CLAIM_WRONG_ISSUER" });
  }
});
