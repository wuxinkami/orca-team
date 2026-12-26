import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  beginLockedMailDelivery,
  fetchInboundMessageById,
  finishLockedMailDelivery,
  listCallerMailInbox,
  replyPacketMail,
  resolveActiveSkills,
  formatPacket,
  parsePacket,
  saveImmutablePacketSnapshot,
  recordPacketDelivery,
  readPacketDelivery,
  showCallerMailMessage,
  stageEarlyReceipt,
  reconcileEarlyReceipts
} from "../skills/orca-team/lib/packet.mjs";
import { ENVELOPE_BANNER } from "../skills/orca-team/lib/protocol/envelope.mjs";
import { validateLightMail } from "../skills/orca-team/lib/protocol/light-mail.mjs";
import { runCommand } from "../skills/orca-team/lib/commands/router.mjs";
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
    router: {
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
      mem_sec: { member_id: "mem_sec", managed: true, role: "router", address: "term_sec", session_ref: "pty:sec:1", status: "active" },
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
  // 3b. Stable member/tenure deduplication: same router tenure sending via `term_sec` then retrying via `orca_session_id:sess_sec`
  //     reuses the EXACT same receipt (only 1 native send!)
  const secHandleCaller = { surface: "terminal", address: "term_sec", terminalHandle: "term_sec", sessionRef: "pty:sec:1" };
  const secSessCaller = { surface: "terminal", address: "orca_session_id:sess_sec", terminalHandle: "term_sec", orcaSessionId: "sess_sec", sessionRef: "pty:sec:1|sess:sess_sec" };
  const g1 = beginLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secHandleCaller.address, callerInfo: secHandleCaller });
  assert.equal(g1.alreadySent, false);
  finishLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secHandleCaller.address, callerInfo: secHandleCaller, callerKey: g1.callerKey, opId: g1.opId, msgId: "msg_dual_1", status: "sent" });
  const g2 = beginLockedMailDelivery({ runtimeDir, packetId: "pkt_dedup_dual_addr", stage: "dispatch", caller: secSessCaller.address, callerInfo: secSessCaller });
  assert.equal(g2.alreadySent, true, "same tenure retrying with host session mailbox MUST reuse existing receipt");
  assert.equal(g2.delivery.msg_id, "msg_dual_1");

  // 4. fetchInboundMessageById NEVER calls unfiltered inbox without `terminal`, rejects foreign-recipient messages, and falls back to check --all!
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
      assert.equal(opts.full, undefined, "orchestration check in Orca 1.4.290 must never pass unsupported full flag");
      return {
        ok: true,
        result: {
          messages: [
            { id: "msg_foreign_1", from: "term_other", to_handle: "term_other_ws", body: "secret" }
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
      return { ok: true, result: { messages: [{ id: "msg_fb_1", from: "term_be_1", body: "ok" }] } };
    }
  };
  const fetched = await fetchInboundMessageById({ orcaClient: fallbackClient, callerAddress: "term_pm", msgId: "msg_fb_1" });
  assert.equal(capturedCheckOpts.all, true);
  assert.equal(capturedCheckOpts.full, undefined);
  assert.equal(fetched.to, "term_pm");
});

test("mail inbox and mail show return compact body-free summaries without advancing unread cursor and fetch single messages on demand", async () => {
  const { runtimeDir, wsRoot } = setupRuntimeWorkspace();
  const hugeNarrative = "X".repeat(24 * 1024);
  const rawMessages = [{ _keepalive: true }, { _heartbeat: true }];
  for (let i = 1; i <= 15; i++) {
    const isDispatch = i % 2 === 1;
    const body = isDispatch
      ? `schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_${i}\ntask_id: task_login\n\n${hugeNarrative}`
      : `${ENVELOPE_BANNER}\n- 发件方：pm\n\n--- 以下为发件方正文 ---\n${hugeNarrative}`;
    rawMessages.push({
      id: `msg_${i}`,
      type: isDispatch ? "dispatch" : "question",
      from_handle: "term_pm",
      to_handle: "term_fe_1",
      created_at: `2026-12-25T10:${String(i).padStart(2, "0")}:00.000Z`,
      subject: isDispatch ? `dispatch:pkt_${i}` : `question ${i}`,
      body,
      read: i <= 12 ? 1 : 0
    });
  }
  rawMessages.push({
    id: "msg_receipt_3",
    type: "status",
    from_handle: "term_be_1",
    to_handle: "term_fe_1",
    created_at: "2026-12-25T10:20:00.000Z",
    subject: "Re: dispatch:pkt_3",
    body: `schema: orca-team/packet/v1\nkind: receipt\npacket_id: rcpt_pkt_3\nin_reply_to_packet: pkt_3\nphase: completed\n\n${hugeNarrative}`,
    read: 0
  });

  const checkCalls = [];
  const orcaClient = {
    checkMail: async (opts) => {
      checkCalls.push(opts);
      assert.equal(opts.full, undefined);
      const rows = opts.peek
        ? rawMessages.filter((m) => m._keepalive || m._heartbeat || m.read === 0)
        : rawMessages;
      return { ok: true, result: { messages: rows } };
    },
    inbox: async ({ terminal }) => ({
      ok: true,
      result: { messages: rawMessages.filter((m) => m.id && m.to_handle === terminal) }
    })
  };
  const ctx = {
    orcaClient,
    runtimeDir,
    workspace: { key: "ws_1234567890abcdef", workspaceRoot: wsRoot },
    caller: { address: "term_fe_1", terminalHandle: "term_fe_1", surface: "terminal" }
  };

  // 1. Default `mail inbox` returns latest 10 summaries with ZERO bodies and uses check --all
  const inboxDefault = await runCommand(["mail", "inbox", "--json"], { context: ctx, homeDir: runtimeDir });
  assert.equal(checkCalls.at(-1).all, true);
  assert.equal(inboxDefault.limit, 10);
  assert.equal(inboxDefault.total_matching_count, 16);
  assert.equal(inboxDefault.omitted_count, 6);
  assert.equal(inboxDefault.messages.length, 10);
  assert.ok(inboxDefault.messages.every((m) => !Object.hasOwn(m, "body")), "mail inbox MUST strip body");
  assert.ok(Buffer.byteLength(JSON.stringify(inboxDefault), "utf8") < 4096, "mail inbox JSON must stay compact (< 4 KB)");
  assert.equal(inboxDefault.messages.at(-1).msg_id, "msg_receipt_3");
  assert.equal(inboxDefault.messages.at(-1).packet_id, "rcpt_pkt_3");
  assert.equal(inboxDefault.messages.at(-1).in_reply_to_packet, "pkt_3");
  assert.equal(inboxDefault.messages.at(-1).phase, "completed");

  // 2. `mail inbox --unread` uses check --peek without mutating unread state
  const inboxUnread = await listCallerMailInbox({
    orcaClient,
    callerAddress: "term_fe_1",
    unreadOnly: true,
    limit: 5
  });
  assert.equal(checkCalls.at(-1).peek, true);
  assert.equal(inboxUnread.unread_only, true);
  assert.deepEqual(inboxUnread.messages.map((m) => m.msg_id), ["msg_13", "msg_14", "msg_15", "msg_receipt_3"]);

  // 3. `mail inbox --packet-id pkt_3` locates older original dispatch + its receipt across full history
  const byPacket = await runCommand(["mail", "inbox", "--packet-id", "pkt_3", "--json"], { context: ctx, homeDir: runtimeDir });
  assert.deepEqual(byPacket.messages.map((m) => m.msg_id), ["msg_3", "msg_receipt_3"]);

  // 4. `mail show --msg-id msg_3` fetches the exact full message body & parsed header
  const shown = await showCallerMailMessage({ orcaClient, callerAddress: "term_fe_1", msgId: "msg_3" });
  assert.equal(shown.msg_id, "msg_3");
  assert.equal(shown.packet_id, "pkt_3");
  assert.equal(shown.kind, "dispatch");
  assert.ok(shown.body.includes(hugeNarrative));
  const shownCli = await runCommand(["mail", "show", "--msg-id", "msg_3", "--json"], { context: ctx, homeDir: runtimeDir });
  assert.equal(shownCli.msg_id, "msg_3");
  assert.equal(shownCli.header.packet_id, "pkt_3");
});

test("actionable error hints guide callers on ERR_FORBIDDEN_MAIL_TYPE and ERR_REPLY_PACKET_MISMATCH", async () => {
  const { runtimeDir, wsRoot } = setupRuntimeWorkspace();

  assert.throws(
    () => validateLightMail({ subject: "hi", type: "dispatch", body: "test" }),
    (err) => {
      assert.equal(err.code, "ERR_FORBIDDEN_MAIL_TYPE");
      assert.match(err.message, /mail quick-send/);
      assert.match(err.toJSON().error.hint, /question/);
      return true;
    }
  );

  const orcaClient = {
    inbox: async () => ({
      ok: true,
      result: {
        messages: [
          {
            id: "msg_orig_1",
            type: "dispatch",
            from_handle: "term_pm",
            to_handle: "term_fe_1",
            subject: "dispatch:pkt_orig_1",
            body: "schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_orig_1\n\nImplement feature."
          }
        ]
      }
    })
  };
  const ctx = {
    orcaClient,
    runtimeDir,
    workspace: { key: "ws_1234567890abcdef", workspaceRoot: wsRoot },
    caller: { address: "term_fe_1", terminalHandle: "term_fe_1", surface: "terminal" }
  };

  // Reusing original packet_id as receipt packet_id MUST throw ERR_REPLY_PACKET_MISMATCH with clear instructions
  await assert.rejects(
    () => replyPacketMail({
      ctx,
      msgId: "msg_orig_1",
      rawText: "schema: orca-team/packet/v1\nkind: receipt\npacket_id: pkt_orig_1\nin_reply_to_packet: pkt_orig_1\nphase: completed\n\nDone."
    }),
    (err) => {
      assert.equal(err.code, "ERR_REPLY_PACKET_MISMATCH");
      assert.match(err.message, /in_reply_to_packet/);
      assert.match(err.toJSON().error.hint, /新建唯一单号/);
      return true;
    }
  );

  // Answering wrong packet_id also includes actionable hint
  await assert.rejects(
    () => replyPacketMail({
      ctx,
      msgId: "msg_orig_1",
      rawText: "schema: orca-team/packet/v1\nkind: receipt\npacket_id: rcpt_new_1\nin_reply_to_packet: pkt_other_99\nphase: completed\n\nDone."
    }),
    (err) => {
      assert.equal(err.code, "ERR_REPLY_PACKET_MISMATCH");
      assert.match(err.message, /pkt_orig_1/);
      assert.match(err.toJSON().error.hint, /in_reply_to_packet/);
      return true;
    }
  );
});
