import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { loadEffectiveConfig } from "../config/routing.mjs";
import { resolveWorkspacePackId } from "../domain/rounds.mjs";
import { listRoster } from "../domain/roster.mjs";
import { fetchInboundMessageById, replyPacketMail, resolveMailTarget, sendLightMail, sendPacketMail } from "../domain/mail.mjs";
import { mailAddressMatchesRecord } from "../orca/identity.mjs";
import { loadBuiltinPack } from "../packs/registry.mjs";
import { assertNonWriteMail } from "../protocol/light-mail.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { stageEarlyReceipt } from "../protocol/delivery.mjs";
import { readBody, resolveContext } from "./context.mjs";

function mailPack(ctx, homeDir, explicitPackId, roster, selector) {
  const packId = explicitPackId ?? resolveWorkspacePackId({ runtimeDir: ctx.runtimeDir }).packId;
  try {
    if (packId !== null) return loadBuiltinPack(packId);
    return loadEffectiveConfig({ homeDir, workspaceRoot: ctx.workspace.workspaceRoot, allowUninitialized: true }).pack;
  } catch (error) {
    // A sealed address or an exact roster ID needs no role alias. The send still verifies liveness and the claim.
    const members = [roster.secretary, ...roster.seats.map(seat => seat.current_member), ...roster.unmanaged];
    const exact = selector == null || members.some(member => member && (selector === member.member_id ||
      selector === member.seat_id || mailAddressMatchesRecord(selector, member)));
    if (exact) return null;
    throw error;
  }
}

export async function mailCommand({ sub, flags, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, forMail: true });
  const retryRequest = flags["retry-request"];
  if (sub === "stage-early-receipt") {
    const msg = await fetchInboundMessageById({ orcaClient: ctx.orcaClient, callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle, msgId: flags["msg-id"] });
    return stageEarlyReceipt(ctx.runtimeDir, { packetId: flags["packet-id"], preAllocatedMemberId: flags["member-id"],
      senderAddress: msg.from, phase: flags.phase || "accepted", msgId: msg.id, rawBody: msg.body });
  }
  if (sub === "quick-send") {
    const body = readBody(flags);
    assertNonWriteMail(body);
    const roster = await listRoster(ctx);
    const pack = mailPack(ctx, homeDir, flags.pack, roster, flags.to);
    const recipient = resolveMailTarget(roster, flags.to, pack);
    return sendLightMail({ ctx, recipient, body, type: flags.type, subject: flags.subject,
      replyTo: flags["reply-to"], retryRequest });
  }
  if (!flags["packet-file"]) throw new OrcaTeamError("ERR_MISSING_ARG", `mail ${sub} requires --packet-file.`);
  const rawText = fs.readFileSync(flags["packet-file"], "utf8");
  if (sub === "reply") return replyPacketMail({ ctx, rawText, msgId: flags["msg-id"], stage: flags.stage, retryRequest });
  const { header } = parsePacket(rawText);
  const liveRoster = await listRoster(ctx);
  const selector = flags.to === header.to_address ? null : flags.to;
  const pack = mailPack(ctx, homeDir, flags.pack, liveRoster, selector);
  // A sealed handoff address can belong to a frozen member; sendPacketMail verifies that case itself.
  const to = selector == null ? flags.to : resolveMailTarget(liveRoster, selector, pack).address;
  return sendPacketMail({ ctx, liveRoster, pack, rawText, to,
    stage: flags.stage, retryRequest, subject: flags.subject, type: flags.type });
}
