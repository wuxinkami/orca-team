import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { resolveActiveOrchestration } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { listRoster, readRoster, routerBind, routerTakeover, routerTransfer } from "../roster.mjs";
import { ensureKeepaliveDaemonIfEnabled } from "../domain/keepalive.mjs";
import { openConfiguredMembers } from "./open.mjs";
import { SKILL_ROOT, readBody, resolveContext } from "./context.mjs";

export async function routerCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, {
    homeDir,
    forMail: sub === "open" && (flags["forward-text"] !== undefined || flags["forward-file"] !== undefined),
    autoRebindCaller: sub !== "takeover" && sub !== "bind"
  });
  if (sub === "open") {
    const hasTask = flags["forward-text"] !== undefined || flags["forward-file"] !== undefined;
    return openConfiguredMembers({ ctx, homeDir, role: flags.role, requested: multi.candidate || [],
      count: flags.count, lead: flags.lead, taskId: flags.task, routerOpen: true, packId: flags.pack, surface: flags.surface,
      worktreeMode: flags["worktree-mode"] || null, baseBranch: flags["base-branch"] || null,
      branch: flags.branch || null, worktreeName: flags["worktree-name"] || null,
      targetWorktree: flags["target-worktree"] || null, newWorktree: Boolean(flags["new-worktree"]),
      forward: hasTask ? readBody(flags, { textKey: "forward-text", fileKey: "forward-file" }) : undefined });
  }
  if (sub === "bind") {
    const eff = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: false });
    const orch = resolveActiveOrchestration({
      homeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      id: eff.active_orchestration || eff.active_pack || "default",
      disabledOrchestrations: eff.disabled_orchestrations || []
    });
    result = routerBind({ runtimeDir: ctx.runtimeDir, workspace: ctx.workspace, caller: ctx.caller, orchestration: orch,
      packId: eff.active_pack, packSource: ["round", "cli"].includes(eff.active_pack_source) ? "round" : "config",
      title: flags.title || null, homeDir });
  } else if (sub === "takeover") {
    result = await routerTakeover({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      orcaClient: ctx.orcaClient,
      workspace: ctx.workspace,
      caller: ctx.caller,
      approvalRef: flags["approval-ref"]
    });
  } else if (sub === "transfer") {
    const targetAddr = flags["to-address"];
    const listed = await listRoster({ runtimeDir: ctx.runtimeDir, orcaClient: ctx.orcaClient, workspace: ctx.workspace });
    const targetSession = listed.unmanaged.find((u) => u.address === targetAddr) ||
      Object.values(readRoster(ctx.runtimeDir)?.members || {}).find((m) => m.address === targetAddr && m.status === "active");
    if (!targetSession) {
      throw new OrcaTeamError("ERR_INVALID_TARGET", `Target session "${targetAddr}" not verified in this workspace.`);
    }
    result = routerTransfer({
      homeDir,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      toSession: {
        address: targetSession.address,
        surface: targetSession.surface,
        agent: targetSession.agent,
        sessionRef: targetSession.session_ref
      },
      handoffId: flags["handoff-id"],
      approvalRef: flags["approval-ref"]
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown router subcommand "${sub}".`);
  }
  const keepaliveDaemon = await ensureKeepaliveDaemonIfEnabled({
    cliScriptPath: path.join(SKILL_ROOT, "scripts", "orca-team.mjs"),
    homeDir,
    workspaceRoot: ctx.workspace?.workspaceRoot || null,
    role: "router"
  });
  if (keepaliveDaemon && keepaliveDaemon.action !== "disabled" && keepaliveDaemon.action !== "disabled_by_env" && keepaliveDaemon.action !== "role_not_monitored") {
    return { ...result, keepalive_daemon: keepaliveDaemon };
  }
  return result;
}
