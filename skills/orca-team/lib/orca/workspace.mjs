import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { safeRealpath } from "../core/paths.mjs";

import { computeSessionRef, deriveCanonicalPaneKey, isTerminalLive } from "./identity.mjs";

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

export async function fetchAllWorktreePsRows(orcaClient) {
  // Orca v1.4.290 `worktree ps` uses `--limit` and reports `totalCount` + `truncated` + `installationId`
  let res = await orcaClient.worktreePs([]);
  if (!res || res.ok !== true || !res.result) {
    throw new OrcaTeamError("ERR_WORKTREE_PS_FAILED", "Failed to list Orca workspaces via worktree ps.", { res });
  }

  let rows = res.result.worktrees || res.result.workspaces || [];
  if (res.result.truncated) {
    const targetLimit =
      typeof res.result.totalCount === "number" && res.result.totalCount > rows.length
        ? res.result.totalCount
        : Math.max(rows.length * 4, 200);
    res = await orcaClient.worktreePs(["--limit", String(targetLimit)]);
    if (!res || res.ok !== true || !res.result) {
      throw new OrcaTeamError("ERR_WORKTREE_PS_FAILED", "Failed to expand truncated worktree ps listing.", { res });
    }
    rows = res.result.worktrees || res.result.workspaces || [];
    if (res.result.truncated) {
      throw new OrcaTeamError(
        "ERR_WORKSPACE_LIST_TRUNCATED",
        `Orca worktree ps remains truncated (${rows.length}/${res.result.totalCount ?? "?"}); refusing to guess.`
      );
    }
  }

  return {
    installationId: res.result.installationId || null,
    rows
  };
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
    const statusRes = await orcaClient.status();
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

function rowMatchesWorkspace(row, { expectedWorktreeId, expectedWorktree, expectedWorkspaceRoot }) {
  const rWtId = row.worktreeId || row.worktree || null;
  const rPath = row.worktreePath || row.path || null;

  if (expectedWorktreeId && rWtId) {
    return rWtId === expectedWorktreeId || `id:${rWtId}` === expectedWorktree;
  }
  if (expectedWorktree && rWtId) {
    return rWtId === expectedWorktree || `id:${rWtId}` === expectedWorktree;
  }
  if (expectedWorkspaceRoot && rPath) {
    return safeRealpath(rPath) === safeRealpath(expectedWorkspaceRoot);
  }
  // Never assume match when host row omits workspace evidence!
  return false;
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
  const allowedList = Array.isArray(allowedWorkspaces) && allowedWorkspaces.length > 0
    ? allowedWorkspaces
    : ((expectedWorktreeId || expectedWorktree || expectedWorkspaceRoot)
        ? [{ expectedWorktreeId, expectedWorktree, expectedWorkspaceRoot }]
        : []);
  const rowMatchesAnyAllowed = (row) => {
    if (allowedList.length === 0) return true;
    return allowedList.some((w) => rowMatchesWorkspace(row, {
      expectedWorktreeId: w.expectedWorktreeId ?? w.worktreeId ?? null,
      expectedWorktree: w.expectedWorktree ?? w.address?.worktree ?? w.worktree ?? null,
      expectedWorkspaceRoot: w.expectedWorkspaceRoot ?? w.workspaceRoot ?? w.path ?? null
    }));
  };
  const statusRes = await orcaClient.status();
  if (!statusRes || statusRes.ok !== true || !statusRes.result) {
    throw new OrcaTeamError("ERR_CALLER_UNVERIFIED", "Cannot verify caller: Orca status unavailable.");
  }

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
  const envHandle = env.ORCA_TERMINAL_HANDLE ? env.ORCA_TERMINAL_HANDLE.trim() : null;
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

  const listOpts = expectedWorktree
    ? { worktree: expectedWorktree, environment: expectedEnvironment || undefined }
    : {};

  // 1. Terminal caller verified via terminal show + terminal list + agent list + cross-verifying pane/caller proof
  if (envHandle) {
    let term = null;
    if (typeof orcaClient.terminalShow === "function") {
      try {
        const showRes = await orcaClient.terminalShow(envHandle);
        term = showRes?.result?.terminal || null;
      } catch {
        term = null;
      }
    }
    const listSelectors = allowedList.length > 0
      ? Array.from(new Set(allowedList.map((w) => w.expectedWorktree ?? w.address?.worktree ?? w.worktree).filter(Boolean)))
      : (expectedWorktree ? [expectedWorktree] : [null]);
    const listBatches = await Promise.all(
      listSelectors.map(async (wtSel) => {
        const opts = wtSel ? { worktree: wtSel, environment: expectedEnvironment || undefined } : {};
        const [tRes, aRes] = await Promise.all([
          orcaClient.terminalList(opts),
          orcaClient.agentList(opts)
        ]);
        return {
          terminals: tRes?.result?.terminals || [],
          agents: aRes?.result?.agents || []
        };
      })
    );
    const terminals = listBatches.flatMap((b) => b.terminals);
    const agents = listBatches.flatMap((b) => b.agents);

    const listMatch = terminals.find((t) => t.handle === envHandle);
    if (!term && !listMatch) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `ORCA_TERMINAL_HANDLE "${envHandle}" was not found among live host terminals.`,
        { envHandle }
      );
    }
    const merged = { ...(listMatch || {}), ...(term || {}) };
    if (!isTerminalLive(merged)) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Caller terminal "${envHandle}" is disconnected, sleeping, or unavailable.`,
        { envHandle }
      );
    }

    if (allowedList.length > 0) {
      if (!rowMatchesAnyAllowed(merged)) {
        throw new OrcaTeamError(
          "ERR_CALLER_WRONG_WORKSPACE",
          `Caller terminal "${envHandle}" does not belong to target workspace.`,
          { envHandle, actualWorktreeId: merged.worktreeId || merged.worktree || null, actualPath: merged.worktreePath || null }
        );
      }
    }
    const actualHost = merged.executionHostId || merged.hostId || null;
    if (expectedHostId && actualHost && actualHost !== expectedHostId) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_HOST",
        `Caller terminal "${envHandle}" belongs to host "${actualHost}", not "${expectedHostId}".`,
        { envHandle, actualHostId: actualHost, expectedHostId }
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

    const matchingAgent = agents.find((a) => {
      const aKind = a.kind || a.surface || null;
      if (aKind === "chat") return false;
      const aPaneKey = deriveCanonicalPaneKey(a);
      if (hostPaneKey && aPaneKey && aPaneKey === hostPaneKey) return true;
      if (merged.tabId && merged.leafId && a.tabId === merged.tabId && a.leafId === merged.leafId) return true;
      if (a.terminalHandle && a.terminalHandle === envHandle) return true;
      return false;
    });

    // If an agent session ID was injected or reported by host caller, it MUST strictly correlate with this terminal!
    let verifiedHostSession = false;
    if (sessionId) {
      const sessionAgentRow = agents.find((a) => (a.orcaSessionId || "").replace(/^orca_session_id:/, "") === sessionId);
      if (!sessionAgentRow) {
        throw new OrcaTeamError(
          "ERR_CALLER_CONFLICT",
          `Agent session "${sessionId}" could not be verified on host for terminal "${envHandle}"; refusing mutating operation.`,
          { envHandle, sessionId }
        );
      }
      const sessPaneKey = deriveCanonicalPaneKey(sessionAgentRow);
      const samePane =
        (hostPaneKey && sessPaneKey && hostPaneKey === sessPaneKey) ||
        (merged.tabId && merged.leafId && sessionAgentRow.tabId === merged.tabId && sessionAgentRow.leafId === merged.leafId) ||
        (sessionAgentRow.terminalHandle && sessionAgentRow.terminalHandle === envHandle);
      if (!samePane) {
        throw new OrcaTeamError(
          "ERR_CALLER_CONFLICT",
          `Injected agent session "${sessionId}" contradicts ORCA_TERMINAL_HANDLE "${envHandle}"; refusing mutating operation.`,
          { envHandle, sessionId }
        );
      }
      if (statusCaller?.live === true && statusSessionId === sessionId) {
        verifiedHostSession = true;
      }
    }

    // Require cross-verifiable proof that command originated inside this window (not bare guessed ORCA_TERMINAL_HANDLE!)
    const paneCrossVerified = Boolean(envPaneKey && hostPaneKey && envPaneKey === hostPaneKey);
    if (!paneCrossVerified && !verifiedHostSession) {
      throw new OrcaTeamError(
        "ERR_CALLER_UNVERIFIED",
        `Cannot prove command originated from terminal "${envHandle}": requires matching ORCA_PANE_KEY ("${hostPaneKey || "unavailable"}") or live host status.caller verification.`,
        { envHandle, hasEnvPaneKey: Boolean(envPaneKey), hasHostPaneKey: Boolean(hostPaneKey), hasLiveHostCaller: Boolean(statusCaller?.live) }
      );
    }

    const effectiveOrcaSessionId =
      (sessionId || matchingAgent?.orcaSessionId || "").replace(/^orca_session_id:/, "").trim() || null;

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
    const chatSelectors = allowedList.length > 0
      ? Array.from(new Set(allowedList.map((w) => w.expectedWorktree ?? w.address?.worktree ?? w.worktree).filter(Boolean)))
      : (expectedWorktree ? [expectedWorktree] : [null]);
    const chatBatches = await Promise.all(
      chatSelectors.map(async (wtSel) => {
        const opts = wtSel ? { worktree: wtSel, environment: expectedEnvironment || undefined } : {};
        const aRes = await orcaClient.agentList(opts);
        return aRes?.result?.agents || [];
      })
    );
    const seenAgentKeys = new Set();
    const agents = [];
    for (const row of chatBatches.flat()) {
      const k = `${row.worktreeId || ""}|${row.orcaSessionId || ""}|${row.tabId || ""}|${row.leafId || ""}`;
      if (seenAgentKeys.has(k)) continue;
      seenAgentKeys.add(k);
      agents.push(row);
    }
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
    if (allowedList.length > 0) {
      if (!rowMatchesAnyAllowed(agentRow)) {
        throw new OrcaTeamError(
          "ERR_CALLER_WRONG_WORKSPACE",
          `Caller session "${bareId}" does not belong to target workspace.`,
          { sessionId: bareId, actualWorktreeId: agentRow.worktreeId || null }
        );
      }
    }
    const actualHost = agentRow.executionHostId || agentRow.hostId || null;
    if (expectedHostId && actualHost && actualHost !== expectedHostId) {
      throw new OrcaTeamError(
        "ERR_CALLER_WRONG_HOST",
        `Caller session "${bareId}" belongs to host "${actualHost}", not "${expectedHostId}".`,
        { sessionId: bareId, actualHostId: actualHost, expectedHostId }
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
