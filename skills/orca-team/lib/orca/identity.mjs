import { OrcaTeamError } from "../core/errors.mjs";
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
 * Checks whether a verified live caller matches a recorded member/secretary identity,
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
 * member/secretary identity (either its deliverable handle OR its pinned host session mailbox).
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

/**
 * Queries real Orca terminal instance metadata (ptyId, incarnationId, paneKey, tabId, leafId, orcaSessionId)
 * so launched terminals and live caller checks always produce the EXACT same session_ref.
 */
export async function inspectTerminalInstance(orcaClient, handle, workspace = null, { strictRpc = false } = {}) {
  let shown = null;
  let showAbsent = false;
  let showRpcFailed = false;
  if (typeof orcaClient?.terminalShow === "function") {
    try {
      const res = await orcaClient.terminalShow(handle, { allowErrorEnvelope: true });
      if (res?.ok === true && res.result?.terminal) {
        shown = res.result.terminal;
      } else if (res?.error?.code === "terminal_not_found") {
        showAbsent = true;
      } else {
        showRpcFailed = true;
      }
    } catch (err) {
      if (err?.details?.orcaCode === "terminal_not_found") {
        showAbsent = true;
      } else {
        showRpcFailed = true;
      }
    }
  }
  let listed = null;
  let listSucceeded = false;
  if (typeof orcaClient?.terminalList === "function") {
    try {
      const res = await orcaClient.terminalList(
        workspace?.address?.worktree
          ? { worktree: workspace.address.worktree, environment: workspace.address.environment || undefined }
          : {}
      );
      if (res?.ok === true) {
        listSucceeded = true;
        listed = (res.result?.terminals || []).find((t) => t.handle === handle) || null;
      }
    } catch {
      listSucceeded = false;
    }
  }

  if (!shown && !listed) {
    if (strictRpc && !listSucceeded && (showRpcFailed || !showAbsent)) {
      throw new OrcaTeamError(
        "ERR_HOST_UNAVAILABLE",
        `Could not reach Orca host to verify terminal "${handle}"; refusing to treat transient RPC failure as offline.`,
        { handle }
      );
    }
    return null;
  }
  const merged = { ...(listed || {}), ...(shown || {}) };
  const hostPaneKey = deriveCanonicalPaneKey(merged);

  let corrAgent = null;
  if (typeof orcaClient?.agentList === "function") {
    try {
      const agentRes = await orcaClient.agentList(
        workspace?.address?.worktree
          ? { worktree: workspace.address.worktree, environment: workspace.address.environment || undefined }
          : {}
      );
      const agents = agentRes?.result?.agents || [];
      corrAgent = agents.find((a) => {
        const aKind = a.kind || a.surface || null;
        if (aKind === "chat") return false;
        const aPaneKey = deriveCanonicalPaneKey(a);
        if (hostPaneKey && aPaneKey && aPaneKey === hostPaneKey) return true;
        if (merged.tabId && merged.leafId && a.tabId === merged.tabId && a.leafId === merged.leafId) return true;
        if (a.terminalHandle && a.terminalHandle === handle) return true;
        return false;
      }) || null;
    } catch {
      corrAgent = null;
    }
  }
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

// A failed lookup, a sleeping chat or a disconnected PTY is insufficient for retirement.
// Require complete host results and check alternate identities after a handle change.
export async function verifyMemberAbsent(orcaClient, member, workspace) {
  const hostId = member.host_id || workspace?.hostId;
  const worktree = workspace?.address?.worktree;
  const terminal = member.surface === "terminal";
  const sessionId = (member.orca_session_id || "").replace(/^orca_session_id:/, "");
  const unavailable = () => new OrcaTeamError("ERR_HOST_UNAVAILABLE",
    `Cannot confirm absence of "${member.member_id}" from a complete Orca host listing.`);
  const present = () => new OrcaTeamError("ERR_MEMBER_STILL_PRESENT",
    `Orca still reports a window or session for "${member.member_id}". Refusing --dead.`);
  if (!worktree || !hostId || (member.worktree_id && member.worktree_id !== workspace.worktreeId) ||
      (workspace.hostId && hostId !== workspace.hostId) ||
      (terminal ? !member.address?.startsWith("term_") : !sessionId || member.address !== `orca_session_id:${sessionId}`)) {
    throw new OrcaTeamError("ERR_TARGET_INSTANCE_UNVERIFIED", "Missing or inconsistent member identity for --dead.");
  }

  const options = { worktree, environment: workspace.address.environment || undefined };
  const completeRows = (response, key) => {
    const result = response?.result;
    const rows = result?.[key];
    const scope = result?.hostScope;
    if (response?.ok !== true || !Array.isArray(rows) || result.truncated ||
        result.totalCount > rows.length || scope?.omittedHostIds?.length ||
        (scope && !scope.hostIds?.includes(hostId))) throw unavailable();
    return rows;
  };
  const paneKey = member.pane_key || deriveCanonicalPaneKey({ tabId: member.tab_id, leafId: member.leaf_id });
  const samePane = row => paneKey && (deriveCanonicalPaneKey(row) === paneKey || row.recordedPaneKey === paneKey);
  let terminalEvidence = null;
  if (terminal) {
    // Orca may retain the exact exited PTY in terminal show after removing it from terminal list.
    const operatorClosed = row => row.exitCause?.kind === "operator_close" &&
      row.connected === false && row.writable === false && !row.sleeping &&
      row.handle === member.address && member.pty_id && row.ptyId === member.pty_id &&
      member.incarnation_id && row.incarnationId === member.incarnation_id &&
      (row.executionHostId || row.hostId) === hostId && rowBelongsToWorkspace(row, workspace);
    const show = await orcaClient.terminalShow(member.address, { allowErrorEnvelope: true });
    if (show?.ok === true && show.result?.terminal) {
      if (!operatorClosed(show.result.terminal)) throw present();
      terminalEvidence = "operator_close";
    } else {
      terminalEvidence = show?.error?.code;
      if (show?.ok !== false || !["terminal_not_found", "terminal_handle_stale"].includes(terminalEvidence)) throw unavailable();
      // A stale handle alone cannot identify a session after an Orca restart.
      if (terminalEvidence === "terminal_handle_stale" && !member.pty_id && !paneKey && !sessionId) throw unavailable();
    }
    const terminals = completeRows(await orcaClient.terminalList(options), "terminals");
    for (const row of terminals) {
      if (!row?.handle) throw unavailable();
      if (operatorClosed(row)) continue;
      if (row.handle === member.address || (member.pty_id && row.ptyId === member.pty_id) || samePane(row)) throw present();
    }
  }
  const agents = completeRows(await orcaClient.agentList(options), "agents");
  for (const row of agents) {
    if (!row?.orcaSessionId && (!terminal || (!row?.terminalHandle && !deriveCanonicalPaneKey(row)))) throw unavailable();
    if ((sessionId && row.orcaSessionId?.replace(/^orca_session_id:/, "") === sessionId) ||
        (terminal && (row.terminalHandle === member.address || samePane(row)))) throw present();
  }
  return { checked_at: new Date().toISOString(), host_id: hostId, worktree, terminal_evidence: terminalEvidence };
}
