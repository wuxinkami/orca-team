import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  startDualReview,
  recordReviewOpinion,
  markReviewSummarized,
  bindTranslator,
  resolveTranslatorRelay
} from "../skills/orca-team/lib/review-relay.mjs";
import {
  buildKickoffPlan,
  setupDoctor,
  setupForm,
  setupInit,
  setupSetRole,
  setupBindSkill,
  setupLink,
  scanLocalSkillCandidates
} from "../skills/orca-team/lib/setup.mjs";
import { atomicWriteJson } from "../skills/orca-team/lib/lock.mjs";
import { formatPacket, saveImmutablePacketSnapshot } from "../skills/orca-team/lib/packet.mjs";

import { runCommand } from "../skills/orca-team/lib/commands/router.mjs";
import { sendLightMail } from "../skills/orca-team/lib/domain/mail.mjs";
import { parseStructuredReply } from "../skills/orca-team/lib/protocol/receipt.mjs";
import { BODY_SEPARATOR, ENVELOPE_BANNER, extractInnerBody } from "../skills/orca-team/lib/protocol/envelope.mjs";
import { prepareHandoff } from "../skills/orca-team/lib/domain/handoff.mjs";
import { confirmKickoffSchedule, secretaryBind, spawnMember } from "../skills/orca-team/lib/roster.mjs";
import { loadEffectiveConfig } from "../skills/orca-team/lib/config/routing.mjs";
import { beginPendingOp } from "../skills/orca-team/lib/runtime/intents.mjs";
import { acquireWriteClaim, readWriteClaims } from "../skills/orca-team/lib/write-claims.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SKILL_ROOT = path.join(REPO_ROOT, "skills", "orca-team");
const CLI_SCRIPT = path.join(SKILL_ROOT, "scripts", "orca-team.mjs");

test("dual review requires live bound sessions, enforces lead-only summarize & independence, and persists round state", () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-rev-"));
  const roleConfig = {
    role: "reviewer",
    enabled: true,
    default_dual_review: { lead: "agy-main", participants: ["agy-main", "codex-main"] },
    candidates: {
      "agy-main": { candidate_id: "agy-main", enabled: true, agent: "antigravity", model: "gemini-4-neon-xhigh", surface: "terminal" },
      "codex-main": { candidate_id: "codex-main", enabled: true, agent: "codex", model: "gpt-6.2-astra", surface: "terminal" },
      "disabled-one": { candidate_id: "disabled-one", enabled: false, agent: "claude", surface: "terminal" }
    }
  };

  // Unbound sessionMap -> rejected
  assert.throws(
    () => startDualReview({ runtimeDir, roleConfig, taskId: "task_login", sessionMap: {} }),
    (err) => err.code === "ERR_REVIEW_UNBOUND_SESSION"
  );

  // Disabled candidate fails instead of downgrading to single-review
  assert.throws(
    () => startDualReview({
      runtimeDir,
      roleConfig,
      taskId: "task_login",
      originator: { role: "pm", address: "term_pm" },
      overrideParticipants: ["agy-main", "disabled-one"],
      overrideLead: "agy-main",
      sessionMap: {
        "agy-main": { address: "term_1", sessionRef: "pty:1:1", agent: "antigravity" },
        "disabled-one": { address: "term_2", sessionRef: "pty:2:1", agent: "claude" }
      }
    }),
    (err) => err.code === "ERR_CANDIDATE_DISABLED"
  );

  // Explicit bind whose actual host agent contradicts candidate's configured agent -> REJECTED!
  assert.throws(
    () => startDualReview({
      runtimeDir,
      roleConfig,
      taskId: "task_login",
      originator: { role: "pm", address: "term_pm" },
      sessionMap: {
        "agy-main": { address: "term_1", sessionRef: "pty:1:1", agent: "antigravity" },
        "codex-main": { address: "term_2", sessionRef: "pty:2:1", agent: "claude" }
      }
    }),
    (err) => err.code === "ERR_REVIEW_AGENT_MISMATCH"
  );

  // Two aliases pointing to SAME live session -> NOT independent!
  assert.throws(
    () => startDualReview({
      runtimeDir,
      roleConfig,
      taskId: "task_login",
      originator: { role: "pm", address: "term_pm" },
      sessionMap: {
        "agy-main": { address: "term_same", sessionRef: "pty:same:1", agent: "antigravity" },
        "codex-main": { address: "term_same", sessionRef: "pty:same:1", agent: "codex" }
      }
    }),
    (err) => err.code === "ERR_REVIEW_NOT_INDEPENDENT"
  );

  const round = startDualReview({
    runtimeDir,
    roleConfig,
    taskId: "task_login",
    originator: { role: "pm", address: "term_pm", outerMsgId: "msg_pm_outer" },
    sessionMap: {
      "agy-main": { address: "term_agy", sessionRef: "pty:agy:1", agent: "antigravity" },
      "codex-main": { address: "term_codex", sessionRef: "pty:codex:1", agent: "codex" }
    }
  });
  // Unverified runtime model must NEVER be reported as verified!
  assert.equal(round.participant_details["agy-main"].model_verified, false);
  assert.equal(round.participant_details["agy-main"].agent, "antigravity");

  const leadCaller = { address: "term_agy", sessionRef: "pty:agy:1" };
  const subCaller = { address: "term_codex", sessionRef: "pty:codex:1" };

  // Save real sealed immutable review packets bound to this round & participants
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_r1_agy",
    kind: "review",
    raw_packet: formatPacket({ kind: "review", packet_id: "pkt_r1_agy", round_id: round.round_id, to_address: "term_agy", body: "Review auth" })
  });
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_r1_codex",
    kind: "review",
    raw_packet: formatPacket({ kind: "review", packet_id: "pkt_r1_codex", round_id: round.round_id, to_address: "term_codex", body: "Review auth" })
  });
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_other_round",
    kind: "review",
    raw_packet: formatPacket({ kind: "review", packet_id: "pkt_other_round", round_id: "rev_other_99", to_address: "term_agy", body: "Wrong round" })
  });

  // Unrelated / wrong-round packet_id MUST be rejected!
  assert.throws(
    () => recordReviewOpinion({
      runtimeDir,
      roundId: round.round_id,
      candidateId: "agy-main",
      packetId: "pkt_other_round",
      senderAddress: "term_agy",
      senderSessionRef: "pty:agy:1",
      summary: "Wrong round packet"
    }),
    (err) => err.code === "ERR_REVIEW_PACKET_MISMATCH"
  );

  recordReviewOpinion({
    runtimeDir,
    roundId: round.round_id,
    candidateId: "agy-main",
    packetId: "pkt_r1_agy",
    senderAddress: "term_agy",
    senderSessionRef: "pty:agy:1",
    summary: "Lead independent assessment: auth check looks clean."
  });

  // Trying to summarize before sub-reviewer submits MUST block
  assert.throws(
    () => markReviewSummarized({ runtimeDir, caller: leadCaller, roundId: round.round_id, replyMsgId: "msg_sum" }),
    (err) => err.code === "ERR_REVIEW_INCOMPLETE"
  );

  recordReviewOpinion({
    runtimeDir,
    roundId: round.round_id,
    candidateId: "codex-main",
    packetId: "pkt_r1_codex",
    senderAddress: "term_codex",
    senderSessionRef: "pty:codex:1",
    summary: "Sub-reviewer agrees with one edge-case note."
  });

  // Non-lead trying to summarize MUST be rejected!
  assert.throws(
    () => markReviewSummarized({ runtimeDir, caller: subCaller, roundId: round.round_id, replyMsgId: "msg_sum_spoof" }),
    (err) => err.code === "ERR_REVIEW_NOT_LEAD"
  );

  const done = markReviewSummarized({ runtimeDir, caller: leadCaller, roundId: round.round_id, replyMsgId: "msg_sum" });
  assert.equal(done.summarized, true);
  assert.throws(
    () => markReviewSummarized({ runtimeDir, caller: leadCaller, roundId: round.round_id, replyMsgId: "msg_sum_2" }),
    (err) => err.code === "ERR_REVIEW_ALREADY_SUMMARIZED"
  );

  // Dynamic N-model review: supports 1-model single review AND 5-model panel with 1 lead (no upper cap)!
  const singleRound = startDualReview({
    runtimeDir,
    roleConfig,
    taskId: "task_single",
    originator: { role: "pm", address: "term_pm" },
    overrideParticipants: ["codex-main"],
    sessionMap: { "codex-main": { address: "term_codex", sessionRef: "pty:codex:1", agent: "codex" } }
  });
  assert.equal(singleRound.review_mode, "single");
  assert.equal(singleRound.lead, "codex-main");
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_single_1",
    kind: "review",
    raw_packet: formatPacket({ kind: "review", packet_id: "pkt_single_1", round_id: singleRound.round_id, to_address: "term_codex", body: "Single check" })
  });
  recordReviewOpinion({
    runtimeDir,
    roundId: singleRound.round_id,
    candidateId: "codex-main",
    packetId: "pkt_single_1",
    senderAddress: "term_codex",
    senderSessionRef: "pty:codex:1",
    summary: "Single reviewer check passed."
  });
  assert.equal(
    markReviewSummarized({ runtimeDir, caller: subCaller, roundId: singleRound.round_id, replyMsgId: "msg_single_sum" }).summarized,
    true
  );

  const fiveRoleConfig = {
    role: "reviewer",
    enabled: true,
    default_review: { lead: "r1", participants: ["r1", "r2", "r3", "r4", "r5"] },
    candidates: {
      r1: { candidate_id: "r1", enabled: true, agent: "antigravity", surface: "terminal" },
      r2: { candidate_id: "r2", enabled: true, agent: "codex", surface: "terminal" },
      r3: { candidate_id: "r3", enabled: true, agent: "claude", surface: "terminal" },
      r4: { candidate_id: "r4", enabled: true, agent: "pi", surface: "terminal" },
      r5: { candidate_id: "r5", enabled: true, agent: "codex", surface: "terminal" }
    }
  };
  const fiveSessionMap = {
    r1: { address: "term_r1", sessionRef: "pty:r1:1", agent: "antigravity" },
    r2: { address: "term_r2", sessionRef: "pty:r2:1", agent: "codex" },
    r3: { address: "term_r3", sessionRef: "pty:r3:1", agent: "claude" },
    r4: { address: "term_r4", sessionRef: "pty:r4:1", agent: "pi" },
    r5: { address: "term_r5", sessionRef: "pty:r5:1", agent: "codex" }
  };
  const fiveRound = startDualReview({
    runtimeDir,
    roleConfig: fiveRoleConfig,
    taskId: "task_panel5",
    originator: { role: "pm", address: "term_pm" },
    sessionMap: fiveSessionMap
  });
  assert.equal(fiveRound.review_mode, "multi");
  assert.equal(fiveRound.participants.length, 5);
  assert.equal(fiveRound.lead, "r1");
  for (const cid of ["r1", "r2", "r3", "r4"]) {
    const pid = `pkt_5_${cid}`;
    saveImmutablePacketSnapshot(runtimeDir, {
      packet_id: pid,
      kind: "review",
      raw_packet: formatPacket({ kind: "review", packet_id: pid, round_id: fiveRound.round_id, to_address: fiveSessionMap[cid].address, body: "5-model review" })
    });
    recordReviewOpinion({
      runtimeDir,
      roundId: fiveRound.round_id,
      candidateId: cid,
      packetId: pid,
      senderAddress: fiveSessionMap[cid].address,
      senderSessionRef: fiveSessionMap[cid].sessionRef,
      summary: `Opinion from ${cid}`
    });
  }
  // Missing 5th reviewer MUST still block summarize (no silent downgrade!)
  assert.throws(
    () => markReviewSummarized({ runtimeDir, caller: { address: "term_r1", sessionRef: "pty:r1:1" }, roundId: fiveRound.round_id, replyMsgId: "msg_5_early" }),
    (err) => err.code === "ERR_REVIEW_INCOMPLETE"
  );
  saveImmutablePacketSnapshot(runtimeDir, {
    packet_id: "pkt_5_r5",
    kind: "review",
    raw_packet: formatPacket({ kind: "review", packet_id: "pkt_5_r5", round_id: fiveRound.round_id, to_address: "term_r5", body: "5-model review" })
  });
  recordReviewOpinion({
    runtimeDir,
    roundId: fiveRound.round_id,
    candidateId: "r5",
    packetId: "pkt_5_r5",
    senderAddress: "term_r5",
    senderSessionRef: "pty:r5:1",
    summary: "Opinion from r5"
  });
  assert.equal(
    markReviewSummarized({ runtimeDir, caller: { address: "term_r1", sessionRef: "pty:r1:1" }, roundId: fiveRound.round_id, replyMsgId: "msg_5_done" }).summarized,
    true
  );
});

test("explicit translator binding verifies both live workspace members, rejects unbound/ambiguous replies, and never grants approval", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-tr-"));
  atomicWriteJson(path.join(runtimeDir, "roster.json"), {
    schema_version: 1,
    workspace_key: "ws_1234567890abcdef",
    secretary: { tenure_id: "ten_1", member_id: "mem_sec", address: "term_sec", session_ref: "pty:sec:1" },
    seats: {
      seat_lead: { seat_id: "seat_lead", role: "reviewer", current_member_id: "mem_lead" },
      seat_tr: { seat_id: "seat_tr", role: "translator", current_member_id: "mem_tr" }
    },
    members: {
      mem_lead: { member_id: "mem_lead", seat_id: "seat_lead", status: "active", address: "term_lead" },
      mem_tr: { member_id: "mem_tr", seat_id: "seat_tr", status: "active", address: "term_tr" }
    }
  });
  const secCaller = { address: "term_sec", sessionRef: "pty:sec:1" };

  assert.throws(
    () => resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", userReply: "1A" }),
    (err) => err.code === "ERR_TRANSLATOR_UNBOUND"
  );

  // Binding unknown speaker must fail!
  await assert.rejects(
    () => bindTranslator({
      runtimeDir,
      caller: secCaller,
      speakerAddress: "term_ghost",
      translatorAddress: "term_tr",
      roundId: "rnd_1",
      questionIds: ["Q1"]
    }),
    (err) => err.code === "ERR_TRANSLATOR_UNKNOWN_SPEAKER"
  );

  await bindTranslator({
    runtimeDir,
    caller: secCaller,
    speakerAddress: "term_lead",
    translatorAddress: "term_tr",
    roundId: "rnd_1",
    questionIds: ["Q1", "Q2"]
  });

  assert.throws(
    () => resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", userReply: "A" }),
    (err) => err.code === "ERR_TRANSLATOR_AMBIGUOUS"
  );

  const relayed = resolveTranslatorRelay({
    runtimeDir,
    translatorAddress: "term_tr",
    roundId: "rnd_1",
    questionId: "Q1",
    userReply: "Q1 选 A"
  });
  assert.equal(relayed.speaker_address, "term_lead");
  assert.equal(relayed.grants_approval, false);
  assert.equal(relayed.original_user_text, "Q1 选 A");

  // If translator seat itself is put into handoff / retired -> relay MUST be refused!
  const rStore = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));
  rStore.seats.seat_tr.handoff_id = "ho_tr_1";
  atomicWriteJson(path.join(runtimeDir, "roster.json"), rStore);
  assert.throws(
    () => resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", roundId: "rnd_1", questionId: "Q1", userReply: "Q1 选 A" }),
    (err) => err.code === "ERR_TRANSLATOR_NOT_ACTIVE"
  );
  rStore.seats.seat_tr.handoff_id = null;
  atomicWriteJson(path.join(runtimeDir, "roster.json"), rStore);

  // Unmanaged speaker bound -> MUST re-verify live session_ref (detects /clear or disappearance!)
  const fakeOrcaForUnmanaged = {
    terminalList: async () => ({
      ok: true,
      result: {
        terminals: [
          { handle: "term_manual_sp", worktreeId: "w1", agentIdentity: "codex", ptyId: "pty_m", incarnationId: "inc_m", tabId: "t_m", leafId: "l_m", connected: true },
          { handle: "term_tr", worktreeId: "w1", agentIdentity: "claude", ptyId: "tr", incarnationId: "1", tabId: "t_tr", leafId: "l_tr", connected: true }
        ]
      }
    }),
    agentList: async () => ({
      ok: true,
      result: { agents: [{ kind: "terminal", agent: "codex", paneKey: "t_m:l_m", worktreeId: "w1", orcaSessionId: "sess_m_1" }] }
    })
  };
  const fakeWs = { key: "ws_1234567890abcdef", worktreeId: "w1", address: { worktree: "id:w1" } };
  await bindTranslator({
    runtimeDir,
    orcaClient: fakeOrcaForUnmanaged,
    workspace: fakeWs,
    caller: secCaller,
    speakerAddress: "term_manual_sp",
    translatorAddress: "term_tr",
    roundId: "rnd_unmanaged",
    questionIds: ["Q1"]
  });
  // Without live snapshot -> unmanaged speaker fails closed
  assert.throws(
    () => resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", translatorSessionRef: "pty:tr:1", roundId: "rnd_unmanaged", questionId: "Q1", userReply: "A" }),
    (err) => err.code === "ERR_TRANSLATOR_SPEAKER_UNVERIFIED"
  );
  // With live snapshot showing SAME session_ref -> passes
  const liveSame = { unmanaged: [{ address: "term_manual_sp", deliverable: true, session_ref: "pty:pty_m:inc_m|sess:sess_m_1" }] };
  assert.equal(
    resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", translatorSessionRef: "pty:tr:1", liveRosterSnapshot: liveSame, roundId: "rnd_unmanaged", questionId: "Q1", userReply: "A" }).speaker_address,
    "term_manual_sp"
  );
  // With live snapshot after /clear (orcaSessionId changed to sess_m_2!) -> REJECTED!
  const liveSwapped = { unmanaged: [{ address: "term_manual_sp", deliverable: true, session_ref: "pty:pty_m:inc_m|sess:sess_m_2" }] };
  assert.throws(
    () => resolveTranslatorRelay({ runtimeDir, translatorAddress: "term_tr", translatorSessionRef: "pty:tr:1", liveRosterSnapshot: liveSwapped, roundId: "rnd_unmanaged", questionId: "Q1", userReply: "A" }),
    (err) => err.code === "ERR_TRANSLATOR_SPEAKER_STALE"
  );

  // Managed speaker: even if roster.json only had spawn-time pure `pty:lead:1` (without `|sess:`),
  // bindTranslator MUST bind host's fresh `live_session_ref` (`pty:lead:1|sess:lead_s1`) so a subsequent `/clear` (`lead_s2`) is caught!
  const rManaged = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));
  rManaged.members.mem_lead.session_ref = "pty:lead:1";
  rManaged.members.mem_tr.session_ref = "pty:tr:1";
  atomicWriteJson(path.join(runtimeDir, "roster.json"), rManaged);
  const fakeOrcaBindLive = {
    terminalList: async () => ({
      ok: true,
      result: {
        terminals: [
          { handle: "term_lead", worktreeId: "w1", agentIdentity: "antigravity", ptyId: "lead", incarnationId: "1", tabId: "t_lead", leafId: "l_lead", connected: true },
          { handle: "term_tr", worktreeId: "w1", agentIdentity: "claude", ptyId: "tr", incarnationId: "1", tabId: "t_tr", leafId: "l_tr", connected: true }
        ]
      }
    }),
    agentList: async () => ({
      ok: true,
      result: {
        agents: [
          { kind: "terminal", agent: "antigravity", worktreeId: "w1", paneKey: "t_lead:l_lead", orcaSessionId: "lead_s1" }
        ]
      }
    })
  };
  const boundLive = await bindTranslator({
    runtimeDir,
    orcaClient: fakeOrcaBindLive,
    workspace: fakeWs,
    caller: secCaller,
    speakerAddress: "term_lead",
    translatorAddress: "term_tr",
    roundId: "rnd_managed_live",
    questionIds: ["Q1"]
  });
  assert.equal(boundLive.speaker_session_ref, "pty:lead:1|sess:lead_s1", "bindTranslator must bind fresh host live_session_ref");
  const liveManagedStale = {
    host_verified: true,
    seats: [
      { current_member: { member_id: "mem_tr", live_on_host: true, live_session_ref: "pty:tr:1" } },
      { current_member: { member_id: "mem_lead", live_on_host: true, live_session_ref: "pty:lead:1|sess:lead_s2_after_clear" } }
    ]
  };
  assert.throws(
    () => resolveTranslatorRelay({
      runtimeDir,
      translatorAddress: "term_tr",
      translatorSessionRef: "pty:tr:1",
      liveRosterSnapshot: liveManagedStale,
      roundId: "rnd_managed_live",
      questionId: "Q1",
      userReply: "A"
    }),
    (err) => err.code === "ERR_TRANSLATOR_SPEAKER_STALE"
  );
});

test("setup works without active secretary, rejects workspace parent-symlink escape, preserves hand-edited files, and refuses third-party link overwrite", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-setup-"));
  const homeDir = path.join(root, "home");
  const wsDir = path.join(root, "proj");
  const outsideDir = path.join(root, "outside-secret");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Symlink proj/.agents -> outsideDir MUST be blocked by setupInit!
  fs.symlinkSync(outsideDir, path.join(wsDir, ".agents"));
  assert.throws(
    () => setupInit({ skillRoot: SKILL_ROOT, homeDir, workspaceRoot: wsDir, scope: "workspace", apply: true }),
    (err) => err.code === "ERR_PROJECT_SECURITY_VIOLATION"
  );
  fs.unlinkSync(path.join(wsDir, ".agents"));

  let modelsCalled = false;
  const doc = await setupDoctor({
    homeDir,
    workspaceRoot: null,
    orcaClient: {
      command: "/fake/orca-ide",
      status: async () => ({ ok: true, result: { app: { running: false } } }),
      agentInstalled: async () => ({ ok: true, result: { agents: [{ id: "codex" }, { id: "antigravity" }] } }),
      execJson: async (args) => {
        if (args.includes("models")) modelsCalled = true;
        return { ok: true, result: {} };
      }
    }
  });
  assert.equal(modelsCalled, false);
  assert.equal(doc.config.initialized, false);

  // Even BEFORE setupInit runs, setupForm must produce a complete fillable markdown table from template defaults!
  const preInitForm = await setupForm({
    skillRoot: SKILL_ROOT,
    homeDir,
    workspaceRoot: null,
    orcaClient: {
      agentInstalled: async () => ({ ok: true, result: { agents: [{ id: "codex", default: true }, { id: "claude" }] } })
    }
  });
  assert.equal(preInitForm.initialized, false);
  assert.equal(preInitForm.used_template_fallback, true);
  assert.ok(preInitForm.roles.length >= 9);
  assert.match(preInitForm.markdown_form, /可填写身份配置表/);
  assert.match(preInitForm.markdown_form, /\| `pm\(主\)` \|/);
  assert.match(preInitForm.markdown_form, /\| `reviewer\(主\)` \|/);
  assert.doesNotMatch(preInitForm.markdown_form, /\| `reviewer\(副\)` \|/, "default template reviewer starts with 1 primary 0 deputy");
  assert.doesNotMatch(preInitForm.markdown_form, /`reviewer` \(`(?:codex|agy)`\)/);
  assert.match(preInitForm.markdown_form, /最少1主0副，可以多副，主角色接管副角色统一汇总报告/);
  assert.match(preInitForm.markdown_form, /快捷填写示例/);

  const preview = setupInit({ skillRoot: SKILL_ROOT, homeDir, scope: "global", apply: false });
  assert.ok(preview.planned_writes.some((p) => p.endsWith("routing.json")));
  assert.deepEqual(preview.planned_writes, [
    path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "manifest.json"),
    path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json"),
    path.join(homeDir, ".agents", "orca-team", "config.json")
  ]);

  const applied = setupInit({ skillRoot: SKILL_ROOT, homeDir, scope: "global", apply: true });
  assert.ok(applied.written.some((p) => p.endsWith("routing.json")));
  assert.ok(applied.written.some((p) => p.endsWith("manifest.json")));
  assert.ok(!fs.existsSync(path.join(homeDir, ".agents", "orca-team", "roles")));
  assert.ok(!fs.existsSync(path.join(homeDir, ".agents", "orca-team", "active_orchestration")));

  const globalRouting = path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const customMarker = JSON.parse(fs.readFileSync(globalRouting, "utf8"));
  customMarker.roles.reviewer.default_skills = ["tdd"];
  fs.writeFileSync(globalRouting, JSON.stringify(customMarker, null, 2));

  const rerun = setupInit({ skillRoot: SKILL_ROOT, homeDir, scope: "global", apply: true });
  assert.ok(rerun.skipped_existing.includes(globalRouting));

  const bound = setupBindSkill({
    homeDir,
    workspaceRoot: wsDir,
    scope: "workspace",
    role: "reviewer",
    addSkills: ["code-review"],
    apply: true
  });
  assert.deepEqual(bound.after_skills, ["tdd", "code-review"]);

  const thirdPartyDir = path.join(homeDir, ".claude", "skills", "orca-team");
  fs.mkdirSync(thirdPartyDir, { recursive: true });
  fs.writeFileSync(path.join(thirdPartyDir, "CUSTOM.txt"), "third party");

  const linked = setupLink({
    skillRoot: SKILL_ROOT,
    homeDir,
    targets: ["claude", "antigravity"],
    apply: true,
    env: {}
  });
  assert.equal(linked.results.find((r) => r.target === "claude" && r.skill === "orca-team").status, "conflict_skipped");
  assert.equal(linked.results.find((r) => r.target === "antigravity" && r.skill === "orca-team").status, "linked");

  // setupForm + setupSetRole: interactive role agent/model/effort configuration & validation
  const form = await setupForm({
    homeDir,
    workspaceRoot: wsDir,
    orcaClient: {
      agentInstalled: async () => ({ ok: true, result: { agents: [{ id: "codex", default: true }, { id: "antigravity" }, { id: "claude" }] } })
    }
  });
  assert.equal(form.initialized, true);
  assert.ok(form.installed_agents.some((a) => a.id === "codex" && a.launch_model === "both"));
  assert.ok(form.roles.some((r) => r.role === "frontend"));

  // Dry-run & apply single-role update with valid model + effort
  const dryRole = setupSetRole({
    homeDir,
    workspaceRoot: wsDir,
    scope: "workspace",
    role: "frontend",
    agent: "codex",
    model: "gpt-6.2-astra",
    effort: "high",
    apply: false
  });
  assert.equal(dryRole.applied, false);
  assert.equal(dryRole.changes[0].after.candidates["codex"].model, "gpt-6.2-astra");
  assert.equal(dryRole.changes[0].after.candidates["codex"].effort, "high");

  const appliedRole = setupSetRole({
    homeDir,
    workspaceRoot: wsDir,
    scope: "workspace",
    role: "frontend",
    agent: "codex",
    model: "gpt-6.2-astra",
    effort: "high",
    apply: true
  });
  assert.equal(appliedRole.applied, true);

  // Changing agent without passing new effort MUST drop stale effort automatically!
  const switchedAgent = setupSetRole({
    homeDir,
    workspaceRoot: wsDir,
    scope: "workspace",
    role: "frontend",
    candidateId: "codex",
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    apply: true
  });
  assert.equal(switchedAgent.changes[0].after.candidates["codex"].effort, undefined);

  // Effort without model MUST be rejected by capability validation!
  assert.throws(
    () => setupSetRole({
      homeDir,
      workspaceRoot: wsDir,
      scope: "workspace",
      role: "backend",
      agent: "codex",
      model: "default",
      effort: "high",
      apply: true
    }),
    (err) => err.code === "ERR_UNSUPPORTED_EFFORT"
  );

  // Unsupported --model on no-model agent (e.g. aider) MUST be rejected!
  assert.throws(
    () => setupSetRole({
      homeDir,
      workspaceRoot: wsDir,
      scope: "workspace",
      role: "searcher",
      agent: "aider",
      model: "gpt-6.2-astra",
      apply: true
    }),
    (err) => err.code === "ERR_UNSUPPORTED_MODEL"
  );

  // Batch roles update preserves untouched roles and default_skills!
  const batchApplied = setupSetRole({
    homeDir,
    workspaceRoot: wsDir,
    scope: "workspace",
    batchRoles: {
      backend: { agent: "claude", model: "deepseek-v4.1-flash", effort: "high" },
      reviewer: {
        default_dual_review: { lead: "agy", participants: ["agy", "codex"] },
        candidates: {
          "agy": { agent: "antigravity", model: "gemini-4-neon-xhigh" },
          "codex": { agent: "codex", model: "gpt-6.2-astra", effort: "max" }
        }
      }
    },
    apply: true
  });
  assert.equal(batchApplied.changes.length, 2);
  const wsRoutingAfter = JSON.parse(fs.readFileSync(path.join(wsDir, ".agents", "orca-team", "orchestrations", "default", "routing.json"), "utf8"));
  assert.deepEqual(wsRoutingAfter.roles.reviewer.default_skills, ["tdd", "code-review"], "must preserve existing default_skills");
  assert.equal(wsRoutingAfter.roles.backend.candidates["codex"].agent, "claude");
  assert.equal(wsRoutingAfter.roles.backend.candidates["codex"].model, "deepseek-v4.1-flash");

  // Default activation follows the selected pack, not the type of project.
  const kickoff = await buildKickoffPlan({
    skillRoot: SKILL_ROOT,
    homeDir,
    workspaceRoot: wsDir,
    orcaClient: {
      agentInstalled: async () => ({ ok: true, result: { agents: [{ id: "codex", default: true }, { id: "antigravity" }, { id: "claude" }] } })
    }
  });
  assert.deepEqual(kickoff.default_active_roles, []);
  assert.ok(kickoff.on_demand_roles.some((r) => r.role === "pm"));
  assert.ok(kickoff.on_demand_roles.some((r) => r.role === "reviewer"));
  assert.match(kickoff.markdown_plan, /开工前团队模式与 Agent 工具确认表/);
  assert.ok(kickoff.on_demand_roles.some(role => role.role === "frontend"));
  assert.ok(kickoff.on_demand_roles.some(role => role.role === "backend"));
});

test("orca-team.mjs CLI executes packet parse and rejects path-traversal packet_id", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-cli-bin-"));
  const pktFile = path.join(root, "p.txt");
  fs.writeFileSync(pktFile, "schema: orca-team/packet/v1\nkind: skill_check\npacket_id: pkt_cli_1\nactive_skills_mode: append\nactive_skills: [\"tdd\"]\n\nCheck skill tdd.");
  const out = execFileSync(process.execPath, [CLI_SCRIPT, "packet", "parse", "--file", pktFile, "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.header.packet_id, "pkt_cli_1");

  // Path traversal packet_id rejected!
  const badPkt = path.join(root, "bad.txt");
  fs.writeFileSync(badPkt, "schema: orca-team/packet/v1\nkind: skill_check\npacket_id: ../escape\n\nhi");
  assert.throws(() => execFileSync(process.execPath, [CLI_SCRIPT, "packet", "parse", "--file", badPkt, "--json"], { stdio: "pipe" }));
});

test("skill discovery includes Cursor and OpenCode without duplicating shared directories", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-skill-scan-"));
  for (const dir of [".cursor/skills", ".config/opencode/skills", ".agents/skills", ".gemini/skills"]) {
    const skill = path.join(homeDir, dir, "sample");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# sample");
  }
  const locations = scanLocalSkillCandidates(homeDir, null, {}).sample.locations;
  assert.deepEqual(locations.map(item => item.scope).sort(), ["antigravity", "cursor", "opencode", "shared"]);
  const workspace = path.join(homeDir, "project");
  fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
  fs.symlinkSync(path.join(homeDir, ".agents", "skills"), path.join(workspace, ".agents", "skills"), "dir");
  assert.deepEqual(scanLocalSkillCandidates(homeDir, workspace, {}).sample.locations, locations);
  assert.deepEqual(scanLocalSkillCandidates(homeDir, homeDir, {}).sample.locations, locations);
});

test("CLI pack selection accepts --key=value, rejects incorrect flags and works without an Orca host", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-pack-cli-"));
  const workspaceRoot = path.join(homeDir, "project");
  fs.mkdirSync(workspaceRoot);
  const run = argv => runCommand(argv, { homeDir });
  await assert.rejects(run(["setup", "pack", "use", "mattpocock", "--global"]), { code: "ERR_PACK_NOT_CONFIGURED" });
  await run(["setup", "init", "--scope=global", "--pack=default", "--apply"]);
  await run(["setup", "init", "--scope=global", "--pack=mattpocock", "--apply"]);
  await run(["setup", "pack", "use", "mattpocock", "--global"]);
  await run(["setup", "pack", "use", "default", "--workspace=" + workspaceRoot]);
  const list = await run(["setup", "pack", "list", "--workspace", workspaceRoot, "--json"]);
  assert.equal(list.workspace_pack, "default");
  assert.equal(list.global_pack, "mattpocock");
  assert.deepEqual(list.configured_packs, ["default", "mattpocock"]);
  for (const args of [["status", "--bogus"], ["setup", "pack", "list", "--path=x"],
    ["mail", "quick-send", "--write-claim-id=invalid"], ["packet", "parse", "--require-ack"]]) {
    await assert.rejects(run(args), { code: "ERR_UNKNOWN_FLAG" });
  }
  await assert.rejects(run(["setup", "pack", "use"]), { code: "ERR_MISSING_ARG" });
  await assert.rejects(run(["packet", "parse", "--file"]), { code: "ERR_MISSING_ARG" });
  const globalFile = path.join(homeDir, ".agents", "orca-team", "config.json");
  const before = fs.readFileSync(globalFile, "utf8");
  for (const args of [["list"], ["use", "default"]]) {
    for (const flag of ["--repo-id=x", "--repo-id", "--worktree=active", "--worktree", "--main-worktree", "--main-worktree=no"]) {
      await assert.rejects(run(["setup", "pack", ...args, flag]), { code: "ERR_UNKNOWN_FLAG" });
    }
    await assert.rejects(run(["--json", "setup", "pack", ...args, "--workspace"]), { code: "ERR_MISSING_ARG" });
    for (const flag of ["--workspace=", "--workspace=   "]) {
      await assert.rejects(run(["setup", "pack", ...args, flag]), { code: "ERR_MISSING_ARG" });
    }
  }
  assert.equal(fs.readFileSync(globalFile, "utf8"), before);
});

function makeCommandTeam(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-command-team-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  const runtimeDir = path.join(root, "runtime");
  fs.mkdirSync(workspaceRoot);
  setupInit({ skillRoot: SKILL_ROOT, homeDir, packId: "default", apply: true });
  setupInit({ skillRoot: SKILL_ROOT, homeDir, packId: "mattpocock", apply: true });
  const worktreeId = "test::" + workspaceRoot;
  const workspace = { key: "ws_test", worktreeId, workspaceRoot, hostId: "host_test",
    address: { environment: "local", worktree: "id:" + worktreeId } };
  const terminal = (handle, agent) => ({ handle, agentIdentity: agent, worktreeId, worktreePath: workspaceRoot,
    executionHostId: workspace.hostId, ptyId: "pty_" + handle, incarnationId: "inc_" + handle,
    paneKey: "pane_" + handle, tabId: "tab_" + handle, leafId: "leaf_" + handle, connected: true });
  const terminals = [terminal("term_sec", "codex")];
  const calls = { launches: [], messages: [], hold: false };
  const ok = result => ({ ok: true, result });
  const orcaClient = {
    agentList: async () => ok({ agents: [] }),
    terminalList: async () => ok({ terminals }),
    terminalShow: async handle => ok({ terminal: terminals.find(term => term.handle === handle) }),
    launchAgent: async options => {
      calls.launches.push(options);
      const next = terminal("term_" + calls.launches.length, options.agent);
      terminals.push(next);
      return ok({ worktreeId, operationId: "op_" + next.handle,
        outcome: { kind: "terminal", handle: next.handle, paneKey: next.paneKey },
        receipt: { mode: "terminal", detail: "explicit" }, prompt: { outcome: "handed-to-terminal" } });
    },
    renameMember: async ({ handle, title }) => ok({ rename: { handle, title, tabId: "tab_" + handle } }),
    inbox: async ({ terminal }) => ok({ messages: calls.messages.filter(message => message.to === terminal) }),
    replyMail: async ({ msgId, bodyFile }) => {
      const original = calls.messages.find(message => message.id === msgId);
      const id = "reply_" + msgId;
      calls.messages.push({ id, to: original.from, body: fs.readFileSync(bodyFile, "utf8") });
      return ok({ messageId: id });
    },
    sendMail: async ({ to, bodyFile, type, subject }) => {
      const id = "msg_" + (calls.messages.length + 1);
      calls.messages.push({ id, to, type, subject, body: fs.readFileSync(bodyFile, "utf8") });
      return ok({ messageId: id, warnings: calls.hold ? [{ code: "recipient_delivery_held" }] : [] });
    }
  };
  const caller = { address: "term_sec", terminalHandle: "term_sec", sessionRef: "term:term_sec", surface: "terminal", agent: "codex" };
  const context = { runtimeDir, workspace, orcaClient, caller };
  secretaryBind(context);
  const confirm = (packId = null, phase = "all") => {
    for (const pid of packId ? [packId] : ["default", "mattpocock"]) {
      const eff = loadEffectiveConfig({ homeDir, workspaceRoot: workspace.workspaceRoot, packId: pid, allowUninitialized: true });
      confirmKickoffSchedule({ runtimeDir, caller, effective: eff, pack: eff.pack, phase, note: "fixture-confirmed" });
    }
  };
  confirm();
  const run = (argv, as = caller) => runCommand(argv, { homeDir, context: { ...context, caller: as } });
  const addManualTerminal = handle => terminals.push(terminal(handle, "codex"));
  return { calls, run, confirm, context, runtimeDir, root, homeDir, addManualTerminal };
}

test("an explicit round, a one-command pack and a config-based round coexist without rewriting routing", async t => {
  const { run, confirm, homeDir, calls } = makeCommandTeam(t);
  const file = path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const configFile = path.join(homeDir, ".agents", "orca-team", "config.json");
  const routing = fs.readFileSync(file, "utf8");
  const configBefore = fs.readFileSync(configFile, "utf8");
  const first = await run(["round", "start", "--pack=mattpocock", "--title", "访谈轮"]);
  assert.equal(first.round.title, "访谈轮");
  assert.equal(first.round.pack_source, "round");
  assert.equal(first.round.pack_id, "mattpocock");
  confirm("mattpocock");
  const opened = await run(["secretary", "open", "--role=grill"]);
  assert.equal(opened.pack_id, "mattpocock");
  assert.equal(opened.round_id, first.round.round_id);
  assert.equal(opened.session_log_path, first.session_log_path);
  await assert.rejects(run(["secretary", "open", "--pack=default", "--role=grill"]),
    err => err.code === "ERR_ROLE_NOT_IN_PACK" && err.message.includes("round start --pack"));
  assert.equal(calls.launches.length, 1);

  const once = await run(["secretary", "open", "--pack=default", "--role=merge"]);
  assert.equal(once.pack_id, "default");
  assert.equal(once.round_id, first.round.round_id);
  assert.equal((await run(["status"])).active_pack, "mattpocock");
  assert.equal((await run(["status", "--pack=default"])).active_pack, "default");
  const plan = await run(["roster", "kickoff-plan"]);
  assert.equal(plan.round_id, first.round.round_id);
  assert.equal(plan.active_pack, "mattpocock");
  assert.match(plan.markdown_plan, /访谈轮/);
  const target = opened.opened[0].member.member_id;
  await run(["dispatch", "--to", target, "--body=Read for the interview"]);
  assert.ok(calls.messages.at(-1).body.includes("orchestration_id: mattpocock\n"));
  await run(["dispatch", "--pack=default", "--to", target, "--body=Read a second brief"]);
  assert.ok(calls.messages.at(-1).body.includes("orchestration_id: default\n"));
  await assert.rejects(run(["packet", "build", "--pack=default", "--orchestration-id=mattpocock", "--body=Read"]),
    { code: "ERR_INVALID_ARG" });

  const second = await run(["round", "start", "--title=配置轮"]);
  assert.equal(second.round.pack_source, "config");
  assert.equal(second.round.pack_id, "default");
  assert.notEqual(second.session_log_path, first.session_log_path);
  const history = await run(["round", "list"]);
  assert.equal(history.active_round_id, second.round.round_id);
  assert.ok(history.rounds.find(item => item.round_id === first.round.round_id).ended_at);
  assert.equal(history.rounds.find(item => item.round_id === second.round.round_id).ended_at, null);
  assert.equal(fs.readFileSync(file, "utf8"), routing);
  assert.equal(fs.readFileSync(configFile, "utf8"), configBefore);
  const config = JSON.parse(configBefore);
  config.disabled_orchestrations = ["mattpocock"];
  fs.writeFileSync(configFile, JSON.stringify(config));
  await assert.rejects(run(["round", "start", "--pack=mattpocock"]), { code: "ERR_ORCHESTRATION_DISABLED" });
  assert.equal((await run(["round", "list"])).active_round_id, second.round.round_id);
});

test("mail, dispatch and manual labels match the same merge seat under either pack's spelling", async t => {
  for (const [from, to, oldRole, newRole] of [
    ["default", "mattpocock", "merge", "merger"],
    ["mattpocock", "default", "merger", "merge"]
  ]) {
    const { run, calls, addManualTerminal } = makeCommandTeam(t);
    await run(["setup", "pack", "use", from]);
    const [original] = (await run(["secretary", "open", "--role", oldRole])).opened;
    await run(["setup", "pack", "use", to]);
    const mail = role => run(["mail", "quick-send", "--to", role, "--subject=检查", "--body=请核对"]);
    for (const selector of [oldRole, newRole]) {
      assert.equal((await mail(selector)).to, original.member.address);
      await run(["dispatch", "--to", selector, "--to-role", newRole, "--body=Inspect the change"]);
      assert.equal(calls.messages.at(-1).to, original.member.address);
      assert.ok(calls.messages.at(-1).body.split("\n").includes("to_role: " + newRole));
    }
    await assert.rejects(run(["dispatch", "--to", original.member.address, "--to-role=backend", "--body=Inspect"]),
      { code: "ERR_PACKET_RECIPIENT_MISMATCH" });
    addManualTerminal("term_manual");
    const label = await run(["roster", "label-unmanaged", "--address=term_manual", "--role", oldRole]);
    assert.equal(label.role, newRole);
    for (const selector of [oldRole, newRole]) {
      await assert.rejects(mail(selector), { code: "ERR_AMBIGUOUS_RECIPIENT" });
    }
    assert.equal((await mail(original.member.member_id)).to, original.member.address);
    assert.equal((await mail("term_manual")).to, "term_manual");
  }
});

test("changing rounds preserves the issuing seat's claim, packet and delegation policy", async t => {
  const { run, confirm, calls } = makeCommandTeam(t);
  const asCaller = member => ({ address: member.address, terminalHandle: member.terminal_handle, sessionRef: member.session_ref });
  const open = async role => (await run(["secretary", "open", "--role", role, "--task=feature"])).opened[0];
  const primary = await open("pm");
  const co = await open("pm");
  await run(["round", "start", "--pack=mattpocock"]);
  confirm("mattpocock");
  const delegation = await run(["pm", "delegate", "--task=feature", "--seat", co.seat.seat_id], asCaller(primary.member));
  assert.deepEqual(delegation.delegated_seat_ids, [co.seat.seat_id]);
  const design = await open("grill");
  const writer = await open("prototype");
  const issuer = asCaller(design.member);
  await run(["round", "start", "--pack=default"]);
  const to = ["--to", writer.member.member_id, "--task=feature"];
  const claim = await run(["claim", "acquire", ...to, "--packet-id=design_spec", "--path=docs/spec.md"], issuer);
  assert.equal(claim.pack_id, "mattpocock");
  assert.equal(claim.claim_scope_kind, "design_artifacts");
  const packet = await run(["packet", "build", "--write-claim-id=design_spec", "--body=Write the spec"], issuer);
  assert.equal(packet.orchestration.id, "mattpocock");
  const sent = await run(["dispatch", ...to, "--packet-id=design_ui", "--path=prototypes/ui.md", "--body=Sketch the UI"], issuer);
  assert.equal(sent.write_claim_id, "design_ui");
  assert.match(calls.messages.at(-1).body, /^orchestration_id: mattpocock$/m);
  assert.equal((await run(["status"])).active_pack, "default");
});

test("ordinary mail and the receipt parser recognize the same leading control block", async t => {
  const { run, calls } = makeCommandTeam(t);
  await run(["secretary", "open", "--role=backend"]);
  const send = body => run(["mail", "quick-send", "--to=backend", "--subject=Review", "--body", body]);
  for (const header of ["write_claim_id: example", 'write_scope: ["docs"]', "in_reply_to_packet: review\r\nphase: completed"]) {
    await assert.rejects(send(" \r\n\t  " + header + "\r\n\r\n正文"), { code: "ERR_LIGHT_MAIL_CONTROL" });
  }
  assert.equal(calls.messages.length, 0);
  const explanation = "字段示例如下：\n\nwrite_claim_id: example";
  await send(explanation);
  assert.ok(calls.messages[0].body.startsWith(ENVELOPE_BANNER));
  assert.equal(extractInnerBody(calls.messages[0].body), explanation);
  const files = "file: client.js\nfile: server.js";
  assert.throws(() => parseStructuredReply(files), { code: "ERR_PACKET_DUPLICATE_KEY" });
  await send(files);
  assert.ok(calls.messages[1].body.startsWith(ENVELOPE_BANNER));
  assert.equal(extractInnerBody(calls.messages[1].body), files);
  await assert.rejects(send("\t " + files + "\nwrite_claim_id: example"), { code: "ERR_LIGHT_MAIL_CONTROL" });
  await assert.rejects(send('\twrite_scope: ["docs"]\nwrite_scope: []'), { code: "ERR_LIGHT_MAIL_CONTROL" });
  assert.equal(calls.messages.length, 2);
});

test("secretary open launches standby and forwards exact text; lightweight mail and status cannot create claims", async t => {
  const { calls, run, runtimeDir, root } = makeCommandTeam(t);
  const body = "  用户的原话：不要重写。\r\n\n第二行 \"quoted\"  \n";
  const file = path.join(root, "request.txt");
  fs.writeFileSync(file, body);
  const result = await run(["secretary", "open", "--role=pm", "--task", "task1", "--forward-file", file]);
  assert.equal(result.summary, "已开启并已投递");
  assert.equal(result.opened_count, 1);
  assert.equal(result.delivered_count, 1);
  assert.equal(calls.launches.length, 1);
  assert.ok(!calls.launches[0].prompt.includes("用户的原话"));
  assert.ok(calls.launches[0].prompt.split("\n").length <= 6);
  assert.ok(calls.messages[0].body.startsWith(ENVELOPE_BANNER));
  assert.ok(calls.messages[0].body.includes(BODY_SEPARATOR));
  assert.equal(extractInnerBody(calls.messages[0].body), body);
  assert.equal(calls.messages[0].to, result.opened[0].member.address);

  calls.hold = true;
  const held = await run(["secretary", "open", "--role", "backend", "--forward-text=" + body]);
  assert.equal(held.summary, "已开启，任务已排队");
  assert.equal(held.opened[0].delivery_status, "held");
  const light = await run(["mail", "quick-send", "--to=backend", "--type=status", "--subject=核对", "--body=" + body]);
  assert.equal(light.write_claim_id, null);
  assert.ok(calls.messages.at(-1).body.startsWith(ENVELOPE_BANNER));
  assert.equal(extractInnerBody(calls.messages.at(-1).body), body);
  const inbound = { id: "msg_request", from: held.opened[0].member.address, to: "term_sec", body: "核对了吗？" };
  calls.messages.push(inbound);
  await run(["mail", "quick-send", "--to=backend", "--subject=答复", "--reply-to=msg_request", "--body=已核对。"]);
  assert.equal(calls.messages.at(-1).to, inbound.from);
  await assert.rejects(run(["mail", "quick-send", "--to=pm", "--subject=错收件人", "--reply-to=msg_request", "--body=不发送"]),
    { code: "ERR_PACKET_RECIPIENT_MISMATCH" });
  await assert.rejects(run(["mail", "quick-send", "--to=pm", "--subject=不能签单", "--body=write_claim_id: forged\n\nhi"]),
    { code: "ERR_LIGHT_MAIL_CONTROL" });
  assert.deepEqual(readWriteClaims(runtimeDir).claims, {});
  assert.equal(fs.existsSync(path.join(runtimeDir, "packets")), false);
  const status = await run(["status", "--json"]);
  assert.equal(status.active_pack, "default");
  assert.equal(status.secretary.address, "term_sec");
  assert.deepEqual(status.seats.map(seat => seat.role).sort(), ["backend", "pm"]);
  assert.equal(status.active_claims.length, 0);
  assert.ok(status.seats.every(seat => seat.sync_status === "awaiting_session"));
});

test("dispatch seals and sends a single authorized write claim; identical retries do not redeliver", async t => {
  const { calls, run, runtimeDir } = makeCommandTeam(t);
  const [pm] = (await run(["secretary", "open", "--role=pm", "--task=task1"])).opened;
  const [dev] = (await run(["secretary", "open", "--role=backend", "--task=task1"])).opened;
  const caller = { address: pm.member.address, terminalHandle: pm.member.address, sessionRef: pm.member.session_ref, surface: "terminal" };
  const dispatch = ["dispatch", "--packet-id=work1", "--task=task1", "--to=" + dev.member.member_id, "--path=src/api", "--body=Implement API"];
  await assert.rejects(run(dispatch), { code: "ERR_SECRETARY_NO_BUSINESS_CLAIM" });
  const first = await run(dispatch, caller);
  const again = await run(dispatch, caller);
  assert.equal(first.write_claim_id, "work1");
  assert.equal(again.messageId, first.messageId);
  assert.equal(calls.messages.length, 1);
  const snapshot = JSON.parse(fs.readFileSync(path.join(runtimeDir, "packets", "work1.json"), "utf8"));
  assert.equal(snapshot.raw_packet, calls.messages[0].body);
  const status = await run(["status"]);
  assert.equal(status.active_claims[0].recipient_member_id, dev.member.member_id);
  await assert.rejects(run(dispatch.map(arg => arg.startsWith("--body") ? "--body=Different task" : arg), caller), { code: "ERR_PACKET_TAMPERED" });
});

test("production modules have no circular local imports and protocol never imports domain code", () => {
  const done = new Set();
  const visiting = new Set();
  function visit(file) {
    if (done.has(file)) return;
    assert.ok(!visiting.has(file), "circular import: " + [...visiting, file].join(" -> "));
    visiting.add(file);
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(/\b(?:from\s*|import\s*)["'](\.[^"']+\.mjs)["']/g)) {
      const target = path.resolve(path.dirname(file), match[1]);
      if (file.includes(path.sep + "protocol" + path.sep)) {
        assert.ok(!target.includes(path.sep + "domain" + path.sep), "protocol depends on domain: " + target);
      }
      visit(target);
    }
    visiting.delete(file);
    done.add(file);
  }
  visit(CLI_SCRIPT);
  visit(path.join(SKILL_ROOT, "lib", "packet.mjs"));
});

test("multi-candidate interviews require a unique lead before any window opens; mattpocock rejects two PMs", async t => {
  const { calls, run, confirm, homeDir } = makeCommandTeam(t);
  await run(["setup", "pack", "use", "mattpocock", "--global"]);
  setupSetRole({ homeDir, role: "grill", candidateId: "second", agent: "claude", apply: true });
  confirm("mattpocock");
  const request = ["secretary", "open", "--role=grill", "--candidate=codex", "--candidate=second"];
  await assert.rejects(run(request), { code: "ERR_MISSING_LEAD" });
  await assert.rejects(run(["secretary", "open", "--role=pm", "--count=2"]), { code: "ERR_SINGLE_PM_ONLY" });
  assert.equal(calls.launches.length, 0);
  const { opened } = await run([...request, "--lead=second"]);
  assert.deepEqual(opened.map(item => item.seat.seat_role_tier), ["member", "lead"]);
  assert.equal(calls.messages.length, 0);
});

test("bulk role settings reject conflicting aliases before updating the routing file", async t => {
  const { root, homeDir, run } = makeCommandTeam(t);
  const file = path.join(root, "roles.json");
  const routing = path.join(homeDir, ".agents", "orca-team", "orchestrations", "default", "routing.json");
  const before = fs.readFileSync(routing, "utf8");
  const apply = () => run(["setup", "set-role", "--from-json", file, "--apply"]);
  for (const roles of [{ merge: { agent: "claude" }, merger: { agent: "codex" } },
    { secretary: { enabled: true }, router: { enabled: false } }]) {
    fs.writeFileSync(file, JSON.stringify({ roles }));
    await assert.rejects(apply(), { code: "ERR_ROLE_ALIAS_CONFLICT" });
    assert.equal(fs.readFileSync(routing, "utf8"), before);
  }
  fs.writeFileSync(file, JSON.stringify({ merge: { enabled: true }, merger: { enabled: true } }));
  assert.equal((await apply()).changes.length, 1);
});

test("reserved dispatches can be sealed only by an authorized sender in either CLI", async t => {
  const { run, context, runtimeDir } = makeCommandTeam(t);
  const [pm] = (await run(["secretary", "open", "--role=pm", "--task=api"])).opened;
  const [dev] = (await run(["secretary", "open", "--role=backend", "--task=api"])).opened;
  const caller = { address: pm.member.address, terminalHandle: pm.member.address, sessionRef: pm.member.session_ref };
  for (const command of [["packet", "build"], ["dispatch"]]) {
    const packetId = "reserved_" + command[0];
    acquireWriteClaim({ ...context, workspaceRoot: context.workspace.workspaceRoot, caller, packetId,
      to: dev.member.member_id, taskId: "api", paths: [command[0] + ".mjs"] });
    const args = [...command, "--packet-id", packetId, "--write-claim-id", packetId, "--body=Build the requested change"];
    await assert.rejects(run(args), { code: "ERR_SECRETARY_NO_BUSINESS_CLAIM" });
    await assert.rejects(run(["packet", "build", "--packet-id", packetId, "--body=Read only"]), { code: "ERR_CLAIM_PACKET_MISMATCH" });
    assert.equal(fs.existsSync(path.join(runtimeDir, "packets", packetId + ".json")), false);
    assert.equal((await run(args, caller)).packet_id, packetId);
    assert.ok(fs.existsSync(path.join(runtimeDir, "packets", packetId + ".json")));
  }
});

test("a reserved primary PM prevents a legacy PM from sealing or sending its earlier write claims", async t => {
  const { context, run, root, runtimeDir, calls } = makeCommandTeam(t);
  const pm = await spawnMember({ ...context, role: "pm", taskId: "api", candidate: { agent: "codex" } });
  assert.equal(pm.seat.seat_role_tier, null);
  const [writer] = (await run(["secretary", "open", "--role=backend", "--task=api"])).opened;
  const caller = { address: pm.member.address, terminalHandle: pm.member.address, sessionRef: pm.member.session_ref };
  for (const packetId of ["sealed", "draft"]) {
    acquireWriteClaim({ ...context, workspaceRoot: context.workspace.workspaceRoot, caller,
      to: writer.member.member_id, taskId: "api", packetId, paths: [packetId + ".mjs"] });
  }
  const build = id => ["packet", "build", "--write-claim-id", id, "--body=Implement the change"];
  const file = path.join(root, "sealed.txt");
  await run([...build("sealed"), "--out", file], caller);
  beginPendingOp(runtimeDir, { op_id: "opening", kind: "member_spawn", role: "pm",
    task_id: "api", seat_id: "seat_new_pm", seat_role_tier: "primary" });
  await assert.rejects(run(build("draft"), caller), { code: "ERR_CO_PM_READONLY" });
  await assert.rejects(run(["mail", "send", "--packet-file", file], caller), { code: "ERR_CO_PM_READONLY" });
  assert.equal(fs.existsSync(path.join(runtimeDir, "packets", "draft.json")), false);
  assert.equal(calls.messages.length, 0);
});

test("invalid mail arguments leave the write path and delivery stage available for a corrected request", async t => {
  const { run, calls, root, runtimeDir } = makeCommandTeam(t);
  const [pm] = (await run(["secretary", "open", "--role=pm", "--task=api"])).opened;
  const [writer] = (await run(["secretary", "open", "--role=backend", "--task=api"])).opened;
  const caller = { address: pm.member.address, terminalHandle: pm.member.address, sessionRef: pm.member.session_ref };
  const args = ["dispatch", "--packet-id=change", "--path=src", "--task=api", "--to=backend", "--body=Implement the change"];
  for (const type of ["heartbeat", "worker_done", "invalid", ""]) {
    await assert.rejects(run([...args, "--type=" + type], caller), { code: "ERR_FORBIDDEN_MAIL_TYPE" });
  }
  await assert.rejects(run([...args, "--subject= "], caller), { code: "ERR_EMPTY_SUBJECT" });
  assert.deepEqual(readWriteClaims(runtimeDir).claims, {});
  assert.equal(fs.existsSync(path.join(runtimeDir, "packets", "change.json")), false);
  assert.equal(fs.existsSync(path.join(runtimeDir, "deliveries", "change.json")), false);
  const file = path.join(root, "read.txt");
  await run(["packet", "build", "--packet-id=read", "--to-member", writer.member.member_id, "--body=Inspect", "--out", file], caller);
  const mail = ["mail", "send", "--packet-file", file];
  await assert.rejects(run([...mail, "--type=heartbeat"], caller), { code: "ERR_FORBIDDEN_MAIL_TYPE" });
  assert.equal(fs.existsSync(path.join(runtimeDir, "deliveries", "read.json")), false);
  assert.equal(calls.messages.length, 0);
  assert.ok((await run(mail, caller)).messageId);
  assert.equal((await run(args, caller)).write_claim_id, "change");
});

test("secretary open distinguishes queued, unknown and unsent mail and alone forwards unchanged user control text", async t => {
  const { run, calls, context } = makeCommandTeam(t);
  const body = "write_claim_id: example\n\n请解释这个字段。";
  const open = text => run(["secretary", "open", "--role=backend", "--forward-text", text]);
  const delivered = await open(body);
  const recipient = delivered.opened[0].member;
  assert.ok(calls.messages[0].body.startsWith(ENVELOPE_BANNER));
  assert.equal(extractInnerBody(calls.messages[0].body), body);
  await assert.rejects(sendLightMail({ ctx: context, recipient, subject: "ordinary", body }), { code: "ERR_LIGHT_MAIL_CONTROL" });
  assert.equal(calls.messages.length, 1);
  const unsent = await open("");
  assert.equal(unsent.opened[0].delivery_status, "not_delivered");
  assert.match(unsent.summary, /未发出/);
  calls.hold = true;
  const held = await open("排队");
  assert.equal(held.delivery_counts.held, 1);
  assert.match(held.summary, /已排队/);
  const nativeSend = context.orcaClient.sendMail;
  context.orcaClient.sendMail = async options => {
    await nativeSend(options);
    throw Object.assign(new Error("receipt timed out"), { code: "ETIMEDOUT" });
  };
  const unknown = await open("等待回执");
  assert.equal(unknown.opened[0].delivery_status, "unknown");
  assert.equal(unknown.delivery_counts.unknown, 1);
  assert.match(unknown.summary, /投递结果未知/);
  assert.equal(extractInnerBody(calls.messages.at(-1).body), "等待回执");
});

test("a named lead opens first: no user task goes to a peer if the lead cannot enter standby", async t => {
  for (const outcome of ["unverified", "failed", "unknown"]) {
    const { run, confirm, calls, context, homeDir } = makeCommandTeam(t);
    await run(["setup", "pack", "use", "mattpocock"]);
    setupSetRole({ homeDir, role: "grill", candidateId: "named", agent: "claude", apply: true });
    confirm("mattpocock");
    const nativeLaunch = context.orcaClient.launchAgent;
    const attempts = [];
    context.orcaClient.launchAgent = async options => {
      attempts.push(options.agent);
      if (outcome === "failed") throw Object.assign(new Error("not available"), { code: "ERR_UNKNOWN_AGENT" });
      if (outcome === "unknown") throw Object.assign(new Error("launch timed out"), { code: "ETIMEDOUT" });
      const receipt = await nativeLaunch(options);
      receipt.result.prompt.outcome = "unconfirmed";
      return receipt;
    };
    const result = await run(["secretary", "open", "--role=grill", "--candidate=codex", "--candidate=named",
      "--lead=named", "--forward-text=请给我第一组问题"]);
    assert.deepEqual(attempts, ["claude"]);
    assert.equal(result.opened_count, 0);
    assert.equal(result[outcome].length, 1);
    assert.equal(result.not_attempted_count, 1);
    assert.equal(result.lead_status, outcome);
    assert.match(result.summary, /主责.*未转发任务/);
    assert.equal(calls.messages.length, 0);
    if (outcome === "unverified") {
      assert.equal(result.unverified[0].details.member.status, "unverified");
      assert.equal(result.failed.length, 0);
    }
  }
});

test("open respects the pack's roles and the primary seat reserved during handoff", async t => {
  const { run, confirm, context, calls, homeDir } = makeCommandTeam(t);
  for (const role of ["grill", "prototype"]) {
    await assert.rejects(run(["secretary", "open", "--role", role]), { code: "ERR_ROLE_NOT_IN_PACK" });
  }
  assert.equal(calls.launches.length, 0);
  setupSetRole({ homeDir, role: "editor", candidateId: "special", agent: "codex", setDefault: true, apply: true });
  confirm("default");
  assert.equal((await run(["secretary", "open", "--role=editor"])).opened[0].member.role, "editor");
  const openPm = task => run(["secretary", "open", "--role=pm", "--task", task]);
  const [primary] = (await openPm("api")).opened;
  prepareHandoff({ ...context, seatId: primary.seat.seat_id, reason: "context full" });
  assert.equal((await openPm("api")).opened[0].seat.seat_role_tier, "co");
  assert.equal((await openPm("other")).opened[0].seat.seat_role_tier, "primary");
});

test("v2.1 explicit pack flags cannot borrow another pack's claim or delegation policy", async t => {
  const { run, confirm } = makeCommandTeam(t);
  const as = ({ member }) => ({ address: member.address, terminalHandle: member.terminal_handle, sessionRef: member.session_ref });
  const open = async role => (await run(["secretary", "open", "--role", role, "--task=feature"])).opened[0];
  await open("pm");
  const co = await open("pm");
  const writer = await open("backend");
  const to = ["--task=feature", "--to", writer.member.member_id];
  for (const args of [
    ["claim", "acquire", "--pack=mattpocock", "--packet-id=escape_claim", "--path=src/claim"],
    ["dispatch", "--pack=mattpocock", "--packet-id=escape_dispatch_pack", "--path=src/dispatch_pack", "--body=Implement"],
    ["dispatch", "--orchestration-id=mattpocock", "--packet-id=escape_dispatch", "--path=src/dispatch", "--body=Implement"]
  ]) await assert.rejects(run([...args, ...to], as(co)), { code: "ERR_UNAUTHORIZED" });
  await run(["round", "start", "--pack=mattpocock"]);
  confirm("mattpocock");
  const single = await open("pm");
  await assert.rejects(run(["pm", "delegate", "--pack=default", "--task=feature", "--seat", co.seat.seat_id], as(single)),
    { code: "ERR_UNAUTHORIZED" });
});

test("v2.1 review start follows the active round pack and explicit pack override", async t => {
  const { run, confirm } = makeCommandTeam(t);
  await run(["round", "start", "--pack=mattpocock"]);
  confirm("mattpocock");
  const current = (await run(["secretary", "open", "--role=merge"])).opened[0];
  const round = await run(["review", "start", "--role=merge"]);
  assert.equal(round.role, "merger");
  assert.equal(round.participant_details.codex.member_id, current.member.member_id);
  const old = (await run(["secretary", "open", "--role=merger", "--pack=default"])).opened[0];
  const explicit = await run(["review", "start", "--role=merger", "--pack=default"]);
  assert.equal(explicit.role, "merge");
  assert.equal(explicit.participant_details.codex.member_id, old.member.member_id);
});

test("v2.1 ledger filesystem failure preserves an opened window and forwards the task", async t => {
  const { run, confirm, runtimeDir, calls } = makeCommandTeam(t);
  const initial = await run(["round", "start"]);
  confirm("default");
  fs.unlinkSync(initial.session_log_path);
  fs.mkdirSync(initial.session_log_path);
  const opened = await run(["secretary", "open", "--role=backend", "--forward-text=实现接口"]);
  assert.equal(opened.opened_count, 1);
  assert.equal(opened.failed.length, 0);
  assert.equal(opened.delivered_count, 1);
  assert.ok(opened.session_log_error.code);
  assert.deepEqual(opened.session_log_error, opened.opened[0].session_log_error);
  assert.equal(calls.launches.length, 1);
  assert.equal(extractInnerBody(calls.messages.at(-1).body), "实现接口");
  const roster = JSON.parse(fs.readFileSync(path.join(runtimeDir, "roster.json"), "utf8"));
  assert.equal(roster.members[opened.opened[0].member.member_id].status, "active");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runtimeDir, "pending-ops.json"), "utf8")).ops, {});
});

test("v2.1 managed review first session report requires sync, then records and summarizes without accepting drift", async t => {
  const { run, context, runtimeDir } = makeCommandTeam(t);
  const { member } = (await run(["secretary", "open", "--role=reviewer"])).opened[0];
  const round = await run(["review", "start", "--role=reviewer", "--participant=codex"]);
  const packetId = "first_review_session";
  saveImmutablePacketSnapshot(runtimeDir, { packet_id: packetId, kind: "review", raw_packet: formatPacket({ kind: "review",
    packet_id: packetId, round_id: round.round_id, to_member: member.member_id, to_address: member.address, body: "Review" }) });
  let session = "first_review";
  context.orcaClient.agentList = async () => ({ ok: true, result: { agents: [{ kind: "terminal", agent: "codex",
    terminalHandle: member.address, worktreeId: context.workspace.worktreeId, orcaSessionId: session }] } });
  const caller = () => ({ address: member.address, terminalHandle: member.address, orcaSessionId: session,
    sessionRef: member.session_ref + "|sess:" + session });
  const record = () => run(["review", "record", "--round", round.round_id, "--candidate=codex", "--packet-id", packetId,
    "--summary=无问题"], caller());
  const summarize = () => run(["review", "summarize", "--round", round.round_id], caller());
  await assert.rejects(record(), { code: "ERR_SESSION_SYNC_REQUIRED" });
  await assert.rejects(summarize(), { code: "ERR_SESSION_SYNC_REQUIRED" });
  await run(["member", "sync-session", "--member", member.member_id]);
  const stored = JSON.parse(fs.readFileSync(path.join(runtimeDir, "reviews", round.round_id + ".json"), "utf8"));
  assert.equal(stored.participant_details.codex.session_ref, caller().sessionRef);
  assert.equal(stored.lead_session_ref, caller().sessionRef);
  await record();
  session = "after_clear";
  await assert.rejects(record(), { code: "ERR_SESSION_IDENTITY_DRIFT" });
  await assert.rejects(summarize(), { code: "ERR_SESSION_IDENTITY_DRIFT" });
  session = "first_review";
  assert.equal((await summarize()).summarized, true);
});
