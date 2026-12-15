import fs from "node:fs";
import { OrcaTeamError } from "../errors.mjs";
import { assertControlCaller, readRoster } from "../roster.mjs";
import {
  closeAutoOpenedWorktreeTerminals,
  closeManagedWorktree,
  listManagedWorktrees
} from "../domain/worktrees.mjs";
import { resolveContext } from "./context.mjs";

function parseBoundWorktreeApprovalRef(rawRef) {
  const tokens = {};
  for (const part of String(rawRef || "").split(/[;,\s]+/).map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      tokens[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    }
  }
  return tokens;
}

export async function worktreeCommand({ sub, flags, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: sub !== "list" });
  if (sub === "list") {
    return listManagedWorktrees({ runtimeDir: ctx.runtimeDir });
  }
  if (sub === "close") {
    return closeManagedWorktree({
      runtimeDir: ctx.runtimeDir,
      homeDir,
      orcaClient: ctx.orcaClient,
      homeWorkspace: ctx.workspace,
      caller: ctx.caller,
      taskId: flags.task || null,
      worktreeId: flags["target-worktree"] || null,
      deleteBranch: Boolean(flags["delete-branch"]),
      discardUnmerged: Boolean(flags["discard-unmerged"]),
      force: Boolean(flags.force)
    });
  }
  if (sub === "create") {
    const roster = readRoster(ctx.runtimeDir);
    assertControlCaller(roster, ctx.caller, { action: "roster_manage" });
    const reqBranch = flags.branch || null;
    const reqBase = flags["base-branch"] || null;
    const reqNoParent = Boolean(flags["no-parent"]);
    const reqParentWt = flags["parent-worktree"] || null;

    // Verify per-case user approval binds EXACTLY to repo, name, branch, base_branch, AND parent mode!
    if (flags["approval-file"]) {
      const approval = JSON.parse(fs.readFileSync(flags["approval-file"], "utf8"));
      if (
        approval?.approved_by_user !== true ||
        approval.repo !== flags.repo ||
        approval.name !== flags.name ||
        (approval.branch || null) !== reqBranch ||
        (approval.base_branch || null) !== reqBase ||
        Boolean(approval.no_parent) !== reqNoParent ||
        (approval.parent_worktree || null) !== reqParentWt
      ) {
        throw new OrcaTeamError(
          "ERR_APPROVAL_TARGET_MISMATCH",
          "Per-case worktree approval record does not match target repo, workspace name, branch, base_branch, or parent mode."
        );
      }
    } else if (flags["approval-ref"]) {
      const tokens = parseBoundWorktreeApprovalRef(flags["approval-ref"]);
      const expectedParent = reqNoParent ? "none" : reqParentWt;
      const branchOk = reqBranch ? tokens.branch === reqBranch : !tokens.branch;
      const baseOk = reqBase ? tokens.base === reqBase : !tokens.base;
      if (
        tokens.repo !== flags.repo ||
        tokens.name !== flags.name ||
        !branchOk ||
        !baseOk ||
        tokens.parent !== expectedParent
      ) {
        throw new OrcaTeamError(
          "ERR_APPROVAL_TARGET_MISMATCH",
          `--approval-ref must bind exact key=value tokens: repo=${flags.repo};name=${flags.name}${reqBranch ? `;branch=${reqBranch}` : ""}${reqBase ? `;base=${reqBase}` : ""};parent=${expectedParent} (or pass --approval-file).`
        );
      }
    } else {
      throw new OrcaTeamError("ERR_MISSING_APPROVAL", "worktree create requires per-case user approval (--approval-file or structured --approval-ref).");
    }

    result = await ctx.orcaClient.createWorktree({
      repoId: flags.repo,
      name: flags.name,
      branch: flags.branch || undefined,
      baseBranch: flags["base-branch"] || undefined,
      noParent: Boolean(flags["no-parent"]),
      parentWorktree: flags["parent-worktree"] || undefined,
      retryRequest: flags["retry-request"] || undefined
    });
    if (result?.ok !== false) {
      const raw = result?.result?.worktree || result?.result || {};
      const wtId = raw.worktreeId || raw.id || null;
      const wtSelector = raw.address?.worktree || (wtId ? `id:${wtId}` : null);
      if (wtSelector) {
        await closeAutoOpenedWorktreeTerminals(ctx.orcaClient, {
          worktree: wtSelector,
          environment: raw.address?.environment || ctx.workspace?.address?.environment || undefined
        });
      }
    }
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown worktree subcommand "${sub}".`);
  }
  return result;
}
