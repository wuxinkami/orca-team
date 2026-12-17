import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { fileURLToPath } from "node:url";
import { createOrcaClient, resolveOrcaCli } from "../orca-cli.mjs";
import { loadHostConfig } from "../config.mjs";
import { getRuntimeDir, resolveWorkspaceLive, verifyLiveCaller } from "../workspace.mjs";
import { readRoster } from "../runtime/roster-store.mjs";
import { autoBindOrRebindCaller } from "../domain/session-binding.mjs";
import { getActiveManagedWorktrees, lookupHomeForWorktree, managedWorktreeToWorkspaceObject } from "../domain/worktrees.mjs";

export function getClient(homeDir, { forMail = false } = {}) {
  const hostConfig = loadHostConfig({ homeDir });
  const resolved = resolveOrcaCli({ hostConfig, forMail });
  return createOrcaClient({ command: resolved.command, source: resolved.source });
}

export async function resolveContext(flags, { homeDir, forMail = false, requireCaller = true, autoRebindCaller = true } = {}) {
  const orcaClient = getClient(homeDir, { forMail });
  const physicalWorkspace = await resolveWorkspaceLive({
    orcaClient,
    workspacePath: flags.workspace || null,
    repoId: flags["repo-id"] || null,
    worktreeAddress: flags.worktree || null,
    requireMainWorktree: Boolean(flags["main-worktree"])
  });

  // ADR 0007 Federation: if caller runs inside a Managed Task Worktree, transparently resolve back to its Home Workspace Team!
  let workspace = physicalWorkspace;
  const link = lookupHomeForWorktree(homeDir, {
    worktreeId: physicalWorkspace.worktreeId,
    worktreeAddress: physicalWorkspace.address?.worktree || null,
    workspacePath: physicalWorkspace.workspaceRoot
  });
  if (link && link.home_workspace_key && link.home_workspace_key !== physicalWorkspace.key) {
    try {
      workspace = await resolveWorkspaceLive({
        orcaClient,
        worktreeId: link.home_worktree_id || null,
        worktreeAddress: link.home_worktree_address || null,
        workspacePath: link.home_workspace_root || null
      });
    } catch {
      workspace = {
        key: link.home_workspace_key,
        workspaceType: "worktree",
        worktreeId: link.home_worktree_id || null,
        repoId: physicalWorkspace.repoId || null,
        hostId: physicalWorkspace.hostId || null,
        workspaceRoot: link.home_workspace_root || physicalWorkspace.workspaceRoot,
        address: {
          environment: physicalWorkspace.address?.environment || null,
          worktree: link.home_worktree_address || (link.home_worktree_id ? `id:${link.home_worktree_id}` : physicalWorkspace.address?.worktree)
        }
      };
    }
  }

  const runtimeDir = getRuntimeDir(workspace.key, { homeDir });
  const storedRoster = readRoster(runtimeDir);
  const activeManaged = getActiveManagedWorktrees(storedRoster);
  const allowedWorkspaces = [workspace, ...activeManaged.map(wt => managedWorktreeToWorkspaceObject(wt, workspace))];

  let caller = null;
  if (requireCaller) {
    caller = await verifyLiveCaller({
      orcaClient,
      expectedWorktreeId: workspace.worktreeId,
      expectedWorktree: workspace.address.worktree,
      expectedWorkspaceRoot: workspace.workspaceRoot,
      expectedHostId: workspace.hostId,
      expectedEnvironment: workspace.address.environment,
      allowedWorkspaces
    });
    if (storedRoster) {
      try {
        await autoBindOrRebindCaller({
          runtimeDir,
          workspace,
          callerWorkspace: physicalWorkspace,
          caller,
          orcaClient,
          allowRebind: Boolean(autoRebindCaller),
          homeDir
        });
      } catch {
        // Never break a caller command if opportunistic session pin/rebind hits transient lock contention.
      }
    }
  }
  return {
    orcaClient,
    workspace,
    callerWorkspace: physicalWorkspace,
    managedWorktrees: activeManaged,
    runtimeDir,
    caller
  };
}

export const SKILL_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function readBody(flags, { textKey = "body", fileKey = "body-file", required = true } = {}) {
  const hasText = flags[textKey] !== undefined;
  const hasFile = flags[fileKey] !== undefined;
  if ((hasText && hasFile) || (required && !hasText && !hasFile)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Specify exactly one of --${textKey} and --${fileKey}.`);
  }
  return hasFile ? fs.readFileSync(flags[fileKey], "utf8") : flags[textKey] ?? "";
}
