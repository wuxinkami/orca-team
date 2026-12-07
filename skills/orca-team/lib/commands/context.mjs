import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { fileURLToPath } from "node:url";
import { createOrcaClient, resolveOrcaCli } from "../orca-cli.mjs";
import { loadHostConfig } from "../config.mjs";
import { getRuntimeDir, resolveWorkspaceLive, verifyLiveCaller } from "../workspace.mjs";

export function getClient(homeDir, { forMail = false } = {}) {
  const hostConfig = loadHostConfig({ homeDir });
  const resolved = resolveOrcaCli({ hostConfig, forMail });
  return createOrcaClient({ command: resolved.command, source: resolved.source });
}

export async function resolveContext(flags, { homeDir, forMail = false, requireCaller = true } = {}) {
  const orcaClient = getClient(homeDir, { forMail });
  const workspace = await resolveWorkspaceLive({
    orcaClient,
    workspacePath: flags.workspace || null,
    repoId: flags["repo-id"] || null,
    worktreeAddress: flags.worktree || null,
    requireMainWorktree: Boolean(flags["main-worktree"])
  });
  const runtimeDir = getRuntimeDir(workspace.key, { homeDir });
  let caller = null;
  if (requireCaller) {
    caller = await verifyLiveCaller({
      orcaClient,
      expectedWorktreeId: workspace.worktreeId,
      expectedWorktree: workspace.address.worktree,
      expectedWorkspaceRoot: workspace.workspaceRoot,
      expectedHostId: workspace.hostId,
      expectedEnvironment: workspace.address.environment
    });
  }
  return { orcaClient, workspace, runtimeDir, caller };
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
