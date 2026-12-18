import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { safeRealpath, validateSafeId } from "../core/paths.mjs";
import { isValidBranchName } from "../packs/manifest.mjs";
import { deriveWorkspaceKey, fetchAllWorktreePsRows } from "../orca/workspace.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { assertControlCaller, getRosterPath, readRoster } from "../runtime/roster-store.mjs";
import { buildColdStartRoster, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";

export function getWorktreeLinksPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".agents", "orca-team", "runtime", "worktree-links.json");
}

export function readWorktreeLinks(homeDir = os.homedir()) {
  const file = getWorktreeLinksPath(homeDir);
  const parsed = readJsonIfExists(file, null);
  if (!parsed || typeof parsed !== "object" || typeof parsed.links !== "object") {
    return { schema_version: 1, links: {} };
  }
  return { schema_version: 1, links: parsed.links || {} };
}

export function registerWorktreeLink(homeDir = os.homedir(), {
  worktreeId,
  worktreeAddress = null,
  worktreePath = null,
  homeWorkspaceKey,
  homeWorktreeId = null,
  homeWorktreeAddress = null,
  homeWorkspaceRoot = null,
  taskId = null
} = {}) {
  if (!worktreeId || !homeWorkspaceKey) return null;
  const file = getWorktreeLinksPath(homeDir);
  const doc = readWorktreeLinks(homeDir);
  doc.links[worktreeId] = {
    worktree_id: worktreeId,
    worktree_address: worktreeAddress || `id:${worktreeId}`,
    worktree_path: worktreePath ? safeRealpath(worktreePath) : null,
    home_workspace_key: homeWorkspaceKey,
    home_worktree_id: homeWorktreeId || null,
    home_worktree_address: homeWorktreeAddress || null,
    home_workspace_root: homeWorkspaceRoot ? safeRealpath(homeWorkspaceRoot) : null,
    task_id: taskId || null,
    linked_at: new Date().toISOString()
  };
  atomicWriteJson(file, doc);
  return doc.links[worktreeId];
}

export function unregisterWorktreeLink(homeDir = os.homedir(), worktreeId) {
  if (!worktreeId) return false;
  const file = getWorktreeLinksPath(homeDir);
  if (!fs.existsSync(file)) return false;
  const doc = readWorktreeLinks(homeDir);
  if (!Object.hasOwn(doc.links, worktreeId)) return false;
  delete doc.links[worktreeId];
  atomicWriteJson(file, doc);
  return true;
}

export function lookupHomeForWorktree(homeDir = os.homedir(), { worktreeId = null, worktreeAddress = null, workspacePath = null } = {}) {
  const doc = readWorktreeLinks(homeDir);
  const links = doc.links || {};
  if (worktreeId && Object.hasOwn(links, worktreeId)) {
    return links[worktreeId];
  }
  const realPath = workspacePath ? safeRealpath(workspacePath) : null;
  for (const entry of Object.values(links)) {
    if (worktreeAddress && entry.worktree_address && entry.worktree_address === worktreeAddress) {
      return entry;
    }
    if (realPath && entry.worktree_path && safeRealpath(entry.worktree_path) === realPath) {
      return entry;
    }
  }
  return null;
}

export function mintNextTaskId(roster) {
  let maxNum = 0;
  const scan = (id) => {
    if (typeof id !== "string") return;
    const m = /^t(\d+)(?:$|[-_])/.exec(id.trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxNum) maxNum = n;
    }
  };
  for (const id of Object.keys(roster?.tasks || {})) scan(id);
  for (const s of Object.values(roster?.seats || {})) scan(s?.task_id);
  for (const wt of Object.values(roster?.managed_worktrees || {})) scan(wt?.task_id);
  const next = maxNum + 1;
  return `t${String(next).padStart(2, "0")}`;
}

export function summarizeTaskTitle(text, fallback = null) {
  if (typeof text !== "string") return fallback;
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return fallback;
  return line.length > 64 ? `${line.slice(0, 61)}...` : line;
}

export function resolveHomeCurrentBranch(workspace) {
  const fromWs = typeof workspace?.branch === "string" && workspace.branch.trim()
    ? workspace.branch.trim().replace(/^refs\/heads\//, "")
    : null;
  if (fromWs && fromWs !== "HEAD" && isValidBranchName(fromWs)) {
    return fromWs;
  }
  if (workspace?.workspaceType === "worktree" && workspace?.workspaceRoot && fs.existsSync(workspace.workspaceRoot)) {
    const res = runGitChecked(workspace.workspaceRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (res.ok && res.stdout && res.stdout !== "HEAD" && isValidBranchName(res.stdout)) {
      return res.stdout;
    }
  }
  return null;
}

export function resolveManagedWorktree(roster, selector, { activeOnly = false } = {}) {
  if (!selector || typeof selector !== "string") return null;
  const needle = selector.trim();
  if (!needle) return null;
  const all = Object.values(roster?.managed_worktrees || {}).filter((wt) => wt && (!activeOnly || wt.status === "active"));
  if (roster?.managed_worktrees?.[needle] && (!activeOnly || roster.managed_worktrees[needle].status === "active")) {
    return roster.managed_worktrees[needle];
  }
  const byExactId = all.find((w) => w.worktree_id === needle || w.address_worktree === needle || `id:${w.worktree_id}` === needle);
  if (byExactId) return byExactId;
  const activeFirst = [...all].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  return activeFirst.find((w) => w.name === needle || w.branch === needle || `refs/heads/${w.branch}` === needle) || null;
}

export function getActiveManagedWorktrees(roster) {
  return Object.values(roster?.managed_worktrees || {}).filter((wt) => wt && wt.status === "active");
}

export function managedWorktreeToWorkspaceObject(wt, homeWorkspace = null) {
  if (!wt) return homeWorkspace;
  return {
    key: wt.worktree_key || homeWorkspace?.key || null,
    workspaceType: "worktree",
    worktreeId: wt.worktree_id,
    repoId: wt.repo_id || homeWorkspace?.repoId || null,
    hostId: wt.host_id || homeWorkspace?.hostId || null,
    workspaceRoot: wt.path,
    branch: wt.branch || null,
    baseBranch: wt.base_branch || null,
    address: {
      environment: wt.environment || homeWorkspace?.address?.environment || null,
      worktree: wt.address_worktree || `id:${wt.worktree_id}`
    }
  };
}

export function resolveMemberWorkspace(roster, memberOrSeat, homeWorkspace) {
  const wtId = memberOrSeat?.worktree_id || null;
  if (wtId && wtId !== homeWorkspace?.worktreeId) {
    const wt = roster?.managed_worktrees?.[wtId];
    if (wt) return managedWorktreeToWorkspaceObject(wt, homeWorkspace);
    // Only synthesize a linked-worktree workspace when the member actually lives in a
    // worktree distinct from the roster's own home worktree; home-workspace members
    // must keep validating against the caller-supplied homeWorkspace.
    if (
      (!roster?.worktree_id || wtId !== roster.worktree_id) &&
      (memberOrSeat?.worktree_address || memberOrSeat?.worktree_path)
    ) {
      return {
        ...homeWorkspace,
        worktreeId: wtId,
        workspaceRoot: memberOrSeat.worktree_path || homeWorkspace?.workspaceRoot,
        address: {
          environment: homeWorkspace?.address?.environment || null,
          worktree: memberOrSeat.worktree_address || `id:${wtId}`
        }
      };
    }
  }
  return homeWorkspace;
}

export function upsertTaskPolicyInRoster(roster, {
  taskId,
  title = null,
  packId = null,
  roundId = null,
  worktreeMode = null,
  baseBranch = null,
  pmSeatId = null
} = {}) {
  validateSafeId(taskId, "task_id");
  roster.tasks = roster.tasks || {};
  const prev = roster.tasks[taskId] || {
    task_id: taskId,
    title: null,
    pack_id: packId || roster.active_pack || null,
    round_id: roundId || roster.active_round_id || null,
    worktree_mode: "local",
    base_branch: null,
    managed_worktree_id: null,
    worktree_ids: [],
    pm_seat_id: null,
    created_at: new Date().toISOString()
  };
  const next = {
    ...prev,
    ...(title && !prev.title ? { title } : {}),
    ...(packId ? { pack_id: packId } : {}),
    ...(roundId ? { round_id: roundId } : {}),
    ...(worktreeMode ? { worktree_mode: worktreeMode } : {}),
    ...(baseBranch !== undefined && baseBranch !== null ? { base_branch: baseBranch } : {}),
    ...(pmSeatId ? { pm_seat_id: pmSeatId } : {}),
    updated_at: new Date().toISOString()
  };
  roster.tasks[taskId] = next;
  if (pmSeatId) {
    for (const wt of Object.values(roster.managed_worktrees || {})) {
      if (wt && wt.task_id === taskId && wt.status === "active" && !wt.pm_seat_id) {
        wt.pm_seat_id = pmSeatId;
      }
    }
    const pmSeat = roster.seats?.[pmSeatId];
    if (pmSeat && !pmSeat.task_worktree_id && next.managed_worktree_id && roster.managed_worktrees?.[next.managed_worktree_id]?.status === "active") {
      pmSeat.task_worktree_id = next.managed_worktree_id;
    }
  }
  return next;
}

export function recordTaskPolicy({
  runtimeDir,
  taskId,
  title = null,
  packId = null,
  roundId = null,
  worktreeMode = null,
  baseBranch = null,
  pmSeatId = null,
  lockOptions = {}
} = {}) {
  validateSafeId(taskId, "task_id");
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    if (!roster) {
      throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
    }
    const next = upsertTaskPolicyInRoster(roster, {
      taskId,
      title,
      packId,
      roundId,
      worktreeMode,
      baseBranch,
      pmSeatId
    });
    atomicWriteJson(getRosterPath(runtimeDir), roster);
    return next;
  } finally {
    lock.release();
  }
}

export async function closeAutoOpenedWorktreeTerminals(orcaClient, { worktree, environment } = {}) {
  if (!worktree || typeof orcaClient?.closeWorktreeTerminals !== "function") {
    return { attempted: false, closed: false };
  }
  try {
    const res = await orcaClient.closeWorktreeTerminals({
      worktree,
      environment: environment || undefined
    });
    return { attempted: true, closed: res?.ok !== false };
  } catch {
    return { attempted: true, closed: false };
  }
}

export async function ensureTaskWorktree({
  runtimeDir,
  homeDir = os.homedir(),
  orcaClient,
  homeWorkspace,
  caller,
  pack = null,
  taskId = null,
  targetWorktree = null,
  baseBranch = null,
  branch = null,
  name = null,
  forceNew = false,
  lockOptions = {}
} = {}) {
  if (taskId) validateSafeId(taskId, "task_id");
  if (!homeWorkspace || homeWorkspace.workspaceType !== "worktree" || !homeWorkspace.repoId) {
    throw new OrcaTeamError(
      "ERR_WORKTREE_UNSUPPORTED",
      "Temporary Orca task worktrees require a Git worktree Home Workspace with a verified repoId.",
      { workspaceType: homeWorkspace?.workspaceType || null, repoId: homeWorkspace?.repoId || null }
    );
  }

  let effectiveBase = baseBranch ? String(baseBranch).trim() : null;
  let existingActive = null;
  let existingCountForTask = 0;
  let existingBranches = new Set();
  let pmSeatId = null;
  let resolvedTaskId = taskId || null;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      let roster = readRoster(runtimeDir);
      if (!roster) {
        if (!pack) {
          throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
        }
        roster = buildColdStartRoster({ workspace: homeWorkspace, caller, pack, packId: pack.pack_id });
        saveRosterWithSessionLogs({ runtimeDir, roster, homeDir });
      }
      assertControlCaller(roster, caller, { allowSoftOpen: true, action: "open" });

      if (targetWorktree) {
        const matched = resolveManagedWorktree(roster, targetWorktree, { activeOnly: true });
        if (!matched) {
          throw new OrcaTeamError(
            "ERR_WORKTREE_NOT_FOUND",
            `No active managed worktree matches --target-worktree "${targetWorktree}".`,
            { targetWorktree, taskId: resolvedTaskId }
          );
        }
        if (resolvedTaskId && matched.task_id && matched.task_id !== resolvedTaskId) {
          throw new OrcaTeamError(
            "ERR_TASK_MISMATCH",
            `Managed worktree "${matched.name}" (${matched.worktree_id}) belongs to task "${matched.task_id}", not "${resolvedTaskId}".`,
            { targetWorktree, worktreeId: matched.worktree_id, worktreeTaskId: matched.task_id, taskId: resolvedTaskId }
          );
        }
        existingActive = matched;
        if (!resolvedTaskId) resolvedTaskId = matched.task_id || null;
      } else {
        if (!resolvedTaskId) {
          throw new OrcaTeamError("ERR_MISSING_ARG", "Creating or resolving a managed worktree requires taskId or --target-worktree.");
        }
        const taskRec = roster.tasks?.[resolvedTaskId] || null;
        if (!effectiveBase && taskRec?.base_branch) effectiveBase = taskRec.base_branch;
        pmSeatId = taskRec?.pm_seat_id || Object.values(roster.seats || {}).find(
          (s) => s.task_id === resolvedTaskId && s.seat_role_tier === "primary"
        )?.seat_id || null;
        const allWts = Object.values(roster.managed_worktrees || {});
        for (const wt of allWts) {
          if (wt?.branch) existingBranches.add(wt.branch);
        }
        const allForTask = allWts.filter((wt) => wt.task_id === resolvedTaskId);
        existingCountForTask = allForTask.length;
        if (!forceNew) {
          const activeForTask = allForTask.filter((wt) => wt.status === "active");
          if (activeForTask.length > 1) {
            throw new OrcaTeamError(
              "ERR_WORKTREE_AMBIGUOUS",
              `Task "${resolvedTaskId}" has ${activeForTask.length} active managed worktrees (${activeForTask.map((w) => `${w.name}:${w.worktree_id}`).join(", ")}); pass --target-worktree <id|name> to reuse a specific worktree, or --new-worktree to create another.`,
              {
                taskId: resolvedTaskId,
                worktrees: activeForTask.map((w) => ({ worktree_id: w.worktree_id, name: w.name, branch: w.branch, path: w.path }))
              }
            );
          }
          existingActive = activeForTask[0] || null;
        }
      }
    } finally {
      lock.release();
    }
  }

  if (existingActive) {
    return {
      created: false,
      taskId: resolvedTaskId || existingActive.task_id || null,
      worktree: existingActive,
      targetWorkspace: managedWorktreeToWorkspaceObject(existingActive, homeWorkspace)
    };
  }

  if (!effectiveBase) {
    effectiveBase = resolveHomeCurrentBranch(homeWorkspace);
  }
  if (!effectiveBase) {
    throw new OrcaTeamError(
      "ERR_BASE_BRANCH_REQUIRED",
      `Creating a temporary task worktree for "${resolvedTaskId}" requires --base-branch <ref> (e.g. dev).`,
      { taskId: resolvedTaskId }
    );
  }
  if (!isValidBranchName(effectiveBase)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid base branch "${effectiveBase}".`, { baseBranch: effectiveBase });
  }

  const suffix = existingCountForTask > 0 ? `-${existingCountForTask + 1}` : "";
  const wtName = (name && String(name).trim()) || `${resolvedTaskId}${suffix}`;
  const customNamedBranch = name && isValidBranchName(`orca-team/${wtName}`) ? `orca-team/${wtName}` : null;
  let wtBranch = (branch && String(branch).trim()) || customNamedBranch || `orca-team/${resolvedTaskId}${suffix}`;
  if (!branch && existingBranches.has(wtBranch)) {
    let n = 2;
    while (existingBranches.has(`${wtBranch}-${n}`)) n++;
    wtBranch = `${wtBranch}-${n}`;
  }
  if (!isValidBranchName(wtBranch)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid branch name "${wtBranch}".`, { branch: wtBranch });
  }

  const createRes = await orcaClient.createWorktree({
    repoId: homeWorkspace.repoId,
    name: wtName,
    branch: wtBranch,
    baseBranch: effectiveBase,
    parentWorktree: homeWorkspace.address.worktree
  });
  if (!createRes || createRes.ok !== true) {
    throw new OrcaTeamError("ERR_WORKTREE_CREATE_FAILED", `Orca failed to create task worktree "${wtName}".`, { receipt: createRes });
  }

  const rawResult = createRes.result?.worktree || createRes.result || {};
  let wtId = rawResult.worktreeId || rawResult.id || null;
  let wtPath = rawResult.path || rawResult.worktreePath || null;
  let wtAddress = rawResult.address?.worktree || (wtId ? `id:${wtId}` : null);
  let actualBranch = rawResult.branch || wtBranch;
  let wtKey = null;
  let hostId = rawResult.hostId || rawResult.executionHostId || homeWorkspace.hostId || null;

  // Cross-check live `worktree ps` rows to fill any omitted canonical identity/address fields
  try {
    const ps = await fetchAllWorktreePsRows(orcaClient);
    const matched = ps.rows.find((row) =>
      (wtId && (row.worktreeId === wtId || row.id === wtId)) ||
      (wtPath && (row.path === wtPath || row.worktreePath === wtPath)) ||
      (row.branch === actualBranch && (row.repo?.id === homeWorkspace.repoId || row.repoId === homeWorkspace.repoId))
    );
    if (matched) {
      wtId = matched.worktreeId || matched.id || wtId;
      wtPath = matched.path || matched.worktreePath || wtPath;
      wtAddress = matched.address?.worktree || wtAddress || (wtId ? `id:${wtId}` : null);
      actualBranch = matched.branch || actualBranch;
      hostId = matched.hostId || matched.executionHostId || hostId;
      if (ps.installationId) {
        try {
          wtKey = deriveWorkspaceKey(ps.installationId, matched).key;
        } catch {
          wtKey = null;
        }
      }
    }
  } catch {
    // Keep create receipt metadata if follow-up ps is unavailable in minimal test stubs
  }
  if (typeof actualBranch === "string") {
    actualBranch = actualBranch.replace(/^refs\/heads\//, "");
  }

  if (!wtId || !wtPath) {
    throw new OrcaTeamError(
      "ERR_WORKTREE_CREATE_INCOMPLETE",
      `Orca worktree create for "${wtName}" did not return worktreeId and path.`,
      { receipt: createRes }
    );
  }

  // Orca CLI `worktree create` always spawns a default empty shell terminal in the new workspace.
  // Close it immediately so creating a worktree leaves zero unwanted blank terminals or agents.
  await closeAutoOpenedWorktreeTerminals(orcaClient, {
    worktree: wtAddress || `id:${wtId}`,
    environment: homeWorkspace.address?.environment || undefined
  });

  const record = {
    worktree_id: wtId,
    worktree_key: wtKey,
    address_worktree: wtAddress || `id:${wtId}`,
    environment: homeWorkspace.address?.environment || null,
    name: wtName,
    path: wtPath,
    branch: actualBranch,
    base_branch: effectiveBase,
    repo_id: homeWorkspace.repoId,
    host_id: hostId,
    task_id: resolvedTaskId,
    pm_seat_id: pmSeatId,
    status: "active",
    created_at: new Date().toISOString(),
    closed_at: null
  };

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    const roster = readRoster(runtimeDir);
    roster.managed_worktrees = roster.managed_worktrees || {};
    roster.managed_worktrees[wtId] = record;
    roster.tasks = roster.tasks || {};
    const prevTask = roster.tasks[resolvedTaskId] || {
      task_id: resolvedTaskId,
      title: null,
      pack_id: roster.active_pack || null,
      round_id: roster.active_round_id || null,
      worktree_mode: "new",
      base_branch: effectiveBase,
      managed_worktree_id: wtId,
      worktree_ids: [],
      pm_seat_id: pmSeatId,
      created_at: new Date().toISOString()
    };
    const wtIds = Array.from(new Set([...(prevTask.worktree_ids || []), wtId]));
    roster.tasks[resolvedTaskId] = {
      ...prevTask,
      worktree_mode: "new",
      base_branch: effectiveBase,
      managed_worktree_id: prevTask.managed_worktree_id && !forceNew ? prevTask.managed_worktree_id : wtId,
      worktree_ids: wtIds,
      updated_at: new Date().toISOString()
    };
    for (const s of Object.values(roster.seats || {})) {
      if (s.task_id === resolvedTaskId && s.seat_role_tier === "primary" && (!s.task_worktree_id || forceNew)) {
        s.task_worktree_id = wtId;
      }
    }
    saveRosterWithSessionLogs({ runtimeDir, roster, homeDir });
  } finally {
    lock.release();
  }

  registerWorktreeLink(homeDir, {
    worktreeId: wtId,
    worktreeAddress: record.address_worktree,
    worktreePath: record.path,
    homeWorkspaceKey: homeWorkspace.key,
    homeWorktreeId: homeWorkspace.worktreeId,
    homeWorktreeAddress: homeWorkspace.address?.worktree || null,
    homeWorkspaceRoot: homeWorkspace.workspaceRoot,
    taskId: resolvedTaskId
  });

  return {
    created: true,
    taskId: resolvedTaskId,
    worktree: record,
    targetWorkspace: managedWorktreeToWorkspaceObject(record, homeWorkspace)
  };
}

function runGitChecked(cwd, args) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, stdout: out.trim() };
  } catch (err) {
    return {
      ok: false,
      status: err.status ?? 1,
      stdout: String(err.stdout || "").trim(),
      stderr: String(err.stderr || err.message || "").trim()
    };
  }
}

function isGitRepoDir(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return runGitChecked(dir, ["rev-parse", "--is-inside-work-tree"]).ok;
}

function verifyGitSafeToRemove({ wt, homeWorkspace }) {
  const wtIsGit = isGitRepoDir(wt.path);
  const homeIsGit = isGitRepoDir(homeWorkspace?.workspaceRoot);
  if (!wtIsGit && !homeIsGit) {
    return { checked: false, reason: "non_git_fixture" };
  }
  if (wtIsGit) {
    const st = runGitChecked(wt.path, ["status", "--porcelain"]);
    if (st.ok && st.stdout.length > 0) {
      throw new OrcaTeamError(
        "ERR_WORKTREE_DIRTY",
        `Managed task worktree "${wt.worktree_id}" (${wt.path}) has uncommitted or untracked changes; commit/merge first or pass --discard-unmerged after explicit user approval.`,
        { worktreeId: wt.worktree_id, path: wt.path, branch: wt.branch, dirty: st.stdout.split("\n").slice(0, 10) }
      );
    }
  }
  const gitCwd = homeIsGit ? homeWorkspace.workspaceRoot : wt.path;
  if (wt.branch && wt.base_branch) {
    const hasBranch = runGitChecked(gitCwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}`]).ok
      || runGitChecked(gitCwd, ["rev-parse", "--verify", "--quiet", wt.branch]).ok;
    const hasBase = runGitChecked(gitCwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${wt.base_branch}`]).ok
      || runGitChecked(gitCwd, ["rev-parse", "--verify", "--quiet", wt.base_branch]).ok;
    if (hasBranch && hasBase) {
      const merged = runGitChecked(gitCwd, ["merge-base", "--is-ancestor", wt.branch, wt.base_branch]);
      if (!merged.ok) {
        throw new OrcaTeamError(
          "ERR_WORKTREE_UNMERGED",
          `Task branch "${wt.branch}" is not merged into "${wt.base_branch}"; merge via Git first or pass --discard-unmerged after explicit user approval.`,
          { worktreeId: wt.worktree_id, branch: wt.branch, baseBranch: wt.base_branch, path: wt.path }
        );
      }
      return { checked: true, merged: true, branch: wt.branch, base_branch: wt.base_branch };
    }
  }
  return { checked: true, merged: null };
}

export function listManagedWorktrees({ runtimeDir } = {}) {
  const roster = readRoster(runtimeDir);
  const items = Object.values(roster?.managed_worktrees || {}).map((wt) => {
    const activeMembers = Object.values(roster?.members || {})
      .filter((m) => m.status === "active" && m.worktree_id === wt.worktree_id)
      .map((m) => ({ member_id: m.member_id, role: m.role, seat_id: m.seat_id, address: m.address }));
    return {
      ...wt,
      active_member_count: activeMembers.length,
      active_members: activeMembers
    };
  });
  return {
    workspace_key: roster?.workspace_key || null,
    tasks: roster?.tasks || {},
    worktrees: items
  };
}

export async function closeManagedWorktree({
  runtimeDir,
  homeDir = os.homedir(),
  orcaClient,
  homeWorkspace,
  caller,
  taskId = null,
  worktreeId = null,
  deleteBranch = false,
  discardUnmerged = false,
  force = false,
  lockOptions = {}
} = {}) {
  if (!taskId && !worktreeId) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "worktree close requires --task <task_id> or --target-worktree <worktree_id>.");
  }

  let targetWt = null;
  let gitCheck = null;
  {
    const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
    try {
      assertRuntimeConsistent(runtimeDir);
      const roster = readRoster(runtimeDir);
      if (!roster) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "Workspace roster is not initialized.");
      }
      assertControlCaller(roster, caller, { action: "roster_manage" });
      const all = Object.values(roster.managed_worktrees || {});
      if (worktreeId) {
        targetWt = resolveManagedWorktree(roster, worktreeId, { activeOnly: false });
      } else {
        const matches = all.filter((w) => w.task_id === taskId && w.status === "active");
        if (matches.length > 1) {
          throw new OrcaTeamError(
            "ERR_WORKTREE_AMBIGUOUS",
            `Task "${taskId}" has multiple active managed worktrees; pass --target-worktree <worktree_id>.`,
            { taskId, worktreeIds: matches.map((m) => m.worktree_id) }
          );
        }
        targetWt = matches[0] || all.find((w) => w.task_id === taskId) || null;
      }
      if (!targetWt) {
        throw new OrcaTeamError(
          "ERR_WORKTREE_NOT_FOUND",
          `No managed task worktree found for ${worktreeId ? `worktree "${worktreeId}"` : `task "${taskId}"`}.`,
          { taskId, worktreeId }
        );
      }
      if (targetWt.status === "closed") {
        return { already_closed: true, worktree: targetWt };
      }

      // Gate 1: Zero active managed members or in-flight handoffs in this worktree
      const blockingMembers = Object.values(roster.members || {}).filter(
        (m) => m.status === "active" && m.worktree_id === targetWt.worktree_id
      );
      const blockingHandoffs = Object.values(roster.seats || {}).filter(
        (s) => s.worktree_id === targetWt.worktree_id && Boolean(s.handoff_id)
      );
      if (blockingMembers.length > 0 || blockingHandoffs.length > 0) {
        throw new OrcaTeamError(
          "ERR_WORKTREE_HAS_ACTIVE_MEMBERS",
          `Cannot close managed worktree "${targetWt.worktree_id}": close all active members in it first (${blockingMembers.map((m) => `${m.member_id}:${m.role}`).join(", ") || "handoff in progress"}).`,
          {
            worktreeId: targetWt.worktree_id,
            activeMembers: blockingMembers.map((m) => ({ member_id: m.member_id, role: m.role, seat_id: m.seat_id })),
            handoffSeats: blockingHandoffs.map((s) => s.seat_id)
          }
        );
      }

      // Gate 2: Clean working tree + branch merged into base_branch (unless --discard-unmerged)
      if (!discardUnmerged) {
        gitCheck = verifyGitSafeToRemove({ wt: targetWt, homeWorkspace });
      } else {
        gitCheck = { checked: false, discarded_unmerged: true };
      }
    } finally {
      lock.release();
    }
  }

  const removeRes = await orcaClient.removeWorktree({
    worktree: targetWt.address_worktree,
    force: Boolean(discardUnmerged || force),
    deleteBranch: Boolean(deleteBranch)
  });

  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    const roster = readRoster(runtimeDir);
    const stored = roster.managed_worktrees?.[targetWt.worktree_id];
    if (stored) {
      stored.status = "closed";
      stored.closed_at = new Date().toISOString();
      stored.discarded_unmerged = Boolean(discardUnmerged);
      stored.deleted_branch = Boolean(deleteBranch);
    }
    const tId = targetWt.task_id;
    if (tId && roster.tasks?.[tId] && roster.tasks[tId].managed_worktree_id === targetWt.worktree_id) {
      const remaining = Object.values(roster.managed_worktrees || {}).find(
        (w) => w.task_id === tId && w.status === "active" && w.worktree_id !== targetWt.worktree_id
      );
      roster.tasks[tId].managed_worktree_id = remaining?.worktree_id || null;
      roster.tasks[tId].updated_at = new Date().toISOString();
    }
    const logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir });
    unregisterWorktreeLink(homeDir, targetWt.worktree_id);
    return withSessionLogWarning({
      closed: true,
      worktree: stored || { ...targetWt, status: "closed" },
      git_verification: gitCheck,
      orca_receipt: removeRes?.result || removeRes || null
    }, logRes);
  } finally {
    lock.release();
  }
}
