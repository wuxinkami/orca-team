import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { safeRealpath } from "../core/paths.mjs";

import { shareRead } from "../core/read-phase.mjs";
import { fetchHostLists, isCompleteHostList, limitHostReads, readStatus, uniqueWorkspaces } from "./host-lists.mjs";
import {
  completeTerminalShow, computeSessionRef, deriveCanonicalPaneKey, indexTerminalAgents,
  indexWorkspaces, isTerminalLive, mergeTerminalProof, showTerminal
} from "./identity.mjs";

export function encodeWt2IdentityKey(hostId, worktreeInstanceId) {
  return `wt2:${encodeURIComponent(hostId)}:${encodeURIComponent(worktreeInstanceId)}`;
}

export function deriveWorkspaceKey({ installationId, row } = {}) {
  if (!installationId || typeof installationId !== "string" || !installationId.trim()) {
    throw new OrcaTeamError(
      "ERR_UNVERIFIED_INSTALLATION",
      "Cannot derive workspace key without a verified Orca installationId (never falling back to ephemeral runtimeId or literal local)."
    );
  }
  if (!row || typeof row !== "object") {
    throw new OrcaTeamError("ERR_WORKSPACE_NOT_FOUND", "Workspace row is required.");
  }
  if (!row.address || !row.address.worktree) {
    throw new OrcaTeamError(
      "ERR_WORKSPACE_ADDRESS_NULL",
      "Workspace row has null or incomplete address; refusing to guess workspace identity.",
      { row }
    );
  }

  const inst = installationId.trim();
  const rowWorktreeId = row.worktreeId || row.id || null;
  const hostId = row.hostId || row.executionHostId || row.identity?.hostId || null;

  const isNativeFolder =
    row.workspaceKind === "folder-workspace" ||
    row.kind === "folder" ||
    (typeof rowWorktreeId === "string" && rowWorktreeId.startsWith("folder:")) ||
    (typeof row.address.worktree === "string" && row.address.worktree.startsWith("folder:"));

  let canonicalId;
  let workspaceType;

  if (isNativeFolder) {
    const folderId =
      row.folderId ||
      (typeof rowWorktreeId === "string" && rowWorktreeId.startsWith("folder:") ? rowWorktreeId.slice("folder:".length) : null) ||
      (typeof row.address.worktree === "string" && row.address.worktree.startsWith("folder:")
        ? row.address.worktree.slice("folder:".length)
        : null);
    if (!hostId || !folderId) {
      throw new OrcaTeamError(
        "ERR_WORKSPACE_IDENTITY_INCOMPLETE",
        "Native folder workspace requires verified hostId and folder:<folderId>.",
        { row }
      );
    }
    workspaceType = "folder";
    canonicalId = `${inst}|folder|${hostId}|folder:${folderId}`;
  } else {
    const identityKey =
      row.identity?.key ||
      (hostId && row.worktreeInstanceId ? encodeWt2IdentityKey(hostId, row.worktreeInstanceId) : null);
    if (!identityKey) {
      throw new OrcaTeamError(
        "ERR_WORKSPACE_IDENTITY_INCOMPLETE",
        "Worktree / repo-backed workspace requires identity.key or verified hostId + worktreeInstanceId (never falling back to path/title/repo.id).",
        { row }
      );
    }
    workspaceType = "worktree";
    canonicalId = `${inst}|worktree|${identityKey}`;
  }

  const rawPath = row.path || row.worktreePath || null;
  const rawBranch = typeof row.branch === "string" && row.branch.trim()
    ? row.branch.trim().replace(/^refs\/heads\//, "")
    : null;
  const resolvedBranch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  const resolvedRepoId =
    row.repoId ||
    (row.repo && typeof row.repo === "object" ? row.repo.id : null) ||
    (typeof rowWorktreeId === "string" && rowWorktreeId.includes("::") ? rowWorktreeId.split("::")[0] : null) ||
    null;
  const hash = crypto.createHash("sha256").update(canonicalId, "utf8").digest("hex").slice(0, 24);
  return {
    key: `ws_${hash}`,
    canonicalId,
    workspaceType,
    worktreeId: rowWorktreeId,
    workspaceRoot: rawPath ? safeRealpath(rawPath) : null,
    branch: resolvedBranch,
    hostId,
    repoId: resolvedRepoId,
    address: {
      environment: row.address.environment || null,
      worktree: row.address.worktree
    }
  };
}

export function resolveWorkspaceFromRows({
  installationId,
  rows = [],
  workspacePath = null,
  repoId = null,
  hostId = null,
  worktreeAddress = null,
  worktreeId = null,
  requireMainWorktree = false
} = {}) {
  const normTargetPath = workspacePath ? safeRealpath(workspacePath) : null;

  const matches = rows.filter((row) => {
    if (!row) return false;
    if (worktreeAddress && row.address?.worktree !== worktreeAddress) return false;
    if (worktreeId && (row.worktreeId || row.id) !== worktreeId) return false;
    if (repoId && row.repoId !== repoId) return false;
    if (hostId && (row.hostId || row.executionHostId || row.identity?.hostId) !== hostId) return false;
    if (requireMainWorktree && row.isMainWorktree !== true) return false;
    if (normTargetPath) {
      const rp = row.path || row.worktreePath || null;
      const rowPath = rp ? safeRealpath(rp) : null;
      if (rowPath !== normTargetPath) return false;
    }
    return true;
  });

  if (matches.length === 0) {
    throw new OrcaTeamError(
      "ERR_WORKSPACE_NOT_FOUND",
      "No Orca workspace row matched the requested target.",
      { workspacePath, repoId, hostId, worktreeAddress, worktreeId }
    );
  }
  if (matches.length > 1) {
    throw new OrcaTeamError(
      "ERR_WORKSPACE_AMBIGUOUS",
      `Multiple Orca workspace rows (${matches.length}) matched; refusing to guess.`,
      {
        candidates: matches.map((m) => ({
          workspaceKind: m.workspaceKind || m.kind || null,
          worktreeId: m.worktreeId || m.id || null,
          path: m.path || m.worktreePath || null,
          repoId: m.repoId || null,
          address: m.address || null
        }))
      }
    );
  }

  return deriveWorkspaceKey({ installationId, row: matches[0] });
}

export function fetchAllWorktreePsRows(orcaClient) {
  const client = limitHostReads(orcaClient);
  return shareRead(client, "worktree ps", async () => {
    let args = [];
    for (;;) {
      const res = await client.worktreePs(args);
      const key = res?.result?.worktrees != null ? "worktrees" : "workspaces";
      const rows = res?.result?.[key];
      if (res?.ok !== true || !Array.isArray(rows)) {
        throw new OrcaTeamError("ERR_WORKTREE_PS_FAILED", "Failed to list Orca workspaces via worktree ps.", { res });
      }
      if (isCompleteHostList(res, key)) {
        return { installationId: res.result.installationId || null, rows };
      }
      const total = res.result.totalCount;
      if (args.length || (!res.result.truncated && !(total > rows.length))) {
        throw new OrcaTeamError("ERR_WORKSPACE_LIST_TRUNCATED", "Orca worktree ps is incomplete. Refusing to guess.");
      }
      const limit = Number.isSafeInteger(total) && total > rows.length ? total : Math.max(rows.length * 4, 200);
      args = ["--limit", String(limit)];
    }
  });
}

export async function resolveWorkspaceLive({
  orcaClient,
  workspacePath = null,
  repoId = null,
  hostId = null,
  worktreeAddress = null,
  worktreeId = null,
  requireMainWorktree = false
} = {}) {
  const ps = await fetchAllWorktreePsRows(orcaClient);
  let installationId = ps.installationId;

  if (!installationId) {
    // Only use explicit installationId from status if present — NEVER substitute ephemeral runtimeId!
    const statusRes = await readStatus(orcaClient);
    installationId = statusRes?.result?.installationId || statusRes?.result?.runtime?.installationId || null;
  }

  if (!installationId || installationId === "none") {
    throw new OrcaTeamError(
      "ERR_UNVERIFIED_INSTALLATION",
      "Orca did not report a verified installationId (refusing to fall back to ephemeral runtimeId)."
    );
  }

  return resolveWorkspaceFromRows({
    installationId,
    rows: ps.rows,
    workspacePath,
    repoId,
    hostId,
    worktreeAddress,
    worktreeId,
    requireMainWorktree
  });
}

export function getRuntimeDir(workspaceKey, { homeDir = os.homedir() } = {}) {
  if (!workspaceKey || !/^ws_[a-f0-9]{16,64}$/.test(workspaceKey)) {
    throw new OrcaTeamError("ERR_INVALID_WORKSPACE_KEY", `Invalid workspaceKey: "${workspaceKey}"`, { workspaceKey });
  }
  return path.join(homeDir, ".agents", "orca-team", "runtime", workspaceKey);
}

export async function verifyLiveCaller({
  orcaClient,
  env = process.env,
  expectedWorktreeId = null,
  expectedWorktree = null,
  expectedWorkspaceRoot = null,
  expectedHostId = null,
  expectedEnvironment = null,
  allowedWorkspaces = null
} = {}) {
  const client = limitHostReads(orcaClient);
  const requested = allowedWorkspaces?.length ? allowedWorkspaces : [{ expectedWorktreeId, expectedWorktree, expectedWorkspaceRoot }];
  const allowedList = uniqueWorkspaces(requested.map(w => ({
    worktreeId: w.expectedWorktreeId ?? w.worktreeId,
    workspaceRoot: w.expectedWorkspaceRoot ?? w.workspaceRoot ?? w.path,
    hostId: w.hostId || expectedHostId,
    address: {
      worktree: w.expectedWorktree ?? w.address?.worktree ?? w.worktree,
      environment: w.address?.environment || expectedEnvironment
    }
  })));
  const workspaces = allowedList.length ? allowedList : [{ hostId: expectedHostId, address: { environment: expectedEnvironment } }];
  const locate = indexWorkspaces(allowedList);
  const envHandle = env.ORCA_TERMINAL_HANDLE?.trim() || null;
  const [statusRes, shown] = await Promise.all([readStatus(client), showTerminal(client, envHandle)]);

  const statusCaller = statusRes.result.caller || null;
  if (statusCaller && (statusCaller.live === false || statusCaller.refusal)) {
    throw new OrcaTeamError(
      "ERR_CALLER_UNVERIFIED",
      `Orca host refused caller identity: ${statusCaller.refusal?.message || statusCaller.refusal?.code || "caller.live=false"}.`,
      { caller: statusCaller }
    );
  }

  const statusSessionId = statusCaller?.orcaSessionId ? String(statusCaller.orcaSessionId).replace(/^orca_session_id:/, "").trim() : null;
  const envSessionId = env.ORCA_AGENT_SESSION_ID ? env.ORCA_AGENT_SESSION_ID.replace(/^orca_session_id:/, "").trim() : null;
  const envPaneKey = env.ORCA_PANE_KEY ? env.ORCA_PANE_KEY.trim() : null;
  const envTabId = env.ORCA_TAB_ID ? env.ORCA_TAB_ID.trim() : null;
  const envWorktreeId = env.ORCA_WORKTREE_ID ? env.ORCA_WORKTREE_ID.trim() : null;

  if (envSessionId && statusSessionId && envSessionId !== statusSessionId) {
    throw new OrcaTeamError(
      "ERR_CALLER_CONFLICT",
      `Environment ORCA_AGENT_SESSION_ID "${envSessionId}" contradicts host caller session "${statusSessionId}".`,
      { envSessionId, statusSessionId }
    );
  }
  const sessionId = statusSessionId || envSessionId;

  if (envHandle) {
    const { terminals, agents } = await fetchHostLists({
      orcaClient: client, workspaces, terminals: !completeTerminalShow(shown, envHandle)
    });
    const merged = mergeTerminalProof(envHandle, shown, terminals);
    if (!merged) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `ORCA_TERMINAL_HANDLE "${envHandle}" was not found among live host terminals.`,
        { envHandle }
      );
    }
    if (!isTerminalLive(merged)) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Caller terminal "${envHandle}" is disconnected, sleeping, or unavailable.`,
        { envHandle }
      );
    }

    const owner = locate(merged);
    if (allowedList.length && !owner) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_WORKSPACE",
        `Caller terminal "${envHandle}" does not belong to target workspace.`,
        { envHandle, actualWorktreeId: merged.worktreeId || merged.worktree || null, actualPath: merged.worktreePath || null }
      );
    }
    const actualHost = merged.executionHostId || merged.hostId || null;
    const requiredHost = [expectedHostId, owner?.hostId].find(h => h && actualHost && h !== actualHost);
    if (requiredHost) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_HOST",
        `Caller terminal "${envHandle}" belongs to host "${actualHost}", not "${requiredHost}".`,
        { envHandle, actualHostId: actualHost, expectedHostId: requiredHost }
      );
    }

    // Real v1.4.290 terminal list/show exposes tabId + leafId rather than paneKey; compose canonical `<tabId>:<leafId>`!
    const hostPaneKey = deriveCanonicalPaneKey(merged);

    // Cross-check ALL injected Orca terminal environment markers against host truth
    if (envPaneKey && hostPaneKey && envPaneKey !== hostPaneKey) {
      throw new OrcaTeamError(
        "ERR_CALLER_CONFLICT",
        `ORCA_PANE_KEY "${envPaneKey}" contradicts host paneKey "${hostPaneKey}" for terminal "${envHandle}".`,
        { envHandle, envPaneKey, actualPaneKey: hostPaneKey }
      );
    }
    if (envTabId && merged.tabId && envTabId !== merged.tabId) {
      throw new OrcaTeamError(
        "ERR_CALLER_CONFLICT",
        `ORCA_TAB_ID "${envTabId}" contradicts host tabId "${merged.tabId}" for terminal "${envHandle}".`,
        { envHandle, envTabId, actualTabId: merged.tabId }
      );
    }
    if (envWorktreeId && merged.worktreeId && envWorktreeId !== merged.worktreeId) {
      throw new OrcaTeamError(
        "ERR_CALLER_CONFLICT",
        `ORCA_WORKTREE_ID "${envWorktreeId}" contradicts host worktreeId "${merged.worktreeId}" for terminal "${envHandle}".`,
        { envHandle, envWorktreeId, actualWorktreeId: merged.worktreeId }
      );
    }

    const targeted = workspaces.length === 1 && Boolean(workspaces[0].address?.worktree);
    const matches = indexTerminalAgents(agents, { targeted, owner })(merged);
    if (matches.length > 1) {
      throw new OrcaTeamError("ERR_CALLER_AMBIGUOUS", "Multiple agents on the caller terminal.", { envHandle });
    }
    const matchingAgent = matches[0];
    const effectiveOrcaSessionId =
      (sessionId || matchingAgent?.orcaSessionId || "").replace(/^orca_session_id:/, "").trim() || null;
    if (effectiveOrcaSessionId) {
      const locations = agents.filter(a =>
        (a.orcaSessionId || "").replace(/^orca_session_id:/, "").trim() === effectiveOrcaSessionId);
      if (locations.length > 1) {
        throw new OrcaTeamError("ERR_CALLER_AMBIGUOUS", "Caller session appears in multiple locations.", { sessionId: effectiveOrcaSessionId });
      }
      if (!matchingAgent || locations[0] !== matchingAgent) {
        throw new OrcaTeamError(
          "ERR_CALLER_CONFLICT",
          `Agent session "${sessionId}" could not be verified on host for terminal "${envHandle}".`,
          { envHandle, sessionId }
        );
      }
    }
    const verifiedHostSession = Boolean(statusCaller?.live === true && statusSessionId && statusSessionId === effectiveOrcaSessionId);

    // Require cross-verifiable proof that command originated inside this window (not bare guessed ORCA_TERMINAL_HANDLE!)
    const paneCrossVerified = Boolean(envPaneKey && hostPaneKey && envPaneKey === hostPaneKey);
    if (!paneCrossVerified && !verifiedHostSession) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Cannot prove command originated from terminal "${envHandle}": requires matching ORCA_PANE_KEY ("${hostPaneKey || "unavailable"}") or live host status.caller verification.`,
        { envHandle, hasEnvPaneKey: Boolean(envPaneKey), hasHostPaneKey: Boolean(hostPaneKey), hasLiveHostCaller: Boolean(statusCaller?.live) }
      );
    }

    // Official Orca terminal-identity.js:21 / agent-session-caller-env.js:84:
    // - Deliverable recipient address for Terminal is ALWAYS the terminal handle (`term_...`).
    // - Outbound mail sender address is `orca_session_id:<id>` when ORCA_AGENT_SESSION_ID is injected (non-worker), else `term_...`.
    const isWorkerHandle = /^wrk_/.test(envHandle);
    const mailAddress =
      statusCaller?.address ||
      (envSessionId && !isWorkerHandle ? `orca_session_id:${envSessionId}` : envHandle);

    const effectivePaneKey = hostPaneKey || deriveCanonicalPaneKey(matchingAgent) || null;
    const sessionRef = computeSessionRef({
      surface: "terminal",
      handle: envHandle,
      ptyId: merged.ptyId || null,
      incarnationId: merged.incarnationId || null,
      paneKey: effectivePaneKey,
      tabId: merged.tabId || matchingAgent?.tabId || null,
      leafId: merged.leafId || matchingAgent?.leafId || null,
      orcaSessionId: effectiveOrcaSessionId
    });

    return {
      verified: true,
      surface: "terminal",
      address: mailAddress,
      deliverableAddress: envHandle,
      terminalHandle: envHandle,
      mailSenderAddress: mailAddress,
      agent: merged.agentIdentity || matchingAgent?.agent || null,
      model: matchingAgent?.model || null,
      effort: matchingAgent?.effort || null,
      worktreeId: merged.worktreeId || merged.worktree || null,
      worktreePath: merged.worktreePath || null,
      hostId: actualHost,
      ptyId: merged.ptyId || null,
      incarnationId: merged.incarnationId || null,
      paneKey: effectivePaneKey,
      tabId: merged.tabId || matchingAgent?.tabId || null,
      leafId: merged.leafId || matchingAgent?.leafId || null,
      orcaSessionId: effectiveOrcaSessionId,
      sessionRef
    };
  }

  // 2. Native chat / agent session caller: require host-confirmed status.caller.live === true!
  if (sessionId) {
    if (!statusCaller || statusCaller.live !== true || !statusSessionId) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Injected session "${sessionId}" was not confirmed live by Orca host status.caller; refusing unverified caller.`,
        { sessionId }
      );
    }
    const bareId = statusSessionId;
    const { agents } = await fetchHostLists({ orcaClient: client, workspaces, terminals: false });
    const matching = agents.filter((a) => (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === bareId);
    if (matching.length === 0) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Caller session "${bareId}" was not found in host agent list.`,
        { sessionId: bareId }
      );
    }
    if (matching.length > 1) {
      throw new OrcaTeamError(
        "ERR_CALLER_AMBIGUOUS",
        `Caller session "${bareId}" appears in multiple locations; refusing to guess.`,
        { sessionId: bareId }
      );
    }
    const agentRow = matching[0];
    const owner = locate(agentRow);
    if (allowedList.length && !owner) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_WORKSPACE",
        `Caller session "${bareId}" does not belong to target workspace.`,
        { sessionId: bareId, actualWorktreeId: agentRow.worktreeId || null }
      );
    }
    const actualHost = agentRow.executionHostId || agentRow.hostId || null;
    const requiredHost = [expectedHostId, owner?.hostId].find(h => h && actualHost && h !== actualHost);
    if (requiredHost) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_HOST",
        `Caller session "${bareId}" belongs to host "${actualHost}", not "${requiredHost}".`,
        { sessionId: bareId, actualHostId: actualHost, expectedHostId: requiredHost }
      );
    }

    const rowKind = agentRow.kind || agentRow.surface || "chat";
    if (rowKind === "terminal") {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Caller session "${bareId}" is a terminal agent without verified ORCA_TERMINAL_HANDLE.`
      );
    }

    const chatAddr = statusCaller.address || `orca_session_id:${bareId}`;
    return {
      verified: true,
      surface: "chat",
      address: chatAddr,
      deliverableAddress: chatAddr,
      terminalHandle: null,
      mailSenderAddress: chatAddr,
      agent: agentRow.agent || agentRow.agentIdentity || null,
      model: agentRow.model || null,
      effort: agentRow.effort || null,
      worktreeId: agentRow.worktreeId || null,
      hostId: actualHost,
      ptyId: null,
      incarnationId: null,
      paneKey: deriveCanonicalPaneKey(agentRow) || null,
      tabId: agentRow.tabId || null,
      leafId: agentRow.leafId || null,
      orcaSessionId: bareId,
      sessionRef: computeSessionRef({ surface: "chat", orcaSessionId: bareId })
    };
  }

  throw new OrcaTeamError(
    "ERR_CALLER_UNVERIFIED",
    "Runtime mutating commands require a verified live Orca session caller (refusing spoofed --address / external shell)."
  );
}
