import { OrcaTeamError } from "../errors.mjs";
import { resolveActiveOrchestration } from "../config.mjs";
import { workspaceConfig } from "./round.mjs";
import { listRoster, readRoster, secretaryBind, secretaryTakeover, secretaryTransfer } from "../roster.mjs";
import { openConfiguredMembers } from "./open.mjs";
import { readBody, resolveContext } from "./context.mjs";

export async function secretaryCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, forMail: sub === "open" && (flags["forward-text"] !== undefined || flags["forward-file"] !== undefined) });
  if (sub === "open") {
    const hasTask = flags["forward-text"] !== undefined || flags["forward-file"] !== undefined;
    return openConfiguredMembers({ ctx, homeDir, role: flags.role, requested: multi.candidate || [],
      count: flags.count, lead: flags.lead, taskId: flags.task, secretaryOpen: true, packId: flags.pack, surface: flags.surface,
      forward: hasTask ? readBody(flags, { textKey: "forward-text", fileKey: "forward-file" }) : undefined });
  }
  if (sub === "bind") {
    let orch = null;
    const eff = workspaceConfig(ctx, homeDir, flags.pack, { allowUninitialized: true });
    if (eff.initialized || flags.pack !== undefined) {
      // Never swallow disabled/missing orchestration errors once configuration is initialized!
      orch = resolveActiveOrchestration({
        homeDir,
        workspaceRoot: ctx.workspace.workspaceRoot,
        id: eff.active_orchestration || "default",
        disabledOrchestrations: eff.disabled_orchestrations || []
      });
    }
    result = secretaryBind({ runtimeDir: ctx.runtimeDir, workspace: ctx.workspace, caller: ctx.caller, orchestration: orch,
      packId: eff.active_pack, packSource: ["round", "cli"].includes(eff.active_pack_source) ? "round" : "config",
      title: flags.title || null, homeDir });
  } else if (sub === "takeover") {
    result = await secretaryTakeover({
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
    result = secretaryTransfer({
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
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown secretary subcommand "${sub}".`);
  }
  return result;
}
