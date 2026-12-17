import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeJoinUnder, safeRealpath, validateSafeId } from "../core/paths.mjs";
import { endReadPhase } from "../core/read-phase.mjs";
import { getGlobalConfigDir, resolveKeepaliveConfig } from "../config/routing.mjs";
import {
  computeSessionRef,
  deriveCanonicalPaneKey,
  indexTerminalAgents,
  isTerminalLive
} from "../orca/identity.mjs";
import { deriveWorkspaceKey, fetchAllWorktreePsRows, getRuntimeDir } from "../orca/workspace.mjs";
import { getRoleWorktreePlacement, loadPackForPreview } from "../packs/registry.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { assertRuntimeConsistent, readPendingOps } from "../runtime/intents.mjs";
import { readRoster } from "../runtime/roster-store.mjs";
import {
  appendKeepaliveLog,
  cleanupKeepaliveStateForWorkspace,
  discoverAllTeams,
  fetchLiveHostSnapshot,
  getKeepaliveDaemonStatus,
  getKeepaliveLogPath,
  INACTIVE_AGENT_STATES,
  matchCandidateOnHost,
  maxTimestamp,
  parseTimestampMs,
  readKeepaliveState,
  readRecentKeepaliveLogs,
  resolveKeepaliveOrcaClient
} from "./keepalive.mjs";
import {
  cleanupOverridesForWorkspace,
  getKeepaliveOverridesPath,
  overrideKeyForMember,
  readKeepaliveOverrides,
  resolveMemberKeepaliveEffective
} from "./keepalive-overrides.mjs";
import { assertSinglePmReservation, resolveLaunchSeatTier, selectedPackId } from "./policy.mjs";
import { normalizeBareSessionId } from "./reclaim-match.mjs";
import {
  buildResumeCommand,
  consumeEarlySessionObservation,
  findBindableMemberBySession,
  lookupEarlySessionObservation,
  normalizeAgentId
} from "./session-binding.mjs";
import {
  assertNotHermesChat,
  canonicalSeatRole,
  findUnfinishedDispatchesForMember,
  hasInFlightMailForTarget
} from "./roster.mjs";
import { ensureActiveRoundInRoster, memberRoundIds, saveRosterWithSessionLogs } from "./rounds.mjs";
import { getWorktreeLinksPath, mintNextTaskId, readWorktreeLinks } from "./worktrees.mjs";

export const WEB_CONSOLE_ACTOR = "user:web-console";

const WORKSPACE_KEY_RE = /^ws_[a-f0-9]{16,64}$/;
const ROLE_LABELS = {
  router: "router",
  pm: "pm",
  frontend: "前端",
  backend: "后端",
  reviewer: "评审",
  merge: "merge",
  merger: "merge",
  searcher: "搜索",
  designer: "设计",
  translator: "翻译",
  grill: "grill",
  prototype: "prototype",
  blackbox: "blackbox"
};

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function assertValidWorkspaceKey(workspaceKey) {
  if (!workspaceKey || typeof workspaceKey !== "string" || !WORKSPACE_KEY_RE.test(workspaceKey.trim())) {
    throw new OrcaTeamError("ERR_INVALID_WORKSPACE_KEY", `Invalid workspace_key "${workspaceKey}".`, { workspaceKey });
  }
  return workspaceKey.trim();
}

function cleanBranch(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^refs\/heads\//, "");
  return trimmed && trimmed !== "HEAD" ? trimmed : null;
}

function roleSortRank(role) {
  if (role === "router") return 0;
  if (role === "pm") return 1;
  if (role === "grill") return 2;
  return 3;
}

function normalizeRoleName(role) {
  if (!role || typeof role !== "string") return "member";
  const r = role.trim().toLowerCase();
  return r === "secretary" ? "router" : r;
}

function isRouterMember(roster, member) {
  if (!member) return false;
  const role = normalizeRoleName(member.role);
  if (role === "router") return true;
  if (roster?.router && (roster.router.member_id === member.member_id || (member.address && roster.router.address === member.address))) {
    return true;
  }
  return false;
}

function loadPackSafe(packId, { homeDir = null, workspaceRoot = null } = {}) {
  try {
    return loadPackForPreview(packId || "default", { homeDir: homeDir || undefined, workspaceRoot });
  } catch {
    return { pack_id: packId || "default", manifest: { role_aliases: {} }, roles: {} };
  }
}

function resolveAvailableRolesForTeam(team, homeDir) {
  const packId = team.active_pack || selectedPackId(null, team.roster) || "default";
  const pack = loadPackSafe(packId, { homeDir, workspaceRoot: team.workspace_root });
  const roleEntries = Object.entries(pack?.roles || {})
    .filter(([id]) => id !== "router" && id !== "secretary")
    .map(([id, def]) => ({
      id,
      title: def?.title || ROLE_LABELS[id] || id,
      worktree_placement: getRoleWorktreePlacement(pack, id)
    }));
  if (roleEntries.length === 0) {
    return {
      pack_id: packId,
      roles: ["pm", "frontend", "backend", "reviewer", "grill", "prototype"].map((id) => ({
        id,
        title: ROLE_LABELS[id] || id,
        worktree_placement: id === "pm" ? "home" : "task"
      }))
    };
  }
  return { pack_id: packId, roles: roleEntries };
}

function chooseDisplayName(roster, { role, taskId, requestedName }) {
  const existingNames = new Set(Object.values(roster.seats || {}).map((s) => s?.display_name).filter(Boolean));
  let base;
  if (requestedName && String(requestedName).trim()) {
    base = String(requestedName).trim();
  } else {
    const label = ROLE_LABELS[role] || role;
    if (role === "pm" && !taskId && !existingNames.has("pm")) {
      return "pm";
    }
    const prefix = taskId ? `${label}-${taskId}` : label;
    let idx = 1;
    while (true) {
      const candidate = `${prefix}-${String(idx).padStart(2, "0")}`;
      if (!existingNames.has(candidate)) return candidate;
      idx++;
    }
  }
  if (!existingNames.has(base)) return base;
  let suffix = 2;
  while (existingNames.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

/**
 * Indexes all live worktrees returned by `orca worktree ps` by key, worktreeId, address, and realPath.
 */
export function indexLiveWorktrees(psResult) {
  const installationId = psResult?.installationId || null;
  const rows = Array.isArray(psResult?.rows) ? psResult.rows : [];
  const all = [];
  const byKey = new Map();
  const byWorktreeId = new Map();
  const byAddress = new Map();
  const byRealPath = new Map();

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const worktreeId = row.worktreeId || row.id || null;
    const worktreeAddress = row.address?.worktree || (worktreeId ? `id:${worktreeId}` : null);
    const environment = row.address?.environment || (typeof row.environment === "object" ? row.environment?.id : row.environment) || "local";
    const rawPath = row.path || row.worktreePath || null;
    const realPath = rawPath ? safeRealpath(rawPath) : null;
    const displayName = row.displayName || (rawPath ? path.basename(rawPath) : (worktreeId || "workspace"));
    const repoName = typeof row.repo === "string" ? row.repo : (row.repo?.name || null);
    const repoId = row.repoId || (typeof row.repo === "object" ? row.repo?.id : null) || null;
    const hostId = row.hostId || row.executionHostId || row.identity?.executionHostId || row.identity?.hostId || null;
    const branch = cleanBranch(row.branch);

    let derived = null;
    if (installationId) {
      try {
        derived = deriveWorkspaceKey({ installationId, row });
      } catch {
        derived = null;
      }
    }

    const psAgents = Array.isArray(row.agents) ? row.agents : [];
    const desc = {
      workspace_key: derived?.key || null,
      workspace_type: derived?.workspaceType || (row.workspaceKind === "folder-workspace" ? "folder" : "worktree"),
      worktree_id: worktreeId,
      worktree_address: worktreeAddress,
      environment,
      path: rawPath,
      real_path: realPath,
      display_name: displayName,
      repo_name: repoName,
      repo_id: repoId,
      host_id: hostId,
      branch,
      is_main_worktree: Boolean(row.isMainWorktree),
      is_archived: Boolean(row.isArchived),
      parent_worktree_id: row.parentWorktreeId || null,
      child_worktree_ids: Array.isArray(row.childWorktreeIds) ? row.childWorktreeIds : [],
      ps_agents: psAgents
    };

    all.push(desc);
    if (desc.workspace_key) byKey.set(desc.workspace_key, desc);
    if (desc.worktree_id) byWorktreeId.set(desc.worktree_id, desc);
    if (desc.worktree_address) byAddress.set(desc.worktree_address, desc);
    if (desc.worktree_id) byAddress.set(`id:${desc.worktree_id}`, desc);
    if (desc.real_path) byRealPath.set(desc.real_path, desc);
  }

  function findForTeam(team) {
    if (!team) return null;
    if (team.workspace_key && byKey.has(team.workspace_key)) return byKey.get(team.workspace_key);
    if (team.worktree_id && byWorktreeId.has(team.worktree_id)) return byWorktreeId.get(team.worktree_id);
    const addrWt = team.roster?.orca_address?.worktree;
    if (addrWt && byAddress.has(addrWt)) return byAddress.get(addrWt);
    if (team.workspace_root) {
      const rp = safeRealpath(team.workspace_root);
      if (byRealPath.has(rp)) return byRealPath.get(rp);
    }
    return null;
  }

  function findForWorktreeRef({ worktreeId = null, worktreeAddress = null, worktreePath = null } = {}) {
    if (worktreeId && byWorktreeId.has(worktreeId)) return byWorktreeId.get(worktreeId);
    if (worktreeAddress && byAddress.has(worktreeAddress)) return byAddress.get(worktreeAddress);
    if (worktreeId && byAddress.has(`id:${worktreeId}`)) return byAddress.get(`id:${worktreeId}`);
    if (worktreePath) {
      const rp = safeRealpath(worktreePath);
      if (byRealPath.has(rp)) return byRealPath.get(rp);
    }
    return null;
  }

  function findForHostRow(row) {
    if (!row || typeof row !== "object") return null;
    return findForWorktreeRef({
      worktreeId: row.worktreeId || row.worktree || null,
      worktreePath: row.worktreePath || row.path || null
    });
  }

  return {
    installationId,
    all,
    byKey,
    byWorktreeId,
    byAddress,
    byRealPath,
    findForTeam,
    findForWorktreeRef,
    findForHostRow
  };
}

/**
 * Normalizes all live AI agent sessions (terminals with verified agent identity + live native chats)
 * across the Orca host, enriched with worktree metadata and conversation titles.
 */
function collectLiveHostSessions(terminals, agents, liveIndex) {
  const sessions = [];
  const seenAddresses = new Set();
  const terminalAgents = indexTerminalAgents(agents, { recorded: true });

  const findPsAgentMeta = (liveWt, handle, bareSess) => {
    if (!liveWt?.ps_agents?.length) return null;
    return liveWt.ps_agents.find((pa) =>
      (handle && pa?.address === handle) ||
      (bareSess && normalizeBareSessionId(pa?.orcaSessionId) === bareSess)
    ) || null;
  };

  for (const t of terminals) {
    if (!t?.handle || !isTerminalLive(t)) continue;
    const linked = terminalAgents(t);
    const corrAgent = linked.length === 1 ? linked[0] : null;
    const liveWt = liveIndex ? (liveIndex.findForHostRow(t) || (corrAgent ? liveIndex.findForHostRow(corrAgent) : null)) : null;
    const bareSess = normalizeBareSessionId(corrAgent?.orcaSessionId);
    const psAgent = findPsAgentMeta(liveWt, t.handle, bareSess);
    const agentId = t.agentIdentity || corrAgent?.agent || psAgent?.agentType || null;
    if (!agentId) continue; // Exclude plain shells & dev servers
    if (seenAddresses.has(t.handle)) continue;
    seenAddresses.add(t.handle);

    const paneKey = deriveCanonicalPaneKey(t) || deriveCanonicalPaneKey(corrAgent) || psAgent?.paneKey || null;
    const sessionRef = computeSessionRef({
      surface: "terminal",
      handle: t.handle,
      ptyId: t.ptyId || null,
      incarnationId: t.incarnationId || null,
      paneKey,
      tabId: t.tabId || corrAgent?.tabId || null,
      leafId: t.leafId || corrAgent?.leafId || null,
      orcaSessionId: bareSess
    });
    const lastActivityAt = maxTimestamp(
      parseTimestampMs(corrAgent?.updatedAt),
      parseTimestampMs(psAgent?.updatedAt),
      parseTimestampMs(t.lastOutputAt)
    );

    sessions.push({
      surface: "terminal",
      address: t.handle,
      terminal_handle: t.handle,
      mail_sender_address: bareSess ? `orca_session_id:${bareSess}` : t.handle,
      orca_session_id: bareSess,
      pty_id: t.ptyId || null,
      incarnation_id: t.incarnationId || null,
      pane_key: paneKey,
      tab_id: t.tabId || corrAgent?.tabId || null,
      leaf_id: t.leafId || corrAgent?.leafId || null,
      host_id: t.executionHostId || t.hostId || liveWt?.host_id || null,
      agent: agentId,
      model: corrAgent?.model || null,
      effort: corrAgent?.effort || null,
      title: psAgent?.conversationName || corrAgent?.title || t.title || t.handle,
      state: corrAgent?.state || psAgent?.state || "done",
      last_activity_at: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      session_ref: sessionRef,
      can_join: true,
      worktree_id: liveWt?.worktree_id || t.worktreeId || t.worktree || null,
      worktree_address: liveWt?.worktree_address || (t.worktreeId ? `id:${t.worktreeId}` : null),
      worktree_name: liveWt?.display_name || (t.worktreePath ? path.basename(t.worktreePath) : null),
      worktree_branch: liveWt?.branch || cleanBranch(t.branch),
      worktree_path: liveWt?.path || t.worktreePath || t.path || null
    });
  }

  for (const a of agents) {
    if (!a || (a.kind || a.surface) !== "chat") continue;
    const bareSess = normalizeBareSessionId(a.orcaSessionId);
    if (!bareSess) continue;
    if (a.connected === false || a.sleeping === true || INACTIVE_AGENT_STATES.has(a.state)) continue;
    const addr = `orca_session_id:${bareSess}`;
    if (seenAddresses.has(addr)) continue;
    seenAddresses.add(addr);

    const liveWt = liveIndex ? liveIndex.findForHostRow(a) : null;
    const psAgent = findPsAgentMeta(liveWt, addr, bareSess);
    const agentId = a.agent || a.agentIdentity || psAgent?.agentType || null;
    const isHermes = String(agentId || "").toLowerCase() === "hermes";
    const lastActivityAt = maxTimestamp(parseTimestampMs(a.updatedAt), parseTimestampMs(psAgent?.updatedAt));

    sessions.push({
      surface: "chat",
      address: addr,
      terminal_handle: null,
      mail_sender_address: addr,
      orca_session_id: bareSess,
      pty_id: null,
      incarnation_id: null,
      pane_key: deriveCanonicalPaneKey(a) || null,
      tab_id: a.tabId || null,
      leaf_id: a.leafId || null,
      host_id: a.executionHostId || a.hostId || liveWt?.host_id || null,
      agent: agentId,
      model: a.model || null,
      effort: a.effort || null,
      title: psAgent?.conversationName || a.title || a.name || addr,
      state: a.state || psAgent?.state || "done",
      last_activity_at: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      session_ref: computeSessionRef({ surface: "chat", orcaSessionId: bareSess }),
      can_join: !isHermes,
      worktree_id: liveWt?.worktree_id || a.worktreeId || a.worktree || null,
      worktree_address: liveWt?.worktree_address || (a.worktreeId ? `id:${a.worktreeId}` : null),
      worktree_name: liveWt?.display_name || a.workspace || (a.worktreePath ? path.basename(a.worktreePath) : null),
      worktree_branch: liveWt?.branch || null,
      worktree_path: liveWt?.path || a.worktreePath || a.path || null
    });
  }

  return sessions;
}

/**
 * Inspects unfinished formal dispatches, active forwarded tasks, and in-flight mail ops for a member.
 */
export function collectUnfinishedTasksForMember(runtimeDir, member) {
  if (!runtimeDir || !member) {
    return { total_count: 0, packets: [], forwarded_tasks: [], in_flight_ops: [] };
  }
  const packetIds = (() => {
    try {
      return findUnfinishedDispatchesForMember(runtimeDir, member);
    } catch {
      return [];
    }
  })();

  const packets = packetIds.map((pid) => {
    let taskId = null;
    let subject = null;
    let kind = "dispatch";
    try {
      const snap = readImmutablePacketSnapshot(runtimeDir, pid);
      if (snap?.raw_packet) {
        const parsed = parsePacket(snap.raw_packet);
        taskId = parsed.header?.task || null;
        kind = parsed.header?.kind || "dispatch";
        subject = snap.metadata?.subject || parsed.header?.action || null;
      }
    } catch {
      // Fall back to bare packet ID
    }
    return { packet_id: pid, kind, task_id: taskId, subject };
  });

  const forwardedTasks = (Array.isArray(member.forwarded_tasks) ? member.forwarded_tasks : [])
    .filter((t) => t && ["in_flight", "unknown", "delivered", "held"].includes(t.status))
    .map((t) => ({
      forward_id: t.forward_id || null,
      task_id: t.task_id || null,
      subject: t.subject || "转发任务",
      status: t.status
    }));

  const inFlightOps = (() => {
    try {
      return hasInFlightMailForTarget(runtimeDir, {
        seatId: member.seat_id || null,
        memberId: member.member_id || null,
        address: member.address || null
      }).map((op) => ({ op_id: op.op_id, kind: op.kind, packet_id: op.packet_id || null }));
    } catch {
      return [];
    }
  })();

  return {
    total_count: packets.length + forwardedTasks.length + inFlightOps.length,
    packets,
    forwarded_tasks: forwardedTasks,
    in_flight_ops: inFlightOps
  };
}

function collectManageableMembersFromRoster(roster) {
  const out = [];
  const seenIds = new Set();
  const seats = roster?.seats && typeof roster.seats === "object" ? roster.seats : {};

  for (const mem of Object.values(roster?.members || {})) {
    if (!mem || typeof mem !== "object") continue;
    if (mem.status === "retired" || mem.retired_at) continue;
    if (mem.status !== "active" && mem.status !== "unverified") continue;
    const seat = mem.seat_id ? seats[mem.seat_id] : null;
    if (seat && Object.hasOwn(seat, "current_member_id") && seat.current_member_id !== mem.member_id) continue;
    const id = mem.member_id || `${normalizeRoleName(mem.role)}:${mem.address || ""}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({ ...mem, _seat: seat || null });
  }

  const router = roster?.router;
  if (router && typeof router === "object" && router.address) {
    const routerId = router.member_id || `router:${router.address}`;
    if (!seenIds.has(routerId)) {
      seenIds.add(routerId);
      out.push({
        member_id: routerId,
        seat_id: null,
        role: "router",
        agent: router.agent || null,
        surface: router.surface || (router.address.startsWith("orca_session_id:") ? "chat" : "terminal"),
        address: router.address,
        terminal_handle: router.terminal_handle || (router.address.startsWith("term_") ? router.address : null),
        orca_session_id: router.orca_session_id || null,
        pane_key: router.pane_key || null,
        incarnation_id: router.incarnation_id || null,
        status: "active",
        retired_at: null,
        _seat: null
      });
    }
  }

  return out;
}

function collectTeamOwnedLiveWorktrees(team, liveHomeWt, liveIndex, worktreeLinksDoc) {
  const owned = [];
  const seenWtIds = new Set();
  const addWt = (wt, meta = {}) => {
    if (!wt) return;
    const idKey = wt.worktree_id || wt.worktree_address || wt.real_path;
    if (!idKey || seenWtIds.has(idKey)) return;
    seenWtIds.add(idKey);
    owned.push({ wt, ...meta });
  };

  if (liveHomeWt) {
    addWt(liveHomeWt, { is_home: true, task_id: null });
  }

  if (liveIndex) {
    for (const mw of Object.values(team.roster?.managed_worktrees || {})) {
      if (!mw || mw.status !== "active") continue;
      const found = liveIndex.findForWorktreeRef({
        worktreeId: mw.worktree_id,
        worktreeAddress: mw.address_worktree,
        worktreePath: mw.path
      });
      if (found) {
        addWt(found, { is_home: false, task_id: mw.task_id || null });
      }
    }

    for (const link of Object.values(worktreeLinksDoc?.links || {})) {
      if (!link || link.home_workspace_key !== team.workspace_key) continue;
      const found = liveIndex.findForWorktreeRef({
        worktreeId: link.worktree_id,
        worktreeAddress: link.worktree_address,
        worktreePath: link.worktree_path
      });
      if (found) {
        addWt(found, { is_home: false, task_id: link.task_id || null });
      }
    }
  }

  return owned;
}

function sessionBelongsToOwnedWorktrees(session, ownedList, fallbackTeam) {
  if (ownedList.length > 0) {
    for (const entry of ownedList) {
      const wt = entry.wt;
      if (session.worktree_id && wt.worktree_id && session.worktree_id === wt.worktree_id) return entry;
      if (session.worktree_address && wt.worktree_address && session.worktree_address === wt.worktree_address) return entry;
      if (session.worktree_path && wt.real_path && safeRealpath(session.worktree_path) === wt.real_path) return entry;
    }
    return null;
  }
  // Fallback when worktree ps was not available (e.g. minimal mock client)
  if (!fallbackTeam) return null;
  if (session.worktree_id && fallbackTeam.worktree_id && session.worktree_id === fallbackTeam.worktree_id) {
    return { wt: null, is_home: true, task_id: null };
  }
  if (session.worktree_path && fallbackTeam.workspace_root && safeRealpath(session.worktree_path) === safeRealpath(fallbackTeam.workspace_root)) {
    return { wt: null, is_home: true, task_id: null };
  }
  return null;
}

function suggestReclaimTargetForSession(session, zombieMembers) {
  if (!session || !Array.isArray(zombieMembers) || zombieMembers.length === 0) return null;
  // 1. Exact orca_session_id match
  if (session.orca_session_id) {
    const bySess = zombieMembers.filter((z) => normalizeBareSessionId(z.orca_session_id) === session.orca_session_id);
    if (bySess.length === 1) return { member_id: bySess[0].member_id, reason: "same_session" };
  }
  // 2. Exact pane_key match
  if (session.pane_key) {
    const byPane = zombieMembers.filter((z) => z.pane_key && z.pane_key === session.pane_key);
    if (byPane.length === 1) return { member_id: byPane[0].member_id, reason: "same_pane" };
  }
  // 3. Single zombie with matching agent in same worktree
  if (session.agent) {
    const sameAgent = zombieMembers.filter((z) =>
      z.agent && String(z.agent).toLowerCase() === String(session.agent).toLowerCase() &&
      (!z.worktree_id || !session.worktree_id || z.worktree_id === session.worktree_id)
    );
    if (sameAgent.length === 1) return { member_id: sameAgent[0].member_id, reason: "same_agent" };
  }
  // 4. Only 1 zombie in team
  if (zombieMembers.length === 1) return { member_id: zombieMembers[0].member_id, reason: "sole_offline_seat" };
  return null;
}

/**
 * Builds the unified Orca Team Local Management Web snapshot cross-verifying
 * Orca live host truth (`worktree ps` + `terminal list` + `agent list`) against
 * local disk state (`runtime/ws_*\/roster.json` + `worktree-links.json` + keepalive state/overrides).
 */
export async function buildManagementSnapshot({
  homeDir = os.homedir(),
  orcaClient = null,
  now = Date.now(),
  includeHost = true,
  logLimit = 40
} = {}) {
  endReadPhase();
  const config = resolveKeepaliveConfig({ homeDir });
  const overrides = readKeepaliveOverrides(homeDir);
  const daemon = getKeepaliveDaemonStatus({ homeDir });
  const state = readKeepaliveState(homeDir);
  const worktreeLinksDoc = readWorktreeLinks(homeDir);
  const { teams: discoveredTeams, team_errors: teamErrors } = discoverAllTeams({ homeDir, includeHandoff: true });

  let hostReachable = false;
  let hostError = null;
  let worktreePsReachable = false;
  let worktreePsError = null;
  let terminals = [];
  let agents = [];
  let liveIndex = null;

  if (includeHost) {
    const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
    const hasWorktreePs = typeof client?.worktreePs === "function";
    const [hostRes, psRes] = await Promise.all([
      fetchLiveHostSnapshot(client)
        .then((snap) => ({ ok: true, snap }))
        .catch((err) => ({ ok: false, err })),
      hasWorktreePs
        ? fetchAllWorktreePsRows(client)
            .then((ps) => ({ ok: true, ps }))
            .catch((err) => ({ ok: false, err }))
        : Promise.resolve(null)
    ]);

    if (hostRes.ok) {
      terminals = hostRes.snap.terminals;
      agents = hostRes.snap.agents;
      hostReachable = true;
    } else {
      hostReachable = false;
      hostError = hostRes.err?.message || String(hostRes.err);
    }

    if (hostReachable && psRes) {
      if (psRes.ok) {
        liveIndex = indexLiveWorktrees(psRes.ps);
        worktreePsReachable = true;
      } else {
        worktreePsReachable = false;
        worktreePsError = psRes.err?.message || String(psRes.err);
      }
    }
  }

  const allLiveSessions = hostReachable ? collectLiveHostSessions(terminals, agents, liveIndex) : [];

  // Identify stale worktree-links entries ONLY when live `worktree ps` succeeded
  const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
  const existingTeamKeys = new Set(discoveredTeams.map((t) => t.workspace_key));
  const staleWorktreeLinks = [];
  const linkCountByHomeKey = new Map();

  for (const [wtId, entry] of Object.entries(worktreeLinksDoc.links || {})) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.home_workspace_key) {
      linkCountByHomeKey.set(entry.home_workspace_key, (linkCountByHomeKey.get(entry.home_workspace_key) || 0) + 1);
    }
    if (!worktreePsReachable || !liveIndex) continue;
    const liveWt = liveIndex.findForWorktreeRef({
      worktreeId: entry.worktree_id || wtId,
      worktreeAddress: entry.worktree_address,
      worktreePath: entry.worktree_path
    });
    const homeExists = Boolean(entry.home_workspace_key && existingTeamKeys.has(entry.home_workspace_key));
    if (!liveWt || !homeExists) {
      staleWorktreeLinks.push({
        worktree_id: entry.worktree_id || wtId,
        worktree_address: entry.worktree_address || null,
        worktree_path: entry.worktree_path || null,
        worktree_name: entry.worktree_path ? path.basename(entry.worktree_path) : wtId,
        home_workspace_key: entry.home_workspace_key || null,
        home_workspace_root: entry.home_workspace_root || null,
        task_id: entry.task_id || null,
        linked_at: entry.linked_at || null,
        reason: !liveWt ? "worktree_removed_from_orca" : "home_team_missing"
      });
    }
  }

  const activeKeepaliveMembers = [];
  const teamsOut = [];
  const ghostTeams = [];
  const claimedWorktreeIds = new Set();

  let totalOnlineMembers = 0;
  let totalZombieMembers = 0;
  let totalUnmanagedSessions = 0;
  let totalActiveMembers = 0;
  let totalLiveKeepalive = 0;
  let totalPings = 0;

  for (const team of discoveredTeams) {
    const teamDir = path.join(runtimeRoot, team.workspace_key);
    const liveHomeWt = worktreePsReachable && liveIndex ? liveIndex.findForTeam(team) : null;

    // Ghost Team: ONLY classified when `worktree ps` succeeded AND Home Workspace is absent from Orca!
    if (worktreePsReachable && !liveHomeWt) {
      const manageable = collectManageableMembersFromRoster(team.roster);
      ghostTeams.push({
        workspace_key: team.workspace_key,
        workspace_name: team.workspace_root ? path.basename(team.workspace_root) : team.workspace_key,
        workspace_root: team.workspace_root,
        worktree_id: team.worktree_id,
        active_pack: team.active_pack,
        disk_exists: Boolean(team.workspace_root && fs.existsSync(team.workspace_root)),
        stale_member_count: manageable.length,
        linked_worktree_count: linkCountByHomeKey.get(team.workspace_key) || 0,
        session_logs_preserved: true,
        members_preview: manageable.map((m) => ({
          member_id: m.member_id || null,
          role: normalizeRoleName(m.role),
          display_name: m._seat?.display_name || m.display_name || normalizeRoleName(m.role),
          address: m.address || null
        }))
      });
      continue;
    }

    const ownedWorktrees = collectTeamOwnedLiveWorktrees(team, liveHomeWt, liveIndex, worktreeLinksDoc);
    for (const ow of ownedWorktrees) {
      if (ow.wt?.worktree_id) claimedWorktreeIds.add(ow.wt.worktree_id);
      if (ow.wt?.real_path) claimedWorktreeIds.add(`path:${ow.wt.real_path}`);
    }

    const federatedWorktrees = ownedWorktrees
      .filter((ow) => !ow.is_home && ow.wt)
      .map((ow) => ({
        worktree_id: ow.wt.worktree_id,
        display_name: ow.wt.display_name,
        branch: ow.wt.branch,
        path: ow.wt.path,
        task_id: ow.task_id || null
      }));

    let teamWorkspaceName = liveHomeWt?.display_name || (team.workspace_root ? path.basename(team.workspace_root) : team.workspace_key);
    let teamRepoName = liveHomeWt?.repo_name || null;
    let teamBranch = liveHomeWt?.branch || null;

    const manageableMembers = collectManageableMembersFromRoster(team.roster);
    const onlineMembers = [];
    const zombieMembers = [];
    const unverifiedMembers = [];
    const allMembersOut = [];
    const claimedSessionKeys = new Set();

    for (const member of manageableMembers) {
      const role = normalizeRoleName(member.role);
      const isRouter = isRouterMember(team.roster, member);
      const memberKey = `${team.workspace_key}:${member.member_id || member.address}`;
      const match = hostReachable
        ? matchCandidateOnHost(member, terminals, agents)
        : {
            live: false,
            reason: includeHost ? "host_unavailable" : "host_not_queried",
            surface: member.surface || "terminal",
            targetAddress: member.address || null,
            effectiveAgent: member.agent || null,
            termRow: null,
            agentRow: null
          };

      if (!liveHomeWt) {
        if (match.agentRow?.workspace) teamWorkspaceName = match.agentRow.workspace;
        if (match.agentRow?.repo) teamRepoName = match.agentRow.repo;
        if (match.termRow?.branch) teamBranch = cleanBranch(match.termRow.branch);
      }

      const eff = resolveMemberKeepaliveEffective({
        teamConfig: team.config,
        overrides,
        workspaceKey: team.workspace_key,
        member,
        effectiveAgent: match.effectiveAgent
      });
      const tracked = state.members?.[memberKey] || null;
      const hostActivityAt = hostReachable
        ? maxTimestamp(parseTimestampMs(match.agentRow?.updatedAt), parseTimestampMs(match.termRow?.lastOutputAt))
        : null;
      const effectiveLastActivityAt = maxTimestamp(
        hostActivityAt,
        tracked?.last_host_activity_at,
        tracked?.last_observed_working_at,
        tracked?.last_ping_sent_at
      ) ?? tracked?.first_seen_at ?? null;
      const idleMs = effectiveLastActivityAt != null ? Math.max(0, now - effectiveLastActivityAt) : null;
      const idleMinutes = idleMs != null ? Math.round((idleMs / 60_000) * 100) / 100 : null;
      const remainingMinutes = eff.effective_minutes > 0 && idleMs != null
        ? Math.round((Math.max(0, eff.effective_minutes * 60_000 - idleMs) / 60_000) * 100) / 100
        : null;

      let liveStatus = "unknown";
      if (hostReachable) {
        if (!match.live) {
          liveStatus = match.reason === "terminal_sleeping" ? "sleeping"
            : (match.reason === "incarnation_mismatch" || match.reason === "session_mismatch") ? "mismatch"
            : "offline";
        } else {
          liveStatus = match.agentRow?.state || "done";
        }
      }

      const memberWtId = member.worktree_id || member._seat?.worktree_id || null;
      const memberLiveWt = memberWtId && liveIndex ? liveIndex.findForWorktreeRef({ worktreeId: memberWtId }) : null;
      const isHomeWt = !memberWtId || !team.worktree_id || memberWtId === team.worktree_id || memberWtId === liveHomeWt?.worktree_id;
      const memberWtName = memberLiveWt?.display_name || (member.worktree_path ? path.basename(member.worktree_path) : (isHomeWt ? teamWorkspaceName : null));
      const memberWtBranch = memberLiveWt?.branch || cleanBranch(member.worktree_branch) || (isHomeWt ? teamBranch : null);

      const unfinishedTasks = isRouter
        ? { total_count: 0, packets: [], forwarded_tasks: [], in_flight_ops: [] }
        : collectUnfinishedTasksForMember(teamDir, member);

      const displayName = member._seat?.display_name || member.display_name || (role === "router" ? "router" : (member.seat_id || role));
      const inHandoff = Boolean(member._seat?.handoff_id);
      const rosterStatus = member.status || "active";

      const item = {
        member_key: memberKey,
        override_key: eff.override_key,
        workspace_key: team.workspace_key,
        workspace_name: teamWorkspaceName,
        repo_name: teamRepoName,
        member_id: member.member_id || null,
        seat_id: member.seat_id || null,
        display_name: displayName,
        role,
        is_router: isRouter,
        origin: member.origin || "spawned",
        roster_status: rosterStatus,
        gen: member.gen ?? null,
        task_id: member.task_id || member._seat?.task_id || null,
        worktree_id: memberWtId || team.worktree_id || null,
        worktree_name: memberWtName,
        worktree_branch: memberWtBranch,
        is_home_worktree: isHomeWt,
        agent: eff.agent_policy.agent || match.effectiveAgent || null,
        model: member.model || match.agentRow?.model || null,
        surface: match.surface,
        address: match.targetAddress || member.address || null,
        orca_session_id: normalizeBareSessionId(member.orca_session_id),
        provider_session_id: member.provider_session_id || null,
        provider_session_path: member.provider_session_path || null,
        resume_command: buildResumeCommand({
          agent: member.provider_session_agent || member.agent || match.effectiveAgent,
          providerSessionId: member.provider_session_id,
          providerSessionPath: member.provider_session_path
        })?.shell_command || null,
        pane_key: member.pane_key || deriveCanonicalPaneKey({ tabId: member.tab_id, leafId: member.leaf_id }) || null,
        live: hostReachable ? match.live : null,
        live_status: liveStatus,
        live_reason: match.live ? null : match.reason,
        in_handoff: inHandoff,
        unfinished_tasks_count: unfinishedTasks.total_count,
        unfinished_tasks: unfinishedTasks,
        rule_active: rosterStatus === "active" && eff.rule_active && !inHandoff,
        effective_active: rosterStatus === "active" && eff.effective_active && !inHandoff,
        effective_minutes: eff.effective_minutes,
        policy_source: inHandoff ? "handoff_in_progress" : eff.policy_source,
        role_matches: eff.role_matches,
        agent_policy: eff.agent_policy,
        member_override: eff.member_override,
        workspace_disabled: eff.workspace_override?.enabled === false,
        idle_minutes: idleMinutes,
        remaining_minutes: remainingMinutes,
        last_activity_at: effectiveLastActivityAt ? new Date(effectiveLastActivityAt).toISOString() : null,
        last_ping_sent_at: tracked?.last_ping_sent_at ? new Date(tracked.last_ping_sent_at).toISOString() : null,
        last_ping_message_id: tracked?.last_ping_message_id || null,
        last_ping_delivery_held: Boolean(tracked?.last_ping_delivery_held),
        consecutive_pings: tracked?.consecutive_pings || 0,
        total_pings: tracked?.total_pings || 0,
        last_skip_reason: tracked?.last_skip_reason || null
      };

      if (rosterStatus === "active") totalActiveMembers++;
      totalPings += item.total_pings;
      allMembersOut.push(item);

      if (hostReachable) {
        if (match.live) {
          onlineMembers.push(item);
          totalOnlineMembers++;
          if (item.address) claimedSessionKeys.add(item.address);
          if (member.terminal_handle) claimedSessionKeys.add(member.terminal_handle);
          const liveSess = normalizeBareSessionId(match.agentRow?.orcaSessionId || member.orca_session_id);
          if (liveSess) claimedSessionKeys.add(`sess:${liveSess}`);
        } else {
          zombieMembers.push(item);
          totalZombieMembers++;
        }
      } else {
        unverifiedMembers.push(item);
      }

      if (item.rule_active) {
        if (item.live === true) totalLiveKeepalive++;
        activeKeepaliveMembers.push(item);
      }
    }

    for (const m of allMembersOut) {
      m.workspace_name = teamWorkspaceName;
      m.repo_name = teamRepoName;
    }

    const sortMembers = (list) => list.sort((a, b) =>
      roleSortRank(a.role) - roleSortRank(b.role) ||
      a.role.localeCompare(b.role) ||
      a.display_name.localeCompare(b.display_name)
    );
    sortMembers(onlineMembers);
    sortMembers(zombieMembers);
    sortMembers(unverifiedMembers);
    sortMembers(allMembersOut);

    // Collect live unmanaged sessions inside this team's Home + Federated Child Worktrees
    const unmanagedSessions = [];
    if (hostReachable) {
      for (const s of allLiveSessions) {
        const ownerEntry = sessionBelongsToOwnedWorktrees(s, ownedWorktrees, team);
        if (!ownerEntry) continue;
        if (claimedSessionKeys.has(s.address)) continue;
        if (s.orca_session_id && claimedSessionKeys.has(`sess:${s.orca_session_id}`)) continue;
        const suggestion = suggestReclaimTargetForSession(s, zombieMembers);
        unmanagedSessions.push({
          ...s,
          is_home_worktree: Boolean(ownerEntry.is_home),
          task_id: ownerEntry.task_id || null,
          suggested_reclaim_member_id: suggestion?.member_id || null,
          suggested_reclaim_reason: suggestion?.reason || null
        });
      }
    }
    totalUnmanagedSessions += unmanagedSessions.length;

    const availableRolesInfo = resolveAvailableRolesForTeam(team, homeDir);
    const hasLiveRouter = onlineMembers.some((m) => m.is_router);
    const deadRouter = zombieMembers.find((m) => m.is_router) || null;
    const wsOv = overrides.workspaces?.[team.workspace_key] || null;

    teamsOut.push({
      workspace_key: team.workspace_key,
      workspace_name: teamWorkspaceName,
      repo_name: teamRepoName,
      workspace_root: team.workspace_root,
      worktree_id: liveHomeWt?.worktree_id || team.worktree_id || null,
      branch: teamBranch,
      active_pack: availableRolesInfo.pack_id,
      available_roles: availableRolesInfo.roles,
      environment: team.environment || "local",
      workspace_live: worktreePsReachable ? true : null,
      has_live_router: hasLiveRouter,
      dead_router_member_id: deadRouter?.member_id || null,
      federated_worktrees: federatedWorktrees,
      workspace_override: wsOv,
      workspace_enabled: wsOv ? wsOv.enabled : true,
      keepalive_active_count: allMembersOut.filter((m) => m.rule_active).length,
      live_keepalive_count: onlineMembers.filter((m) => m.rule_active).length,
      live_member_count: onlineMembers.length,
      online_member_count: onlineMembers.length,
      zombie_member_count: zombieMembers.length,
      unmanaged_session_count: unmanagedSessions.length,
      total_member_count: allMembersOut.length,
      online_members: onlineMembers,
      zombie_members: zombieMembers,
      unverified_members: unverifiedMembers,
      unmanaged_sessions: unmanagedSessions,
      members: allMembersOut
    });
  }

  // Non-team live Orca worktrees (only when `worktree ps` succeeded)
  const otherActiveWorkspaces = [];
  const otherIdleWorkspaces = [];
  if (worktreePsReachable && liveIndex) {
    for (const wt of liveIndex.all) {
      if (wt.worktree_id && claimedWorktreeIds.has(wt.worktree_id)) continue;
      if (wt.real_path && claimedWorktreeIds.has(`path:${wt.real_path}`)) continue;

      const wtSessions = allLiveSessions.filter((s) =>
        (wt.worktree_id && s.worktree_id === wt.worktree_id) ||
        (wt.real_path && s.worktree_path && safeRealpath(s.worktree_path) === wt.real_path)
      );
      const entry = {
        workspace_key: wt.workspace_key,
        worktree_id: wt.worktree_id,
        worktree_address: wt.worktree_address,
        display_name: wt.display_name,
        repo_name: wt.repo_name,
        branch: wt.branch,
        path: wt.path,
        is_archived: wt.is_archived,
        live_session_count: wtSessions.length,
        sessions: wtSessions
      };
      if (wtSessions.length > 0) {
        otherActiveWorkspaces.push(entry);
      } else {
        otherIdleWorkspaces.push(entry);
      }
    }
  }

  activeKeepaliveMembers.sort((a, b) => {
    const liveDiff = Number(b.live === true) - Number(a.live === true);
    if (liveDiff !== 0) return liveDiff;
    const remA = a.remaining_minutes ?? Infinity;
    const remB = b.remaining_minutes ?? Infinity;
    if (remA !== remB) return remA - remB;
    return a.workspace_name.localeCompare(b.workspace_name) || a.display_name.localeCompare(b.display_name);
  });

  teamsOut.sort((a, b) =>
    (b.online_member_count + b.unmanaged_session_count) - (a.online_member_count + a.unmanaged_session_count) ||
    b.zombie_member_count - a.zombie_member_count ||
    a.workspace_name.localeCompare(b.workspace_name)
  );

  ghostTeams.sort((a, b) => b.stale_member_count - a.stale_member_count || a.workspace_name.localeCompare(b.workspace_name));
  otherActiveWorkspaces.sort((a, b) => b.live_session_count - a.live_session_count || a.display_name.localeCompare(b.display_name));

  return {
    generated_at: new Date(now).toISOString(),
    daemon: {
      ...daemon,
      last_tick_at: state.last_tick_at,
      last_error: state.last_error
    },
    config: {
      ...config,
      config_file: path.join(getGlobalConfigDir(homeDir), "config.json")
    },
    overrides: {
      ...overrides,
      file: getKeepaliveOverridesPath(homeDir)
    },
    host: {
      reachable: hostReachable,
      worktree_ps_reachable: worktreePsReachable,
      queried: Boolean(includeHost),
      error: hostError || worktreePsError,
      checked_at: includeHost ? new Date(now).toISOString() : null
    },
    summary: {
      team_count: teamsOut.length,
      active_team_count: teamsOut.length,
      ghost_team_count: ghostTeams.length,
      online_member_count: totalOnlineMembers,
      zombie_member_count: totalZombieMembers,
      unmanaged_session_count: totalUnmanagedSessions,
      other_active_workspace_count: otherActiveWorkspaces.length,
      other_idle_workspace_count: otherIdleWorkspaces.length,
      stale_worktree_link_count: staleWorktreeLinks.length,
      total_active_members: totalActiveMembers,
      keepalive_active_count: activeKeepaliveMembers.length,
      live_keepalive_count: totalLiveKeepalive,
      paused: Boolean(overrides.paused),
      total_pings: totalPings
    },
    active_keepalive_members: activeKeepaliveMembers,
    teams: teamsOut,
    ghost_teams: ghostTeams,
    other_active_workspaces: otherActiveWorkspaces,
    other_idle_workspaces: otherIdleWorkspaces,
    stale_worktree_links: staleWorktreeLinks,
    team_errors: teamErrors,
    recent_logs: readRecentKeepaliveLogs(homeDir, logLimit)
  };
}

function findRosterMemberById(roster, memberId) {
  if (!roster || !memberId) return null;
  if (roster.members?.[memberId]) {
    return { member: roster.members[memberId], routerOnly: false };
  }
  if (roster.router && (roster.router.member_id === memberId || `router:${roster.router.address}` === memberId)) {
    return {
      member: {
        member_id: roster.router.member_id || `router:${roster.router.address}`,
        seat_id: null,
        role: "router",
        agent: roster.router.agent || null,
        surface: roster.router.surface || (roster.router.address?.startsWith("orca_session_id:") ? "chat" : "terminal"),
        address: roster.router.address,
        terminal_handle: roster.router.terminal_handle || (roster.router.address?.startsWith("term_") ? roster.router.address : null),
        orca_session_id: roster.router.orca_session_id || null,
        pane_key: roster.router.pane_key || null,
        incarnation_id: roster.router.incarnation_id || null,
        status: "active",
        retired_at: null
      },
      routerOnly: true
    };
  }
  return null;
}

/**
 * Operator action: retire one or more dead/offline members (including dead router / legacy secretary)
 * after verifying on the live Orca host that their terminal/session is genuinely gone.
 * Never closes live windows.
 */
export async function retireDeadMembersAsOperator({
  homeDir = os.homedir(),
  orcaClient = null,
  workspaceKey,
  memberIds,
  discardUnfinished = false,
  reason = "cleaned_via_web_console",
  now = Date.now()
} = {}) {
  endReadPhase();
  const wsKey = assertValidWorkspaceKey(workspaceKey);
  const rawIds = Array.isArray(memberIds) ? memberIds : (typeof memberIds === "string" ? [memberIds] : []);
  const ids = Array.from(new Set(rawIds.map((x) => String(x || "").trim()).filter(Boolean)));
  if (ids.length === 0) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "member_ids must contain at least one member ID.");
  }

  const runtimeDir = getRuntimeDir(wsKey, { homeDir });
  if (!fs.existsSync(runtimeDir)) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" was not found in local runtime.`);
  }

  // Mandatory fresh host liveness check before retiring any dead member
  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  let terminals = [];
  let agents = [];
  try {
    const snap = await fetchLiveHostSnapshot(client);
    terminals = snap.terminals;
    agents = snap.agents;
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Cannot verify member absence because Orca host is unreachable: ${err?.message || err}`
    );
  }

  const isoNow = new Date(now).toISOString();
  const lock = acquireWorkspaceLock(runtimeDir, { opId: "web_retire_dead" });
  try {
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Roster not found for team "${wsKey}".`);
    }

    const plan = [];
    const unfinishedBlocked = [];

    for (const id of ids) {
      const found = findRosterMemberById(roster, id);
      if (!found) {
        if (ids.length === 1) {
          throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${id}" was not found in team "${wsKey}".`, { member_id: id });
        }
        continue;
      }
      const { member, routerOnly } = found;
      if (member.status === "retired" || member.retired_at) continue;

      const match = matchCandidateOnHost(member, terminals, agents);
      if (match.live) {
        throw new OrcaTeamError(
          "ERR_MEMBER_STILL_PRESENT",
          `成员 "${member.member_id}" (${member.address}) 在 Orca 中仍然在线，拒绝按失联清理；如需逻辑退场请使用「退场」。`,
          { member_id: member.member_id, address: member.address, role: normalizeRoleName(member.role) }
        );
      }

      const isRouter = isRouterMember(roster, member);
      const seat = !isRouter && member.seat_id ? roster.seats?.[member.seat_id] : null;
      if (seat?.handoff_id && !discardUnfinished) {
        throw new OrcaTeamError(
          "ERR_HANDOFF_IN_PROGRESS",
          `席位 "${seat.seat_id}" 仍处于交接状态 (${seat.handoff_id})，请确认后清理。`,
          { member_id: member.member_id, seat_id: seat.seat_id, handoff_id: seat.handoff_id }
        );
      }

      const unfinished = isRouter
        ? { total_count: 0, packets: [], forwarded_tasks: [], in_flight_ops: [] }
        : collectUnfinishedTasksForMember(runtimeDir, member);
      if (unfinished.total_count > 0 && !discardUnfinished) {
        unfinishedBlocked.push({
          member_id: member.member_id,
          role: normalizeRoleName(member.role),
          display_name: seat?.display_name || member.display_name || normalizeRoleName(member.role),
          unfinished_tasks: unfinished
        });
      }

      plan.push({ member, routerOnly, isRouter, seat, match, unfinished });
    }

    if (unfinishedBlocked.length > 0) {
      throw new OrcaTeamError(
        "ERR_UNFINISHED_TASKS",
        `有 ${unfinishedBlocked.length} 位失联成员仍关联未完成任务/派工单，请确认放弃后再清理。`,
        { workspace_key: wsKey, blocked_members: unfinishedBlocked }
      );
    }

    const retired = [];
    const dirtyRounds = [];
    let routerCleared = false;

    for (const item of plan) {
      const { member, routerOnly, isRouter, seat, match, unfinished } = item;
      const role = normalizeRoleName(member.role);

      if (!routerOnly) {
        if (unfinished.total_count > 0 && discardUnfinished) {
          const activeForwards = (member.forwarded_tasks || []).filter((t) =>
            t && ["in_flight", "unknown", "delivered", "held"].includes(t.status)
          );
          for (const fwd of activeForwards) {
            fwd.status = "cancelled_by_retirement";
            fwd.cancelled_at = isoNow;
            fwd.cancelled_by = WEB_CONSOLE_ACTOR;
            fwd.cancel_reason = reason;
          }
          member.discarded_tasks_audit = Array.isArray(member.discarded_tasks_audit) ? member.discarded_tasks_audit : [];
          member.discarded_tasks_audit.push({
            at: isoNow,
            by_member_id: WEB_CONSOLE_ACTOR,
            reason,
            discarded_readonly_packets: unfinished.packets.map((p) => p.packet_id),
            discarded_forwarded_task_ids: activeForwards.map((f) => f.forward_id)
          });
        }
        member.status = "retired";
        member.retired_at = isoNow;
        member.retirement_kind = isRouter
          ? "router_dead_cleaned_by_operator"
          : (member.origin === "joined" ? "joined_window_already_closed" : "window_already_closed");
        member.retired_by = WEB_CONSOLE_ACTOR;
        member.retirement_reason = reason;
        member.absence_evidence = {
          checked_at: isoNow,
          verified_by: WEB_CONSOLE_ACTOR,
          reason: match.reason || "offline"
        };
        member.exit_evidence = null;
        delete member.unverified_reason;
      }

      if (isRouter) {
        if (roster.router && (roster.router.member_id === member.member_id || roster.router.address === member.address)) {
          roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
          roster.tenure_history.push({
            tenure_id: roster.router.tenure_id || null,
            member_id: member.member_id,
            address: roster.router.address,
            ended_at: isoNow,
            retired_by: WEB_CONSOLE_ACTOR,
            kind: "operator_retire_dead"
          });
          roster.router = null;
          routerCleared = true;
        }
      } else if (seat) {
        if (seat.current_member_id === member.member_id) {
          seat.current_member_id = null;
        }
        if (seat.handoff_id && discardUnfinished) {
          seat.handoff_id = null;
        }
      }

      for (const rid of memberRoundIds(roster, member)) dirtyRounds.push(rid);
      retired.push({
        member_id: member.member_id,
        role,
        is_router: isRouter,
        address: member.address || null,
        discarded_tasks_count: unfinished.total_count
      });
    }

    if (retired.length > 0) {
      saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: dirtyRounds });
      appendKeepaliveLog(
        getKeepaliveLogPath(homeDir),
        `${WEB_CONSOLE_ACTOR} retired ${retired.length} dead member(s) in ${wsKey}: ${retired.map((r) => `${r.role}:${r.member_id}`).join(", ")}`
      );
    }

    return {
      workspace_key: wsKey,
      retired_count: retired.length,
      retired,
      router_cleared: routerCleared
    };
  } finally {
    lock.release();
  }
}

/**
 * Operator action: logical leave for a live team member (or router).
 * Strictly updates roster state and NEVER closes any Orca terminal or chat window.
 */
export async function leaveLiveMemberAsOperator({
  homeDir = os.homedir(),
  workspaceKey,
  memberId,
  discardUnfinished = false,
  reason = "left_via_web_console",
  now = Date.now()
} = {}) {
  endReadPhase();
  const wsKey = assertValidWorkspaceKey(workspaceKey);
  const cleanMemberId = String(memberId || "").trim();
  if (!cleanMemberId) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "member_id is required.");
  }

  const runtimeDir = getRuntimeDir(wsKey, { homeDir });
  if (!fs.existsSync(runtimeDir)) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" was not found.`);
  }

  const isoNow = new Date(now).toISOString();
  const lock = acquireWorkspaceLock(runtimeDir, { opId: "web_leave_member" });
  try {
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Roster not found for team "${wsKey}".`);
    }

    const found = findRosterMemberById(roster, cleanMemberId);
    if (!found) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Member "${cleanMemberId}" was not found in team "${wsKey}".`);
    }
    const { member, routerOnly } = found;
    if (member.status === "retired" || member.retired_at) {
      return {
        left: true,
        already_retired: true,
        workspace_key: wsKey,
        member_id: cleanMemberId,
        window_still_open: true
      };
    }

    const isRouter = isRouterMember(roster, member);
    const seat = !isRouter && member.seat_id ? roster.seats?.[member.seat_id] : null;
    if (seat?.handoff_id) {
      throw new OrcaTeamError(
        "ERR_HANDOFF_IN_PROGRESS",
        `席位 "${seat.seat_id}" 正在交接中 (${seat.handoff_id})，暂不允许逻辑退场。`,
        { member_id: member.member_id, seat_id: seat.seat_id, handoff_id: seat.handoff_id }
      );
    }

    const unfinished = isRouter
      ? { total_count: 0, packets: [], forwarded_tasks: [], in_flight_ops: [] }
      : collectUnfinishedTasksForMember(runtimeDir, member);
    if (unfinished.total_count > 0 && !discardUnfinished) {
      throw new OrcaTeamError(
        "ERR_UNFINISHED_TASKS",
        `成员 "${seat?.display_name || member.member_id}" 仍有 ${unfinished.total_count} 项未完成派工/转发任务，请确认后再退场。`,
        {
          workspace_key: wsKey,
          blocked_members: [{
            member_id: member.member_id,
            role: normalizeRoleName(member.role),
            display_name: seat?.display_name || member.display_name || normalizeRoleName(member.role),
            unfinished_tasks: unfinished
          }]
        }
      );
    }

    if (!routerOnly) {
      if (unfinished.total_count > 0 && discardUnfinished) {
        const activeForwards = (member.forwarded_tasks || []).filter((t) =>
          t && ["in_flight", "unknown", "delivered", "held"].includes(t.status)
        );
        for (const fwd of activeForwards) {
          fwd.status = "cancelled_by_retirement";
          fwd.cancelled_at = isoNow;
          fwd.cancelled_by = WEB_CONSOLE_ACTOR;
          fwd.cancel_reason = reason;
        }
        member.discarded_tasks_audit = Array.isArray(member.discarded_tasks_audit) ? member.discarded_tasks_audit : [];
        member.discarded_tasks_audit.push({
          at: isoNow,
          by_member_id: WEB_CONSOLE_ACTOR,
          reason,
          discarded_readonly_packets: unfinished.packets.map((p) => p.packet_id),
          discarded_forwarded_task_ids: activeForwards.map((f) => f.forward_id)
        });
      }
      member.status = "retired";
      member.retired_at = isoNow;
      member.retirement_kind = isRouter ? "router_left_via_web_console" : "operator_logical_left";
      member.retired_by = WEB_CONSOLE_ACTOR;
      member.retirement_reason = reason;
      member.window_still_open = true;
      member.exit_evidence = null;
      delete member.unverified_reason;
    }

    if (isRouter) {
      if (roster.router && (roster.router.member_id === member.member_id || roster.router.address === member.address)) {
        roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
        roster.tenure_history.push({
          tenure_id: roster.router.tenure_id || null,
          member_id: member.member_id,
          address: roster.router.address,
          ended_at: isoNow,
          retired_by: WEB_CONSOLE_ACTOR,
          kind: "operator_leave"
        });
        roster.router = null;
      }
    } else if (seat && seat.current_member_id === member.member_id) {
      seat.current_member_id = null;
    }

    saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: memberRoundIds(roster, member) });
    appendKeepaliveLog(
      getKeepaliveLogPath(homeDir),
      `${WEB_CONSOLE_ACTOR} logically detached ${normalizeRoleName(member.role)}:${member.member_id} in ${wsKey} (window preserved)`
    );

    return {
      left: true,
      workspace_key: wsKey,
      member_id: member.member_id,
      role: normalizeRoleName(member.role),
      is_router: isRouter,
      window_still_open: true
    };
  } finally {
    lock.release();
  }
}

function cascadeAddressUpdatesForReclaim(runtimeDir, member) {
  let reviewCount = 0;
  const reviewsDir = path.join(runtimeDir, "reviews");
  if (fs.existsSync(reviewsDir)) {
    for (const file of fs.readdirSync(reviewsDir).filter((n) => n.endsWith(".json"))) {
      try {
        const reviewPath = safeJoinUnder(runtimeDir, "reviews", file);
        const review = readJsonIfExists(reviewPath, null);
        if (!review || review.summarized) continue;
        let changed = false;
        for (const [cid, detail] of Object.entries(review.participant_details || {})) {
          if (!detail?.managed || detail.member_id !== member.member_id) continue;
          const prevAddrs = Array.isArray(detail.previous_addresses) ? [...detail.previous_addresses] : [];
          if (detail.address && detail.address !== member.address && !prevAddrs.includes(detail.address)) {
            prevAddrs.push(detail.address);
          }
          if (prevAddrs.length > 0) detail.previous_addresses = prevAddrs;
          detail.address = member.address;
          detail.surface = member.surface;
          detail.session_ref = member.session_ref;
          if (review.lead === cid) {
            review.lead_address = member.address;
            review.lead_session_ref = member.session_ref;
          }
          changed = true;
        }
        if (changed) {
          atomicWriteJson(reviewPath, review);
          reviewCount++;
        }
      } catch {
        // Best-effort cascade
      }
    }
  }

  let translatorCount = 0;
  const translatorsPath = path.join(runtimeDir, "translators.json");
  const store = readJsonIfExists(translatorsPath, null);
  if (store?.bindings && typeof store.bindings === "object") {
    const nextBindings = {};
    for (const [key, binding] of Object.entries(store.bindings)) {
      if (!binding || !binding.active) {
        nextBindings[key] = binding;
        continue;
      }
      let nextKey = key;
      let touched = false;
      const copy = { ...binding };
      if (copy.speaker_member_id === member.member_id) {
        copy.speaker_address = member.address;
        copy.speaker_session_ref = member.session_ref;
        touched = true;
      }
      if (copy.translator_member_id === member.member_id) {
        copy.translator_address = member.address;
        copy.translator_session_ref = member.session_ref;
        nextKey = `${member.address}::${copy.round_id}`;
        touched = true;
      }
      if (touched) translatorCount++;
      nextBindings[nextKey] = copy;
    }
    if (translatorCount > 0) {
      atomicWriteJson(translatorsPath, { ...store, bindings: nextBindings });
    }
  }

  return { reviewCount, translatorCount };
}

async function resolveLiveTargetSessionForTeam({ homeDir, orcaClient, workspaceKey, roster, targetAddress }) {
  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  let terminals = [];
  let agents = [];
  let liveIndex = null;
  try {
    const snap = await fetchLiveHostSnapshot(client);
    terminals = snap.terminals;
    agents = snap.agents;
    if (typeof client?.worktreePs === "function") {
      const ps = await fetchAllWorktreePsRows(client);
      liveIndex = indexLiveWorktrees(ps);
    }
  } catch (err) {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", `Orca host is unreachable: ${err?.message || err}`);
  }

  const teamLike = {
    workspace_key: workspaceKey,
    workspace_root: roster.workspace_root || null,
    worktree_id: roster.worktree_id || null,
    roster
  };
  const liveHomeWt = liveIndex ? liveIndex.findForTeam(teamLike) : null;
  if (liveIndex && !liveHomeWt) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${workspaceKey}" workspace no longer exists in Orca.`);
  }
  const owned = collectTeamOwnedLiveWorktrees(teamLike, liveHomeWt, liveIndex, readWorktreeLinks(homeDir));
  const sessions = collectLiveHostSessions(terminals, agents, liveIndex);
  const found = sessions.find((s) => s.address === targetAddress) || null;
  if (!found) {
    throw new OrcaTeamError(
      "ERR_UNMANAGED_NOT_FOUND",
      `在线会话 "${targetAddress}" 未在 Orca 宿主中找到，或不是运行中的 AI Agent 窗口。`,
      { target_address: targetAddress }
    );
  }
  const ownerEntry = sessionBelongsToOwnedWorktrees(found, owned, teamLike);
  if (!ownerEntry) {
    throw new OrcaTeamError(
      "ERR_TARGET_WRONG_WORKSPACE",
      `在线会话 "${targetAddress}" 不属于当前团队工作区或其活跃任务子工作树。`,
      { target_address: targetAddress, workspace_key: workspaceKey }
    );
  }
  assertNotHermesChat({ surface: found.surface, agent: found.agent });
  return { session: found, ownerEntry, liveHomeWt, terminals, agents };
}

function assertSessionNotAlreadyClaimed(roster, session, terminals, agents, { excludeMemberId = null } = {}) {
  for (const m of collectManageableMembersFromRoster(roster)) {
    if (excludeMemberId && m.member_id === excludeMemberId) continue;
    const sameAddr = m.address === session.address || (m.terminal_handle && m.terminal_handle === session.address);
    const sameSess = session.orca_session_id && normalizeBareSessionId(m.orca_session_id) === session.orca_session_id && m.surface === session.surface;
    if (!sameAddr && !sameSess) continue;
    // Only block if that existing roster entry is genuinely live
    const liveCheck = matchCandidateOnHost(m, terminals, agents);
    if (liveCheck.live) {
      throw new OrcaTeamError(
        "ERR_ALREADY_IN_ROSTER",
        `会话 "${session.address}" 已在线编入岗位 "${normalizeRoleName(m.role)}" (${m.member_id})，请先退场再重新编入。`,
        { member_id: m.member_id, role: normalizeRoleName(m.role) }
      );
    }
  }
}

/**
 * Operator action: 1-click Reclaim of a live unmanaged session (e.g. after `agy --resume` rotated
 * the terminal handle) back into a dead business seat OR dead router tenure.
 * Preserves seat_id, member_id (for business seats), task ownership, and seat/router keepalive overrides.
 */
export async function reclaimSessionAsOperator({
  homeDir = os.homedir(),
  orcaClient = null,
  workspaceKey,
  targetAddress,
  deadMemberId,
  now = Date.now()
} = {}) {
  endReadPhase();
  const wsKey = assertValidWorkspaceKey(workspaceKey);
  const cleanAddr = String(targetAddress || "").trim();
  const cleanDeadId = String(deadMemberId || "").trim();
  if (!cleanAddr || !cleanDeadId) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "target_address and dead_member_id are required.");
  }

  const runtimeDir = getRuntimeDir(wsKey, { homeDir });
  const preRoster = readRoster(runtimeDir);
  if (!preRoster) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" roster was not found.`);
  }

  const { session, ownerEntry, terminals, agents } = await resolveLiveTargetSessionForTeam({
    homeDir,
    orcaClient,
    workspaceKey: wsKey,
    roster: preRoster,
    targetAddress: cleanAddr
  });

  const isoNow = new Date(now).toISOString();
  const lock = acquireWorkspaceLock(runtimeDir, { opId: "web_reclaim" });
  try {
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" roster was not found.`);
    }
    const found = findRosterMemberById(roster, cleanDeadId);
    if (!found) {
      throw new OrcaTeamError("ERR_MEMBER_NOT_FOUND", `Offline member "${cleanDeadId}" was not found in team "${wsKey}".`);
    }
    const { member: deadMember, routerOnly } = found;
    if (deadMember.status === "retired" || deadMember.retired_at) {
      throw new OrcaTeamError("ERR_MEMBER_ALREADY_RETIRED", `Member "${cleanDeadId}" is already retired; use Join instead.`);
    }

    const oldLive = matchCandidateOnHost(deadMember, terminals, agents);
    if (oldLive.live) {
      throw new OrcaTeamError(
        "ERR_MEMBER_STILL_PRESENT",
        `原成员 "${deadMember.member_id}" (${deadMember.address}) 仍在线，不能被认领覆盖。`,
        { member_id: deadMember.member_id, address: deadMember.address }
      );
    }

    assertSessionNotAlreadyClaimed(roster, session, terminals, agents, { excludeMemberId: deadMember.member_id });

    const isRouter = isRouterMember(roster, deadMember);
    const round = ensureActiveRoundInRoster(roster, { now });

    if (isRouter) {
      const prevTenureId = roster.router?.tenure_id || null;
      const oldAddress = deadMember.address || roster.router?.address || null;
      if (!routerOnly) {
        deadMember.status = "retired";
        deadMember.retired_at = isoNow;
        deadMember.retirement_kind = "router_reclaimed_via_web_console";
        deadMember.retired_by = WEB_CONSOLE_ACTOR;
      }
      const newTenureId = makeId("ten");
      const newMemberId = makeId("mem_router");
      roster.router = {
        tenure_id: newTenureId,
        member_id: newMemberId,
        address: session.address,
        terminal_handle: session.terminal_handle,
        mail_sender_address: session.mail_sender_address,
        orca_session_id: session.orca_session_id,
        surface: session.surface,
        agent: session.agent,
        session_ref: session.session_ref,
        updated_at: isoNow
      };
      roster.members = roster.members || {};
      roster.members[newMemberId] = {
        member_id: newMemberId,
        seat_id: null,
        managed: false,
        origin: "joined",
        gen: null,
        role: "router",
        candidate_id: null,
        agent: session.agent,
        model: session.model,
        effort: session.effort,
        round_id: round.round_id,
        surface: session.surface,
        address: session.address,
        terminal_handle: session.terminal_handle,
        mail_sender_address: session.mail_sender_address,
        orca_session_id: session.orca_session_id,
        pty_id: session.pty_id,
        incarnation_id: session.incarnation_id,
        pane_key: session.pane_key,
        tab_id: session.tab_id,
        leaf_id: session.leaf_id,
        host_id: session.host_id,
        session_ref: session.session_ref,
        status: "active",
        reclaimed_at: isoNow,
        reclaimed_by: WEB_CONSOLE_ACTOR,
        last_reclaim_approval_ref: "web-console",
        display_synced: true,
        retired_at: null
      };
      roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
      roster.tenure_history.push({
        tenure_id: newTenureId,
        previous_tenure_id: prevTenureId,
        member_id: newMemberId,
        address: session.address,
        approval_ref: "web-console",
        reclaimed_by: WEB_CONSOLE_ACTOR,
        started_at: isoNow,
        kind: "web_console_reclaim"
      });
      if (!round.router_member_ids.includes(newMemberId)) {
        round.router_member_ids.push(newMemberId);
      }
      if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, session.address)) {
        delete roster.unmanaged_labels[session.address];
      }
      saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: [round.round_id, ...memberRoundIds(roster, deadMember)] });
      appendKeepaliveLog(
        getKeepaliveLogPath(homeDir),
        `${WEB_CONSOLE_ACTOR} reclaimed router in ${wsKey}: ${oldAddress} -> ${session.address} (${newMemberId})`
      );
      return {
        reclaimed: true,
        is_router: true,
        workspace_key: wsKey,
        previous_address: oldAddress,
        member: roster.members[newMemberId],
        seat: null
      };
    }

    // Reclaim dead business seat in-place (preserving member_id, seat_id, gen, task_id, and seat keepalive override!)
    const seat = deadMember.seat_id ? roster.seats?.[deadMember.seat_id] : null;
    if (!seat || seat.current_member_id !== deadMember.member_id) {
      throw new OrcaTeamError("ERR_SEAT_NOT_FOUND", `Member "${cleanDeadId}" does not hold an active seat.`);
    }
    if (seat.handoff_id) {
      throw new OrcaTeamError("ERR_HANDOFF_IN_PROGRESS", `Seat "${seat.seat_id}" is in handoff (${seat.handoff_id}).`);
    }

    const oldAddress = deadMember.address;
    deadMember.previous_endpoints = Array.isArray(deadMember.previous_endpoints) ? deadMember.previous_endpoints : [];
    deadMember.previous_endpoints.push({
      surface: deadMember.surface || "terminal",
      address: deadMember.address || null,
      terminal_handle: deadMember.terminal_handle || null,
      mail_sender_address: deadMember.mail_sender_address || null,
      orca_session_id: normalizeBareSessionId(deadMember.orca_session_id),
      pty_id: deadMember.pty_id || null,
      incarnation_id: deadMember.incarnation_id || null,
      pane_key: deadMember.pane_key || null,
      tab_id: deadMember.tab_id || null,
      leaf_id: deadMember.leaf_id || null,
      session_ref: deadMember.session_ref || null,
      replaced_at: isoNow,
      reason: "web_console_reclaim",
      approval_ref: "web-console",
      reclaimed_by: { address: WEB_CONSOLE_ACTOR, role: "operator" }
    });

    const prevOrca = normalizeBareSessionId(deadMember.orca_session_id);
    const nextOrca = normalizeBareSessionId(session.orca_session_id);
    const prevAgent = normalizeAgentId(deadMember.provider_session_agent || deadMember.agent);
    const nextAgent = normalizeAgentId(session.agent);
    const compatibleAgent = !prevAgent || !nextAgent || prevAgent === nextAgent;
    const sameOrcaContinuity = Boolean(prevOrca && nextOrca && prevOrca === nextOrca && compatibleAgent);
    const sameProvContinuity = Boolean(
      session.provider_session_id &&
      deadMember.provider_session_id &&
      session.provider_session_id === deadMember.provider_session_id &&
      compatibleAgent
    );

    deadMember.surface = session.surface;
    deadMember.address = session.address;
    deadMember.terminal_handle = session.terminal_handle;
    deadMember.mail_sender_address = session.mail_sender_address;
    deadMember.orca_session_id = nextOrca || (sameProvContinuity ? prevOrca : null);
    if (session.provider_session_id) {
      deadMember.provider_session_id = session.provider_session_id;
      if (nextAgent) deadMember.provider_session_agent = nextAgent;
      if (session.provider_session_path) deadMember.provider_session_path = session.provider_session_path;
      else delete deadMember.provider_session_path;
    } else if (sameOrcaContinuity) {
      // Proven same Orca session and compatible CLI -> preserve native session pin.
      if (session.provider_session_path) deadMember.provider_session_path = session.provider_session_path;
    } else {
      // Different session or different CLI without continuity evidence -> clear stale native session pins!
      delete deadMember.provider_session_id;
      delete deadMember.provider_session_path;
      delete deadMember.provider_session_agent;
      if (session.terminal_handle) {
        const earlyObs = lookupEarlySessionObservation({
          homeDir,
          terminalHandle: session.terminal_handle,
          paneKey: session.pane_key || null,
          agent: nextAgent,
          worktreeId: ownerEntry?.wt?.worktree_id || roster.worktree_id || null,
          workspaceRoot: ownerEntry?.wt?.path || roster.workspace_root || null,
          orcaSessionId: deadMember.orca_session_id
        });
        if (earlyObs?.providerSessionId) {
          const dup = findBindableMemberBySession(roster, {
            agent: earlyObs.agent || nextAgent,
            providerSessionId: earlyObs.providerSessionId,
            excludeMemberId: deadMember.member_id
          });
          if (dup.status === "none") {
            deadMember.provider_session_id = earlyObs.providerSessionId;
            if (earlyObs.providerSessionPath) deadMember.provider_session_path = earlyObs.providerSessionPath;
            if (earlyObs.agent || nextAgent) deadMember.provider_session_agent = earlyObs.agent || nextAgent;
            consumeEarlySessionObservation({ homeDir, terminalHandle: session.terminal_handle });
          }
        }
      }
    }
    deadMember.pty_id = session.pty_id;
    deadMember.incarnation_id = session.incarnation_id;
    deadMember.pane_key = session.pane_key;
    deadMember.tab_id = session.tab_id;
    deadMember.leaf_id = session.leaf_id;
    deadMember.host_id = session.host_id || deadMember.host_id || null;
    deadMember.session_ref =
      computeSessionRef({
        surface: session.surface,
        handle: session.terminal_handle || session.address,
        ptyId: session.pty_id || null,
        incarnationId: session.incarnation_id || null,
        paneKey: session.pane_key || null,
        tabId: session.tab_id || null,
        leafId: session.leaf_id || null,
        orcaSessionId: deadMember.orca_session_id
      }) || session.session_ref;
    if (session.agent) deadMember.agent = session.agent;
    if (session.model) deadMember.model = session.model;
    if (session.effort) deadMember.effort = session.effort;
    if (ownerEntry?.wt) {
      deadMember.worktree_id = ownerEntry.wt.worktree_id;
      deadMember.worktree_address = ownerEntry.wt.worktree_address;
      deadMember.worktree_path = ownerEntry.wt.path;
      deadMember.worktree_branch = ownerEntry.wt.branch;
      seat.worktree_id = ownerEntry.wt.worktree_id;
      seat.worktree_address = ownerEntry.wt.worktree_address;
      seat.worktree_path = ownerEntry.wt.path;
      seat.worktree_branch = ownerEntry.wt.branch;
    }
    // Protect user-resumed window from forced close
    deadMember.origin = "joined";
    deadMember.status = "active";
    delete deadMember.unverified_reason;
    deadMember.reclaimed_at = isoNow;
    deadMember.reclaim_count = (deadMember.reclaim_count || 0) + 1;
    deadMember.last_reclaim_reason = "web_console_reclaim";
    deadMember.last_reclaim_approval_ref = "web-console";
    deadMember.reclaimed_by = WEB_CONSOLE_ACTOR;
    deadMember.last_reclaim_absence_evidence = {
      checked_at: isoNow,
      verified_by: WEB_CONSOLE_ACTOR,
      reason: oldLive.reason || "offline"
    };

    if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, session.address)) {
      delete roster.unmanaged_labels[session.address];
    }

    const cascade = cascadeAddressUpdatesForReclaim(runtimeDir, deadMember);
    saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: memberRoundIds(roster, deadMember) });
    appendKeepaliveLog(
      getKeepaliveLogPath(homeDir),
      `${WEB_CONSOLE_ACTOR} reclaimed ${deadMember.role}:${deadMember.member_id} (seat ${seat.seat_id}) in ${wsKey}: ${oldAddress} -> ${session.address}`
    );

    return {
      reclaimed: true,
      is_router: false,
      workspace_key: wsKey,
      previous_address: oldAddress,
      seat,
      member: deadMember,
      updated_reviews: cascade.reviewCount,
      updated_translators: cascade.translatorCount
    };
  } finally {
    lock.release();
  }
}

/**
 * Operator action: 1-click Join of a live unmanaged session into a new team role or as on-duty router.
 * Marks member `origin: "joined"` so its user-opened window is never forcibly closed.
 */
export async function joinSessionAsOperator({
  homeDir = os.homedir(),
  orcaClient = null,
  workspaceKey,
  targetAddress,
  role,
  taskId = null,
  displayName = null,
  now = Date.now()
} = {}) {
  endReadPhase();
  const wsKey = assertValidWorkspaceKey(workspaceKey);
  const cleanAddr = String(targetAddress || "").trim();
  const rawRole = String(role || "").trim();
  if (!cleanAddr || !rawRole) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "target_address and role are required.");
  }

  const runtimeDir = getRuntimeDir(wsKey, { homeDir });
  const preRoster = readRoster(runtimeDir);
  if (!preRoster) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" roster was not found.`);
  }

  const { session, ownerEntry, terminals, agents } = await resolveLiveTargetSessionForTeam({
    homeDir,
    orcaClient,
    workspaceKey: wsKey,
    roster: preRoster,
    targetAddress: cleanAddr
  });

  const isoNow = new Date(now).toISOString();
  const lock = acquireWorkspaceLock(runtimeDir, { opId: "web_join" });
  try {
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team "${wsKey}" roster was not found.`);
    }

    assertSessionNotAlreadyClaimed(roster, session, terminals, agents);

    const packId = selectedPackId(null, roster) || "default";
    const pack = loadPackSafe(packId, { homeDir, workspaceRoot: roster.workspace_root || null });
    const canonicalRole = rawRole.toLowerCase() === "router" || rawRole.toLowerCase() === "secretary"
      ? "router"
      : canonicalSeatRole(rawRole, pack, roster, { homeDir, workspaceRoot: roster.workspace_root || null });

    const round = ensureActiveRoundInRoster(roster, { packId, now });

    if (canonicalRole === "router") {
      if (roster.router) {
        const currentRouterMember = roster.members?.[roster.router.member_id] || {
          ...roster.router,
          role: "router",
          status: "active"
        };
        const liveCheck = matchCandidateOnHost(currentRouterMember, terminals, agents);
        if (liveCheck.live) {
          throw new OrcaTeamError(
            "ERR_ROUTER_ALREADY_BOUND",
            `团队 "${wsKey}" 已有在线 Router (${roster.router.address})，请先退场后再重新绑定。`,
            { address: roster.router.address }
          );
        }
        // Automatically retire the dead router record when binding a fresh live router
        if (roster.members?.[roster.router.member_id]) {
          roster.members[roster.router.member_id].status = "retired";
          roster.members[roster.router.member_id].retired_at = isoNow;
          roster.members[roster.router.member_id].retirement_kind = "router_replaced_via_web_console";
          roster.members[roster.router.member_id].retired_by = WEB_CONSOLE_ACTOR;
        }
      }

      const tenureId = makeId("ten");
      const memberId = makeId("mem_router");
      roster.router = {
        tenure_id: tenureId,
        member_id: memberId,
        address: session.address,
        terminal_handle: session.terminal_handle,
        mail_sender_address: session.mail_sender_address,
        orca_session_id: session.orca_session_id,
        surface: session.surface,
        agent: session.agent,
        session_ref: session.session_ref,
        updated_at: isoNow
      };
      roster.members = roster.members || {};
      roster.members[memberId] = {
        member_id: memberId,
        seat_id: null,
        managed: false,
        origin: "joined",
        gen: null,
        role: "router",
        candidate_id: null,
        agent: session.agent,
        model: session.model,
        effort: session.effort,
        round_id: round.round_id,
        surface: session.surface,
        address: session.address,
        terminal_handle: session.terminal_handle,
        mail_sender_address: session.mail_sender_address,
        orca_session_id: session.orca_session_id,
        pty_id: session.pty_id,
        incarnation_id: session.incarnation_id,
        pane_key: session.pane_key,
        tab_id: session.tab_id,
        leaf_id: session.leaf_id,
        host_id: session.host_id,
        session_ref: session.session_ref,
        status: "active",
        joined_at: isoNow,
        joined_by: { address: WEB_CONSOLE_ACTOR, role: "operator" },
        display_synced: true,
        retired_at: null
      };
      roster.tenure_history = Array.isArray(roster.tenure_history) ? roster.tenure_history : [];
      roster.tenure_history.push({
        tenure_id: tenureId,
        member_id: memberId,
        address: session.address,
        started_at: isoNow,
        kind: "web_console_bind"
      });
      if (!round.router_member_ids.includes(memberId)) {
        round.router_member_ids.push(memberId);
      }
      if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, session.address)) {
        delete roster.unmanaged_labels[session.address];
      }
      saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: [round.round_id] });
      appendKeepaliveLog(getKeepaliveLogPath(homeDir), `${WEB_CONSOLE_ACTOR} bound router ${session.address} (${memberId}) in ${wsKey}`);
      return {
        joined: true,
        is_router: true,
        workspace_key: wsKey,
        seat: null,
        member: roster.members[memberId]
      };
    }

    // Validate role against pack if pack defines roles
    if (pack?.roles && Object.keys(pack.roles).length > 0 && !Object.hasOwn(pack.roles, canonicalRole)) {
      throw new OrcaTeamError(
        "ERR_UNKNOWN_ROLE",
        `岗位 "${canonicalRole}" 未在当前编排 "${packId}" 中定义。`,
        { role: canonicalRole, pack_id: packId, available_roles: Object.keys(pack.roles).filter((r) => r !== "router") }
      );
    }

    let resolvedTaskId = taskId && String(taskId).trim() ? String(taskId).trim() : (ownerEntry?.task_id || null);
    if (resolvedTaskId === "auto") {
      resolvedTaskId = mintNextTaskId(roster);
    }
    if (resolvedTaskId) {
      validateSafeId(resolvedTaskId, "task_id");
    }

    const pending = readPendingOps(runtimeDir);
    const pmRole = pack.manifest?.pm_role || "pm";
    const isDevLead = canonicalRole === pmRole;
    if (isDevLead && !resolvedTaskId && pack.manifest?.allow_multi_pm) {
      const hasPrimaryPm = Object.values(roster.seats || {}).some((s) =>
        s?.role === canonicalRole && s.seat_role_tier !== "co" &&
        (s.handoff_id || roster.members?.[s.current_member_id]?.status === "active")
      );
      if (hasPrimaryPm) {
        resolvedTaskId = mintNextTaskId(roster);
      }
    }

    assertSinglePmReservation({ roster, pending, role: canonicalRole, pack, taskId: resolvedTaskId });
    const effectiveTier = resolveLaunchSeatTier({
      roster,
      pending,
      role: canonicalRole,
      taskId: resolvedTaskId,
      pack,
      autoTier: true
    });

    const seatId = makeId(`seat_${canonicalRole}`);
    const memberId = makeId("mem");
    const finalDisplayName = chooseDisplayName(roster, {
      role: canonicalRole,
      taskId: resolvedTaskId,
      requestedName: displayName
    });
    const operatorRecord = { address: WEB_CONSOLE_ACTOR, member_id: null, role: "operator", session_ref: null };
    const wt = ownerEntry?.wt || null;

    const seat = {
      seat_id: seatId,
      role: canonicalRole,
      pack_id: packId,
      seat_role_tier: effectiveTier,
      task_id: resolvedTaskId || null,
      spec_path: null,
      display_name: finalDisplayName,
      worktree_id: wt?.worktree_id || session.worktree_id || roster.worktree_id || null,
      worktree_address: wt?.worktree_address || session.worktree_address || roster.orca_address?.worktree || null,
      worktree_path: wt?.path || session.worktree_path || roster.workspace_root || null,
      worktree_branch: wt?.branch || session.worktree_branch || null,
      current_member_id: memberId,
      opened_by: operatorRecord,
      next_gen: 2,
      handoff_id: null
    };
    const member = {
      member_id: memberId,
      seat_id: seatId,
      managed: true,
      origin: "joined",
      gen: 1,
      role: canonicalRole,
      candidate_id: null,
      agent: session.agent,
      model: session.model,
      effort: session.effort,
      pack_id: packId,
      round_id: round.round_id,
      worktree_id: seat.worktree_id,
      worktree_address: seat.worktree_address,
      worktree_path: seat.worktree_path,
      worktree_branch: seat.worktree_branch,
      started_at: isoNow,
      joined_at: isoNow,
      opened_by: operatorRecord,
      joined_by: operatorRecord,
      requested_surface: session.surface,
      surface: session.surface,
      address: session.address,
      terminal_handle: session.terminal_handle,
      mail_sender_address: session.mail_sender_address,
      pty_id: session.pty_id,
      incarnation_id: session.incarnation_id,
      pane_key: session.pane_key,
      tab_id: session.tab_id,
      leaf_id: session.leaf_id,
      orca_session_id: session.orca_session_id,
      host_id: session.host_id,
      work_epoch: 0,
      operation_id: null,
      session_ref: session.session_ref,
      status: "active",
      prompt_delivered: true,
      display_synced: true,
      retired_at: null
    };

    roster.seats = roster.seats || {};
    roster.members = roster.members || {};
    roster.seats[seatId] = seat;
    roster.members[memberId] = member;
    if (roster.unmanaged_labels && Object.hasOwn(roster.unmanaged_labels, session.address)) {
      delete roster.unmanaged_labels[session.address];
    }

    saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, roundIds: [round.round_id] });
    appendKeepaliveLog(
      getKeepaliveLogPath(homeDir),
      `${WEB_CONSOLE_ACTOR} joined ${session.address} as ${canonicalRole} (${memberId}, seat ${seatId}) in ${wsKey}`
    );

    return {
      joined: true,
      is_router: false,
      workspace_key: wsKey,
      seat,
      member
    };
  } finally {
    lock.release();
  }
}

/**
 * Operator action: removes stale runtime state of a Ghost Team whose worktree has already been
 * deleted from Orca. Requires fresh live `orca worktree ps` absence confirmation and strictly
 * preserves `~/.agents/orca-team/session/` Markdown logs.
 */
export async function cleanupGhostTeamAsOperator({
  homeDir = os.homedir(),
  orcaClient = null,
  workspaceKey
} = {}) {
  endReadPhase();
  const wsKey = assertValidWorkspaceKey(workspaceKey);
  const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
  const teamDir = safeJoinUnder(runtimeRoot, wsKey);
  if (!fs.existsSync(teamDir)) {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", `Team runtime "${wsKey}" does not exist.`);
  }

  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  if (typeof client?.worktreePs !== "function") {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Cannot verify worktree deletion without live Orca worktree ps.");
  }
  let liveIndex;
  try {
    const ps = await fetchAllWorktreePsRows(client);
    liveIndex = indexLiveWorktrees(ps);
  } catch (err) {
    throw new OrcaTeamError(
      "ERR_HOST_UNAVAILABLE",
      `Orca 宿主不可达，无法确认工作区是否已删除，拒绝清理残留团队记录：${err?.message || err}`
    );
  }

  const roster = (() => {
    try { return readRoster(teamDir); } catch { return null; }
  })();
  const teamLike = {
    workspace_key: wsKey,
    workspace_root: roster?.workspace_root || null,
    worktree_id: roster?.worktree_id || null,
    roster
  };
  const liveMatch = liveIndex.findForTeam(teamLike);
  if (liveMatch) {
    throw new OrcaTeamError(
      "ERR_WORKSPACE_STILL_LIVE",
      `工作区 "${liveMatch.display_name}" 在 Orca 中仍然存在，拒绝按幽灵团队清理。`,
      { workspace_key: wsKey, worktree_id: liveMatch.worktree_id, display_name: liveMatch.display_name }
    );
  }

  const workspaceName = roster?.workspace_root ? path.basename(roster.workspace_root) : wsKey;
  fs.rmSync(teamDir, { recursive: true, force: true });

  // Clean linked entries in worktree-links.json pointing to this ghost team
  let removedLinks = 0;
  const linksPath = getWorktreeLinksPath(homeDir);
  if (fs.existsSync(linksPath)) {
    const doc = readWorktreeLinks(homeDir);
    for (const [wtId, entry] of Object.entries(doc.links || {})) {
      if (entry?.home_workspace_key === wsKey) {
        delete doc.links[wtId];
        removedLinks++;
      }
    }
    if (removedLinks > 0) {
      atomicWriteJson(linksPath, doc);
    }
  }

  const ovClean = await cleanupOverridesForWorkspace({ homeDir, workspaceKey: wsKey });
  const stateClean = cleanupKeepaliveStateForWorkspace({ homeDir, workspaceKey: wsKey });

  appendKeepaliveLog(
    getKeepaliveLogPath(homeDir),
    `${WEB_CONSOLE_ACTOR} cleaned ghost team ${workspaceName} (${wsKey}): removed_links=${removedLinks} removed_overrides=${ovClean.removed_member_overrides + (ovClean.removed_workspace_override ? 1 : 0)} (session/ preserved)`
  );

  return {
    cleaned: true,
    workspace_key: wsKey,
    workspace_name: workspaceName,
    removed_worktree_links: removedLinks,
    removed_overrides: ovClean,
    removed_keepalive_state_members: stateClean.removed_members,
    session_logs_preserved: true
  };
}

/**
 * Operator action: prunes stale entries from `worktree-links.json` whose child worktree no longer
 * exists in live `orca worktree ps` or whose home team runtime directory is gone.
 * Never deletes any live Git worktree or live Orca workspace.
 */
export async function pruneStaleWorktreeLinksAsOperator({
  homeDir = os.homedir(),
  orcaClient = null
} = {}) {
  endReadPhase();
  const client = orcaClient ?? resolveKeepaliveOrcaClient({ homeDir });
  if (typeof client?.worktreePs !== "function") {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Cannot prune worktree links without live Orca worktree ps.");
  }
  let liveIndex;
  try {
    const ps = await fetchAllWorktreePsRows(client);
    liveIndex = indexLiveWorktrees(ps);
  } catch (err) {
    throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", `Orca 宿主不可达，拒绝清理 worktree-links：${err?.message || err}`);
  }

  const linksPath = getWorktreeLinksPath(homeDir);
  const runtimeRoot = path.join(getGlobalConfigDir(homeDir), "runtime");
  const doc = readWorktreeLinks(homeDir);
  const removed = [];

  for (const [wtId, entry] of Object.entries(doc.links || {})) {
    const liveWt = liveIndex.findForWorktreeRef({
      worktreeId: entry?.worktree_id || wtId,
      worktreeAddress: entry?.worktree_address,
      worktreePath: entry?.worktree_path
    });
    const homeExists = Boolean(
      entry?.home_workspace_key &&
      WORKSPACE_KEY_RE.test(entry.home_workspace_key) &&
      fs.existsSync(path.join(runtimeRoot, entry.home_workspace_key, "roster.json"))
    );
    if (!liveWt || !homeExists) {
      removed.push({
        worktree_id: entry?.worktree_id || wtId,
        home_workspace_key: entry?.home_workspace_key || null,
        reason: !liveWt ? "worktree_removed_from_orca" : "home_team_missing"
      });
      delete doc.links[wtId];
    }
  }

  if (removed.length > 0 && fs.existsSync(linksPath)) {
    atomicWriteJson(linksPath, doc);
    appendKeepaliveLog(
      getKeepaliveLogPath(homeDir),
      `${WEB_CONSOLE_ACTOR} pruned ${removed.length} stale worktree link(s)`
    );
  }

  return {
    pruned_count: removed.length,
    remaining_count: Object.keys(doc.links).length,
    removed
  };
}
