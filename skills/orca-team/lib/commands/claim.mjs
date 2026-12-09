import { callerSeatPackId, workspaceConfig } from "./round.mjs";
import { OrcaTeamError } from "../errors.mjs";
import { inspectTerminalInstance } from "../roster.mjs";
import { acquireWriteClaim, checkWritePermission, readWriteClaims, recordVerifiedReceipt, releaseWriteClaim } from "../write-claims.mjs";
import { fetchInboundMessageById } from "../packet.mjs";
import { resolveContext } from "./context.mjs";

export async function claimCommand({ sub, flags, multi, homeDir, context }) {
  let result;
  const ctx = context ?? await resolveContext(flags, { homeDir, requireCaller: sub !== "list" });
  if (sub === "list") {
    result = readWriteClaims(ctx.runtimeDir);
  } else if (sub === "acquire") {
    const packId = flags.pack ?? callerSeatPackId(ctx);
    const { pack } = workspaceConfig(ctx, homeDir, packId, { allowUninitialized: false });
    result = acquireWriteClaim({
      runtimeDir: ctx.runtimeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      caller: ctx.caller,
      packetId: flags["packet-id"],
      to: flags.to,
      pack, scopeKind: flags["scope-kind"],
      taskId: flags.task || null,
      paths: multi.path || []
    });
  } else if (sub === "check") {
    result = checkWritePermission({
      runtimeDir: ctx.runtimeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      caller: ctx.caller,
      packetId: flags["packet-id"],
      paths: multi.path || []
    });
  } else if (sub === "release" || sub === "record-receipt") {
    const targetClaim = readWriteClaims(ctx.runtimeDir).claims?.[flags["packet-id"]];
    const packId = flags.pack ?? targetClaim?.pack_id;
    let pack = null;
    let packUnavailable = false;
    try {
      pack = workspaceConfig(ctx, homeDir, packId, { allowUninitialized: false }).pack;
    } catch {
      pack = null;
      packUnavailable = true;
    }
    const verifiedMessage = (sub === "record-receipt" || flags["evidence-msg-id"]) ? await fetchInboundMessageById({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: flags["evidence-msg-id"]
    }) : null;
    let liveRecipientInstance = null;
    if (targetClaim?.recipient_terminal_handle) {
      try {
        liveRecipientInstance = await inspectTerminalInstance(ctx.orcaClient, targetClaim.recipient_terminal_handle, ctx.workspace);
      } catch {
        liveRecipientInstance = null;
      }
    }
    const operation = sub === "release" ? releaseWriteClaim : recordVerifiedReceipt;
    result = operation({
      pack,
      packUnavailable,
      runtimeDir: ctx.runtimeDir,
      caller: ctx.caller,
      packetId: flags["packet-id"],
      reason: flags.reason,
      evidenceMsgId: flags["evidence-msg-id"],
      verifiedMessage,
      liveRecipientInstance
    });
  } else {
    throw new OrcaTeamError("ERR_UNKNOWN_COMMAND", `Unknown claim subcommand "${sub}".`);
  }
  return result;
}
