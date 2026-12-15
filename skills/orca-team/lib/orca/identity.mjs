import { OrcaTeamError } from "../core/errors.mjs";
import { indexRows } from "../core/row-index.mjs";
import { fetchHostLists, limitHostReads, listingEnvironment } from "./host-lists.mjs";
import { safeRealpath } from "../core/paths.mjs";

/**
 * Determines whether an Orca terminal row (or `inspectTerminalInstance` result) is live and usable.
 * Orca Desktop marks unfocused/background terminal tabs as `orphaned: true` (renderer pane unmounted,
 * `paneRuntimeId: -1`) while the underlying PTY remains `connected: true` and `writable: true`.
 * Accept an orphaned terminal ONLY when host telemetry explicitly confirms positive connectivity
 * (`connected === true`, `writable !== false`, not sleeping), while still rejecting disconnected,
 * unwritable, sleeping, or ambiguous orphaned records.
 */
export function isTerminalLive(row) {
  if (!row || typeof row !== "object") return false;
  if (row.connected === false || row.writable === false || row.sleeping === true) return false;
  if (typeof row.live === "boolean") return row.live;
  if (row.orphaned === true) {
    return row.connected === true && row.writable !== false;
  }
  return true;
}

/**
 * Derives Orca v1.4.290's canonical paneKey (`<tabId>:<leafId>`) from a terminal or agent row.
 * Real `terminal list` / `terminal show` rows expose `tabId` and `leafId` without `paneKey`.
 */
export function deriveCanonicalPaneKey(row) {
  if (!row || typeof row !== "object") return null;
  if (typeof row.paneKey === "string" && row.paneKey.trim()) return row.paneKey.trim();
  if (typeof row.tabId === "string" && row.tabId.trim() && typeof row.leafId === "string" && row.leafId.trim()) {
    return `${row.tabId.trim()}:${row.leafId.trim()}`;
  }
  return null;
}

/**
 * Checks whether a verified live caller matches a recorded member/router identity,
 * supporting both plain Terminal callers (`term_...`) and Terminals with host-verified injected
 * `ORCA_AGENT_SESSION_ID` (`mailAddress = orca_session_id:<id>`, `terminalHandle = term_...`).
 */
export function callerMatchesRecord(caller, record, { allowUnpinnedSession = false } = {}) {
  if (!caller || !record) return false;
  const recSurface = record.surface || (record.recipient_address?.startsWith("orca_session_id:") ? "chat" : "terminal");
  const recHandle = record.terminal_handle || record.recipient_terminal_handle || record.address || record.recipient_address || null;
  const recSessionRef = record.session_ref || record.recipient_session_ref || null;
  const recOrcaSessionId = record.orca_session_id || record.recipient_orca_session_id || null;

  if (recSurface === "terminal" && recHandle && recHandle.startsWith("term_")) {
    const callerHandle = caller.terminalHandle || (caller.address?.startsWith("term_") ? caller.address : null);
    if (!callerHandle || callerHandle !== recHandle) return false;
  } else {
    const recAddr = record.address || record.recipient_address || null;
    if (!recAddr || caller.address !== recAddr) return false;
  }

  const recAddr = record.address || record.recipient_address || null;
  const derivedChatSessId =
    recSurface === "chat" && recAddr && recAddr.startsWith("orca_session_id:")
      ? recAddr.slice("orca_session_id:".length).trim()
      : null;
  const effectiveRecOrcaSessId = recOrcaSessionId || derivedChatSessId;

  const callerSess = caller.orcaSessionId ? String(caller.orcaSessionId).replace(/^orca_session_id:/, "").trim() : null;
  if (effectiveRecOrcaSessId) {
    if (!callerSess || callerSess !== effectiveRecOrcaSessId) return false;
  } else if (callerSess && !allowUnpinnedSession) {
    // Caller now has a host session ID that has NOT been pinned onto this record yet -> refuse silent inheritance!
    return false;
  }

  if (recSessionRef && caller.sessionRef) {
    if (!sessionRefsMatch(recSessionRef, caller.sessionRef, { allowUnpinnedSession })) return false;
  }
  return true;
}

/**
 * Checks whether an inbound/outbound Orca mailbox address (`from` or `to`) matches a recorded
 * member/router identity (either its deliverable handle OR its pinned host session mailbox).
 */
export function mailAddressMatchesRecord(mailAddr, record) {
  if (!mailAddr || !record) return false;
  const deliverable = record.address || record.recipient_address || null;
  const termHandle = record.terminal_handle || record.recipient_terminal_handle || null;
  const pinnedMailSender = record.mail_sender_address || record.recipient_mail_sender || null;
  const pinnedSessId = record.orca_session_id || record.recipient_orca_session_id || null;

  if (deliverable && mailAddr === deliverable) return true;
  if (termHandle && mailAddr === termHandle) return true;
  if (pinnedMailSender && mailAddr === pinnedMailSender) return true;
  if (pinnedSessId && mailAddr === `orca_session_id:${pinnedSessId}`) return true;
  return false;
}

/**
 * Unified canonical session instance reference shared across workspace, roster, and handoff.
 */
export function computeSessionRef({
  surface = "terminal",
  handle = null,
  ptyId = null,
  incarnationId = null,
  paneKey = null,
  tabId = null,
  leafId = null,
  orcaSessionId = null
} = {}) {
  const bareSess = orcaSessionId ? String(orcaSessionId).replace(/^orca_session_id:/, "").trim() : "";
  if (surface === "chat") {
    const bare = bareSess || String(handle || "").replace(/^orca_session_id:/, "").trim();
    if (!bare) return null;
    return `sess:${bare}`;
  }
  let base = null;
  if (ptyId && incarnationId) {
    base = `pty:${ptyId}:${incarnationId}`;
  } else if (ptyId && handle) {
    base = `pty:${handle}:${ptyId}`;
  } else if (handle && paneKey) {
    base = `pane:${handle}:${paneKey}`;
  } else if (handle && tabId && leafId) {
    base = `leaf:${handle}:${tabId}:${leafId}`;
  } else if (handle) {
    base = `term:${handle}`;
  }
  if (!base) return null;
  return bareSess ? `${base}|sess:${bareSess}` : base;
}

/**
 * Compares a recorded session_ref against a live caller/host session_ref.
 * Strictly requires exact equality so an unpinned pure-PTY ref (`pty:p:i`) can NEVER silently
 * authorize multiple different sessions (`pty:p:i|sess:s1` and `pty:p:i|sess:s2`) after `/clear`!
 */
export function sessionRefsMatch(recorded, actual, { allowUnpinnedSession = false } = {}) {
  if (!recorded || !actual) return false;
  if (recorded === actual) return true;
  if (allowUnpinnedSession && !recorded.includes("|sess:")) {
    return actual.startsWith(`${recorded}|sess:`);
  }
  return false;
}

export function rowBelongsToWorkspace(row, workspace) {
  if (!workspace) return true;
  if (row[listingEnvironment] !== undefined && row[listingEnvironment] !== (workspace.address?.environment || "")) return false;
  const rWtId = row.worktreeId || row.worktree || null;
  const rPath = row.worktreePath || row.path || null;
  if (workspace.worktreeId && rWtId) {
    return rWtId === workspace.worktreeId || `id:${rWtId}` === workspace.address?.worktree;
  }
  if (workspace.address?.worktree && rWtId) {
    return rWtId === workspace.address.worktree || `id:${rWtId}` === workspace.address.worktree;
  }
  if (workspace.workspaceRoot && rPath) {
    return safeRealpath(rPath) === safeRealpath(workspace.workspaceRoot);
  }
  return false;
}

// Prefer the host worktree ID. Only rows without an ID can use the
// canonical path of a workspace that also has a verified ID.
export function indexWorkspaces(workspaces) {
  const byId = indexRows(workspaces, w => w.worktreeId);
  const bySelector = indexRows(workspaces, w => w.address?.worktree);
  let byRoot;
  return row => {
    const id = row.worktreeId || row.worktree;
    const path = row.worktreePath || row.path;
    if (!id && path) byRoot ??= indexRows(workspaces, w => w.workspaceRoot && safeRealpath(w.workspaceRoot));
    const candidates = id ? new Set([...byId(id), ...bySelector(id), ...bySelector("id:" + id)])
      : path ? byRoot(safeRealpath(path)) : [];
    const matches = [...candidates].filter(w => rowBelongsToWorkspace(row, w));
    if (matches.length === 1) return matches[0];
    const host = row.executionHostId || row.hostId;
    const onHost = host ? matches.filter(w => w.hostId === host) : [];
    return onHost.length === 1 ? onHost[0] : null;
  };
}

// A fast-path proof needs all the same process, location and liveness evidence
// that the fallback would otherwise try to fill in from terminal list.
export function completeTerminalShow(row, handle) {
  return Boolean(row?.handle === handle && (row.executionHostId || row.hostId) &&
    row.worktreeId && row.ptyId && row.incarnationId && row.tabId && row.leafId &&
    typeof row.connected === "boolean" && typeof row.writable === "boolean");
}

export async function showTerminal(orcaClient, handle) {
  if (!handle || !orcaClient.terminalShow) return null;
  try {
    const res = await orcaClient.terminalShow(handle, { allowErrorEnvelope: true });
    return res?.ok === true ? res.result?.terminal || null : null;
  } catch {
    return null; // A complete terminal list can still establish the instance.
  }
}

export function mergeTerminalProof(handle, shown, terminals) {
  const matches = terminals.filter(row => row.handle === handle);
  if (matches.length > 1) {
    throw new OrcaTeamError("ERR_CALLER_AMBIGUOUS", "Terminal appears in multiple locations.", { handle });
  }
  const listed = matches[0];
  if (!listed && !completeTerminalShow(shown, handle)) return null;
  const conflicts = (a, b) => a != null && b != null && a !== b;
  if (shown && (conflicts(shown.handle, handle) ||
      conflicts(shown.executionHostId || shown.hostId, listed?.executionHostId || listed?.hostId) ||
      conflicts(shown.worktreeId || shown.worktree, listed?.worktreeId || listed?.worktree) ||
      conflicts(deriveCanonicalPaneKey(shown), deriveCanonicalPaneKey(listed)) ||
      ["ptyId", "incarnationId", "tabId", "leafId", "connected", "writable", "sleeping"].some(k => conflicts(shown[k], listed?.[k])))) {
    throw new OrcaTeamError("ERR_CALLER_CONFLICT", "Conflicting terminal instance evidence.", { handle });
  }
  const merged = { ...listed };
  for (const [key, value] of Object.entries(shown || {})) {
    if (value != null) merged[key] = value;
  }
  if (listed?.[listingEnvironment] !== undefined) merged[listingEnvironment] = listed[listingEnvironment];
  return merged;
}

// Look up possible links first, then require location agreement. Only a targeted
// read can supply the missing workspace of a legacy agent row.
export function indexTerminalAgents(agents, { targeted = false, recorded = false, owner = null } = {}) {
  const rows = agents.filter(a => (a.kind || a.surface) !== "chat");
  const byHandle = indexRows(rows, a => a.terminalHandle);
  const byPane = indexRows(rows, deriveCanonicalPaneKey);
  return t => {
    const pane = deriveCanonicalPaneKey(t);
    const oldPane = recorded && typeof t.recordedPaneKey === "string" ? t.recordedPaneKey.trim() : null;
    const possible = new Set([...byHandle(t.handle), ...byPane(pane), ...byPane(oldPane)]);
    const host = t.executionHostId || t.hostId || owner?.hostId;
    const workspace = owner || { worktreeId: t.worktreeId || t.worktree, workspaceRoot: t.worktreePath || t.path,
      address: { environment: t[listingEnvironment] } };
    return [...possible].filter(a => {
      const agentHost = a.executionHostId || a.hostId;
      if (host && agentHost && agentHost !== host) return false;
      if (a.terminalHandle && t.handle && a.terminalHandle !== t.handle) return false;
      const key = deriveCanonicalPaneKey(a);
      if (key && pane && key !== pane && key !== oldPane) return false;
      if (!a.worktreeId && !a.worktree && !a.worktreePath && !a.path) return targeted;
      return rowBelongsToWorkspace(a, workspace);
    });
  };
}

/**
 * Queries real Orca terminal instance metadata (ptyId, incarnationId, paneKey, tabId, leafId, orcaSessionId)
 * so launched terminals and live caller checks always produce the EXACT same session_ref.
 */
export async function inspectTerminalInstance(orcaClient, handle, workspace = null, { strictRpc = false } = {}) {
  const client = limitHostReads(orcaClient);
  const workspaces = workspace ? [workspace] : [];
  const shown = await showTerminal(client, handle);
  try {
    const { terminals } = await fetchHostLists({ orcaClient: client, workspaces, agents: false, fresh: true });
    const merged = mergeTerminalProof(handle, shown, terminals);
    if (!merged) {
      if (shown && strictRpc) throw new OrcaTeamError("ERR_HOST_UNAVAILABLE", "Incomplete terminal proof.", { handle });
      return null;
    }
    const { agents } = await fetchHostLists({ orcaClient: client, workspaces, terminals: false, fresh: true });
    return terminalInstance(handle, merged, agents, workspace);
  } catch (error) {
    // Existing launch/close callers handle an unverified instance explicitly.
    // Takeover must never interpret a failed read as evidence of absence.
    if (strictRpc) throw error;
    return null;
  }
}

export function terminalInstance(handle, merged, agents, owner = null) {
  const hostPaneKey = deriveCanonicalPaneKey(merged);
  const matches = indexTerminalAgents(agents, { targeted: Boolean(owner?.address?.worktree), owner })({ ...merged, handle });
  if (matches.length > 1) {
    throw new OrcaTeamError("ERR_CALLER_AMBIGUOUS", "Multiple agents on the same terminal.", { handle });
  }
  const corrAgent = matches[0];
  const orcaSessionId = corrAgent?.orcaSessionId
    ? String(corrAgent.orcaSessionId).replace(/^orca_session_id:/, "").trim()
    : null;
  const effectivePaneKey = hostPaneKey || deriveCanonicalPaneKey(corrAgent) || null;

  return {
    handle,
    worktreeId: merged.worktreeId || merged.worktree || null,
    worktreePath: merged.worktreePath || merged.path || null,
    hostId: merged.executionHostId || merged.hostId || null,
    ptyId: merged.ptyId || null,
    incarnationId: merged.incarnationId || null,
    paneKey: effectivePaneKey,
    tabId: merged.tabId || corrAgent?.tabId || null,
    leafId: merged.leafId || corrAgent?.leafId || null,
    connected: merged.connected !== false,
    writable: merged.writable !== false,
    sleeping: Boolean(merged.sleeping),
    orphaned: Boolean(merged.orphaned),
    live: isTerminalLive(merged),
    agentIdentity: merged.agentIdentity || corrAgent?.agent || null,
    model: corrAgent?.model || null,
    effort: corrAgent?.effort || null,
    orcaSessionId,
    sessionRef: computeSessionRef({
      surface: "terminal",
      handle,
      ptyId: merged.ptyId || null,
      incarnationId: merged.incarnationId || null,
      paneKey: effectivePaneKey,
      tabId: merged.tabId || corrAgent?.tabId || null,
      leafId: merged.leafId || corrAgent?.leafId || null,
      orcaSessionId
    })
  };
}

// Only the members that will be committed under one lock can share this proof.
// Finish every handle probe before the list reads. Nothing from caller
// verification, earlier writes or another batch can enter this local map.
export async function verifyMemberAbsences(orcaClient, entries) {
  const client = limitHostReads(orcaClient);
  const shows = new Map();
  const lists = new Map();
  const results = new Map();
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const { member } = entries[next++];
      if (member.surface !== "terminal" || !member.address?.startsWith("term_")) continue;
      try {
        shows.set(member, await client.terminalShow(member.address, { allowErrorEnvelope: true }));
      } catch (error) {
        results.set(member, { error });
      }
    }
  }
  await Promise.all([worker(), worker()]);
  for (const { member, workspace } of entries) {
    if (results.has(member)) continue;
    try {
      const evidence = await checkAbsence(client, member, workspace, {}, { shows, lists });
      results.set(member, { evidence });
    } catch (error) {
      results.set(member, { error });
    }
  }
  return results;
}

export function verifyMemberAbsent(orcaClient, member, workspace, options) {
  return checkAbsence(orcaClient, member, workspace, options);
}

// A failed lookup, a sleeping chat or a disconnected PTY is insufficient for retirement.
// Require complete host results and check alternate identities after a handle change.
async function checkAbsence(
  orcaClient,
  member,
  workspace,
  {
    ignoreTargetTerminal = null,
    presentErrorCode = "ERR_MEMBER_STILL_PRESENT",
    presentErrorMessage = null
  } = {},
  batch = null
) {
  const hostId = member.host_id || workspace?.hostId;
  const worktree = workspace?.address?.worktree;
  const terminal = member.surface === "terminal";
  const sessionId = (member.orca_session_id || "").replace(/^orca_session_id:/, "");
  const unavailable = () => new OrcaTeamError("ERR_HOST_UNAVAILABLE",
    `Cannot confirm absence of "${member.member_id}" from a complete Orca host listing.`);
  const present = () => new OrcaTeamError(
    presentErrorCode,
    presentErrorMessage || `Orca still reports a window or session for "${member.member_id}". Refusing --dead.`
  );
  if (!worktree || !hostId || (member.worktree_id && member.worktree_id !== workspace.worktreeId) ||
      (workspace.hostId && hostId !== workspace.hostId) ||
      (terminal ? !member.address?.startsWith("term_") : !sessionId || member.address !== `orca_session_id:${sessionId}`)) {
    throw new OrcaTeamError("ERR_TARGET_INSTANCE_UNVERIFIED", "Missing or inconsistent member identity for host absence check.");
  }

  const completeRows = async kind => {
    const key = JSON.stringify([kind, workspace.address.environment, worktree, hostId]);
    if (batch?.lists.has(key)) return batch.lists.get(key);
    const lists = await fetchHostLists({
      orcaClient, workspaces: [{ ...workspace, hostId }], fresh: true,
      terminals: kind === "terminals", agents: kind === "agents"
    });
    batch?.lists.set(key, lists[kind]);
    return lists[kind];
  };
  const paneKey = member.pane_key || deriveCanonicalPaneKey({ tabId: member.tab_id, leafId: member.leaf_id });
  const samePane = row => Boolean(paneKey && (deriveCanonicalPaneKey(row) === paneKey || row.recordedPaneKey === paneKey));
  // After an Orca/OS restart, Orca can restore the same pane (same ptyId/paneKey) with a new handle and new incarnationId.
  // A readdressed live PTY keeps the SAME incarnationId; a different non-empty incarnationId proves the old PTY exited.
  const isReplacedIncarnation = row => Boolean(
    member.incarnation_id &&
    row?.incarnationId &&
    row.incarnationId !== member.incarnation_id &&
    row.handle !== member.address
  );
  let terminalEvidence = null;
  let paneReplacedByNewIncarnation = false;
  let replacedByHandle = null;
  let replacedByIncarnationId = null;
  if (terminal) {
    // Orca may retain the exact exited PTY in terminal show after removing it from terminal list.
    const operatorClosed = row => row.exitCause?.kind === "operator_close" &&
      row.connected === false && row.writable === false && !row.sleeping &&
      row.handle === member.address && member.pty_id && row.ptyId === member.pty_id &&
      member.incarnation_id && row.incarnationId === member.incarnation_id &&
      (row.executionHostId || row.hostId) === hostId && rowBelongsToWorkspace(row, workspace);
    const show = batch ? batch.shows.get(member)
      : await orcaClient.terminalShow(member.address, { allowErrorEnvelope: true });
    if (show?.ok === true && show.result?.terminal) {
      if (!operatorClosed(show.result.terminal)) throw present();
      terminalEvidence = "operator_close";
    } else {
      terminalEvidence = show?.error?.code;
      if (show?.ok !== false || !["terminal_not_found", "terminal_handle_stale"].includes(terminalEvidence)) throw unavailable();
      // A stale handle alone cannot identify a session after an Orca restart.
      if (terminalEvidence === "terminal_handle_stale" && !member.pty_id && !paneKey && !sessionId) throw unavailable();
    }
    const terminals = await completeRows("terminals");
    for (const row of terminals) {
      if (!row?.handle) throw unavailable();
      if (operatorClosed(row)) continue;
      if (row.handle === member.address) throw present();
      const matchesPty = Boolean(member.pty_id && row.ptyId === member.pty_id);
      const matchesPane = samePane(row);
      if (matchesPty || matchesPane) {
        if (isReplacedIncarnation(row)) {
          if (matchesPane || matchesPty) {
            paneReplacedByNewIncarnation = true;
            replacedByHandle = row.handle;
            replacedByIncarnationId = row.incarnationId;
          }
          continue;
        }
        throw present();
      }
    }
  }
  const ignoreTarget =
    ignoreTargetTerminal &&
    ignoreTargetTerminal.surface === "terminal" &&
    ignoreTargetTerminal.deliverable &&
    ignoreTargetTerminal.deliverable !== member.address &&
    (!member.incarnation_id || !ignoreTargetTerminal.incarnationId || ignoreTargetTerminal.incarnationId !== member.incarnation_id)
      ? ignoreTargetTerminal
      : null;
  const ignorePaneKey = ignoreTarget
    ? (ignoreTarget.paneKey || deriveCanonicalPaneKey({ tabId: ignoreTarget.tabId, leafId: ignoreTarget.leafId }))
    : null;
  const agentBelongsToIgnoreTarget = row => {
    if (!ignoreTarget) return false;
    if ((row.kind || row.surface) === "chat") return false;
    if (row.terminalHandle && row.terminalHandle === ignoreTarget.deliverable) return true;
    const rowPane = deriveCanonicalPaneKey(row);
    if (ignorePaneKey && rowPane && rowPane === ignorePaneKey) return true;
    if (ignoreTarget.tabId && ignoreTarget.leafId && row.tabId === ignoreTarget.tabId && row.leafId === ignoreTarget.leafId) return true;
    return false;
  };
  const agents = await completeRows("agents");
  for (const row of agents) {
    if (!row?.orcaSessionId && (!terminal || (!row?.terminalHandle && !deriveCanonicalPaneKey(row)))) throw unavailable();
    if (agentBelongsToIgnoreTarget(row)) continue;
    const rowSess = row.orcaSessionId ? String(row.orcaSessionId).replace(/^orca_session_id:/, "").trim() : null;
    if (sessionId && rowSess === sessionId) throw present();
    if (terminal) {
      if (row.terminalHandle === member.address) throw present();
      if (samePane(row) && !paneReplacedByNewIncarnation) throw present();
    }
  }
  return {
    checked_at: new Date().toISOString(),
    host_id: hostId,
    worktree,
    terminal_evidence: paneReplacedByNewIncarnation ? "pty_incarnation_replaced" : terminalEvidence,
    ...(paneReplacedByNewIncarnation
      ? { replaced_by_handle: replacedByHandle, replaced_by_incarnation_id: replacedByIncarnationId }
      : {})
  };
}
