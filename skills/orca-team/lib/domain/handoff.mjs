import { normalizeController } from "../runtime/roster-store.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { parseMailReceipt, verifyLaunchReceipt, verifyPositiveStopEvidence, verifyRenameReceipt } from "../orca-cli.mjs";
import { callerMatchesRecord, computeSessionRef, isTerminalLive, mailAddressMatchesRecord, sessionRefsMatch } from "../workspace.mjs";
import {
  acquireLaunchLock,
  acquireWorkspaceLock,
  assertRuntimeConsistent,
  atomicWriteJson,
  beginPendingOp,
  finishPendingOp,
  readJsonIfExists,
  readPendingOps,
  safeJoinUnder,
  validateSafeId,
  writeExclusiveFile
} from "../lock.mjs";
import {
  assertControlCaller,
  assertOnDutyRouter,
  canonicalSeatRole,
  composeLaunchPrompt,
  getRosterPath,
  findUnfinishedDispatchesForMember,
  hasCompletedDispatch,
  hasInFlightMailForTarget,
  inspectTerminalInstance,
  readRoster,
  rowBelongsToWorkspace,
  verifyAndPinMemberLiveInstance
} from "../roster.mjs";
import { fetchLiveHostSnapshot, matchCandidateOnHost } from "./keepalive.mjs";
import {
  formatPacket,
  parsePacket
} from "../protocol/packet.mjs";
import { parseStructuredReply } from "../protocol/receipt.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { readPacketDelivery } from "../protocol/delivery.mjs";
import { getPackActionSkillSpec, loadPackForPreview, normalizePackRole } from "../packs/registry.mjs";
import { normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { resolveRecipientSkills, requiredSkillsForVerification, verifySkillEvidenceReceipt } from "../protocol/skills.mjs";
import { composeMailEnvelope } from "../protocol/envelope.mjs";
import { assertKickoffApprovedForLaunch, getPackKickoffConfirmation, reloadDiskEffectiveIfApplicable } from "./kickoff.mjs";
import { ensureActiveRoundInRoster, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { resolveMemberWorkspace } from "./worktrees.mjs";

export function isTerminalHandoffStage(stage) {
  return stage === "completed" || stage === "retired_no_reopen";
}

export function isOldMemberRetired(ho) {
  if (!ho) return false;
  if (ho.exit_evidence?.confirmed) return true;
  if (ho.old_surface === "chat" || ho.keep_window === true || ho.retirement_evidence?.kind === "joined_logical_retired") {
    return Boolean(
      (ho.retirement_evidence?.kind === "chat_logical_retired" || ho.retirement_evidence?.kind === "joined_logical_retired") &&
      ho.retirement_evidence?.stop_msg_id
    );
  }
  return false;
}

function resolveHandoffMemberWorkspace(roster, ho, member, homeWorkspace) {
  if (!ho || ho.target_kind === "router") return homeWorkspace;
  const seat = ho.seat_id ? roster?.seats?.[ho.seat_id] : null;
  return resolveMemberWorkspace(roster, member?.worktree_id ? member : seat, homeWorkspace);
}

function isRouterRoleToken(role, pack = null, roster = null, opts = {}) {
  const raw = String(role || "").trim().toLowerCase();
  if (raw === "router" || raw === "secretary") return true;
  try {
    return canonicalSeatRole(raw, pack, roster, opts) === "router";
  } catch {
    return false;
  }
}

function buildRouterTarget(roster) {
  if (!roster?.router?.member_id) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No active on-duty router is bound in this workspace.");
  }
  const member = roster.members?.[roster.router.member_id] || null;
  if (!member || member.status === "retired") {
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `On-duty router member "${roster.router.member_id}" is not active.`);
  }
  return {
    target_kind: "router",
    seat: null,
    seat_id: null,
    member,
    role: "router",
    display_name: "router",
    task_id: null,
    pack_id: roster.active_orchestration?.id || null
  };
}

function buildSeatTarget(roster, seat) {
  const member = seat?.current_member_id ? roster.members?.[seat.current_member_id] || null : null;
  return {
    target_kind: "seat",
    seat,
    seat_id: seat.seat_id,
    member,
    role: seat.role,
    display_name: seat.display_name || seat.role,
    task_id: seat.task_id || null,
    pack_id: seat.pack_id || roster.active_orchestration?.id || null
  };
}

/**
 * Resolves one or more handoff targets by --seat, --role (including "router"), --member, --task, or --all (+ --include-router).
 */
export function resolveHandoffTargets(roster, {
  seats = [],
  roles = [],
  members = [],
  taskId = null,
  all = false,
  includeRouter = false,
  caller = null,
  pack = null,
  homeDir = null,
  workspaceRoot = null
} = {}) {
  if (!roster) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
  }
  const cleanSeats = (Array.isArray(seats) ? seats : (seats ? [seats] : [])).map((v) => String(v || "").trim()).filter(Boolean);
  const cleanRoles = (Array.isArray(roles) ? roles : (roles ? [roles] : [])).map((v) => String(v || "").trim()).filter(Boolean);
  const cleanMembers = (Array.isArray(members) ? members : (members ? [members] : [])).map((v) => String(v || "").trim()).filter(Boolean);
  const cleanTask = taskId && String(taskId).trim() ? String(taskId).trim() : null;
  const roleOpts = { homeDir, workspaceRoot: workspaceRoot || roster.workspace_root || null };
  const isCallerMember = (mem) => Boolean(caller && mem && callerMatchesRecord(caller, mem, { allowUnpinnedSession: true }));

  const targets = [];
  const seenMemberIds = new Set();
  const pushTarget = (target) => {
    const key = target.member?.member_id || (target.target_kind === "router" ? "__router__" : `seat:${target.seat_id}`);
    if (seenMemberIds.has(key)) return;
    seenMemberIds.add(key);
    targets.push(target);
  };

  if (all) {
    for (const seat of Object.values(roster.seats || {})) {
      if (!seat || !seat.current_member_id) continue;
      const mem = roster.members?.[seat.current_member_id];
      if (!mem || !mem.managed || mem.status === "retired") continue;
      if (isCallerMember(mem)) continue;
      if (cleanTask && seat.task_id !== cleanTask) continue;
      pushTarget(buildSeatTarget(roster, seat));
    }
    if (includeRouter && roster.router?.member_id) {
      const rMem = roster.members?.[roster.router.member_id] || null;
      if (rMem && rMem.status !== "retired" && !isCallerMember(rMem)) {
        pushTarget(buildRouterTarget(roster));
      }
    }
  }

  for (const sId of cleanSeats) {
    if (sId.toLowerCase() === "router") {
      pushTarget(buildRouterTarget(roster));
      continue;
    }
    const seat = roster.seats?.[sId];
    if (!seat) {
      throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${sId}" not found in roster.`, { seatId: sId });
    }
    pushTarget(buildSeatTarget(roster, seat));
  }

  for (const mId of cleanMembers) {
    if (roster.router?.member_id === mId) {
      pushTarget(buildRouterTarget(roster));
      continue;
    }
    const mem = roster.members?.[mId];
    if (!mem || !mem.seat_id || !roster.seats?.[mem.seat_id]) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Managed seat for member "${mId}" was not found.`, { memberId: mId });
    }
    pushTarget(buildSeatTarget(roster, roster.seats[mem.seat_id]));
  }

  for (const rawRole of cleanRoles) {
    if (isRouterRoleToken(rawRole, pack, roster, roleOpts)) {
      pushTarget(buildRouterTarget(roster));
      continue;
    }
    const canonicalRole = canonicalSeatRole(rawRole, pack, roster, roleOpts);
    const candidates = Object.values(roster.seats || {}).filter((seat) => {
      if (!seat || !seat.current_member_id) return false;
      const mem = roster.members?.[seat.current_member_id];
      if (!mem || mem.status === "retired" || !mem.managed) return false;
      const seatRole = canonicalSeatRole(seat.role, pack, roster, roleOpts);
      if (seatRole !== canonicalRole) return false;
      if (cleanTask && seat.task_id !== cleanTask) return false;
      return true;
    });
    if (candidates.length === 0) {
      throw new OrcaTeamError(
        "ERR_SEAT_NOT_FOUND",
        `No active seat found for role "${canonicalRole}"${cleanTask ? ` (task "${cleanTask}")` : ""}.`,
        { role: canonicalRole, taskId: cleanTask }
      );
    }
    if (candidates.length > 1 && !all) {
      throw new OrcaTeamError(
        "ERR_SEAT_AMBIGUOUS",
        `Multiple active "${canonicalRole}" seats exist (${candidates.length}); specify --seat <seat_id>, --member <member_id>, or --task <task_id>.`,
        {
          role: canonicalRole,
          candidates: candidates.map((s) => ({
            seat_id: s.seat_id,
            display_name: s.display_name,
            task_id: s.task_id || null,
            seat_role_tier: s.seat_role_tier || null,
            member_id: s.current_member_id,
            address: roster.members?.[s.current_member_id]?.address || null
          }))
        }
      );
    }
    for (const c of candidates) {
      if (all && isCallerMember(roster.members?.[c.current_member_id])) continue;
      pushTarget(buildSeatTarget(roster, c));
    }
  }

  if (!all && cleanSeats.length === 0 && cleanRoles.length === 0 && cleanMembers.length === 0) {
    if (cleanTask) {
      for (const seat of Object.values(roster.seats || {})) {
        if (!seat || !seat.current_member_id || seat.task_id !== cleanTask) continue;
        const mem = roster.members?.[seat.current_member_id];
        if (!mem || !mem.managed || mem.status === "retired") continue;
        if (isCallerMember(mem)) continue;
        pushTarget(buildSeatTarget(roster, seat));
      }
      if (targets.length === 0) {
        throw new OrcaTeamError(
          "ERR_SEAT_NOT_FOUND",
          `No active seats found for task "${cleanTask}".`,
          { taskId: cleanTask }
        );
      }
    } else {
      throw new OrcaTeamError(
        "ERR_MISSING_ARG",
        "Specify --role <role> (including router), --seat <seat_id>, --member <member_id>, --task <task_id>, or --all."
      );
    }
  }

  if (targets.length === 0) {
    throw new OrcaTeamError(
      "ERR_SEAT_NOT_FOUND",
      "No active target members found in roster (caller is excluded from --all).",
      { all: Boolean(all), includeRouter: Boolean(includeRouter), taskId: cleanTask }
    );
  }
  return targets;
}

export function listActiveHandoffs(runtimeDir, { noReopenOnly = false, includeCompleted = false } = {}) {
  const hoDir = path.join(runtimeDir, "handoffs");
  if (!fs.existsSync(hoDir)) return [];
  const list = fs.readdirSync(hoDir)
    .filter((f) => f.endsWith(".state.json"))
    .map((f) => {
      const doc = readJsonIfExists(path.join(hoDir, f), null);
      if (doc) normalizeController(doc.handler);
      return doc;
    })
    .filter(Boolean)
    .filter((d) => includeCompleted || !isTerminalHandoffStage(d.stage))
    .filter((d) => !noReopenOnly || d.no_reopen === true);
  list.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
  return list;
}

/**
 * Resolves a single active seat for handoff by --seat, --member, or --role (+ optional --task).
 */
export function resolveHandoffTargetSeat(roster, {
  seatId = null,
  role = null,
  memberId = null,
  taskId = null,
  pack = null,
  homeDir = null,
  workspaceRoot = null
} = {}) {
  if (!roster) {
    throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
  }
  if (seatId && String(seatId).trim()) {
    const cleanSeat = String(seatId).trim();
    const seat = roster.seats?.[cleanSeat];
    if (!seat) {
      throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${cleanSeat}" not found in roster.`, { seatId: cleanSeat });
    }
    return seat;
  }
  if (memberId && String(memberId).trim()) {
    const cleanMem = String(memberId).trim();
    const mem = roster.members?.[cleanMem];
    if (!mem || !mem.seat_id || !roster.seats?.[mem.seat_id]) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Managed seat for member "${cleanMem}" was not found.`, { memberId: cleanMem });
    }
    return roster.seats[mem.seat_id];
  }
  if (role && String(role).trim()) {
    const canonicalRole = canonicalSeatRole(role, pack, roster, { homeDir, workspaceRoot: workspaceRoot || roster.workspace_root || null });
    if (canonicalRole === "router") {
      throw new OrcaTeamError("ERR_USE_ROUTER_TRANSFER", 'Router handoff uses "router transfer" / "router takeover", not seat handoff.');
    }
    const cleanTask = taskId && String(taskId).trim() ? String(taskId).trim() : null;
    const candidates = Object.values(roster.seats || {}).filter((seat) => {
      if (!seat || !seat.current_member_id) return false;
      const mem = roster.members?.[seat.current_member_id];
      if (!mem || mem.status === "retired" || !mem.managed) return false;
      const seatRole = canonicalSeatRole(seat.role, pack, roster, { homeDir, workspaceRoot: workspaceRoot || roster.workspace_root || null });
      if (seatRole !== canonicalRole) return false;
      if (cleanTask && seat.task_id !== cleanTask) return false;
      return true;
    });
    if (candidates.length === 0) {
      throw new OrcaTeamError(
        "ERR_SEAT_NOT_FOUND",
        `No active seat found for role "${canonicalRole}"${cleanTask ? ` (task "${cleanTask}")` : ""}.`,
        { role: canonicalRole, taskId: cleanTask }
      );
    }
    if (candidates.length > 1) {
      throw new OrcaTeamError(
        "ERR_SEAT_AMBIGUOUS",
        `Multiple active "${canonicalRole}" seats exist (${candidates.length}); specify --seat <seat_id>, --member <member_id>, or --task <task_id>.`,
        {
          role: canonicalRole,
          candidates: candidates.map((s) => ({
            seat_id: s.seat_id,
            display_name: s.display_name,
            task_id: s.task_id || null,
            seat_role_tier: s.seat_role_tier || null,
            member_id: s.current_member_id,
            address: roster.members?.[s.current_member_id]?.address || null
          }))
        }
      );
    }
    return candidates[0];
  }
  throw new OrcaTeamError("ERR_MISSING_ARG", "Specify --seat <seat_id>, --role <role>, or --member <member_id>.");
}

/**
 * Resolves an active (non-completed) handoff in the workspace by --handoff-id, --seat/--role/--member,
 * or automatically when exactly one active handoff exists.
 */
export function resolveActiveHandoff(runtimeDir, {
  handoffId = null,
  seatId = null,
  role = null,
  memberId = null,
  taskId = null,
  pack = null,
  homeDir = null,
  workspaceRoot = null,
  allowCompleted = false
} = {}) {
  if (handoffId && String(handoffId).trim()) {
    const cleanId = String(handoffId).trim();
    const ho = readHandoffState(runtimeDir, cleanId);
    if (!ho) {
      throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${cleanId}" not found.`, { handoffId: cleanId });
    }
    return ho;
  }
  const roster = readRoster(runtimeDir);
  const roleOpts = { homeDir, workspaceRoot: workspaceRoot || roster?.workspace_root || null };
  const wantsRouter = Boolean(
    (role && isRouterRoleToken(role, pack, roster, roleOpts)) ||
    (seatId && String(seatId).trim().toLowerCase() === "router") ||
    (memberId && roster?.router?.member_id === String(memberId).trim())
  );
  if (wantsRouter) {
    if (roster?.router_handoff_id) {
      const ho = readHandoffState(runtimeDir, roster.router_handoff_id);
      if (ho) return ho;
    }
    const allRouter = listActiveHandoffs(runtimeDir, { includeCompleted: allowCompleted })
      .filter((d) => d.target_kind === "router")
      .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));
    if (allRouter.length > 0) return allRouter[0];
    throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", "Router has no active handoff.");
  }
  if (seatId || role || memberId) {
    const cleanSeat = seatId && String(seatId).trim() ? String(seatId).trim() : null;
    const cleanMem = memberId && String(memberId).trim() ? String(memberId).trim() : null;
    const cleanTask = taskId && String(taskId).trim() ? String(taskId).trim() : null;
    const canonicalRole = role && String(role).trim()
      ? canonicalSeatRole(role, pack, roster, roleOpts)
      : null;

    const matchesFilter = (ho) => {
      if (!ho || ho.target_kind === "router") return false;
      const seat = ho.seat_id ? roster?.seats?.[ho.seat_id] : null;
      const oldMem = ho.old_member_id ? roster?.members?.[ho.old_member_id] : null;
      if (cleanSeat && ho.seat_id !== cleanSeat) return false;
      if (cleanMem && ho.old_member_id !== cleanMem && ho.new_member_id !== cleanMem) return false;
      if (canonicalRole) {
        const rawHoRole = ho.role || seat?.role || oldMem?.role || null;
        if (!rawHoRole) return false;
        if (canonicalSeatRole(rawHoRole, pack, roster, roleOpts) !== canonicalRole) return false;
      }
      if (cleanTask) {
        const hoTask = ho.task_id || seat?.task_id || null;
        if (hoTask !== cleanTask) return false;
      }
      return true;
    };

    const activeMatches = listActiveHandoffs(runtimeDir, { includeCompleted: false }).filter(matchesFilter);
    if (activeMatches.length === 1) return activeMatches[0];
    if (activeMatches.length > 1) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_AMBIGUOUS",
        `Multiple active handoffs (${activeMatches.length}) match the selector; specify --handoff-id, --seat, or --task.`,
        {
          active: activeMatches.map((d) => ({
            handoff_id: d.handoff_id,
            role: d.role || null,
            seat_id: d.seat_id,
            task_id: d.task_id || null,
            stage: d.stage,
            old_member_id: d.old_member_id
          }))
        }
      );
    }

    if (allowCompleted) {
      const histMatches = listActiveHandoffs(runtimeDir, { includeCompleted: true })
        .filter(matchesFilter)
        .sort((a, b) => String(b.completed_at || b.updated_at || b.created_at || "").localeCompare(String(a.completed_at || a.updated_at || a.created_at || "")));
      if (histMatches.length > 0) return histMatches[0];
    }

    throw new OrcaTeamError(
      "ERR_HANDOFF_NOT_FOUND",
      `No active handoff found matching ${cleanSeat ? `seat "${cleanSeat}"` : cleanMem ? `member "${cleanMem}"` : `role "${canonicalRole}"`}${cleanTask ? ` (task "${cleanTask}")` : ""}.`,
      { seatId: cleanSeat, memberId: cleanMem, role: canonicalRole, taskId: cleanTask }
    );
  }
  const all = listActiveHandoffs(runtimeDir, { includeCompleted: true });
  if (all.length === 0) {
    throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", "No handoff state exists in this workspace.");
  }
  const active = all.filter((d) => !isTerminalHandoffStage(d.stage));
  if (active.length === 1) return active[0];
  if (active.length > 1) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_AMBIGUOUS",
      `Multiple active handoffs (${active.length}) exist in this workspace; specify --handoff-id, --seat, or --role.`,
      { active: active.map((d) => ({ handoff_id: d.handoff_id, target_kind: d.target_kind || "seat", role: d.role || null, seat_id: d.seat_id, stage: d.stage, no_reopen: Boolean(d.no_reopen), old_member_id: d.old_member_id })) }
    );
  }
  if (allowCompleted && all.length > 0) {
    all.sort((a, b) => String(b.completed_at || b.updated_at || "").localeCompare(String(a.completed_at || a.updated_at || "")));
    return all[0];
  }
  throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", "No active handoff found in this workspace.");
}

const REQUIRED_SECTIONS = [
  { key: "completed", headingPattern: /^#{1,3}\s*.*(已完成|\bcompleted\b)/im },
  { key: "pending", headingPattern: /^#{1,3}\s*.*(未完成|\bpending\b|\bremaining\b)/im },
  { key: "modified_files", headingPattern: /^#{1,3}\s*.*(已改文件|未提交|modified files|uncommitted)/im },
  { key: "detached_writers", headingPattern: /^#{1,3}\s*.*(后台写者|detached writers|background writers)/im },
  { key: "risks", headingPattern: /^#{1,3}\s*.*(风险|阻塞|\brisks\b|\bblockers\b)/im },
  { key: "next_steps", headingPattern: /^#{1,3}\s*.*(下一步|验证命令|next steps|verification)/im }
];

function validateHandoffSections(body) {
  const normalized = String(body || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,3}\s+\S/.test(lines[i])) {
      headings.push({ lineIdx: i, text: lines[i] });
    }
  }
  const missing = [];
  for (const sec of REQUIRED_SECTIONS) {
    const idx = headings.findIndex((h) => sec.headingPattern.test(h.text));
    if (idx === -1) {
      missing.push(sec.key);
      continue;
    }
    const startLine = headings[idx].lineIdx + 1;
    const endLine = idx + 1 < headings.length ? headings[idx + 1].lineIdx : lines.length;
    const sectionBody = lines.slice(startLine, endLine).join("\n").trim();
    if (!sectionBody) {
      missing.push(`${sec.key}(empty)`);
    }
  }
  return missing;
}

function redactCredentials(text) {
  return String(text)
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(Bearer\s+[A-Za-z0-9._-]{16,})\b/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/(password|secret|api[_-]?key)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi, "$1=[REDACTED]");
}

function getHandoffStatePath(runtimeDir, handoffId) {
  const safeId = validateSafeId(handoffId, "handoff_id");
  return safeJoinUnder(runtimeDir, "handoffs", `${safeId}.state.json`);
}

function getHandoffSnapshotPath(runtimeDir, handoffId) {
  const safeId = validateSafeId(handoffId, "handoff_id");
  return safeJoinUnder(runtimeDir, "handoffs", `${safeId}.md`);
}

export function readHandoffState(runtimeDir, handoffId) {
  const state = readJsonIfExists(getHandoffStatePath(runtimeDir, handoffId), null);
  normalizeController(state?.handler);
  return state;
}

function findHandoffByRequestId(runtimeDir, seatId, requestId, { targetKind = "seat" } = {}) {
  if (!requestId) return null;
  const hoDir = path.join(runtimeDir, "handoffs");
  if (!fs.existsSync(hoDir)) return null;
  for (const name of fs.readdirSync(hoDir)) {
    if (!name.endsWith(".state.json")) continue;
    const doc = readJsonIfExists(path.join(hoDir, name), null);
    if (
      doc &&
      doc.request_id === requestId &&
      (targetKind === "router" ? doc.target_kind === "router" : doc.seat_id === seatId)
    ) {
      return doc;
    }
  }
  return null;
}

export function prepareHandoff({
  runtimeDir,
  caller,
  seatId = null,
  targetKind = "seat",
  reason = "context_near_limit",
  sourcePacketIds = [],
  requestId = null,
  stopPacketId = null,
  useHandoffSkill = false,
  noReopen = false,
  resumeActiveForRequest = false,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (stopPacketId) validateSafeId(stopPacketId, "stop_packet_id");
  const isRouterTarget = targetKind === "router" || String(seatId || "").trim().toLowerCase() === "router";
  const effectiveSeatId = isRouterTarget ? null : seatId;
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
    }

    let seat = null;
    let oldMember = null;
    if (isRouterTarget) {
      if (!roster.router?.member_id) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No active on-duty router is bound in this workspace.");
      }
      oldMember = roster.members?.[roster.router.member_id] || null;
      if (!oldMember) {
        throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `On-duty router member "${roster.router.member_id}" not found in roster.`);
      }
    } else {
      seat = roster?.seats?.[effectiveSeatId];
      if (!seat) {
        throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${effectiveSeatId}" not found in roster.`, { seatId: effectiveSeatId });
      }
      oldMember = roster.members?.[seat.current_member_id] || null;
    }

    const controller = assertControlCaller(roster, caller, { targetSeat: seat, targetMember: oldMember, action: "handoff" });
    if (isRouterTarget && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true })) {
      throw new OrcaTeamError(
        "ERR_USE_ROUTER_TRANSFER",
        'On-duty router cannot initiate handoff request against itself; ask an active PM to run "handoff request --role router" (or use "handoff submit --no-reopen" / "router transfer").'
      );
    }
    if (!isRouterTarget && oldMember && callerMatchesRecord(caller, oldMember, { allowUnpinnedSession: true })) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SELF_NOT_ALLOWED",
        'A member cannot freeze itself via "handoff request"; run "handoff submit" to hand off your own seat.'
      );
    }

    if (requestId) {
      const priorByReq = findHandoffByRequestId(runtimeDir, effectiveSeatId, requestId, { targetKind: isRouterTarget ? "router" : "seat" });
      if (priorByReq) {
        const activeBoundId = isRouterTarget ? roster.router_handoff_id : seat.handoff_id;
        if (activeBoundId === priorByReq.handoff_id) {
          return { ...priorByReq, resumed_existing: true, already_completed: false };
        }
        // Historical/completed handoff with the same request_id: return its terminal state without freezing a later generation!
        return { ...priorByReq, resumed_existing: true, already_completed: true };
      }
    }

    const existingActiveHandoffId = isRouterTarget ? roster.router_handoff_id : seat.handoff_id;
    if (existingActiveHandoffId) {
      if (!requestId && resumeActiveForRequest) {
        const existingHo = readHandoffState(runtimeDir, existingActiveHandoffId);
        if (existingHo && existingHo.old_member_id === oldMember?.member_id && existingHo.stop_packet_id) {
          return { ...existingHo, resumed_existing: true, already_completed: false };
        }
      }
      throw new OrcaTeamError(
        "ERR_HANDOFF_IN_PROGRESS",
        isRouterTarget
          ? `Router already has active handoff "${existingActiveHandoffId}".`
          : `Seat "${effectiveSeatId}" already has active handoff "${existingActiveHandoffId}".`,
        { seatId: effectiveSeatId, handoffId: existingActiveHandoffId }
      );
    }

    if (!isRouterTarget && (!oldMember || !oldMember.managed)) {
      throw new OrcaTeamError("ERR_UNMANAGED_MEMBER", `Seat "${effectiveSeatId}" current member is missing or unmanaged.`);
    }
    if (oldMember.status !== "active") {
      throw new OrcaTeamError(
        "ERR_MEMBER_NOT_ACTIVE",
        `${isRouterTarget ? "Router" : `Seat "${effectiveSeatId}"`} current member "${oldMember.member_id}" has status "${oldMember.status}" (must be "active" to start handoff).`,
        { seatId: effectiveSeatId, memberId: oldMember.member_id, status: oldMember.status }
      );
    }
    if (oldMember.surface !== "terminal" && oldMember.surface !== "chat") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_SURFACE",
        `Handoff applies only to terminal or chat members (got surface="${oldMember.surface}").`
      );
    }

    // Refuse freezing target while any outbound mail delivery targeting this member is still in-flight!
    const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
      seatId: effectiveSeatId,
      memberId: oldMember.member_id,
      address: oldMember.address
    });
    if (inFlightMail.length > 0) {
      throw new OrcaTeamError(
        "ERR_SEAT_MAIL_IN_FLIGHT",
        `${isRouterTarget ? "Router" : `Seat "${effectiveSeatId}"`} has ${inFlightMail.length} in-flight outbound mail delivery(s); wait for delivery to settle before freezing for handoff.`,
        { seatId: effectiveSeatId, inFlightOps: inFlightMail.map((o) => o.op_id) }
      );
    }

    // Complete ALL pure read-only input validation (including --source-packet-id!) BEFORE calling beginPendingOp!
    // That way invalid arguments NEVER leave an orphaned pending op or freeze the workspace.
    const activeSourcePacketIds = new Set();
    const requiredSkills = new Set();
    let inheritedOrchestration = null;

    const excludedKinds = new Set(["skill_check", "handoff", "handoff_verify", "receipt"]);
    // Inherit delivered, unfinished work even when the caller omits --source-packet-id.
    const unfinished = isRouterTarget ? [] : findUnfinishedDispatchesForMember(runtimeDir, oldMember);
    for (const rawPid of [...(sourcePacketIds || []), ...unfinished]) {
      const pid = validateSafeId(rawPid, "source_packet_id");
      if (activeSourcePacketIds.has(pid)) continue;
      const snap = readImmutablePacketSnapshot(runtimeDir, pid);
      if (!snap) {
        throw new OrcaTeamError("ERR_SOURCE_PACKET_NOT_FOUND", `Source packet "${pid}" snapshot not found.`, { packetId: pid });
      }
      const parsed = parsePacket(snap.raw_packet);
      const h = parsed.header;
      if (excludedKinds.has(h.kind)) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Packet "${pid}" has kind "${h.kind}" and cannot be inherited as an unfinished task packet.`
        );
      }
      if (h.to_member && h.to_member !== oldMember.member_id) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets member "${h.to_member}", not current generation "${oldMember.member_id}".`
        );
      }
      if (!h.to_member && h.to_address && h.to_address !== oldMember.address) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets "${h.to_address}", not current generation "${oldMember.address}".`
        );
      }
      if (h.to_gen !== undefined && h.to_gen !== oldMember.gen) {
        throw new OrcaTeamError(
          "ERR_INVALID_SOURCE_PACKET",
          `Source packet "${pid}" targets gen ${h.to_gen}, not current gen ${oldMember.gen}.`
        );
      }
      const deliv = readPacketDelivery(runtimeDir, pid);
      const stages = Object.values(deliv.stages || {});
      const wasDelivered = stages.some((st) => (st.status === "sent" || st.status === "delivery_held") && st.msg_id);
      if (!wasDelivered) {
        throw new OrcaTeamError(
          "ERR_SOURCE_PACKET_NOT_DELIVERED",
          `Source packet "${pid}" is an unsent draft and cannot be inherited into handoff.`
        );
      }
      if (hasCompletedDispatch(deliv, snap, oldMember)) {
        throw new OrcaTeamError(
          "ERR_SOURCE_PACKET_ALREADY_COMPLETED",
          `Source packet "${pid}" is already completed by "${oldMember.address}" and must not pollute handoff.`
        );
      }
      activeSourcePacketIds.add(pid);
      if (Array.isArray(snap.effective_skills)) {
        for (const sk of snap.effective_skills) requiredSkills.add(sk);
      }
      if (!inheritedOrchestration && snap.orchestration) {
        inheritedOrchestration = snap.orchestration;
      }
    }

    if (!inheritedOrchestration && roster.active_orchestration?.id) {
      inheritedOrchestration = {
        id: roster.active_orchestration.id,
        source: roster.active_orchestration.source || null,
        sha256: roster.active_orchestration.sha256 || null,
        snapshot_file: roster.active_orchestration.sha256 ? `orchestrations/${roster.active_orchestration.sha256}.md` : null
      };
    }

    // Record the pending operation before updating the roster and handoff state.
    const handoffId = `ho_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const opId = `op_ho_prep_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "handoff_prepare",
      target_kind: isRouterTarget ? "router" : "seat",
      handoff_id: handoffId,
      seat_id: effectiveSeatId,
      tenure_id: controller.tenure_id
    });

    if (isRouterTarget) {
      roster.router_handoff_id = handoffId;
    } else {
      seat.handoff_id = handoffId;
    }
    oldMember.status = "pending_handoff";

    const handoffState = {
      schema_version: 1,
      handoff_id: handoffId,
      request_id: requestId || null,
      workspace_key: roster.workspace_key,
      target_kind: isRouterTarget ? "router" : "seat",
      role: isRouterTarget ? "router" : seat.role,
      display_name: isRouterTarget ? "router" : (seat.display_name || seat.role),
      seat_id: effectiveSeatId,
      task_id: isRouterTarget ? null : (seat.task_id || null),
      old_tenure_id: isRouterTarget ? (roster.router.tenure_id || null) : null,
      handler: {
        member_id: controller.member_id || null,
        role: controller.role || "workspace_session",
        address: controller.address,
        terminal_handle: controller.terminal_handle || null,
        mail_sender_address: controller.mail_sender_address || controller.address,
        orca_session_id: controller.orca_session_id || null,
        session_ref: controller.session_ref || null,
        tenure_id: controller.tenure_id || null
      },
      old_member_id: oldMember.member_id,
      old_gen: oldMember.gen ?? 1,
      old_surface: oldMember.surface || "terminal",
      old_origin: oldMember.origin || (isRouterTarget ? "bound" : "spawned"),
      old_address: oldMember.address,
      old_terminal_handle: oldMember.surface === "terminal" ? (oldMember.terminal_handle || oldMember.address) : null,
      old_mail_sender_address: oldMember.mail_sender_address || oldMember.address,
      old_orca_session_id: oldMember.orca_session_id || null,
      old_pty_id: oldMember.pty_id || null,
      old_incarnation_id: oldMember.incarnation_id || null,
      old_session_ref: oldMember.session_ref || null,
      reason,
      no_reopen: Boolean(noReopen),
      initiated_by: "controller",
      use_handoff_skill: Boolean(useHandoffSkill),
      handoff_source: useHandoffSkill ? "skill_handoff" : "structured_6_section",
      original_handoff_file: null,
      stage: "freezing",
      source_packet_ids: Array.from(activeSourcePacketIds),
      required_skills: Array.from(requiredSkills),
      inherited_orchestration: inheritedOrchestration,
      stop_packet_id: stopPacketId || null,
      stop_control_delivery_status: null,
      stop_control_msg_id: null,
      snapshot_path: null,
      snapshot_sha256: null,
      stop_msg_id: null,
      exit_evidence: null,
      retirement_evidence: null,
      new_member_id: null,
      new_gen: null,
      verify_packet_id: null,
      verify_msg_id: null,
      created_at: now,
      updated_at: now
    };

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), handoffState);
      finishPendingOp(runtimeDir, opId);
    });
    return withSessionLogWarning(handoffState, logRes);
  } finally {
    lock.release();
  }
}

export function saveHandoffSnapshot({
  runtimeDir,
  workspace = null,
  caller,
  handoffId,
  body = null,
  handoffFile = null,
  relaxedFormat = false,
  sourceMsgId = null,
  verifiedSourceMessage = null,
  liveOldInstance = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    if (!ho) {
      throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`, { handoffId });
    }

    const oldMem = roster?.members?.[ho.old_member_id] || null;
    const oldSurface = ho.old_surface || oldMem?.surface || "terminal";
    const oldRecord = {
      surface: oldSurface,
      address: ho.old_address,
      terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
      mail_sender_address: oldMem?.mail_sender_address || ho.old_mail_sender_address || ho.old_address,
      orca_session_id: oldMem?.orca_session_id || ho.old_orca_session_id || null,
      session_ref: oldMem?.session_ref || ho.old_session_ref || null
    };
    const isOldMember = Boolean(caller && callerMatchesRecord(caller, oldRecord));

    let effectiveBody = body;
    let effectiveMsgId = sourceMsgId;
    let rosterUpdated = false;
    let parsedSourceFields = null;

    if (isOldMember) {
      // Old-member direct save parses leading structured control headers too so skill_evidence & stop flags are verified identically!
      const parsedDirect = parseStructuredReply(typeof body === "string" ? body : "", { strictDuplicates: false });
      parsedSourceFields = parsedDirect.fields || {};
      if (Object.keys(parsedSourceFields).length > 0 && parsedDirect.body) {
        effectiveBody = parsedDirect.body;
      }
    } else {
      const seat = roster.seats?.[ho.seat_id] || null;
      const controller = assertControlCaller(roster, caller, {
        targetSeat: seat,
        targetMember: oldMem,
        handoffState: ho,
        hasVerifiedStopReceipt: Boolean(verifiedSourceMessage),
        action: "handoff"
      });
      // Relaying on behalf of sandboxed old member MUST present verified inbound mail from old member!
      if (!verifiedSourceMessage || typeof verifiedSourceMessage !== "object") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_MISSING_SOURCE_MAIL",
          "Router cannot save a handoff snapshot without a verified inbound message from the old member (no emergency fabrication)."
        );
      }
      if (oldSurface === "terminal" && liveOldInstance && oldMem) {
        const oldWs = resolveHandoffMemberWorkspace(roster, ho, oldMem, workspace);
        const pinRes = verifyAndPinMemberLiveInstance({ member: oldMem, liveInst: liveOldInstance, workspace: oldWs });
        if (pinRes.pinned) {
          ho.old_orca_session_id = oldMem.orca_session_id;
          ho.old_mail_sender_address = oldMem.mail_sender_address;
          ho.old_session_ref = oldMem.session_ref;
          oldRecord.orca_session_id = oldMem.orca_session_id;
          oldRecord.mail_sender_address = oldMem.mail_sender_address;
          oldRecord.session_ref = oldMem.session_ref;
          rosterUpdated = true;
        }
      }
      if (!mailAddressMatchesRecord(verifiedSourceMessage.from, oldRecord)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_WRONG_SENDER",
          `Handoff snapshot mail "${verifiedSourceMessage.id}" was sent by "${verifiedSourceMessage.from}", not old member "${ho.old_address}".`
        );
      }
      if (!mailAddressMatchesRecord(verifiedSourceMessage.to, controller)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_WRONG_RECIPIENT",
          `Handoff snapshot mail "${verifiedSourceMessage.id}" was addressed to "${verifiedSourceMessage.to || "missing"}", not on-duty router "${controller.address}".`
        );
      }
      if (sourceMsgId && verifiedSourceMessage.id !== sourceMsgId) {
        throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "sourceMsgId does not match verifiedSourceMessage.id.");
      }
      const parsedSource = parseStructuredReply(verifiedSourceMessage.body || "");
      parsedSourceFields = parsedSource.fields;
      if (parsedSource.fields.handoff_id !== ho.handoff_id) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_ID_MISMATCH",
          `Old member handoff snapshot mail "${verifiedSourceMessage.id}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${parsedSource.fields.handoff_id || "missing"}").`
        );
      }
      if (ho.stop_packet_id && parsedSource.fields.in_reply_to_packet && parsedSource.fields.in_reply_to_packet !== ho.stop_packet_id) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_PACKET_MISMATCH",
          `Old member handoff snapshot mail "${verifiedSourceMessage.id}" replies to "${parsedSource.fields.in_reply_to_packet}", not sent handoff control packet "${ho.stop_packet_id}".`
        );
      }
      effectiveMsgId = verifiedSourceMessage.id;
      effectiveBody = parsedSource.body || "";
    }

    // Generic action-skill evidence verification (decoupled from immediate stop-write):
    // Runs for BOTH router-relayed AND old-member-direct snapshot saves against the sealed stop packet's declared skill_entries.
    // A reserved stop_packet_id whose snapshot was not yet sealed MUST NOT be treated as "no skill requirements".
    if (ho.stop_packet_id && parsedSourceFields) {
      const stopSnap = readImmutablePacketSnapshot(runtimeDir, ho.stop_packet_id);
      if (!stopSnap) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_STOP_NOT_SENT",
          `Reserved stop control packet "${ho.stop_packet_id}" for handoff "${handoffId}" has not been sealed yet; finish sending the stop control packet before saving snapshot.`,
          { handoffId, stopPacketId: ho.stop_packet_id }
        );
      }
      const stopSkillEntries = stopSnap?.metadata?.skill_entries || [];
      if (stopSkillEntries.length > 0) {
        const stopConfirmed = parsedSourceFields.writes_frozen === "true" && parsedSourceFields.detached_writers_stopped === "true";
        if (stopConfirmed && !ho.writes_stopped_at) {
          const stoppedAt = new Date().toISOString();
          ho.writes_stopped_msg_id = effectiveMsgId || null;
          ho.writes_stopped_source = isOldMember ? "old_member_direct" : "old_member_mail";
          ho.writes_stopped_at = stoppedAt;
          ho.updated_at = stoppedAt;
          atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
        }
        verifySkillEvidenceReceipt({
          skillEntries: stopSkillEntries,
          receiptFields: parsedSourceFields,
          contextLabel: `Handoff snapshot reply "${effectiveMsgId || handoffId}"`
        });
      }
    }

    let effectiveHandoffFile = handoffFile ? path.resolve(String(handoffFile).trim()) : null;
    if (effectiveHandoffFile) {
      if (!fs.existsSync(effectiveHandoffFile) || !fs.statSync(effectiveHandoffFile).isFile()) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_FILE_NOT_FOUND",
          `Handoff document file "${effectiveHandoffFile}" does not exist or is not a regular file.`,
          { handoffFile: effectiveHandoffFile }
        );
      }
      effectiveBody = fs.readFileSync(effectiveHandoffFile, "utf8");
    } else if (parsedSourceFields?.handoff_file && (!effectiveBody || effectiveBody.trim().length < 30)) {
      const candidatePath = path.resolve(String(parsedSourceFields.handoff_file).trim());
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        effectiveHandoffFile = candidatePath;
        effectiveBody = fs.readFileSync(candidatePath, "utf8");
      }
    }

    if (!effectiveBody || typeof effectiveBody !== "string" || !effectiveBody.trim()) {
      throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_INCOMPLETE", "Handoff snapshot body must be non-empty.");
    }

    const isSkillHandoff = Boolean(
      relaxedFormat ||
      effectiveHandoffFile ||
      ho.use_handoff_skill ||
      parsedSourceFields?.handoff_source === "skill_handoff" ||
      parsedSourceFields?.handoff_file
    );

    if (isSkillHandoff) {
      if (effectiveBody.trim().length < 30) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SNAPSHOT_INCOMPLETE",
          "Handoff document from /handoff is too short (< 30 chars); include concrete completed/pending state and next steps."
        );
      }
    } else {
      const missing = validateHandoffSections(effectiveBody);
      if (missing.length > 0) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SNAPSHOT_INCOMPLETE",
          `Handoff snapshot is missing required Markdown section heading(s) or content: ${missing.join(", ")}.`,
          { missing }
        );
      }
    }

    const sanitizedBody = redactCredentials(effectiveBody);
    const fullDoc = [
      "---",
      `handoff_id: ${ho.handoff_id}`,
      `workspace_key: ${ho.workspace_key}`,
      `target_kind: ${ho.target_kind || "seat"}`,
      `role: ${ho.role || oldMem?.role || ""}`,
      `seat_id: ${ho.seat_id || ""}`,
      `task_id: ${ho.task_id || ""}`,
      `old_member_id: ${ho.old_member_id}`,
      `old_gen: ${ho.old_gen ?? 1}`,
      `source_msg_id: ${effectiveMsgId || ""}`,
      `handoff_source: ${isSkillHandoff ? "skill_handoff" : "structured_6_section"}`,
      ...(effectiveHandoffFile ? [`original_handoff_file: ${effectiveHandoffFile}`] : []),
      `authored_by: ${isOldMember ? "old_member_direct" : "old_member_mail_relay"}`,
      `saved_at: ${new Date().toISOString()}`,
      "---",
      "",
      sanitizedBody.trim(),
      ""
    ].join("\n");

    const snapshotPath = getHandoffSnapshotPath(runtimeDir, handoffId);
    writeExclusiveFile(snapshotPath, fullDoc);
    const sha256 = crypto.createHash("sha256").update(fullDoc, "utf8").digest("hex");

    ho.snapshot_path = snapshotPath;
    ho.snapshot_sha256 = sha256;
    ho.snapshot_source_msg_id = effectiveMsgId || null;
    ho.handoff_source = isSkillHandoff ? "skill_handoff" : "structured_6_section";
    if (effectiveHandoffFile) ho.original_handoff_file = effectiveHandoffFile;
    ho.updated_at = new Date().toISOString();
    let logRes;
    if (rosterUpdated) {
      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] });
    }
    atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
    return withSessionLogWarning(ho, logRes);
  } finally {
    lock.release();
  }
}

function verifyStopReceiptMessage({ ho, stopMsgId, verifiedStopMessage, routerRecord = null }) {
  if (!verifiedStopMessage || typeof verifiedStopMessage !== "object") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_STOP_RECEIPT",
      "Closing old member requires a verified inbound stop/detached-writers message from the old member."
    );
  }
  if (verifiedStopMessage.id !== stopMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "stopMsgId does not match verifiedStopMessage.id.");
  }
  const oldSurface = ho.old_surface || "terminal";
  const oldRecord = {
    surface: oldSurface,
    address: ho.old_address,
    terminal_handle: oldSurface === "terminal" ? (ho.old_terminal_handle || ho.old_address) : null,
    mail_sender_address: ho.old_mail_sender_address || ho.old_address,
    orca_session_id: ho.old_orca_session_id || null
  };
  if (!mailAddressMatchesRecord(verifiedStopMessage.from, oldRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_SENDER",
      `Stop receipt "${stopMsgId}" came from "${verifiedStopMessage.from}", not old member "${ho.old_address}".`
    );
  }
  if (routerRecord && !mailAddressMatchesRecord(verifiedStopMessage.to, routerRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_RECIPIENT",
      `Stop receipt "${stopMsgId}" was addressed to "${verifiedStopMessage.to || "missing"}", not on-duty router "${routerRecord.address}".`
    );
  }
  // Require either a confirmed router-sent stop control packet OR a verified member-initiated handoff submit!
  const isMemberInitiated = ho.initiated_by === "member" && Boolean(ho.writes_stopped_at);
  if (!isMemberInitiated && (!ho.stop_packet_id || (ho.stop_control_delivery_status !== "sent" && ho.stop_control_delivery_status !== "delivery_held"))) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_NOT_SENT",
      `Handoff "${ho.handoff_id}" stop control packet has not been confirmed sent yet (stop_packet_id="${ho.stop_packet_id || "none"}", status="${ho.stop_control_delivery_status || "unsent"}"); send the kind: handoff control mail first.`
    );
  }

  // Strictly parse structured control header fields (NEVER match Markdown headings or free-text narrative!)
  const { fields } = parseStructuredReply(verifiedStopMessage.body || "");

  if (fields.handoff_id !== ho.handoff_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_ID_MISMATCH",
      `Stop receipt "${stopMsgId}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${fields.handoff_id || "missing"}").`
    );
  }
  if (ho.stop_packet_id && fields.in_reply_to_packet !== ho.stop_packet_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_PACKET_MISMATCH",
      `Stop receipt "${stopMsgId}" must declare exact control field "in_reply_to_packet: ${ho.stop_packet_id}" matching the reserved handoff control packet (got "${fields.in_reply_to_packet || "missing"}").`
    );
  }
  if (fields.phase === "blocked" || fields.writes_frozen === "false" || fields.detached_writers_stopped === "false") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_OLD_STILL_WRITING",
      `Old member message "${stopMsgId}" reports blocked status, ongoing writes, or active background writers; refusing to close.`
    );
  }
  if (fields.phase !== "completed") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_CONTENT_INVALID",
      `Stop receipt "${stopMsgId}" must declare structured control field "phase: completed" (got "${fields.phase || "missing"}").`
    );
  }
  if (fields.writes_frozen !== "true" || fields.detached_writers_stopped !== "true") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_STOP_CONTENT_INVALID",
      `Stop receipt "${stopMsgId}" must explicitly declare BOTH structured control fields "writes_frozen: true" AND "detached_writers_stopped: true" (Markdown headings do not satisfy stop proof).`
    );
  }
}

export async function closeOldMember({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  handoffId,
  stopMsgId,
  verifiedStopMessage,
  keepWindow = false,
  independentLiveness = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!stopMsgId || !String(stopMsgId).trim()) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_STOP_RECEIPT",
      "Closing old member requires old member's stop/detached-writers confirmation message ID (--stop-msg-id)."
    );
  }

  // Inspect live terminal OUTSIDE lock first (for terminal old members only) so first-time host orcaSessionId can be pinned!
  const preHo = readHandoffState(runtimeDir, handoffId);
  const preOldSurface = preHo?.old_surface || "terminal";
  const preRosterSnap = readRoster(runtimeDir);
  const preOldWs = resolveHandoffMemberWorkspace(preRosterSnap, preHo, preRosterSnap?.members?.[preHo?.old_member_id], workspace);
  const preLiveInst = preHo && preOldSurface === "terminal"
    ? await inspectTerminalInstance(orcaClient, preHo.old_terminal_handle || preHo.old_address, preOldWs)
    : null;

  let ho;
  let pinLog;
  let prevStage;
  let opId;
  let controllerAddress;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      ho = readHandoffState(runtimeDir, handoffId);
      if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
      const preSeat = roster?.seats?.[ho.seat_id] || null;
      const preOldMem = roster?.members?.[ho.old_member_id] || null;
      const controller = assertControlCaller(roster, caller, {
        targetSeat: preSeat,
        targetMember: preOldMem,
        handoffState: ho,
        hasVerifiedStopReceipt: Boolean(stopMsgId && verifiedStopMessage),
        action: "handoff"
      });
      controllerAddress = controller.address;
      // Idempotent replay: if old member retirement was ALREADY confirmed, NEVER regress stage back to closing_old!
      if (
        (ho.stage === "closed_old" ||
          ho.stage === "spawning_successor" ||
          ho.stage === "verifying_new" ||
          ho.stage === "completed" ||
          ho.stage === "retired_no_reopen") &&
        isOldMemberRetired(ho)
      ) {
        return ho;
      }
      if (ho.stage === "closing_old") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_CLOSE_IN_PROGRESS",
          `Handoff "${handoffId}" is already closing old member "${ho.old_address}"; refusing concurrent close-old.`,
          { handoffId, stage: ho.stage }
        );
      }
      if (ho.stage !== "freezing" && ho.stage !== "close_unconfirmed") {
        throw new OrcaTeamError(
          "ERR_HANDOFF_INVALID_STAGE",
          `Cannot close old member for "${handoffId}" in stage "${ho.stage}".`,
          { handoffId, stage: ho.stage }
        );
      }
      if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_MISSING_SNAPSHOT",
          `Cannot close old member for "${handoffId}": immutable handoff snapshot is missing.`,
          { handoffId }
        );
      }
      if (ho.old_address === controllerAddress) {
        throw new OrcaTeamError("ERR_CANNOT_CLOSE_ROUTER", "Router cannot close its own session via handoff close-old.");
      }

      const oldMem = roster.members?.[ho.old_member_id] || null;
      const oldSurface = ho.old_surface || oldMem?.surface || "terminal";
      const oldOrigin = ho.old_origin || oldMem?.origin || "spawned";
      ho.old_surface = oldSurface;
      ho.old_origin = oldOrigin;
      if (oldSurface === "terminal" && preLiveInst && oldMem) {
        const oldWs = resolveHandoffMemberWorkspace(roster, ho, oldMem, workspace);
        const pinRes = verifyAndPinMemberLiveInstance({ member: oldMem, liveInst: preLiveInst, workspace: oldWs });
        if (pinRes.pinned) {
          ho.old_orca_session_id = oldMem.orca_session_id;
          ho.old_mail_sender_address = oldMem.mail_sender_address;
          ho.old_session_ref = oldMem.session_ref;
          pinLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem.round_id] });
        }
      }

      verifyStopReceiptMessage({ ho, stopMsgId: stopMsgId.trim(), verifiedStopMessage, routerRecord: controller });

      if (oldSurface === "chat" || keepWindow) {
        const now = new Date().toISOString();
        const isJoined = oldOrigin === "joined";
        const retirementKind = oldSurface === "chat" ? "chat_logical_retired" : "joined_logical_retired";
        if (keepWindow) ho.keep_window = true;
        ho.stage = "closed_old";
        ho.stop_msg_id = stopMsgId.trim();
        ho.exit_evidence = null;
        ho.retirement_evidence = {
          kind: retirementKind,
          stop_msg_id: stopMsgId.trim(),
          window_still_open: true,
          ...(oldSurface === "chat" ? { chat_window_still_open: true } : {}),
          confirmed_at: now
        };
        ho.updated_at = now;
        if (oldMem) {
          oldMem.status = "retired";
          oldMem.retired_at = now;
          oldMem.retirement_kind = retirementKind;
          oldMem.window_still_open = true;
          if (oldSurface === "chat") oldMem.chat_window_still_open = true;
          oldMem.stop_msg_id = stopMsgId.trim();
          oldMem.exit_evidence = null;
        }
        const closeLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] }, () => {
          atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
        });
        return withSessionLogWarning(ho, pinLog, closeLog);
      }

      prevStage = ho.stage;
      ho.stage = "closing_old";
      ho.stop_msg_id = stopMsgId.trim();
      ho.updated_at = new Date().toISOString();
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);

      opId = `op_ho_close_${crypto.randomBytes(4).toString("hex")}`;
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "handoff_close_old",
        handoff_id: handoffId,
        address: ho.old_address,
        tenure_id: controller.tenure_id
      });
    } catch (err) {
      if (pinLog?.session_log_error) err.details = withSessionLogWarning(err.details, pinLog);
      throw err;
    } finally {
      lock.release();
    }
  }

  const restoreStageOnPreCheckFailure = () => {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const liveHo = readHandoffState(runtimeDir, handoffId);
      if (liveHo && liveHo.stage === "closing_old") {
        liveHo.stage = prevStage;
        liveHo.updated_at = new Date().toISOString();
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      }
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
  };

  // Pre-close live terminal workspace, host, AND instance verification (never blindly close stale/wrong-workspace handle!)
  const oldRosterSnap = readRoster(runtimeDir);
  const oldWs = resolveHandoffMemberWorkspace(oldRosterSnap, ho, oldRosterSnap?.members?.[ho.old_member_id], workspace);
  const liveInst = await inspectTerminalInstance(orcaClient, ho.old_address, oldWs);
  if (!liveInst) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_HANDOFF_EXIT_UNCONFIRMED",
      `Old terminal "${ho.old_address}" not found live on host; terminal_not_found is never positive exit proof.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  if (oldWs && !rowBelongsToWorkspace(liveInst, oldWs)) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `Old terminal "${ho.old_address}" does not belong to current workspace; refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  const expectedHostId = oldWs?.hostId || workspace?.hostId || null;
  if (expectedHostId && liveInst.hostId && liveInst.hostId !== expectedHostId) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_HOST",
      `Old terminal "${ho.old_address}" belongs to host "${liveInst.hostId}", not "${expectedHostId}"; refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }
  if (ho.old_session_ref && liveInst.sessionRef && !sessionRefsMatch(ho.old_session_ref, liveInst.sessionRef)) {
    restoreStageOnPreCheckFailure();
    throw new OrcaTeamError(
      "ERR_TARGET_INSTANCE_MISMATCH",
      `Handle "${ho.old_address}" session instance ("${liveInst.sessionRef}") no longer matches old member ("${ho.old_session_ref}"); refusing to close.`,
      withSessionLogWarning({}, pinLog)
    );
  }

  let closeReceipt;
  try {
    closeReceipt = await orcaClient.closeTerminal(ho.old_address);
  } catch (err) {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const liveHo = readHandoffState(runtimeDir, handoffId);
      if (liveHo && liveHo.stage === "closing_old") {
        liveHo.stage = "close_unconfirmed";
        liveHo.updated_at = new Date().toISOString();
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      }
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
    if (pinLog?.session_log_error) err.details = withSessionLogWarning(err.details, pinLog);
    throw err;
  }

  const evidence = verifyPositiveStopEvidence({
    handle: ho.old_address,
    expectedPtyId: ho.old_pty_id || liveInst.ptyId,
    expectedIncarnationId: ho.old_incarnation_id || liveInst.incarnationId,
    closeReceipt,
    independentLiveness
  });

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const liveHo = readHandoffState(runtimeDir, handoffId);
    const seat = roster?.seats?.[liveHo?.seat_id] || null;
    const oldMemPre = roster?.members?.[liveHo?.old_member_id] || null;
    assertControlCaller(roster, caller, {
      targetSeat: seat,
      targetMember: oldMemPre,
      handoffState: liveHo,
      hasVerifiedStopReceipt: Boolean(stopMsgId && verifiedStopMessage),
      action: "handoff"
    });
    liveHo.exit_evidence = evidence;
    liveHo.updated_at = new Date().toISOString();

    const oldMem = roster.members?.[liveHo.old_member_id];
    if (evidence.confirmed) {
      liveHo.stage = "closed_old";
      if (oldMem) {
        oldMem.status = "retired";
        oldMem.retired_at = new Date().toISOString();
        oldMem.exit_evidence = evidence;
      }
    } else {
      liveHo.stage = "close_unconfirmed";
    }
    const closeLog = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      finishPendingOp(runtimeDir, opId);
    });

    if (!evidence.confirmed) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_EXIT_UNCONFIRMED",
        `Old member "${liveHo.old_address}" exit could not be positively confirmed (${evidence.reason}); blocking handoff.`,
        withSessionLogWarning({ handoffId, evidence }, pinLog, closeLog)
      );
    }

    return withSessionLogWarning(liveHo, pinLog, closeLog);
  } finally {
    lock.release();
  }
}

function loadPackSafe(packId, { homeDir = null, workspaceRoot = null } = {}) {
  if (!packId) return null;
  try {
    return loadPackForPreview(packId, { homeDir: homeDir || undefined, workspaceRoot });
  } catch {
    return null;
  }
}

function buildVerificationMail({ ho, roster, seat, member, handler = null, pack = null, effective = null, homeDir = null, workspaceRoot = null, env = process.env }) {
  const isRouterTarget = ho.target_kind === "router" || member.role === "router";
  const inheritedSkills = ho.required_skills || [];
  const orch = ho.inherited_orchestration || roster.active_orchestration;
  const ws = workspaceRoot || roster.workspace_root || null;
  const packId = seat?.pack_id || roster.active_orchestration?.id || "default";
  const verifyPack = pack || loadPackSafe(orch?.id, { homeDir, workspaceRoot: ws }) ||
    loadPackSafe(packId, { homeDir, workspaceRoot: ws }) ||
    loadPackSafe(roster.active_orchestration?.id, { homeDir, workspaceRoot: ws });
  const actionSpec = verifyPack ? getPackActionSkillSpec(verifyPack, "handoff.verify") : null;
  const skillRes = resolveRecipientSkills({
    agent: member.agent,
    recipientRole: member.role,
    homeDir: homeDir || undefined,
    workspaceRoot: ws,
    env,
    roleDefaults: inheritedSkills,
    actionSpec,
    mode: "inherit"
  });
  const skills = skillRes.effective_skills;
  const introLine = isRouterTarget
    ? `前任 Router 已通过 /handoff 技能整理完整交接文档并归档至 ${ho.snapshot_path}${ho.original_handoff_file ? `（原始路径：${ho.original_handoff_file}）` : ""}。请完整只读核对交接文档与当前团队花名册，确认待跟进事项后立即回信核验，接任 Router 岗位。`
    : ho.handoff_source === "skill_handoff"
      ? `前任成员已通过 /handoff 技能整理完整交接文档并归档至 ${ho.snapshot_path}${ho.original_handoff_file ? `（原始路径：${ho.original_handoff_file}）` : ""}。请完整只读核对交接文档（并按文档中建议技能按需查阅），交接核验完成后立即接续处理未完成事项。`
      : `请只读核对交接快照 ${ho.snapshot_path}。交接完成后继续处理未完成的任务。`;
  const body = [
    introLine,
    "请经原生邮件回复本信，控制头须从第一行开始，并据实填写待办事项与下一步：",
    `handoff_id: ${ho.handoff_id}`,
    `in_reply_to_packet: ${ho.verify_packet_id}`,
    "phase: completed",
    "handoff_verified: true",
    "pending_item: <快照中未完成的事项>",
    "next_step: <下一步操作与验证方法>"
  ];
  if (skills.length) {
    const evidence = skills.map(skill => ({ skill, source: "<实际读取的来源>", rule: "<本单相关规则>" }));
    body.push("skills_verified: true", `skill_evidence: ${JSON.stringify(evidence)}`,
      "缺少必需技能时请回 phase: blocked，不要确认交接。");
  }
  if (ho.inline_snapshot) body.push("", fs.readFileSync(ho.snapshot_path, "utf8"));
  const senderRec = handler || ho.handler || roster.router || { role: "workspace_session", member_id: null, address: null };
  const senderRole = senderRec.role === "router" || (!senderRec.role && roster.router) ? "router" : (senderRec.role || "workspace_session");
  const displayName = isRouterTarget ? "router" : (seat?.display_name || member.role);
  const wrappedBody = composeMailEnvelope({
    sender: {
      role: senderRole,
      display_name: senderRole,
      member_id: senderRec.member_id || null,
      address: senderRec.address || null
    },
    recipient: {
      role: member.role,
      display_name: displayName,
      member_id: member.member_id,
      gen: member.gen,
      address: member.address,
      seat_role_tier: seat?.seat_role_tier || null
    },
    workspaceRoot: ws,
    pack: verifyPack,
    taskId: seat?.task_id || null,
    kind: "handoff_verify",
    skillEntries: skillRes.entries,
    freshWorkerPerTask: Boolean(
      effective?.fresh_worker_per_task ??
      getPackKickoffConfirmation(roster, verifyPack?.pack_id || packId)?.fresh_worker_per_task ??
      false
    ),
    replyToAddress: senderRec.address || null,
    body: body.join("\n")
  });
  return {
    body: formatPacket({
      kind: "handoff_verify", packet_id: ho.verify_packet_id, workspace_key: roster.workspace_key,
      task_id: seat?.task_id || undefined, seat_id: seat?.seat_id || undefined, handoff_id: ho.handoff_id,
      from_role: senderRole, from_member: senderRec.member_id || undefined, from_address: senderRec.address || undefined,
      to_role: member.role, to_member: member.member_id, to_gen: member.gen ?? undefined, to_address: member.address,
      orchestration_id: orch?.id, orchestration_source: orch?.source, orchestration_sha256: orch?.sha256,
      active_skills_mode: skills.length ? "replace" : "inherit", active_skills: skills, body: wrappedBody
    }),
    skill_entries: skillRes.entries
  };
}

async function deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions }) {
  const statePath = getHandoffStatePath(runtimeDir, handoffId);
  const opId = `op_ho_verify_${crypto.randomUUID()}`;
  let options;
  let member;
  const reservation = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    const seat = roster?.seats?.[ho?.seat_id] || null;
    assertControlCaller(roster, caller, { targetSeat: seat, handoffState: ho, action: "handoff" });
    member = roster.members[ho.new_member_id];
    if (ho.stage !== "verify_mail_ready" && !(ho.stage === "verify_mail_unknown" && ho.verify_retry_request_id)) {
      throw new OrcaTeamError("ERR_HANDOFF_VERIFY_DELIVERY_PENDING",
        "Do not relaunch the successor. If verification delivery is unknown and has no retry ID, use handoff complete with the successor's reply.",
        { handoffId, stage: ho.stage });
    }
    assertRuntimeConsistent(runtimeDir);
    options = { to: member.address, subject: `handoff_verify:${handoffId}`, type: "question",
      bodyFile: ho.verify_mail_path, retryRequest: ho.verify_retry_request_id || undefined };
    beginPendingOp(runtimeDir, { op_id: opId, kind: "handoff_verify_mail", handoff_id: handoffId,
      packet_id: ho.verify_packet_id, target_member_id: member.member_id, retry_request_id: options.retryRequest || null });
    ho.stage = "verify_mail_sending";
    ho.verify_mail_op_id = opId;
    atomicWriteJson(statePath, ho);
  } finally {
    reservation.release();
  }

  let receipt;
  try {
    receipt = parseMailReceipt(await orcaClient.sendMail(options));
  } catch (err) {
    const lock = await acquireLaunchLock(runtimeDir, lockOptions);
    try {
      const ho = readHandoffState(runtimeDir, handoffId);
      ho.stage = "verify_mail_unknown";
      delete ho.verify_mail_op_id;
      ho.verify_retry_request_id = err.details?.orchestrationRequestId || err.details?.orcaData?.orchestrationRequestId || options.retryRequest || null;
      atomicWriteJson(statePath, ho);
      finishPendingOp(runtimeDir, opId);
    } finally {
      lock.release();
    }
    throw err;
  }
  const lock = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const ho = readHandoffState(runtimeDir, handoffId);
    ho.stage = "verifying_new";
    delete ho.verify_mail_op_id;
    ho.verify_message_id = receipt.messageId;
    ho.verify_delivery_held = receipt.deliveryHeld;
    ho.updated_at = new Date().toISOString();
    atomicWriteJson(statePath, ho);
    finishPendingOp(runtimeDir, opId);
    return { handoff: ho, member, verify_packet_id: ho.verify_packet_id, verify_message_id: receipt.messageId };
  } finally {
    lock.release();
  }
}

export async function spawnSuccessor({
  runtimeDir,
  orcaClient,
  workspace,
  caller,
  handoffId,
  candidate,
  pack = null,
  effective = null,
  promptBuilder = null,
  inlineSnapshot = false,
  retryLaunch = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!candidate || !candidate.agent) {
    throw new OrcaTeamError("ERR_MISSING_CANDIDATE", "spawnSuccessor requires candidate configuration.");
  }

  if (candidate.enabled === false) {
    throw new OrcaTeamError("ERR_CANDIDATE_DISABLED", `Candidate "${candidate.candidate_id}" is disabled.`);
  }
  const validatedSuccessorPrefs = validateLaunchPreferences({
    agent: candidate.agent,
    surface: candidate.surface,
    model: candidate.model || undefined,
    effort: candidate.effort || undefined
  });
  let requestedSurface = validatedSuccessorPrefs.surface;
  candidate = {
    ...candidate,
    model: validatedSuccessorPrefs.model,
    effort: validatedSuccessorPrefs.effort,
    surface: validatedSuccessorPrefs.surface
  };

  const previous = readHandoffState(runtimeDir, handoffId);
  if (["verify_mail_ready", "verify_mail_sending", "verify_mail_unknown"].includes(previous?.stage)) {
    return deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions });
  }

  let ho;
  let seat;
  let isRouterTarget = false;
  let displayName = null;
  let newMemberId;
  let newGen;
  let successorRole;
  let verifyPacketId;
  let launchPrompt;
  let launchParams;
  let logRes;
  let opId;
  let resolvedEffective = effective || null;
  {
    const lock = await acquireLaunchLock(runtimeDir, lockOptions);
    try {
      const pending = readPendingOps(runtimeDir);
      let recoveredOp = null;

      if (retryLaunch) {
        recoveredOp = Object.values(pending.ops || {}).find(
          (op) => op.kind === "handoff_spawn_successor" && op.handoff_id === handoffId && op.recovery_operation_id === retryLaunch
        ) || null;
        if (!recoveredOp) {
          throw new OrcaTeamError(
            "ERR_RETRY_OP_NOT_FOUND",
            `No pending unknown handoff_spawn_successor operation matches handoff "${handoffId}" and --retry-launch "${retryLaunch}".`,
            { handoffId, retryLaunch }
          );
        }
        assertRuntimeConsistent(runtimeDir, { ignorePendingOpIds: new Set([recoveredOp.op_id]) });
      } else {
        assertRuntimeConsistent(runtimeDir);
      }

      const roster = readRoster(runtimeDir);
      ho = readHandoffState(runtimeDir, handoffId);
      if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
      isRouterTarget = ho.target_kind === "router";
      seat = isRouterTarget ? null : roster?.seats?.[ho.seat_id];
      if (!isRouterTarget && !seat) {
        throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Seat "${ho.seat_id}" not found in roster.`);
      }
      const oldMem = roster?.members?.[ho.old_member_id] || null;
      const controller = assertControlCaller(roster, caller, { targetSeat: seat, targetMember: oldMem, handoffState: ho, action: "handoff" });
      if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
        throw new OrcaTeamError("ERR_HANDOFF_MISSING_SNAPSHOT", "Handoff snapshot missing; cannot spawn successor.");
      }
      const digest = crypto.createHash("sha256").update(fs.readFileSync(ho.snapshot_path)).digest("hex");
      if (digest !== ho.snapshot_sha256) {
        throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_TAMPERED", "The handoff snapshot changed before the successor was launched.");
      }
      if (!ho.stop_msg_id || !isOldMemberRetired(ho)) {
        throw new OrcaTeamError("ERR_HANDOFF_EXIT_UNCONFIRMED", "Old member retirement is not positively confirmed; cannot spawn successor.");
      }

      const authoritativePackId = seat?.pack_id || pack?.pack_id || roster.active_orchestration?.id || "default";
      const successorPack = (pack && pack.pack_id === authoritativePackId)
        ? pack
        : (loadPackSafe(authoritativePackId, { homeDir, workspaceRoot: workspace?.workspaceRoot || roster.workspace_root || null }) || pack || { pack_id: authoritativePackId, roles: {}, manifest: {} });
      successorRole = isRouterTarget
        ? "router"
        : (!seat.pack_id && successorPack?.manifest?.role_aliases ? normalizePackRole(successorPack, seat.role).role : seat.role);
      displayName = isRouterTarget ? "router" : (seat.display_name || successorRole);
      if (recoveredOp) {
        newMemberId = recoveredOp.new_member_id;
        newGen = recoveredOp.new_gen;
        verifyPacketId = recoveredOp.verify_packet_id;
        opId = recoveredOp.op_id;
      } else {
        if (ho.stage !== "closed_old") {
          throw new OrcaTeamError("ERR_HANDOFF_SUCCESSOR_ALREADY_SPAWNING",
            `Handoff "${handoffId}" is in stage "${ho.stage}". Do not launch another successor.`);
        }
        const lockEffective = reloadDiskEffectiveIfApplicable({
          effective,
          homeDir,
          workspaceRoot: workspace?.workspaceRoot || null,
          packId: successorPack.pack_id,
          runtimeDir
        });
        resolvedEffective = lockEffective;
        assertKickoffApprovedForLaunch({
          roster,
          pack: successorPack,
          role: successorRole,
          candidate,
          requestedSurface,
          effective: lockEffective
        });
        newGen = isRouterTarget ? ((oldMem?.gen ?? ho.old_gen ?? 1) + 1) : seat.next_gen;
        newMemberId = isRouterTarget
          ? `mem_router_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`
          : `mem_${crypto.randomUUID()}`;
        verifyPacketId = `pkt_hv_${crypto.randomUUID()}`;
        opId = `op_ho_spawn_${crypto.randomBytes(4).toString("hex")}`;
      }

      const meta = { role: successorRole, seatId: seat?.seat_id || null, memberId: newMemberId, gen: newGen,
        taskId: seat?.task_id || null, displayName, seatTier: seat?.seat_role_tier || null,
        packId: seat?.pack_id || successorPack.pack_id, isHandoff: true };
      launchPrompt = composeLaunchPrompt(meta, promptBuilder);
      if (recoveredOp && candidate.surface === undefined) requestedSurface = recoveredOp.launch_params.surface;
      const succLaunchWs = isRouterTarget ? workspace : resolveMemberWorkspace(roster, seat, workspace);
      launchParams = {
        agent: candidate.agent, surface: requestedSurface || null, model: candidate.model || null, effort: candidate.effort || null,
        worktree: succLaunchWs.address.worktree, environment: succLaunchWs.address.environment || null,
        prompt_sha256: crypto.createHash("sha256").update(launchPrompt, "utf8").digest("hex")
      };
      if (recoveredOp && JSON.stringify(recoveredOp.launch_params) !== JSON.stringify(launchParams)) {
        throw new OrcaTeamError("ERR_RETRY_PARAMS_MISMATCH", "Retry with the exact original successor launch parameters.");
      }
      if (!recoveredOp) {
        if (seat) seat.next_gen = newGen + 1;
        ho.new_member_id = newMemberId;
        ho.new_gen = newGen;
        ho.verify_packet_id = verifyPacketId;
        ho.inline_snapshot = inlineSnapshot;
        ho.no_reopen = false;
      }
      ho.stage = "spawning_successor";
      ho.updated_at = new Date().toISOString();
      beginPendingOp(runtimeDir, {
        op_id: opId,
        kind: "handoff_spawn_successor",
        target_kind: isRouterTarget ? "router" : "seat",
        handoff_id: handoffId,
        new_member_id: newMemberId,
        new_gen: newGen,
        verify_packet_id: verifyPacketId,
        launch_params: launchParams,
        recovery_operation_id: retryLaunch || recoveredOp?.recovery_operation_id || null,
        tenure_id: controller.tenure_id,
        status: retryLaunch ? "retrying_launch" : "launching"
      });
      atomicWriteJson(getRosterPath(runtimeDir), roster);
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
    } finally {
      lock.release();
    }
  }

  const succRosterSnap = readRoster(runtimeDir);
  const succSeatSnap = isRouterTarget ? null : (succRosterSnap?.seats?.[ho?.seat_id] || null);
  const succTargetWs = isRouterTarget ? workspace : resolveMemberWorkspace(succRosterSnap, succSeatSnap, workspace);
  let verified;
  let promptFailed = false;
  let launchOperationId = null;
  try {
    const receipt = await orcaClient.launchAgent({
      agent: candidate.agent,
      surface: requestedSurface || undefined,
      model: candidate.model || undefined,
      effort: candidate.effort || undefined,
      worktree: succTargetWs.address.worktree,
      environment: succTargetWs.address.environment || undefined,
      prompt: launchPrompt,
      retryLaunch: retryLaunch || undefined
    });
    verified = verifyLaunchReceipt({
      requestedSurface,
      hasPrompt: true,
      expectedWorktreeId: succTargetWs.worktreeId || null,
      receipt
    });
    launchOperationId = verified.operationId || retryLaunch || null;
  } catch (err) {
    if (err.code === "ERR_LAUNCH_PROMPT_FAILED" && (err.details?.handle || err.details?.sessionId)) {
      promptFailed = true;
      launchOperationId = err.details.operationId || retryLaunch || null;
      const actualSurf = err.details.actualSurface || requestedSurface || (err.details.sessionId ? "chat" : "terminal");
      verified = {
        kind: actualSurf === "chat" ? "structured" : "terminal",
        surface: actualSurf,
        handle: err.details.handle || null,
        sessionId: err.details.sessionId || null,
        address: actualSurf === "chat" ? `orca_session_id:${err.details.sessionId}` : err.details.handle,
        paneKey: err.details.paneKey || null,
        operationId: launchOperationId
      };
    } else {
      const recoveryOpId = err.details?.orcaData?.operationId || err.details?.operationId || retryLaunch || null;
      const lock = await acquireLaunchLock(runtimeDir, lockOptions);
      try {
        const liveHo = readHandoffState(runtimeDir, handoffId);
        liveHo.stage = "spawn_failed_unverified";
        liveHo.operation_id = recoveryOpId;
        liveHo.last_error = { code: err.code || "ERR_LAUNCH_FAILED", message: err.message };
        atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
        if (recoveryOpId || err?.details?.orcaCode === "agent_session_operation_unknown") {
          beginPendingOp(runtimeDir, {
            op_id: opId,
            kind: "handoff_spawn_successor",
            handoff_id: handoffId,
            new_member_id: newMemberId,
            new_gen: newGen,
            verify_packet_id: verifyPacketId,
            launch_params: launchParams,
            recovery_operation_id: recoveryOpId,
            status: "unknown_launch_outcome"
          });
        } else {
          finishPendingOp(runtimeDir, opId);
        }
      } finally {
        lock.release();
      }
      throw err;
    }
  }

  const surface = verified.surface || "terminal";
  const termInfo = surface === "terminal" && verified.handle
    ? await inspectTerminalInstance(orcaClient, verified.handle, succTargetWs)
    : null;

  let displaySynced = false;
  try {
    const renameRes = await orcaClient.renameMember({
      surface,
      handle: verified.handle,
      sessionId: verified.sessionId,
      title: displayName
    });
    displaySynced = verifyRenameReceipt({
      surface,
      handle: verified.handle,
      title: displayName,
      receipt: renameRes
    });
  } catch {
    displaySynced = false;
  }

  const lock = await acquireLaunchLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const liveHo = readHandoffState(runtimeDir, handoffId);
    const liveSeat = isRouterTarget ? null : (roster?.seats?.[liveHo?.seat_id] || null);
    const handlerCtrl = assertControlCaller(roster, caller, {
      targetSeat: liveSeat,
      targetMember: roster?.members?.[liveHo?.old_member_id] || null,
      handoffState: liveHo,
      action: "handoff"
    });

    const sessionRef =
      termInfo?.sessionRef ||
      computeSessionRef({
        surface,
        handle: verified.handle,
        paneKey: verified.paneKey || null,
        orcaSessionId: verified.sessionId || null
      });

    const effectivePackId = liveSeat?.pack_id || pack?.pack_id || roster.active_orchestration?.id || "default";
    const newMember = {
      member_id: newMemberId,
      seat_id: liveSeat?.seat_id || null,
      managed: !isRouterTarget,
      gen: newGen,
      role: successorRole,
      candidate_id: candidate.candidate_id || null,
      agent: candidate.agent,
      model: candidate.model || null,
      effort: candidate.effort || null,
      round_id: roster.members[liveHo.old_member_id]?.round_id || ensureActiveRoundInRoster(roster).round_id,
      pack_id: effectivePackId,
      worktree_id: succTargetWs.worktreeId || null,
      worktree_address: succTargetWs.address?.worktree || null,
      worktree_path: succTargetWs.workspaceRoot || null,
      worktree_branch: succTargetWs.branch || null,
      started_at: new Date().toISOString(),
      requested_surface: requestedSurface || "auto",
      surface,
      address: verified.address,
      terminal_handle: surface === "terminal" ? verified.handle : null,
      mail_sender_address:
        surface === "terminal" && termInfo?.orcaSessionId
          ? `orca_session_id:${termInfo.orcaSessionId}`
          : verified.address,
      pty_id: termInfo?.ptyId || null,
      incarnation_id: termInfo?.incarnationId || null,
      pane_key: termInfo?.paneKey || verified.paneKey || null,
      tab_id: termInfo?.tabId || null,
      leaf_id: termInfo?.leafId || null,
      orca_session_id: termInfo?.orcaSessionId || verified.sessionId || null,
      host_id: termInfo?.hostId || workspace?.hostId || null,
      work_epoch: 0,
      fresh_worker_per_task: Boolean(
        resolvedEffective?.fresh_worker_per_task ??
        getPackKickoffConfirmation(roster, effectivePackId)?.fresh_worker_per_task ??
        roster.members?.[liveHo.old_member_id]?.fresh_worker_per_task ??
        false
      ),
      operation_id: launchOperationId,
      session_ref: sessionRef,
      status: promptFailed ? "unverified" : "pending_verification",
      prompt_delivered: !promptFailed,
      display_synced: displaySynced,
      retired_at: null
    };

    roster.members[newMemberId] = newMember;

    liveHo.stage = promptFailed ? "spawn_unverified" : "verify_mail_ready";
    if (!promptFailed) {
      const bodyFile = safeJoinUnder(runtimeDir, "handoffs", `${handoffId}.verify.txt`);
      const verifyBuilt = buildVerificationMail({
        ho: liveHo,
        roster,
        seat: liveSeat,
        member: newMember,
        handler: handlerCtrl,
        pack,
        effective: resolvedEffective,
        homeDir,
        workspaceRoot: workspace?.workspaceRoot || roster.workspace_root || null
      });
      writeExclusiveFile(bodyFile, verifyBuilt.body);
      liveHo.verify_mail_path = bodyFile;
      liveHo.verify_skill_entries = verifyBuilt.skill_entries;
    }
    liveHo.new_member_address = newMember.address;
    liveHo.new_member_session_ref = sessionRef;
    liveHo.operation_id = launchOperationId;
    liveHo.updated_at = new Date().toISOString();

    logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [newMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
      finishPendingOp(runtimeDir, opId);
    });

    if (promptFailed) {
      throw new OrcaTeamError(
        "ERR_LAUNCH_PROMPT_FAILED",
        `Successor terminal "${verified.address}" opened (operationId=${launchOperationId || "none"}) and was recorded as unverified, but the standby prompt was not delivered; inspect instead of relaunching.`,
        withSessionLogWarning({ handoff: liveHo, member: newMember }, logRes)
      );
    }

  } finally {
    lock.release();
  }
  try {
    const verifiedMail = await deliverSuccessorVerification({ runtimeDir, caller, handoffId, orcaClient, lockOptions });
    return withSessionLogWarning(verifiedMail, logRes);
  } catch (err) {
    if (logRes?.session_log_error) err.details = withSessionLogWarning(err.details, logRes);
    throw err;
  }
}

function parsePerSkillEvidence(rawValue) {
  if (!rawValue || typeof rawValue !== "string") return new Map();
  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    throw new OrcaTeamError(
      "ERR_HANDOFF_SKILL_UNVERIFIED",
      "skill_evidence control field must be valid JSON array or object mapping each required skill to { source, rule }."
    );
  }
  const map = new Map();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item.skill === "string" && item.skill.trim()) {
        map.set(item.skill.trim(), item);
      }
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [skill, val] of Object.entries(parsed)) {
      if (skill.trim() && val && typeof val === "object") {
        map.set(skill.trim(), { skill: skill.trim(), ...val });
      }
    }
  }
  return map;
}

function verifySuccessorMessage({ ho, newMember, verifyMsgId, verifiedVerifyMessage, routerRecord = null }) {
  if (!verifiedVerifyMessage || typeof verifiedVerifyMessage !== "object") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_MISSING_VERIFY_RECEIPT",
      "handoff complete requires a verified inbound verification reply message from the successor."
    );
  }
  if (verifiedVerifyMessage.id !== verifyMsgId) {
    throw new OrcaTeamError("ERR_EVIDENCE_MISMATCH", "verifyMsgId does not match verifiedVerifyMessage.id.");
  }
  if (!mailAddressMatchesRecord(verifiedVerifyMessage.from, newMember)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_SENDER",
      `Verification reply "${verifyMsgId}" came from "${verifiedVerifyMessage.from}", not successor "${newMember.address}".`
    );
  }
  if (routerRecord && !mailAddressMatchesRecord(verifiedVerifyMessage.to, routerRecord)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_WRONG_RECIPIENT",
      `Verification reply "${verifyMsgId}" was addressed to "${verifiedVerifyMessage.to || "missing"}", not on-duty router "${routerRecord.address}".`
    );
  }

  // Strictly parse structured control header fields (NEVER substring or heading keywords!)
  const { fields } = parseStructuredReply(verifiedVerifyMessage.body || "");

  if (fields.handoff_id !== ho.handoff_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_MISMATCH",
      `Verification reply "${verifyMsgId}" must declare exact control field "handoff_id: ${ho.handoff_id}" (got "${fields.handoff_id || "missing"}").`
    );
  }
  if (ho.verify_packet_id && fields.in_reply_to_packet !== ho.verify_packet_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_MISMATCH",
      `Verification reply "${verifyMsgId}" must declare exact control field "in_reply_to_packet: ${ho.verify_packet_id}" (got "${fields.in_reply_to_packet || "missing"}").`
    );
  }
  if (fields.phase === "blocked" || fields.handoff_verified === "false" || fields.skills_verified === "false") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_SUCCESSOR_BLOCKED",
      `Successor reply "${verifyMsgId}" reports blocked status or unverified skill/handoff.`
    );
  }
  if (fields.phase !== "completed" || fields.handoff_verified !== "true") {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare BOTH "phase: completed" AND "handoff_verified: true" (got phase="${fields.phase || "missing"}", handoff_verified="${fields.handoff_verified || "missing"}").`
    );
  }

  const pendingItem = (fields.pending_item || "").trim();
  const nextStep = (fields.next_step || "").trim();
  const placeholder = /^(none|n\/a|null|无|暂无|-)$/i;
  if (pendingItem.length < 3 || ((ho.source_packet_ids?.length || 0) > 0 && placeholder.test(pendingItem))) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare a concrete non-empty structured "pending_item" field.`
    );
  }
  if (nextStep.length < 3 || placeholder.test(nextStep)) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_VERIFY_INCOMPLETE",
      `Successor reply "${verifyMsgId}" must declare a concrete non-empty structured "next_step" field.`
    );
  }

  const verifyActionRequired = requiredSkillsForVerification(ho.verify_skill_entries || []).map((e) => e.skill);
  const allRequiredSkills = Array.from(new Set([...(ho.required_skills || []), ...verifyActionRequired]));
  if (allRequiredSkills.length > 0) {
    if (fields.skills_verified !== "true") {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SKILL_UNVERIFIED",
        `Successor reply "${verifyMsgId}" must declare "skills_verified: true" for required skills [${allRequiredSkills.join(", ")}].`
      );
    }
    const evidenceMap = parsePerSkillEvidence(fields.skill_evidence);
    const missingOrInvalid = [];
    for (const sk of allRequiredSkills) {
      const entry = evidenceMap.get(sk);
      const badStatus = entry?.status === "missing" || entry?.status === "blocked";
      const srcOk = typeof entry?.source === "string" && entry.source.trim().length >= 3;
      const ruleOk = typeof entry?.rule === "string" && entry.rule.trim().length >= 4;
      if (!entry || badStatus || !srcOk || !ruleOk) {
        missingOrInvalid.push(sk);
      }
    }
    if (missingOrInvalid.length > 0) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_SKILL_UNVERIFIED",
        `Successor verification reply "${verifyMsgId}" is missing valid per-skill { source, rule } evidence for: ${missingOrInvalid.join(", ")}.`,
        { missingOrInvalid }
      );
    }
  }
}

export function completeHandoff({
  runtimeDir,
  workspace = null,
  caller,
  handoffId,
  verifyMsgId,
  verifiedVerifyMessage,
  liveSuccessorInstance = null,
  verifiedSummary = null,
  homeDir = null, sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!verifyMsgId || !String(verifyMsgId).trim()) {
    throw new OrcaTeamError("ERR_HANDOFF_MISSING_VERIFY_RECEIPT", "handoff complete requires successor's verification --verify-msg-id.");
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
    const isRouterTarget = ho.target_kind === "router";
    const seat = isRouterTarget ? null : roster?.seats?.[ho.seat_id];
    const oldMem = roster?.members?.[ho.old_member_id] || null;
    const controller = assertControlCaller(roster, caller, { targetSeat: seat, targetMember: oldMem, handoffState: ho, action: "handoff" });
    if (isRouterTarget) {
      if (roster.router_handoff_id !== ho.handoff_id) {
        throw new OrcaTeamError("ERR_HANDOFF_SEAT_MISMATCH", `Router is not actively bound to handoff "${handoffId}".`);
      }
    } else if (!seat || seat.handoff_id !== ho.handoff_id) {
      throw new OrcaTeamError("ERR_HANDOFF_SEAT_MISMATCH", `Seat "${ho.seat_id}" is not actively bound to handoff "${handoffId}".`);
    }
    if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
      throw new OrcaTeamError("ERR_HANDOFF_MISSING_SNAPSHOT", "Handoff snapshot missing.");
    }
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(ho.snapshot_path, "utf8"), "utf8").digest("hex");
    if (actualSha !== ho.snapshot_sha256) {
      throw new OrcaTeamError("ERR_HANDOFF_SNAPSHOT_TAMPERED", "Handoff snapshot digest does not match recorded sha256.");
    }
    if (!ho.stop_msg_id || !isOldMemberRetired(ho)) {
      throw new OrcaTeamError("ERR_HANDOFF_EXIT_UNCONFIRMED", "Old member stop receipt and verified retirement evidence are required.");
    }
    // Older handoffs delivered the packet in the launch prompt. If a native
    // send lost its receipt, only the successor's reply to that packet can prove delivery.
    const deliveryUnknown = ho.stage === "verify_mail_unknown" && Boolean(ho.verify_packet_id);
    const deliveryConfirmed = ho.stage === "verifying_new" && (!ho.verify_mail_path || Boolean(ho.verify_message_id));
    if (!deliveryConfirmed && !deliveryUnknown) {
      throw new OrcaTeamError("ERR_HANDOFF_VERIFY_DELIVERY_PENDING", "Verification delivery is not confirmed or ready for reply-based recovery.");
    }
    const newMember = roster.members?.[ho.new_member_id];
    if (!newMember || newMember.status !== "pending_verification" || newMember.gen !== ho.new_gen) {
      throw new OrcaTeamError("ERR_HANDOFF_NO_PENDING_SUCCESSOR", "No pending_verification successor found for this handoff.");
    }

    // UNCONDITIONALLY require verified live host confirmation that this exact successor (terminal OR chat) is still live!
    // Never activate a successor based solely on an earlier verification email if the successor died, disappeared, or swapped sessions.
    const newWs = resolveHandoffMemberWorkspace(roster, ho, newMember, workspace);
    if (newMember.surface === "chat") {
      const bareSuccId = (newMember.orca_session_id || newMember.address || "").replace(/^orca_session_id:/, "");
      const instBareId = (liveSuccessorInstance?.orcaSessionId || "").replace(/^orca_session_id:/, "");
      const expectedHost = newMember.host_id || newWs?.hostId || workspace?.hostId || null;
      const actualHost = liveSuccessorInstance?.hostId || liveSuccessorInstance?.executionHostId || null;
      // When expectedHost is known, require positively verified matching actualHost (missing hostId is NOT a match!).
      const hostMatches = expectedHost ? Boolean(actualHost && actualHost === expectedHost) : true;
      const chatLive = Boolean(
        liveSuccessorInstance &&
        liveSuccessorInstance.surface === "chat" &&
        liveSuccessorInstance.live === true &&
        !liveSuccessorInstance.duplicateLocation &&
        bareSuccId &&
        instBareId === bareSuccId &&
        hostMatches &&
        (!newWs || rowBelongsToWorkspace(liveSuccessorInstance, newWs))
      );
      if (!chatLive) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SUCCESSOR_NOT_LIVE",
          `Cannot complete handoff "${handoffId}": successor chat session "${newMember.address}" is not confirmed live on the expected workspace/host.`,
          {
            handoffId,
            newMemberId: newMember.member_id,
            address: newMember.address,
            expectedHost,
            actualHost
          }
        );
      }
    } else {
      if (!liveSuccessorInstance || !isTerminalLive(liveSuccessorInstance)) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_SUCCESSOR_NOT_LIVE",
          `Cannot complete handoff "${handoffId}": successor terminal "${newMember.address}" is not confirmed live and connected on host.`,
          { handoffId, newMemberId: newMember.member_id, address: newMember.address }
        );
      }
      const pinRes = verifyAndPinMemberLiveInstance({ member: newMember, liveInst: liveSuccessorInstance, workspace: newWs });
      if (pinRes.pinned) {
        ho.new_member_session_ref = newMember.session_ref;
        ho.new_member_orca_session_id = newMember.orca_session_id;
      }
    }

    verifySuccessorMessage({
      ho,
      newMember,
      verifyMsgId: verifyMsgId.trim(),
      verifiedVerifyMessage,
      routerRecord: controller
    });

    const opId = `op_ho_complete_${crypto.randomBytes(4).toString("hex")}`;
    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "handoff_complete",
      target_kind: isRouterTarget ? "router" : "seat",
      handoff_id: handoffId,
      seat_id: ho.seat_id || null,
      new_member_id: newMember.member_id,
      tenure_id: controller.tenure_id
    });

    const now = new Date().toISOString();
    newMember.status = "active";
    if (isRouterTarget) {
      const newTenureId = `ten_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
      roster.router = {
        tenure_id: newTenureId,
        member_id: newMember.member_id,
        address: newMember.address,
        terminal_handle: newMember.surface === "terminal" ? (newMember.terminal_handle || newMember.address) : null,
        mail_sender_address: newMember.mail_sender_address || newMember.address,
        orca_session_id: newMember.orca_session_id || null,
        surface: newMember.surface || "terminal",
        agent: newMember.agent || null,
        session_ref: newMember.session_ref || null,
        updated_at: now
      };
      roster.router_handoff_id = null;
      roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
      roster.tenure_history.push({
        tenure_id: newTenureId,
        previous_tenure_id: ho.old_tenure_id || null,
        member_id: newMember.member_id,
        address: newMember.address,
        handoff_id: ho.handoff_id,
        handled_by_member_id: controller.member_id || null,
        handled_by_role: controller.role || null,
        started_at: now,
        kind: "pm_router_handoff"
      });
      const activeRound = ensureActiveRoundInRoster(roster);
      if (Array.isArray(activeRound.router_member_ids) && !activeRound.router_member_ids.includes(newMember.member_id)) {
        activeRound.router_member_ids.push(newMember.member_id);
      }
      ho.new_tenure_id = newTenureId;
    } else {
      roster.seats[ho.seat_id].current_member_id = newMember.member_id;
      roster.seats[ho.seat_id].handoff_id = null;
    }

    ho.stage = "completed";
    ho.verify_msg_id = verifyMsgId.trim();
    if (deliveryUnknown) {
      ho.verify_delivery_evidence = {
        kind: "successor_reply", msg_id: ho.verify_msg_id, in_reply_to_packet: ho.verify_packet_id,
        from: verifiedVerifyMessage.from, to: verifiedVerifyMessage.to
      };
    }
    ho.verified_summary = (verifiedSummary || verifiedVerifyMessage.body || "").trim();
    ho.completed_at = now;
    ho.updated_at = now;

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [newMember.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
      finishPendingOp(runtimeDir, opId);
    });

    return withSessionLogWarning({
      handoff: ho,
      new_member: newMember,
      ...(isRouterTarget ? { new_router: roster.router } : {})
    }, logRes);
  } finally {
    lock.release();
  }
}

/**
 * Retires an old member after stop-write & /handoff snapshot archiving WITHOUT spawning any successor.
 * Clears seat occupancy (or unbinds roster.router if target_kind === "router") and marks stage "retired_no_reopen".
 */
export async function finalizeHandoffStop({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  handoffId,
  stopMsgId = null,
  verifiedStopMessage = null,
  keepWindow = false,
  independentLiveness = null,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  const preHo = readHandoffState(runtimeDir, handoffId);
  if (!preHo) {
    throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`, { handoffId });
  }
  if (preHo.stage === "retired_no_reopen") {
    return {
      handoff: preHo,
      already_retired: true,
      target_kind: preHo.target_kind || "seat",
      role: preHo.role || null,
      display_name: preHo.display_name || preHo.role || null,
      seat_id: preHo.seat_id || null,
      task_id: preHo.task_id || null,
      retired_member_id: preHo.old_member_id,
      retired_address: preHo.old_address,
      snapshot_path: preHo.snapshot_path || null,
      original_handoff_file: preHo.original_handoff_file || null
    };
  }

  let closedLog = null;
  if (!isOldMemberRetired(preHo)) {
    closedLog = await closeOldMember({
      runtimeDir,
      orcaClient,
      workspace,
      caller,
      handoffId,
      stopMsgId: stopMsgId || preHo.member_submitted_msg_id || preHo.snapshot_source_msg_id || preHo.stop_msg_id || null,
      verifiedStopMessage,
      keepWindow,
      independentLiveness,
      homeDir,
      sessionDir,
      lockOptions
    });
  }

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    const ho = readHandoffState(runtimeDir, handoffId);
    if (!ho) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
    if (ho.stage === "retired_no_reopen") {
      return {
        handoff: ho,
        already_retired: true,
        target_kind: ho.target_kind || "seat",
        role: ho.role || null,
        display_name: ho.display_name || ho.role || null,
        seat_id: ho.seat_id || null,
        task_id: ho.task_id || null,
        retired_member_id: ho.old_member_id,
        retired_address: ho.old_address,
        snapshot_path: ho.snapshot_path || null,
        original_handoff_file: ho.original_handoff_file || null
      };
    }

    const isRouterTarget = ho.target_kind === "router";
    const seat = isRouterTarget ? null : (roster?.seats?.[ho.seat_id] || null);
    const oldMem = roster?.members?.[ho.old_member_id] || null;
    const controller = assertControlCaller(roster, caller, {
      targetSeat: seat,
      targetMember: oldMem,
      handoffState: ho,
      hasVerifiedStopReceipt: Boolean(ho.stop_msg_id),
      action: "handoff"
    });

    if (ho.stage !== "closed_old") {
      throw new OrcaTeamError(
        "ERR_HANDOFF_INVALID_STAGE",
        `Cannot finalize stop for handoff "${handoffId}" in stage "${ho.stage}" (expected "closed_old").`,
        { handoffId, stage: ho.stage }
      );
    }
    if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
      throw new OrcaTeamError("ERR_HANDOFF_MISSING_SNAPSHOT", `Handoff "${handoffId}" snapshot is missing.`);
    }
    if (!isOldMemberRetired(ho)) {
      throw new OrcaTeamError("ERR_HANDOFF_EXIT_UNCONFIRMED", `Old member retirement is not confirmed for "${handoffId}".`);
    }
    if (isRouterTarget) {
      if (roster.router_handoff_id !== ho.handoff_id) {
        throw new OrcaTeamError("ERR_HANDOFF_SEAT_MISMATCH", `Router is not actively bound to handoff "${handoffId}".`);
      }
    } else if (!seat || seat.handoff_id !== ho.handoff_id) {
      throw new OrcaTeamError("ERR_HANDOFF_SEAT_MISMATCH", `Seat "${ho.seat_id}" is not actively bound to handoff "${handoffId}".`);
    }

    const opId = `op_ho_stop_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    beginPendingOp(runtimeDir, {
      op_id: opId,
      kind: "handoff_finalize_stop",
      target_kind: isRouterTarget ? "router" : "seat",
      handoff_id: handoffId,
      seat_id: ho.seat_id || null,
      tenure_id: controller.tenure_id
    });

    if (isRouterTarget) {
      roster.router = null;
      roster.router_handoff_id = null;
      roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
      roster.tenure_history.push({
        tenure_id: null,
        previous_tenure_id: ho.old_tenure_id || null,
        member_id: ho.old_member_id,
        address: ho.old_address,
        handoff_id: ho.handoff_id,
        handled_by_member_id: controller.member_id || null,
        handled_by_role: controller.role || null,
        retired_at: now,
        kind: "router_retired_no_reopen"
      });
    } else {
      seat.current_member_id = null;
      seat.handoff_id = null;
    }

    ho.stage = "retired_no_reopen";
    ho.no_reopen = true;
    ho.completed_at = now;
    ho.updated_at = now;

    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [oldMem?.round_id] }, () => {
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), ho);
      finishPendingOp(runtimeDir, opId);
    });

    return withSessionLogWarning({
      handoff: ho,
      already_retired: false,
      target_kind: isRouterTarget ? "router" : "seat",
      role: ho.role || oldMem?.role || null,
      display_name: ho.display_name || seat?.display_name || ho.role || oldMem?.role || null,
      seat_id: ho.seat_id || null,
      task_id: ho.task_id || null,
      retired_member_id: ho.old_member_id,
      retired_address: ho.old_address,
      snapshot_path: ho.snapshot_path,
      original_handoff_file: ho.original_handoff_file || null
    }, closedLog, logRes);
  } finally {
    lock.release();
  }
}

export function writeStopSummaryMarkdown({
  runtimeDir,
  workspaceRoot = null,
  controller = null,
  retiredEntries = []
} = {}) {
  if (!Array.isArray(retiredEntries) || retiredEntries.length === 0) return null;
  const hoDir = path.join(runtimeDir, "handoffs");
  fs.mkdirSync(hoDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `stop-summary-${stamp}-${crypto.randomBytes(2).toString("hex")}.md`;
  const summaryPath = safeJoinUnder(runtimeDir, "handoffs", fileName);
  const lines = [
    "# Orca Team 停工交接汇总（无新开）",
    "",
    `- 生成时间：${new Date().toISOString()}`,
    ...(workspaceRoot ? [`- 工作区：${workspaceRoot}`] : []),
    ...(controller?.address ? [`- 执行者：${controller.role || "controller"} (${controller.address})`] : []),
    `- 本次停工成员数：${retiredEntries.length}`,
    "",
    "| 岗位 | 名称 | 任务 | 已退役成员 | 归档交接文档 | 原始 /handoff 文件 |",
    "| --- | --- | --- | --- | --- | --- |"
  ];
  for (const item of retiredEntries) {
    lines.push(
      `| ${item.role || "-"} | ${item.display_name || item.role || "-"} | ${item.task_id || "-"} | ${item.retired_member_id || "-"} (${item.retired_address || "-"}) | ${item.snapshot_path || "-"} | ${item.original_handoff_file || "-"} |`
    );
  }
  lines.push(
    "",
    "## 后续恢复说明",
    "",
    "- 所有成员的 `/handoff` 交接快照已脱敏并持久化保存在上述 `归档交接文档` 路径中。",
    "- 下次恢复工作时，可先阅读对应快照，再按需通过 `router bind` / `member open` 重新拉起所需岗位并附上对应快照路径继续推进。",
    ""
  );
  writeExclusiveFile(summaryPath, lines.join("\n"));
  return summaryPath;
}

function resolveSubmitHandlerRecord(roster, { to = null, excludeMemberId = null } = {}) {
  const toRecord = (m) => {
    if (!m) return null;
    const isRouter = m.role === "router" || roster?.router?.member_id === m.member_id;
    return {
      member_id: m.member_id || null,
      role: isRouter ? "router" : (m.role || "workspace_session"),
      address: m.address,
      terminal_handle: m.surface === "terminal" ? (m.terminal_handle || m.address) : null,
      mail_sender_address: m.mail_sender_address || m.address,
      orca_session_id: m.orca_session_id || null,
      session_ref: m.session_ref || null,
      tenure_id: isRouter ? (roster?.router?.tenure_id || null) : null
    };
  };
  const activeMembers = Object.values(roster?.members || {}).filter(
    (m) => m && m.status === "active" && !m.retired_at && m.member_id !== excludeMemberId && m.address
  );
  if (to && String(to).trim()) {
    const token = String(to).trim();
    const lower = token.toLowerCase();
    if (lower === "router" || lower === "secretary") {
      if (roster?.router && roster.router.member_id !== excludeMemberId) {
        const rMem = roster.members?.[roster.router.member_id];
        return toRecord(rMem || { ...roster.router, role: "router" });
      }
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No active on-duty router is bound to receive this handoff.");
    }
    const direct = activeMembers.find(
      (m) => m.member_id === token || m.seat_id === token || mailAddressMatchesRecord(token, m)
    );
    if (direct) return toRecord(direct);
    const byRole = activeMembers.filter((m) => String(m.role || "").toLowerCase() === lower);
    if (byRole.length === 1) return toRecord(byRole[0]);
    if (byRole.length > 1) {
      throw new OrcaTeamError(
        "ERR_SEAT_AMBIGUOUS",
        `Multiple active "${token}" members exist (${byRole.length}); specify --to <member_id|address>.`,
        { candidates: byRole.map((m) => ({ member_id: m.member_id, role: m.role, address: m.address })) }
      );
    }
    throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Target handoff handler "${token}" was not found among active team members.`);
  }
  if (roster?.router && roster.router.member_id !== excludeMemberId) {
    const rMem = roster.members?.[roster.router.member_id];
    if (!rMem || rMem.status !== "retired") {
      return toRecord(rMem || { ...roster.router, role: "router" });
    }
  }
  const activePms = activeMembers.filter((m) => String(m.role || "").toLowerCase() === "pm");
  if (activePms.length === 1) return toRecord(activePms[0]);
  return null;
}

/**
 * Allows any active team member (PM, worker, OR router when PM initiated router handoff / --no-reopen / --to pm)
 * to archive its redacted `/handoff` document and stop-write confirmation, and notify the handoff handler.
 */
export async function submitMemberHandoff({
  runtimeDir,
  orcaClient = null,
  workspace = null,
  caller,
  handoffId = null,
  handoffFile = null,
  body = null,
  reason = "context_near_limit",
  noReopen = false,
  to = null,
  skillEvidence = null,
  cliScriptPath = null,
  homeDir = null,
  sessionDir = null,
  lockOptions = {}
} = {}) {
  if (!caller || !caller.address) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Verified live caller session is required for handoff submit.");
  }

  let effectiveHandoffFile = handoffFile ? path.resolve(String(handoffFile).trim()) : null;
  let rawDoc = typeof body === "string" ? body : "";
  if (effectiveHandoffFile) {
    if (!fs.existsSync(effectiveHandoffFile) || !fs.statSync(effectiveHandoffFile).isFile()) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_FILE_NOT_FOUND",
        `Handoff document file "${effectiveHandoffFile}" does not exist or is not a regular file.`,
        { handoffFile: effectiveHandoffFile }
      );
    }
    rawDoc = fs.readFileSync(effectiveHandoffFile, "utf8");
  }
  if (!rawDoc || rawDoc.trim().length < 30) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_SNAPSHOT_INCOMPLETE",
      "handoff submit requires a substantive /handoff Markdown document (--handoff-file, --body-file, or --body, >= 30 chars)."
    );
  }

  let ho;
  let seat = null;
  let member;
  let isRouterCaller = false;
  let handlerAddr = null;
  let logRes = null;
  const sanitizedBody = redactCredentials(rawDoc).trim();

  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      if (!roster) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
      }

      isRouterCaller = Boolean(roster.router && callerMatchesRecord(caller, roster.router, { allowUnpinnedSession: true }));
      const now = new Date().toISOString();

      if (isRouterCaller) {
        member = roster.members?.[roster.router.member_id] || null;
        if (!member || member.status === "retired") {
          throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `On-duty router member "${roster.router.member_id}" is not active.`);
        }
        if (roster.router_handoff_id) {
          if (handoffId && String(handoffId).trim() !== roster.router_handoff_id) {
            throw new OrcaTeamError(
              "ERR_HANDOFF_SEAT_MISMATCH",
              `Router already has active handoff "${roster.router_handoff_id}", not "${handoffId}".`,
              { activeHandoffId: roster.router_handoff_id, requestedHandoffId: handoffId }
            );
          }
          ho = readHandoffState(runtimeDir, roster.router_handoff_id);
          if (!ho || ho.old_member_id !== member.member_id) {
            throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Active router handoff "${roster.router_handoff_id}" could not be loaded.`);
          }
          if (ho.stage !== "freezing") {
            throw new OrcaTeamError(
              "ERR_HANDOFF_INVALID_STAGE",
              `Router handoff "${ho.handoff_id}" is in stage "${ho.stage}" and can no longer accept submission.`,
              { handoffId: ho.handoff_id, stage: ho.stage }
            );
          }
          if (noReopen) ho.no_reopen = true;
        } else if (noReopen || to) {
          if (handoffId) {
            throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Router has no active handoff "${handoffId}".`);
          }
          if (member.status !== "active") {
            throw new OrcaTeamError("ERR_MEMBER_NOT_ACTIVE", `Router member "${member.member_id}" has status "${member.status}".`);
          }
          const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
            memberId: member.member_id,
            address: member.address
          });
          if (inFlightMail.length > 0) {
            throw new OrcaTeamError(
              "ERR_SEAT_MAIL_IN_FLIGHT",
              `Router has ${inFlightMail.length} in-flight outbound mail delivery(s); wait before submitting handoff.`
            );
          }
          const resolvedHandler = resolveSubmitHandlerRecord(roster, { to, excludeMemberId: member.member_id });
          const inheritedOrchestration = roster.active_orchestration?.id
            ? {
                id: roster.active_orchestration.id,
                source: roster.active_orchestration.source || null,
                sha256: roster.active_orchestration.sha256 || null,
                snapshot_file: roster.active_orchestration.sha256 ? `orchestrations/${roster.active_orchestration.sha256}.md` : null
              }
            : null;
          const newHandoffId = `ho_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          roster.router_handoff_id = newHandoffId;
          member.status = "pending_handoff";
          ho = {
            schema_version: 1,
            handoff_id: newHandoffId,
            request_id: null,
            workspace_key: roster.workspace_key,
            target_kind: "router",
            role: "router",
            display_name: "router",
            seat_id: null,
            task_id: null,
            old_tenure_id: roster.router.tenure_id || null,
            handler: resolvedHandler,
            old_member_id: member.member_id,
            old_gen: member.gen ?? 1,
            old_surface: member.surface || "terminal",
            old_origin: member.origin || "bound",
            old_address: member.address,
            old_terminal_handle: member.surface === "terminal" ? (member.terminal_handle || member.address) : null,
            old_mail_sender_address: member.mail_sender_address || member.address,
            old_orca_session_id: member.orca_session_id || null,
            old_pty_id: member.pty_id || null,
            old_incarnation_id: member.incarnation_id || null,
            old_session_ref: member.session_ref || null,
            reason: reason || "context_near_limit",
            no_reopen: Boolean(noReopen),
            initiated_by: "member",
            use_handoff_skill: true,
            handoff_source: "skill_handoff",
            original_handoff_file: effectiveHandoffFile,
            stage: "freezing",
            source_packet_ids: [],
            required_skills: [],
            inherited_orchestration: inheritedOrchestration,
            stop_packet_id: null,
            stop_control_delivery_status: null,
            stop_control_msg_id: null,
            snapshot_path: null,
            snapshot_sha256: null,
            stop_msg_id: null,
            member_submitted_msg_id: null,
            exit_evidence: null,
            retirement_evidence: null,
            new_member_id: null,
            new_gen: null,
            verify_packet_id: null,
            verify_msg_id: null,
            created_at: now,
            updated_at: now
          };
        } else {
          throw new OrcaTeamError(
            "ERR_USE_ROUTER_TRANSFER",
            'On-duty router cannot self-submit seat handoff without an active router handoff; ask PM to run "handoff request --role router" (or pass --to pm / --no-reopen, or use "router transfer").'
          );
        }
      } else {
        member = Object.values(roster.members || {}).find(
          (m) =>
            m &&
            m.managed &&
            m.role !== "router" &&
            (m.status === "active" || m.status === "pending_handoff") &&
            callerMatchesRecord(caller, m, { allowUnpinnedSession: true })
        ) || null;
        if (!member || !member.seat_id || !roster.seats?.[member.seat_id]) {
          throw new OrcaTeamError(
            "ERR_MEMBER_NOT_FOUND",
            `Current session "${caller.address}" is not an active managed business member in this workspace.`,
            { callerAddress: caller.address }
          );
        }
        seat = roster.seats[member.seat_id];
        if (seat.current_member_id !== member.member_id) {
          throw new OrcaTeamError("ERR_STALE_GENERATION", `Member "${member.member_id}" is no longer the current occupant of seat "${seat.seat_id}".`);
        }

        if (seat.handoff_id) {
          if (handoffId && String(handoffId).trim() !== seat.handoff_id) {
            throw new OrcaTeamError(
              "ERR_HANDOFF_SEAT_MISMATCH",
              `Seat "${seat.seat_id}" already has active handoff "${seat.handoff_id}", not "${handoffId}".`,
              { seatId: seat.seat_id, activeHandoffId: seat.handoff_id, requestedHandoffId: handoffId }
            );
          }
          ho = readHandoffState(runtimeDir, seat.handoff_id);
          if (!ho || ho.old_member_id !== member.member_id) {
            throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Active handoff "${seat.handoff_id}" could not be loaded for member "${member.member_id}".`);
          }
          if (ho.stage !== "freezing") {
            throw new OrcaTeamError(
              "ERR_HANDOFF_INVALID_STAGE",
              `Handoff "${ho.handoff_id}" is in stage "${ho.stage}" and can no longer accept member submission.`,
              { handoffId: ho.handoff_id, stage: ho.stage }
            );
          }
          if (noReopen) ho.no_reopen = true;
        } else {
          if (handoffId) {
            throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Seat "${seat.seat_id}" has no active handoff "${handoffId}".`);
          }
          if (member.status !== "active") {
            throw new OrcaTeamError("ERR_MEMBER_NOT_ACTIVE", `Member "${member.member_id}" has status "${member.status}".`);
          }
          const inFlightMail = hasInFlightMailForTarget(runtimeDir, {
            seatId: seat.seat_id,
            memberId: member.member_id,
            address: member.address
          });
          if (inFlightMail.length > 0) {
            throw new OrcaTeamError(
              "ERR_SEAT_MAIL_IN_FLIGHT",
              `Seat "${seat.seat_id}" has ${inFlightMail.length} in-flight outbound mail delivery(s); wait before submitting handoff.`
            );
          }

          const activeSourcePacketIds = new Set();
          const requiredSkills = new Set();
          let inheritedOrchestration = null;
          const unfinished = findUnfinishedDispatchesForMember(runtimeDir, member);
          for (const pid of unfinished) {
            const snap = readImmutablePacketSnapshot(runtimeDir, pid);
            if (!snap) continue;
            activeSourcePacketIds.add(pid);
            if (Array.isArray(snap.effective_skills)) {
              for (const sk of snap.effective_skills) requiredSkills.add(sk);
            }
            if (!inheritedOrchestration && snap.orchestration) inheritedOrchestration = snap.orchestration;
          }
          if (!inheritedOrchestration && roster.active_orchestration?.id) {
            inheritedOrchestration = {
              id: roster.active_orchestration.id,
              source: roster.active_orchestration.source || null,
              sha256: roster.active_orchestration.sha256 || null,
              snapshot_file: roster.active_orchestration.sha256 ? `orchestrations/${roster.active_orchestration.sha256}.md` : null
            };
          }

          const resolvedHandler = resolveSubmitHandlerRecord(roster, { to, excludeMemberId: member.member_id });
          const newHandoffId = `ho_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
          seat.handoff_id = newHandoffId;
          member.status = "pending_handoff";
          ho = {
            schema_version: 1,
            handoff_id: newHandoffId,
            request_id: null,
            workspace_key: roster.workspace_key,
            target_kind: "seat",
            role: seat.role,
            display_name: seat.display_name || seat.role,
            seat_id: seat.seat_id,
            task_id: seat.task_id || null,
            old_tenure_id: null,
            handler: resolvedHandler,
            old_member_id: member.member_id,
            old_gen: member.gen,
            old_surface: member.surface || "terminal",
            old_origin: member.origin || "spawned",
            old_address: member.address,
            old_terminal_handle: member.surface === "terminal" ? (member.terminal_handle || member.address) : null,
            old_mail_sender_address: member.mail_sender_address || member.address,
            old_orca_session_id: member.orca_session_id || null,
            old_pty_id: member.pty_id || null,
            old_incarnation_id: member.incarnation_id || null,
            old_session_ref: member.session_ref || null,
            reason: reason || "context_near_limit",
            no_reopen: Boolean(noReopen),
            initiated_by: "member",
            use_handoff_skill: true,
            handoff_source: "skill_handoff",
            original_handoff_file: effectiveHandoffFile,
            stage: "freezing",
            source_packet_ids: Array.from(activeSourcePacketIds),
            required_skills: Array.from(requiredSkills),
            inherited_orchestration: inheritedOrchestration,
            stop_packet_id: null,
            stop_control_delivery_status: null,
            stop_control_msg_id: null,
            snapshot_path: null,
            snapshot_sha256: null,
            stop_msg_id: null,
            member_submitted_msg_id: null,
            exit_evidence: null,
            retirement_evidence: null,
            new_member_id: null,
            new_gen: null,
            verify_packet_id: null,
            verify_msg_id: null,
            created_at: now,
            updated_at: now
          };
        }
      }

      // If replying to a controller stop packet that declared required stop action skills, verify them cleanly
      if (ho.stop_packet_id) {
        const stopSnap = readImmutablePacketSnapshot(runtimeDir, ho.stop_packet_id);
        const stopSkillEntries = stopSnap?.metadata?.skill_entries || [];
        if (stopSkillEntries.length > 0) {
          verifySkillEvidenceReceipt({
            skillEntries: stopSkillEntries,
            receiptFields: {
              writes_frozen: "true",
              detached_writers_stopped: "true",
              ...(skillEvidence ? { skill_evidence: skillEvidence } : {})
            },
            contextLabel: `Handoff submit "${ho.handoff_id}"`
          });
        }
      }

      // Write immutable redacted snapshot (reuse if already written on an earlier retry)
      if (!ho.snapshot_path || !fs.existsSync(ho.snapshot_path)) {
        const fullDoc = [
          "---",
          `handoff_id: ${ho.handoff_id}`,
          `workspace_key: ${ho.workspace_key}`,
          `target_kind: ${ho.target_kind || "seat"}`,
          `role: ${ho.role || member.role}`,
          `seat_id: ${ho.seat_id || ""}`,
          `task_id: ${ho.task_id || ""}`,
          `old_member_id: ${ho.old_member_id}`,
          `old_gen: ${ho.old_gen ?? 1}`,
          `no_reopen: ${ho.no_reopen ? "true" : "false"}`,
          `handoff_source: skill_handoff`,
          ...(effectiveHandoffFile ? [`original_handoff_file: ${effectiveHandoffFile}`] : []),
          `authored_by: old_member_submit`,
          `saved_at: ${now}`,
          "---",
          "",
          sanitizedBody,
          ""
        ].join("\n");
        const snapshotPath = getHandoffSnapshotPath(runtimeDir, ho.handoff_id);
        writeExclusiveFile(snapshotPath, fullDoc);
        ho.snapshot_path = snapshotPath;
        ho.snapshot_sha256 = crypto.createHash("sha256").update(fullDoc, "utf8").digest("hex");
      }

      ho.use_handoff_skill = true;
      ho.handoff_source = "skill_handoff";
      if (effectiveHandoffFile) ho.original_handoff_file = effectiveHandoffFile;
      ho.writes_stopped_at = ho.writes_stopped_at || now;
      ho.writes_stopped_source = "member_submit";
      ho.updated_at = now;

      handlerAddr = ho.handler?.address || (!isRouterCaller ? roster.router?.address : null) || null;
      if (handlerAddr && mailAddressMatchesRecord(handlerAddr, member)) {
        handlerAddr = null;
      }

      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [member.round_id] }, () => {
        atomicWriteJson(getHandoffStatePath(runtimeDir, ho.handoff_id), ho);
      });
    } finally {
      lock.release();
    }
  }

  const wsRoot = workspace?.workspaceRoot || "";
  const cliRef = cliScriptPath || "orca-team.mjs";
  const displayName = isRouterCaller ? "router" : (seat?.display_name || member.role);
  const nextControllerCommand = ho.no_reopen
    ? `node "${cliRef}" handoff finalize-stop --workspace "${wsRoot}" --handoff-id "${ho.handoff_id}" --json`
    : `node "${cliRef}" handoff replace --workspace "${wsRoot}" --handoff-id "${ho.handoff_id}" --json`;

  let mailReceipt = null;
  if (handlerAddr && orcaClient && typeof orcaClient.sendMail === "function") {
    const tmpDir = path.join(runtimeDir, ".tmp");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const tmpFile = path.join(tmpDir, `ho_submit_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}.txt`);
    const headerLines = [
      `handoff_id: ${ho.handoff_id}`,
      ...(ho.stop_packet_id ? [`in_reply_to_packet: ${ho.stop_packet_id}`] : []),
      "phase: completed",
      "writes_frozen: true",
      "detached_writers_stopped: true",
      "handoff_source: skill_handoff",
      ...(ho.no_reopen ? ["no_reopen: true"] : []),
      `handoff_snapshot_path: ${ho.snapshot_path}`,
      ...(effectiveHandoffFile ? [`handoff_file: ${effectiveHandoffFile}`] : []),
      ...(skillEvidence ? [`skill_evidence: ${skillEvidence}`] : [])
    ];
    const handlerLabel = ho.handler?.role === "pm" ? "PM" : "交接负责人（Router/PM）";
    const actionHint = ho.no_reopen
      ? `请 ${handlerLabel} 执行以下命令完成停工关窗（本次不新开继任者，并自动生成停工汇总索引）：`
      : `请 ${handlerLabel} 执行以下命令关闭旧成员、开启新成员并发送交接文档：`;
    const mailBody = [
      ...headerLines,
      "",
      `[${member.role} ${displayName} (#g${member.gen ?? 1}) 已停止写入并通过 /handoff 提交交接文档${ho.no_reopen ? "（停工模式，不新开）" : ""}]`,
      `交接原因：${ho.reason}`,
      `归档交接快照：${ho.snapshot_path}`,
      ...(effectiveHandoffFile ? [`/handoff 原文路径：${effectiveHandoffFile}`] : []),
      "",
      actionHint,
      nextControllerCommand,
      "",
      "--- 交接文档正文 ---",
      sanitizedBody
    ].join("\n");
    fs.writeFileSync(tmpFile, `${mailBody}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      const raw = await orcaClient.sendMail({
        to: handlerAddr,
        type: "handoff",
        subject: `handoff_submit:${ho.handoff_id} (${member.role} ${displayName})`,
        bodyFile: tmpFile,
        full: true
      });
      mailReceipt = parseMailReceipt(raw);
    } finally {
      try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    }

    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      const liveHo = readHandoffState(runtimeDir, ho.handoff_id);
      if (liveHo) {
        liveHo.member_submitted_msg_id = mailReceipt.messageId;
        liveHo.writes_stopped_msg_id = liveHo.writes_stopped_msg_id || mailReceipt.messageId;
        liveHo.snapshot_source_msg_id = liveHo.snapshot_source_msg_id || mailReceipt.messageId;
        liveHo.updated_at = new Date().toISOString();
        atomicWriteJson(getHandoffStatePath(runtimeDir, ho.handoff_id), liveHo);
        ho = liveHo;
      }
    } finally {
      lock.release();
    }
  }

  return withSessionLogWarning({
    submitted: true,
    handoff: ho,
    target_kind: ho.target_kind || "seat",
    no_reopen: Boolean(ho.no_reopen),
    seat_id: seat?.seat_id || null,
    member_id: member.member_id,
    snapshot_path: ho.snapshot_path,
    handler_notified: Boolean(mailReceipt?.messageId),
    handler_address: handlerAddr,
    router_notified: Boolean(mailReceipt?.messageId),
    router_address: handlerAddr,
    message_id: mailReceipt?.messageId || null,
    delivery_held: Boolean(mailReceipt?.deliveryHeld),
    next_controller_command: nextControllerCommand,
    next_router_command: nextControllerCommand,
    note: mailReceipt?.messageId
      ? (ho.no_reopen
          ? "已冻结写入、归档 /handoff 交接快照并通知交接负责人；请等待负责人停工关窗（本次不新开继任者）。"
          : "已冻结写入、归档 /handoff 交接快照并通知交接负责人；请等待负责人关闭本窗口并启动继任者。")
      : `已冻结写入并归档 /handoff 交接快照（未找到可通知的交接负责人，请管理者手动运行 ${ho.no_reopen ? "handoff finalize-stop" : "handoff replace"}）。`
  }, logRes);
}

/**
 * Broadcasts the completed handoff (old -> new member identity & address) via native Orca mail
 * to all other active live members in the team (Home Workspace + active Managed Task Worktrees).
 */
export async function broadcastHandoffUpdate({
  runtimeDir,
  orcaClient,
  workspace = null,
  caller,
  handoffId,
  homeDir = null,
  lockOptions = {}
} = {}) {
  if (!orcaClient || typeof orcaClient.sendMail !== "function") {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Orca client is required to broadcast handoff identity updates.");
  }

  const preRoster = readRoster(runtimeDir);
  const preHo = readHandoffState(runtimeDir, handoffId);
  if (!preRoster) throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
  if (!preHo) throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Handoff "${handoffId}" not found.`);
  if (preHo.stage !== "completed" || !preHo.new_member_id) {
    throw new OrcaTeamError(
      "ERR_HANDOFF_NOT_COMPLETED",
      `Handoff "${handoffId}" is in stage "${preHo.stage}"; complete handoff before notifying team members.`,
      { handoffId, stage: preHo.stage }
    );
  }
  const isRouterTarget = preHo.target_kind === "router";
  const seat = isRouterTarget ? null : (preRoster.seats?.[preHo.seat_id] || null);
  const newMember = preRoster.members?.[preHo.new_member_id] || null;
  const oldMem = preRoster.members?.[preHo.old_member_id] || null;
  const controller = assertControlCaller(preRoster, caller, { targetSeat: seat, targetMember: oldMem, handoffState: preHo, action: "handoff" });
  if ((!isRouterTarget && !seat) || !newMember) {
    throw new OrcaTeamError("ERR_HANDOFF_NOT_FOUND", `Seat or successor member missing for handoff "${handoffId}".`);
  }

  const candidateMembers = Object.values(preRoster.members || {}).filter((m) => {
    if (!m || m.status !== "active" || m.retired_at) return false;
    if (m.member_id === newMember.member_id || m.member_id === preHo.old_member_id) return false;
    if (callerMatchesRecord(caller, m, { allowUnpinnedSession: true })) return false;
    return Boolean(m.address);
  });

  const sentAt = new Date().toISOString();
  const recipients = [];
  const skippedOffline = [];
  const failed = [];
  const displayName = isRouterTarget ? "router" : (seat.display_name || newMember.role);

  if (candidateMembers.length > 0) {
    let terminals = [];
    let agents = [];
    let hostChecked = false;
    try {
      const snap = await fetchLiveHostSnapshot(orcaClient);
      terminals = snap.terminals;
      agents = snap.agents;
      hostChecked = true;
    } catch {
      hostChecked = false;
    }

    const packId = seat?.pack_id || preRoster.active_orchestration?.id || "default";
    const pack = loadPackSafe(packId, { homeDir, workspaceRoot: workspace?.workspaceRoot || preRoster.workspace_root || null });
    const senderRole = controller.role === "router" || (!controller.role && preRoster.router) ? "router" : (controller.role || "workspace_session");
    const tmpDir = path.join(runtimeDir, ".tmp");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

    for (const target of candidateMembers) {
      if (hostChecked) {
        const match = matchCandidateOnHost(target, terminals, agents);
        if (!match.live) {
          skippedOffline.push({
            member_id: target.member_id,
            role: target.role,
            display_name: target.role === "router" ? "router" : (preRoster.seats?.[target.seat_id]?.display_name || target.role),
            address: target.address,
            reason: match.reason || "offline"
          });
          continue;
        }
      }

      const targetSeat = target.seat_id ? preRoster.seats?.[target.seat_id] : null;
      const plainNotice = isRouterTarget
        ? [
            `【团队成员换代通知】岗位 router（团队路由/窗口管理员）已完成换代，请立即更新通信对象：`,
            "",
            `- 已退役旧 Router（请勿再发信）：${preHo.old_member_id} | 地址 ${preHo.old_address} (#g${preHo.old_gen ?? 1})`,
            `- 当前在岗新 Router（后续发信请用此地址）：${newMember.member_id} | 地址 ${newMember.address} (#g${newMember.gen ?? 2})`,
            `- 换代编号：${preHo.handoff_id}`,
            "",
            `后续需要开窗、换代或联系 Router 时，请一律发送到新地址 ${newMember.address}，不要再向旧地址 ${preHo.old_address} 发信。`
          ].join("\n")
        : [
            `【团队成员换代通知】岗位 ${newMember.role}（${displayName}${seat.task_id ? ` · 任务 ${seat.task_id}` : ""}）已完成换代，请立即更新通信对象：`,
            "",
            `- 已退役旧成员（请勿再发信）：${preHo.old_member_id} | 地址 ${preHo.old_address} (#g${preHo.old_gen})`,
            `- 当前在岗新成员（后续发信请用此地址）：${newMember.member_id} | 地址 ${newMember.address} (#g${newMember.gen})`,
            `- 席位 ID：${seat.seat_id}${seat.seat_role_tier ? `（层级：${seat.seat_role_tier}）` : ""}`,
            `- 换代编号：${preHo.handoff_id}`,
            "",
            `后续向该 ${newMember.role} 汇报进展、提交成果、请示或同步问题时，请一律发送到新地址 ${newMember.address}，不要再向旧地址 ${preHo.old_address} 发信。`
          ].join("\n");

      const wrappedBody = composeMailEnvelope({
        sender: {
          role: senderRole,
          display_name: senderRole,
          member_id: controller.member_id || null,
          address: controller.address || null
        },
        recipient: {
          role: target.role,
          display_name: target.role === "router" ? "router" : (targetSeat?.display_name || target.role),
          member_id: target.member_id,
          gen: target.gen,
          address: target.address,
          seat_role_tier: targetSeat?.seat_role_tier || null
        },
        workspaceRoot: workspace?.workspaceRoot || preRoster.workspace_root || null,
        pack,
        taskId: targetSeat?.task_id || seat?.task_id || null,
        kind: "status",
        skillEntries: [],
        replyToAddress: newMember.address,
        body: plainNotice
      });

      const tmpFile = path.join(tmpDir, `ho_notify_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}.txt`);
      fs.writeFileSync(tmpFile, `${wrappedBody}\n`, { encoding: "utf8", mode: 0o600 });
      try {
        const rawReceipt = await orcaClient.sendMail({
          to: target.address,
          type: "status",
          subject: `成员换代通知: ${newMember.role} ${displayName} (#g${newMember.gen ?? 2})`,
          bodyFile: tmpFile,
          full: true
        });
        const parsed = parseMailReceipt(rawReceipt);
        recipients.push({
          member_id: target.member_id,
          role: target.role,
          display_name: target.role === "router" ? "router" : (targetSeat?.display_name || target.role),
          address: target.address,
          message_id: parsed.messageId,
          delivery_held: Boolean(parsed.deliveryHeld)
        });
      } catch (err) {
        failed.push({
          member_id: target.member_id,
          role: target.role,
          address: target.address,
          code: err?.code || "ERR_NOTIFY_SEND_FAILED",
          message: err?.message || String(err)
        });
      } finally {
        try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  const notifications = {
    sent_at: sentAt,
    handoff_id: preHo.handoff_id,
    target_kind: isRouterTarget ? "router" : "seat",
    role: newMember.role,
    display_name: displayName,
    old_member_id: preHo.old_member_id,
    old_address: preHo.old_address,
    new_member_id: newMember.member_id,
    new_address: newMember.address,
    new_gen: newMember.gen,
    total_active_teammates: candidateMembers.length,
    sent_count: recipients.length,
    recipients,
    skipped_offline: skippedOffline,
    failed
  };

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const liveHo = readHandoffState(runtimeDir, handoffId);
    if (liveHo) {
      liveHo.notifications = notifications;
      liveHo.updated_at = new Date().toISOString();
      atomicWriteJson(getHandoffStatePath(runtimeDir, handoffId), liveHo);
    }
  } finally {
    lock.release();
  }

  return notifications;
}
