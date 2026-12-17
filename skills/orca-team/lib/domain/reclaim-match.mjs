import { indexRows } from "../core/row-index.mjs";
import { deriveCanonicalPaneKey, indexTerminalAgents, isTerminalLive, rowBelongsToWorkspace } from "../orca/identity.mjs";
import { resolveMemberWorkspace } from "./worktrees.mjs";

export function normalizeBareSessionId(value) {
  if (!value || typeof value !== "string") return null;
  const clean = value.replace(/^orca_session_id:/, "").trim();
  return clean || null;
}

export function memberKnownAddresses(member) {
  const out = new Set();
  if (!member || typeof member !== "object") return out;
  for (const addr of [member.address, member.terminal_handle, member.mail_sender_address]) {
    if (typeof addr === "string" && addr.trim()) out.add(addr.trim());
  }
  if (member.orca_session_id) {
    const bare = normalizeBareSessionId(member.orca_session_id);
    if (bare) out.add(`orca_session_id:${bare}`);
  }
  for (const prev of Array.isArray(member.previous_endpoints) ? member.previous_endpoints : []) {
    if (!prev || typeof prev !== "object") continue;
    for (const addr of [prev.address, prev.terminal_handle, prev.mail_sender_address]) {
      if (typeof addr === "string" && addr.trim()) out.add(addr.trim());
    }
    if (prev.orca_session_id) {
      const bare = normalizeBareSessionId(prev.orca_session_id);
      if (bare) out.add(`orca_session_id:${bare}`);
    }
  }
  return out;
}

export function isReclaimEligibleMember(roster, member) {
  if (!roster || !member || !member.managed || member.role === "router") return false;
  if (roster.router && member.member_id === roster.router.member_id) return false;
  if (!member.seat_id) return false;
  const seat = roster.seats?.[member.seat_id];
  if (!seat || seat.current_member_id !== member.member_id || seat.handoff_id) return false;
  if (member.status === "retired" || member.status === "closing" || member.status === "pending_handoff") return false;
  if (member.status === "unverified" && (member.unverified_reason === "close_unconfirmed" || member.prompt_delivered === false)) {
    return false;
  }
  return member.status === "active" || member.status === "unverified";
}

function sameWorkspaceTarget(memberWorkspace, targetInfo) {
  if (!memberWorkspace) return true;
  const targetWs = targetInfo?.targetWorkspace || null;
  const row = {
    worktreeId: targetInfo?.worktreeId || targetWs?.worktreeId || null,
    worktreePath: targetInfo?.worktreePath || targetWs?.workspaceRoot || null
  };
  if (memberWorkspace.worktreeId && row.worktreeId) {
    return memberWorkspace.worktreeId === row.worktreeId;
  }
  return rowBelongsToWorkspace(row, memberWorkspace);
}

/**
 * Determines whether a live target pane has host-verifiable continuity with an offline member
 * after a host/OS restart (`same_session_restart` or `same_pane_restart`), or requires
 * explicit user confirmation (`explicit_approval`).
 */
export function classifyReclaimContinuity({ member, targetInfo, memberWorkspace = null } = {}) {
  if (!member || !targetInfo) {
    return { matched: false, reason: "explicit_approval", requiresApproval: true };
  }
  const memberHost = member.host_id || memberWorkspace?.hostId || null;
  const targetHost = targetInfo.hostId || targetInfo.targetWorkspace?.hostId || null;
  if (memberHost && targetHost && memberHost !== targetHost) {
    return { matched: false, reason: "explicit_approval", requiresApproval: true };
  }
  if (!sameWorkspaceTarget(memberWorkspace, targetInfo)) {
    return { matched: false, reason: "explicit_approval", requiresApproval: true };
  }

  if (member.surface !== "terminal" || targetInfo.surface !== "terminal") {
    return { matched: false, reason: "explicit_approval", requiresApproval: true };
  }

  const hasDifferentHandle = Boolean(member.address && targetInfo.deliverable && targetInfo.deliverable !== member.address);
  const hasNewIncarnation = Boolean(member.incarnation_id && targetInfo.incarnationId && targetInfo.incarnationId !== member.incarnation_id);
  if (!hasDifferentHandle) {
    return { matched: false, reason: "explicit_approval", requiresApproval: true };
  }

  const oldSess = normalizeBareSessionId(member.orca_session_id);
  const newSess = normalizeBareSessionId(targetInfo.orcaSessionId);
  if (oldSess && newSess && oldSess === newSess && (!member.incarnation_id || hasNewIncarnation)) {
    return { matched: true, reason: "same_session_restart", requiresApproval: false };
  }

  const oldProv = typeof member.provider_session_id === "string" && member.provider_session_id.trim()
    ? member.provider_session_id.trim()
    : null;
  const newProv = typeof targetInfo.providerSessionId === "string" && targetInfo.providerSessionId.trim()
    ? targetInfo.providerSessionId.trim()
    : null;
  const sameAgentForProv = !member.agent || !targetInfo.agent || String(member.agent).toLowerCase() === String(targetInfo.agent).toLowerCase();
  if (oldProv && newProv && oldProv === newProv && sameAgentForProv && (!member.incarnation_id || hasNewIncarnation)) {
    return { matched: true, reason: "same_session_restart", requiresApproval: false };
  }

  const oldPane = member.pane_key || deriveCanonicalPaneKey({ tabId: member.tab_id, leafId: member.leaf_id });
  const newPane = targetInfo.paneKey || deriveCanonicalPaneKey({ tabId: targetInfo.tabId, leafId: targetInfo.leafId });
  const samePty = Boolean(member.pty_id && targetInfo.ptyId && member.pty_id === targetInfo.ptyId);
  const samePane = Boolean(oldPane && newPane && oldPane === newPane);
  const compatibleAgent = !member.agent || !targetInfo.agent || String(member.agent).toLowerCase() === String(targetInfo.agent).toLowerCase();

  if (hasNewIncarnation && (samePty || samePane) && compatibleAgent) {
    return { matched: true, reason: "same_pane_restart", requiresApproval: false };
  }

  return { matched: false, reason: "explicit_approval", requiresApproval: true };
}

function isOldMemberInstanceStillLive(member, byHandle, byPty) {
  if (byHandle(member.address).length) return true;
  return byPty(member.pty_id).some(t =>
    !member.incarnation_id || !t.incarnationId || t.incarnationId === member.incarnation_id);
}

/**
 * Discovers live unmanaged terminals that have host-verifiable restart continuity with offline
 * roster seats (`same_session_restart` or `same_pane_restart`).
 */
export function findReclaimCandidates({ roster, workspace = null, liveTerminals = [], liveAgents = [] } = {}) {
  if (!roster || !Array.isArray(liveTerminals) || liveTerminals.length === 0) return [];

  const activeAddresses = new Set();
  if (roster.router?.address) activeAddresses.add(roster.router.address);
  for (const mem of Object.values(roster.members || {})) {
    if (!mem || mem.status === "retired") continue;
    if (mem.address) activeAddresses.add(mem.address);
    if (mem.terminal_handle) activeAddresses.add(mem.terminal_handle);
  }

  const terminals = liveTerminals.filter(t => t?.handle && isTerminalLive(t));
  const byHandle = indexRows(terminals, t => t.handle);
  const byPty = indexRows(terminals, t => t.ptyId);
  const linkedAgents = indexTerminalAgents(liveAgents, { recorded: true });
  const candidateTerms = [];
  const sessionCounts = new Map();
  for (const t of terminals) {
    const linked = linkedAgents(t);
    if (linked.length > 1 || byHandle(t.handle).length > 1) continue;
    const corrAgent = linked[0];
    const liveSess = normalizeBareSessionId(corrAgent?.orcaSessionId);
    if (liveSess) sessionCounts.set(liveSess, (sessionCounts.get(liveSess) || 0) + 1);
    if (activeAddresses.has(t.handle)) continue;
    const agentId = t.agentIdentity || corrAgent?.agent || null;
    if (!agentId) continue;
    const paneKey = deriveCanonicalPaneKey(t) || deriveCanonicalPaneKey(corrAgent) || null;
    candidateTerms.push({
      surface: "terminal",
      deliverable: t.handle,
      terminalHandle: t.handle,
      orcaSessionId: liveSess,
      ptyId: t.ptyId || null,
      incarnationId: t.incarnationId || null,
      paneKey,
      tabId: t.tabId || corrAgent?.tabId || null,
      leafId: t.leafId || corrAgent?.leafId || null,
      hostId: t.executionHostId || t.hostId || null,
      worktreeId: t.worktreeId || t.worktree || null,
      worktreePath: t.worktreePath || t.path || null,
      agent: agentId,
      model: corrAgent?.model || null,
      effort: corrAgent?.effort || null
    });
  }

  if (candidateTerms.length === 0) return [];

  const bySession = indexRows(candidateTerms, t => t.orcaSessionId);
  const byPane = indexRows(candidateTerms, t => t.paneKey);
  const byCandidatePty = indexRows(candidateTerms, t => t.ptyId);
  const results = [];
  for (const seat of Object.values(roster.seats || {})) {
    const mem = seat?.current_member_id ? roster.members?.[seat.current_member_id] : null;
    if (!isReclaimEligibleMember(roster, mem) || mem.surface !== "terminal") continue;
    if (isOldMemberInstanceStillLive(mem, byHandle, byPty)) continue;

    const memWs = workspace ? resolveMemberWorkspace(roster, mem, workspace) : null;
    const sessionMatches = [];
    const paneMatches = [];
    const oldPane = mem.pane_key || deriveCanonicalPaneKey({ tabId: mem.tab_id, leafId: mem.leaf_id });
    const possible = new Set([
      ...bySession(normalizeBareSessionId(mem.orca_session_id)), ...byPane(oldPane), ...byCandidatePty(mem.pty_id)
    ]);
    for (const targetInfo of possible) {
      const continuity = classifyReclaimContinuity({ member: mem, targetInfo, memberWorkspace: memWs });
      if (!continuity.matched) continue;
      if (continuity.reason === "same_session_restart") {
        if ((sessionCounts.get(targetInfo.orcaSessionId) || 0) === 1) {
          sessionMatches.push({ targetInfo, reason: continuity.reason });
        }
      } else if (continuity.reason === "same_pane_restart") {
        paneMatches.push({ targetInfo, reason: continuity.reason });
      }
    }

    const picked =
      sessionMatches.length === 1
        ? sessionMatches[0]
        : (sessionMatches.length === 0 && paneMatches.length === 1 ? paneMatches[0] : null);
    if (!picked) continue;

    results.push({
      member_id: mem.member_id,
      seat_id: seat.seat_id,
      role: seat.role || mem.role,
      display_name: seat.display_name || mem.display_name || mem.role,
      task_id: seat.task_id || null,
      old_address: mem.address,
      candidate_address: picked.targetInfo.deliverable,
      candidate_agent: picked.targetInfo.agent,
      candidate_orca_session_id: picked.targetInfo.orcaSessionId || null,
      match_reason: picked.reason,
      requires_approval: false
    });
  }
  return results;
}
