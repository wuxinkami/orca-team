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
  reconcileEarlyReceipts
} from "../skills/orca-team/lib/packet.mjs";
import { atomicWriteJson } from "../skills/orca-team/lib/lock.mjs";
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
    require_ack: false,
    body: "Implement login view.\n\nSecond paragraph."
  });

  const parsed = parsePacket(raw);
  assert.equal(parsed.header.schema, "orca-team/packet/v1");
  assert.equal(parsed.header.from_address, "orca_session_id:pm-123:abc");
  assert.deepEqual(parsed.header.active_skills, ["tdd", "oil-ui-pro"]);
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

test("mail deduplicates a sender across addresses and scopes mailbox lookups", async () => {
  const { runtimeDir } = setupRuntimeWorkspace();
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
});
