import crypto from "node:crypto";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { callerMatchesRecord, sessionRefsMatch } from "../orca/identity.mjs";
import { assertSessionIdentity } from "./policy.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, validateSafeId } from "../core/paths.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { assertControlCaller, assertNotHermesChat, listRoster, readRoster } from "./roster.mjs";

function getReviewPath(runtimeDir, roundId) {
  const safeId = validateSafeId(roundId, "round_id");
  return safeJoinUnder(runtimeDir, "reviews", `${safeId}.json`);
}

function getTranslatorsPath(runtimeDir) {
  return path.join(runtimeDir, "translators.json");
}

export function readReviewRound(runtimeDir, roundId) {
  return readJsonIfExists(getReviewPath(runtimeDir, roundId), null);
}

export function startReview({
  runtimeDir,
  roleConfig,
  taskId = null,
  originator = {},
  overrideLead = null,
  overrideParticipants = null,
  sessionMap = null,
  roundId = null,
  lockOptions = {}
} = {}) {
  if (!roleConfig || !roleConfig.candidates) {
    throw new OrcaTeamError("ERR_REVIEW_CONFIG_MISSING", "Role configuration with candidates is required for review.");
  }
  if (roleConfig.enabled === false) {
    throw new OrcaTeamError("ERR_ROLE_DISABLED", `Role "${roleConfig.role}" is disabled.`);
  }

  const defaultReviewCfg = roleConfig.default_review || roleConfig.default_dual_review || null;
  const participants = Array.isArray(overrideParticipants) && overrideParticipants.length > 0
    ? [...overrideParticipants]
    : Array.isArray(defaultReviewCfg?.participants) && defaultReviewCfg.participants.length > 0
      ? [...defaultReviewCfg.participants]
      : roleConfig.default_candidate
        ? [roleConfig.default_candidate]
        : [];

  if (participants.length < 1) {
    throw new OrcaTeamError(
      "ERR_REVIEW_INSUFFICIENT_PARTICIPANTS",
      `Review requires at least 1 active candidate (got 0); skip review start when no review is needed.`,
      { role: roleConfig.role, participants }
    );
  }

  const reviewMode = participants.length === 1 ? "single" : "multi";
  const lead = overrideLead || (participants.length === 1 ? participants[0] : defaultReviewCfg?.lead || participants[0]);
  if (!participants.includes(lead)) {
    throw new OrcaTeamError(
      "ERR_REVIEW_INVALID_LEAD",
      `Lead candidate "${lead}" must be included in participants [${participants.join(", ")}].`,
      { lead, participants }
    );
  }

  const seenCandidates = new Set();
  const seenSessions = new Set();
  const participantDetails = {};

  for (const cid of participants) {
    if (seenCandidates.has(cid)) {
      throw new OrcaTeamError("ERR_REVIEW_NOT_INDEPENDENT", `Duplicate candidate "${cid}" in review participants.`);
    }
    seenCandidates.add(cid);

    const cand = roleConfig.candidates[cid];
    if (!cand) {
      throw new OrcaTeamError("ERR_CANDIDATE_NOT_FOUND", `Candidate "${cid}" not found in role "${roleConfig.role}".`, { cid });
    }
    if (cand.enabled === false) {
      throw new OrcaTeamError(
        "ERR_CANDIDATE_DISABLED",
        `Candidate "${cid}" is disabled; refusing to silently substitute or downgrade to single-review.`,
        { cid }
      );
    }

    const live = sessionMap?.[cid] || null;
    if (!live || !live.address) {
      throw new OrcaTeamError(
        "ERR_REVIEW_UNBOUND_SESSION",
        `Candidate "${cid}" must be bound to an active independent workspace session before starting dual review.`,
        { cid }
      );
    }
    const actualAgent = live.agent || null;
    if (!actualAgent) {
      throw new OrcaTeamError(
        "ERR_REVIEW_AGENT_UNVERIFIED",
        `Bound session "${live.address}" for candidate "${cid}" does not have a verified host agent identity.`,
        { cid, address: live.address }
      );
    }
    if (cand.agent && actualAgent.toLowerCase() !== cand.agent.toLowerCase()) {
      throw new OrcaTeamError(
        "ERR_REVIEW_AGENT_MISMATCH",
        `Bound session "${live.address}" runs agent "${actualAgent}", which does not match candidate "${cid}" configured agent "${cand.agent}".`,
        { cid, expectedAgent: cand.agent, actualAgent, address: live.address }
      );
    }
    assertNotHermesChat({ surface: live.surface || cand.surface, agent: actualAgent });

    const identityKey = live.sessionRef || live.address;
    if (seenSessions.has(identityKey)) {
      throw new OrcaTeamError(
        "ERR_REVIEW_NOT_INDEPENDENT",
        `Two dual-review aliases point to the same live session "${identityKey}"; dual review requires independent sessions.`,
        { cid, identityKey }
      );
    }
    seenSessions.add(identityKey);

    participantDetails[cid] = {
      candidate_id: cid,
      agent: actualAgent,
      configured_model: cand.model || null,
      model_verified: false,
      surface: live.surface || cand.surface || "terminal",
      address: live.address,
      session_ref: live.sessionRef || null,
      member_id: live.memberId || null,
      managed: Boolean(live.memberId)
    };
  }

  const id = roundId ? validateSafeId(roundId, "round_id") : `rev_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const round = {
      schema_version: 1,
      round_id: id,
      review_mode: reviewMode,
      role: roleConfig.role,
      task_id: taskId,
      originator: {
        role: originator.role || "user",
        address: originator.address || null,
        outer_msg_id: originator.outerMsgId || null
      },
      lead,
      lead_address: participantDetails[lead].address,
      lead_session_ref: participantDetails[lead].session_ref,
      participants,
      participant_details: participantDetails,
      temporary_override: Boolean(overrideLead || overrideParticipants),
      lead_independent_recorded: false,
      receipts: {},
      fact_recheck_rounds: 0,
      summarized: false,
      summary_reply_msg_id: null,
      created_at: new Date().toISOString()
    };

    atomicWriteJson(getReviewPath(runtimeDir, id), round);
    return round;
  } finally {
    lock.release();
  }
}

export const startDualReview = startReview;

function managedReviewSession(detail, roster, caller, mismatchCode) {
  if (!detail?.managed || !detail.member_id) return null;
  const member = roster?.members?.[detail.member_id];
  if (!member) return null;
  assertSessionIdentity(caller, member);
  const bound = detail.session_ref;
  const current = member.session_ref;
  if (!bound || !current || bound.split("|sess:")[0] !== current.split("|sess:")[0] ||
      (bound.includes("|sess:") && bound !== current) || !callerMatchesRecord(caller, member)) {
    const suffix = mismatchCode === "ERR_REVIEW_NOT_LEAD"
      ? " (副审只需执行 review record 并用 mail 发给主审后停写待命，review summarize 仅由主审执行)."
      : ".";
    throw new OrcaTeamError(mismatchCode, `Caller does not match the managed review participant's bound terminal and session${suffix}`);
  }
  return current;
}

export function recordReviewOpinion({
  runtimeDir,
  roundId,
  candidateId,
  packetId,
  senderAddress,
  senderSessionRef = null,
  caller = null,
  liveRosterSnapshot = null,
  summary,
  skillEvidence = null,
  kind = "opinion",
  lockOptions = {}
} = {}) {
  const safePacketId = validateSafeId(packetId, "packet_id");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const round = readReviewRound(runtimeDir, roundId);
    if (!round) {
      throw new OrcaTeamError("ERR_REVIEW_NOT_FOUND", `Review round "${roundId}" not found.`, { roundId });
    }
    if (round.summarized) {
      throw new OrcaTeamError(
        "ERR_REVIEW_ALREADY_SUMMARIZED",
        `Review round "${roundId}" is already summarized; late replies do not alter completed round.`,
        { roundId }
      );
    }
    if (!round.participants.includes(candidateId)) {
      throw new OrcaTeamError(
        "ERR_REVIEW_INVALID_PARTICIPANT",
        `Candidate "${candidateId}" is not a participant of round "${roundId}".`,
        { roundId, candidateId }
      );
    }
    const detail = round.participant_details?.[candidateId];
    if (!detail?.address || !senderAddress || detail.address !== senderAddress) {
      throw new OrcaTeamError(
        "ERR_REVIEW_SENDER_MISMATCH",
        `Sender "${senderAddress || "missing"}" does not match bound address "${detail?.address || "missing"}" for "${candidateId}".`,
        { roundId, candidateId }
      );
    }
    const roster = readRoster(runtimeDir);
    const reviewCaller = caller || { address: senderAddress, sessionRef: senderSessionRef,
      orcaSessionId: senderSessionRef?.split("|sess:")[1] || null };
    const managedRef = managedReviewSession(detail, roster, reviewCaller, "ERR_REVIEW_SENDER_MISMATCH");
    if (!managedRef && detail.session_ref && (!senderSessionRef || !sessionRefsMatch(detail.session_ref, senderSessionRef))) {
      throw new OrcaTeamError(
        "ERR_REVIEW_SENDER_MISMATCH",
        `Sender session instance does not match bound participant "${candidateId}".`
      );
    }
    // Verify packet_id corresponds to a sealed immutable review packet belonging to THIS round and participant!
    const snap = readImmutablePacketSnapshot(runtimeDir, safePacketId);
    if (!snap) {
      throw new OrcaTeamError(
        "ERR_REVIEW_PACKET_NOT_FOUND",
        `Review packet "${safePacketId}" has no immutable snapshot in runtime/packets/.`,
        { roundId, packetId: safePacketId }
      );
    }
    const parsedPkt = parsePacket(snap.raw_packet);
    if (parsedPkt.header.kind !== "review" || parsedPkt.header.round_id !== roundId) {
      throw new OrcaTeamError(
        "ERR_REVIEW_PACKET_MISMATCH",
        `Packet "${safePacketId}" (kind="${parsedPkt.header.kind}", round_id="${parsedPkt.header.round_id || "missing"}") does not belong to review round "${roundId}".`,
        { roundId, packetId: safePacketId }
      );
    }
    const allowedReviewAddresses = new Set([detail.address, ...(Array.isArray(detail.previous_addresses) ? detail.previous_addresses : [])].filter(Boolean));
    if (parsedPkt.header.to_address && !allowedReviewAddresses.has(parsedPkt.header.to_address)) {
      throw new OrcaTeamError(
        "ERR_REVIEW_PACKET_MISMATCH",
        `Review packet "${safePacketId}" was addressed to "${parsedPkt.header.to_address}", not participant "${detail.address}".`
      );
    }
    if (parsedPkt.header.to_member && detail.member_id && parsedPkt.header.to_member !== detail.member_id) {
      throw new OrcaTeamError(
        "ERR_REVIEW_PACKET_MISMATCH",
        `Review packet "${safePacketId}" was addressed to member "${parsedPkt.header.to_member}", not "${detail.member_id}".`
      );
    }
    // Check bound participant is not frozen/retired in roster or gone/swapped on host!
    if (roster && detail.member_id) {
      const mem = roster.members?.[detail.member_id];
      const seat = mem?.seat_id ? roster.seats?.[mem.seat_id] : null;
      if (!mem || mem.status !== "active" || seat?.handoff_id) {
        throw new OrcaTeamError(
          "ERR_REVIEW_PARTICIPANT_FROZEN",
          `Participant "${candidateId}" member "${detail.member_id}" is "${mem?.status || "missing"}" or in handoff and cannot submit opinions.`
        );
      }
      if (liveRosterSnapshot?.host_verified) {
        const liveSeat = (liveRosterSnapshot.seats || []).find((s) => s.current_member?.member_id === detail.member_id);
        const liveMem = liveSeat?.current_member || null;
        const expectedRef = managedRef || detail.session_ref;
        if (!liveMem || liveMem.live_on_host !== true || (expectedRef && liveMem.live_session_ref && !sessionRefsMatch(expectedRef, liveMem.live_session_ref))) {
          throw new OrcaTeamError(
            "ERR_REVIEW_PARTICIPANT_FROZEN",
            `Managed participant "${candidateId}" ("${detail.address}") is no longer live on host or its session changed.`
          );
        }
      }
    } else if (liveRosterSnapshot) {
      const liveU = (liveRosterSnapshot.unmanaged || []).find((u) => u.address === detail.address && u.deliverable);
      if (!liveU || (detail.session_ref && !sessionRefsMatch(detail.session_ref, liveU.session_ref))) {
        throw new OrcaTeamError(
          "ERR_REVIEW_PARTICIPANT_FROZEN",
          `Unmanaged participant "${candidateId}" ("${detail.address}") is no longer live or its session changed.`
        );
      }
    }

    // Enforce declared action skill_evidence on the sealed review packet when required for verification!
    const snapSkillEntries = snap?.metadata?.skill_entries || [];
    let skillCheck = null;
    if (requiredSkillsForVerification(snapSkillEntries).length > 0) {
      const parsedSummary = parseStructuredReply(String(summary || ""), { strictDuplicates: false });
      const receiptFields = {
        ...parsedSummary.fields,
        ...(skillEvidence !== null && skillEvidence !== undefined ? { skill_evidence: skillEvidence } : {})
      };
      skillCheck = verifySkillEvidenceReceipt({
        skillEntries: snapSkillEntries,
        receiptFields,
        contextLabel: `Review opinion for packet "${safePacketId}"`
      });
    }

    if (candidateId === round.lead) {
      round.lead_independent_recorded = true;
    }

    round.receipts[candidateId] = {
      candidate_id: candidateId,
      packet_id: safePacketId,
      sender_address: senderAddress,
      kind,
      summary: String(summary || ""),
      ...(skillCheck ? {
        skill_evidence_verified: true,
        skill_evidence_attestation: skillCheck.attestation,
        skill_evidence: skillCheck.evidence
      } : {}),
      recorded_at: new Date().toISOString()
    };

    if (kind === "fact_recheck") {
      round.fact_recheck_rounds = (round.fact_recheck_rounds || 0) + 1;
    }

    atomicWriteJson(getReviewPath(runtimeDir, roundId), round);
    return round;
  } finally {
    lock.release();
  }
}

export function markReviewSummarized({
  runtimeDir,
  caller,
  roundId,
  replyMsgId = null,
  liveRosterSnapshot = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const round = readReviewRound(runtimeDir, roundId);
    if (!round) {
      throw new OrcaTeamError("ERR_REVIEW_NOT_FOUND", `Review round "${roundId}" not found.`, { roundId });
    }
    if (round.summarized) {
      throw new OrcaTeamError("ERR_REVIEW_ALREADY_SUMMARIZED", `Review round "${roundId}" has already been summarized.`);
    }
    if (!caller || (caller.address !== round.lead_address && caller.deliverableAddress !== round.lead_address && caller.terminalHandle !== round.lead_address)) {
      throw new OrcaTeamError(
        "ERR_REVIEW_NOT_LEAD",
        `Only the round lead "${round.lead}" ("${round.lead_address}") may summarize round "${roundId}" (副审只需执行 review record 并用 mail 发给主审后停写待命，review summarize 仅由主审执行).`,
        { roundId, callerAddress: caller?.address || null, leadAddress: round.lead_address }
      );
    }
    const roster = readRoster(runtimeDir);
    const leadDetail = round.participant_details?.[round.lead];
    const managedRef = managedReviewSession(leadDetail, roster, caller, "ERR_REVIEW_NOT_LEAD");
    if (!managedRef && round.lead_session_ref && (!caller.sessionRef || !sessionRefsMatch(round.lead_session_ref, caller.sessionRef))) {
      throw new OrcaTeamError(
        "ERR_REVIEW_NOT_LEAD",
        "Caller session instance does not match round lead (副审只需执行 review record 并用 mail 发给主审后停写待命，review summarize 仅由主审执行)."
      );
    }
    // Freeze old lead's summarize right if lead seat is currently in handoff, retired, or changed on host!
    if (roster && leadDetail?.member_id) {
      const leadMem = roster.members?.[leadDetail.member_id];
      const leadSeat = leadMem?.seat_id ? roster.seats?.[leadMem.seat_id] : null;
      if (!leadMem || leadMem.status !== "active" || leadSeat?.handoff_id) {
        throw new OrcaTeamError(
          "ERR_LEAD_FROZEN_FOR_HANDOFF",
          `Lead "${round.lead}" is frozen for handoff or no longer active; cannot summarize round "${roundId}".`
        );
      }
      if (liveRosterSnapshot?.host_verified) {
        const liveSeat = (liveRosterSnapshot.seats || []).find((s) => s.current_member?.member_id === leadDetail.member_id);
        const liveMem = liveSeat?.current_member || null;
        const expectedRef = managedRef || round.lead_session_ref;
        if (!liveMem || liveMem.live_on_host !== true || (expectedRef && liveMem.live_session_ref && !sessionRefsMatch(expectedRef, liveMem.live_session_ref))) {
          throw new OrcaTeamError(
            "ERR_LEAD_FROZEN_FOR_HANDOFF",
            `Lead "${round.lead}" is no longer live on host or its session instance changed.`
          );
        }
      }
    } else if (liveRosterSnapshot && leadDetail) {
      const liveU = (liveRosterSnapshot.unmanaged || []).find((u) => u.address === leadDetail.address && u.deliverable);
      if (!liveU || (leadDetail.session_ref && !sessionRefsMatch(leadDetail.session_ref, liveU.session_ref))) {
        throw new OrcaTeamError(
          "ERR_LEAD_FROZEN_FOR_HANDOFF",
          `Unmanaged lead "${round.lead}" ("${leadDetail.address}") is no longer live or its session changed.`
        );
      }
    }

    const missing = round.participants.filter((cid) => !round.receipts[cid]);
    if (missing.length > 0) {
      throw new OrcaTeamError(
        "ERR_REVIEW_INCOMPLETE",
        `Cannot summarize review "${roundId}": missing verified receipt(s) from [${missing.join(", ")}]. Notify originator to wait, retry original, explicitly switch to single-review, or abort.`,
        { roundId, missing }
      );
    }
    if (!round.lead_independent_recorded) {
      throw new OrcaTeamError(
        "ERR_REVIEW_LEAD_NOT_INDEPENDENT",
        `Lead "${round.lead}" must record an independent conclusion before summarizing.`
      );
    }

    round.summarized = true;
    round.summary_reply_msg_id = replyMsgId;
    round.summarized_at = new Date().toISOString();
    atomicWriteJson(getReviewPath(runtimeDir, roundId), round);
    return round;
  } finally {
    lock.release();
  }
}

export async function bindTranslator({
  runtimeDir,
  orcaClient = null,
  workspace = null,
  caller,
  speakerAddress,
  translatorAddress,
  roundId,
  questionIds = [],
  originMsgId = null,
  lockOptions = {}
} = {}) {
  if (!speakerAddress || !translatorAddress || !roundId) {
    throw new OrcaTeamError("ERR_TRANSLATOR_INVALID_BIND", "translator bind requires speakerAddress, translatorAddress, and roundId.");
  }
  validateSafeId(roundId, "round_id");
  if (speakerAddress === translatorAddress) {
    throw new OrcaTeamError("ERR_TRANSLATOR_INVALID_BIND", "speakerAddress and translatorAddress must be distinct sessions.");
  }

  // Verify BOTH speaker and translator are current active/live members in THIS workspace,
  // binding the host's FRESH `live_session_ref` (including `|sess:<id>`!) rather than stale spawn-time roster ref!
  const rosterSnapshot = await listRoster({ runtimeDir, orcaClient, workspace });
  const currentByAddr = new Map();
  if (rosterSnapshot.router?.address && (!rosterSnapshot.host_verified || rosterSnapshot.router.live_on_host)) {
    currentByAddr.set(rosterSnapshot.router.address, {
      address: rosterSnapshot.router.address,
      sessionRef: rosterSnapshot.router.live_session_ref || rosterSnapshot.router.session_ref || null,
      memberId: rosterSnapshot.router.member_id || null
    });
  }
  for (const s of rosterSnapshot.seats || []) {
    const m = s.current_member;
    if (m?.status === "active" && m.address && !s.handoff_id && (!rosterSnapshot.host_verified || m.live_on_host)) {
      currentByAddr.set(m.address, {
        address: m.address,
        sessionRef: m.live_session_ref || m.session_ref || null,
        memberId: m.member_id || null
      });
    }
  }
  for (const u of rosterSnapshot.unmanaged || []) {
    if (u.deliverable && u.address) {
      currentByAddr.set(u.address, { address: u.address, sessionRef: u.session_ref || null, memberId: null });
    }
  }

  const speakerInfo = currentByAddr.get(speakerAddress);
  const translatorInfo = currentByAddr.get(translatorAddress);
  if (!speakerInfo) {
    throw new OrcaTeamError(
      "ERR_TRANSLATOR_UNKNOWN_SPEAKER",
      `Speaker "${speakerAddress}" is not a verified current session in this workspace.`,
      { speakerAddress }
    );
  }
  if (!translatorInfo) {
    throw new OrcaTeamError(
      "ERR_TRANSLATOR_UNKNOWN_TRANSLATOR",
      `Translator "${translatorAddress}" is not a verified current session in this workspace.`,
      { translatorAddress }
    );
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    assertControlCaller(roster, caller, { action: "roster_manage" });

    const store = readJsonIfExists(getTranslatorsPath(runtimeDir), { schema_version: 1, bindings: {} });
    const key = `${translatorAddress}::${roundId}`;
    store.bindings[key] = {
      workspace_key: roster.workspace_key,
      speaker_address: speakerAddress,
      speaker_session_ref: speakerInfo.sessionRef,
      speaker_member_id: speakerInfo.memberId,
      translator_address: translatorAddress,
      translator_session_ref: translatorInfo.sessionRef,
      translator_member_id: translatorInfo.memberId,
      round_id: roundId,
      origin_msg_id: originMsgId,
      question_ids: Array.isArray(questionIds) ? [...questionIds] : [],
      active: true,
      bound_at: new Date().toISOString()
    };
    atomicWriteJson(getTranslatorsPath(runtimeDir), store);
    return store.bindings[key];
  } finally {
    lock.release();
  }
}

export function resolveTranslatorRelay({
  runtimeDir,
  translatorAddress,
  translatorSessionRef = null,
  liveRosterSnapshot = null,
  roundId = null,
  questionId = null,
  userReply
} = {}) {
  const store = readJsonIfExists(getTranslatorsPath(runtimeDir), { schema_version: 1, bindings: {} });
  const active = Object.values(store.bindings || {}).filter(
    (b) => b.active && b.translator_address === translatorAddress && (!roundId || b.round_id === roundId)
  );

  if (active.length === 0) {
    throw new OrcaTeamError(
      "ERR_TRANSLATOR_UNBOUND",
      `No active translator binding found for "${translatorAddress}"${roundId ? ` round "${roundId}"` : ""}; notify router instead of broadcasting.`,
      { translatorAddress, roundId }
    );
  }
  if (active.length > 1) {
    throw new OrcaTeamError(
      "ERR_TRANSLATOR_AMBIGUOUS",
      `Multiple (${active.length}) active translator rounds match "${translatorAddress}"; disambiguate with explicit roundId before relaying.`,
      { candidates: active.map((b) => ({ round_id: b.round_id, speaker_address: b.speaker_address })) }
    );
  }

  const binding = active[0];
  const roster = readRoster(runtimeDir);

  // 1. Re-verify live translator instance AND translator seat status (cannot relay if translator handed off / retired / swapped!)
  if (binding.translator_session_ref) {
    if (!translatorSessionRef || !sessionRefsMatch(binding.translator_session_ref, translatorSessionRef)) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_SESSION_MISMATCH",
        `Translator session instance changed since round "${binding.round_id}" was bound; re-bind before relaying.`
      );
    }
  }
  if (binding.translator_member_id) {
    const tr = roster?.members?.[binding.translator_member_id];
    const trSeat = tr?.seat_id ? roster?.seats?.[tr.seat_id] : null;
    if (!tr || tr.status !== "active" || tr.address !== binding.translator_address || trSeat?.handoff_id) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_NOT_ACTIVE",
        `Translator seat/member "${binding.translator_member_id}" is no longer active or is in handoff; refusing relay.`
      );
    }
    if (liveRosterSnapshot?.host_verified) {
      const liveTr =
        (liveRosterSnapshot.router?.member_id === binding.translator_member_id ? liveRosterSnapshot.router : null) ||
        (liveRosterSnapshot.seats || []).find((s) => s.current_member?.member_id === binding.translator_member_id)?.current_member ||
        null;
      if (!liveTr || liveTr.live_on_host !== true || (binding.translator_session_ref && liveTr.live_session_ref && !sessionRefsMatch(binding.translator_session_ref, liveTr.live_session_ref))) {
        throw new OrcaTeamError(
          "ERR_TRANSLATOR_NOT_ACTIVE",
          `Translator member "${binding.translator_member_id}" is no longer live on host or its session instance changed; re-bind before relaying.`
        );
      }
    }
  } else if (liveRosterSnapshot) {
    const liveTr =
      (liveRosterSnapshot.router?.address === binding.translator_address ? liveRosterSnapshot.router : null) ||
      (liveRosterSnapshot.unmanaged || []).find((u) => u.address === binding.translator_address && u.deliverable) ||
      null;
    if (!liveTr || (binding.translator_session_ref && !sessionRefsMatch(binding.translator_session_ref, liveTr.session_ref))) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_NOT_ACTIVE",
        `Translator session "${binding.translator_address}" is no longer live or changed instance; re-bind before relaying.`
      );
    }
  }

  // 2. Re-verify speaker instance (BOTH managed roster members against live host AND manually opened unmanaged sessions!)
  if (binding.speaker_member_id) {
    const sp = roster?.members?.[binding.speaker_member_id];
    const spSeat = sp?.seat_id ? roster?.seats?.[sp.seat_id] : null;
    if (!sp || sp.status !== "active" || sp.address !== binding.speaker_address || spSeat?.handoff_id) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_SPEAKER_STALE",
        `Bound speaker "${binding.speaker_address}" is no longer active (possibly handed off or retired); do not forward old round reply to successor.`
      );
    }
    if (binding.speaker_session_ref && sp.session_ref && !sessionRefsMatch(binding.speaker_session_ref, sp.session_ref)) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_SPEAKER_STALE",
        `Bound speaker "${binding.speaker_address}" session instance changed; do not forward old round reply.`
      );
    }
    if (liveRosterSnapshot?.host_verified) {
      const liveSp =
        (liveRosterSnapshot.router?.member_id === binding.speaker_member_id ? liveRosterSnapshot.router : null) ||
        (liveRosterSnapshot.seats || []).find((s) => s.current_member?.member_id === binding.speaker_member_id)?.current_member ||
        null;
      if (!liveSp || liveSp.live_on_host !== true || (binding.speaker_session_ref && liveSp.live_session_ref && !sessionRefsMatch(binding.speaker_session_ref, liveSp.live_session_ref))) {
        throw new OrcaTeamError(
          "ERR_TRANSLATOR_SPEAKER_STALE",
          `Bound managed speaker "${binding.speaker_address}" is no longer live on host or its session changed (e.g. /clear or replaced); do not forward old round reply.`
        );
      }
    }
  } else {
    // Unmanaged manually opened speaker: MUST be freshly verified live with matching session_ref!
    if (!liveRosterSnapshot) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_SPEAKER_UNVERIFIED",
        `Cannot verify unmanaged speaker "${binding.speaker_address}" without a live workspace session snapshot.`
      );
    }
    const liveSp = (liveRosterSnapshot.unmanaged || []).find(
      (u) => u.address === binding.speaker_address && u.deliverable
    );
    if (!liveSp || (binding.speaker_session_ref && !sessionRefsMatch(binding.speaker_session_ref, liveSp.session_ref))) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_SPEAKER_STALE",
        `Unmanaged speaker "${binding.speaker_address}" is no longer live or its session changed (e.g. /clear or replaced); do not forward old round reply.`
      );
    }
  }
  if (binding.question_ids.length > 1 && !questionId) {
    const mentioned = binding.question_ids.filter((qid) => String(userReply || "").includes(qid));
    if (mentioned.length === 0) {
      throw new OrcaTeamError(
        "ERR_TRANSLATOR_AMBIGUOUS",
        `Round "${binding.round_id}" has ${binding.question_ids.length} pending questions (${binding.question_ids.join(", ")}); refusing to guess which question "${userReply}" answers.`,
        { roundId: binding.round_id, pendingQuestions: binding.question_ids }
      );
    }
  }

  return {
    workspace_key: binding.workspace_key,
    round_id: binding.round_id,
    speaker_address: binding.speaker_address,
    origin_msg_id: binding.origin_msg_id,
    question_id: questionId || (binding.question_ids.length === 1 ? binding.question_ids[0] : null),
    original_user_text: String(userReply || ""),
    grants_approval: false
  };
}
