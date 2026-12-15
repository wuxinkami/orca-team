import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { loadEffectiveConfig } from "../config/routing.mjs";
import { resolveWorkspacePackId } from "../domain/rounds.mjs";
import { getPackKickoffConfirmation } from "../domain/kickoff.mjs";
import { listRoster } from "../domain/roster.mjs";
import { fetchInboundMessageById, replyPacketMail, resolveMailTarget, sendLightMail, sendPacketMail } from "../domain/mail.mjs";
import { mailAddressMatchesRecord } from "../orca/identity.mjs";
import { loadPackForPreview } from "../packs/registry.mjs";
import { assertNoReceiptHeaders } from "../protocol/light-mail.mjs";
import { parsePacket } from "../protocol/packet.mjs";
import { resolveRecipientSkills } from "../protocol/skills.mjs";
import { composeMailEnvelope, resolveSenderActor } from "../protocol/envelope.mjs";
import { stageEarlyReceipt } from "../protocol/delivery.mjs";
import { readRoster } from "../roster.mjs";
import { readBody, resolveContext } from "./context.mjs";

function mailPack(ctx, homeDir, explicitPackId, roster, selector) {
  const packId = explicitPackId ?? resolveWorkspacePackId({ runtimeDir: ctx.runtimeDir }).packId;
  try {
    if (packId !== null) return loadPackForPreview(packId, { homeDir, workspaceRoot: ctx.workspace.workspaceRoot });
    return loadEffectiveConfig({ homeDir, workspaceRoot: ctx.workspace.workspaceRoot, allowUninitialized: true }).pack;
  } catch (error) {
    // A sealed address or an exact roster ID needs no role alias. The send still verifies liveness.
    const members = [roster.router, ...roster.seats.map(seat => seat.current_member), ...roster.unmanaged];
    const exact = selector == null || members.some(member => member && (selector === member.member_id ||
      selector === member.seat_id || mailAddressMatchesRecord(selector, member)));
    if (exact) return null;
    throw error;
  }
}

export async function mailCommand({ sub, flags, multi = {}, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, forMail: true });
  const retryRequest = flags["retry-request"];
  if (sub === "stage-early-receipt") {
    const msg = await fetchInboundMessageById({ orcaClient: ctx.orcaClient, callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle, msgId: flags["msg-id"] });
    return stageEarlyReceipt(ctx.runtimeDir, { packetId: flags["packet-id"], preAllocatedMemberId: flags["member-id"],
      senderAddress: msg.from, phase: flags.phase || "accepted", msgId: msg.id, rawBody: msg.body });
  }
  if (sub === "quick-send") {
    const rawBody = readBody(flags);
    assertNoReceiptHeaders(rawBody);
    const liveRoster = await listRoster(ctx);
    const pack = mailPack(ctx, homeDir, flags.pack, liveRoster, flags.to);
    const recipient = resolveMailTarget(liveRoster, flags.to, pack);
    const storedRoster = readRoster(ctx.runtimeDir);
    const senderActor = resolveSenderActor(storedRoster, ctx.caller);
    const recipientIsRouter = Boolean(
      storedRoster?.router && mailAddressMatchesRecord(recipient.address, storedRoster.router)
    );
    const verifiedRecipientRole = recipientIsRouter ? "router" : (recipient.role || null);
    const extraSkills = multi.skill || [];
    const skillResolution = extraSkills.length > 0
      ? resolveRecipientSkills({
          agent: recipient.agent || null,
          recipientRole: verifiedRecipientRole,
          homeDir,
          workspaceRoot: ctx.workspace.workspaceRoot,
          roleDefaults: [],
          mode: "replace",
          extraSkills
        })
      : { effective_skills: [], entries: [] };
    const recipientSeat = recipient.seat_id ? storedRoster?.seats?.[recipient.seat_id] : null;
    const recipientPackId = recipientSeat?.pack_id || recipient.pack_id || pack?.pack_id || storedRoster?.active_orchestration?.id || "default";
    let recipientPack = pack;
    if (!recipientPack || recipientPack.pack_id !== recipientPackId) {
      try {
        recipientPack = loadPackForPreview(recipientPackId, { homeDir, workspaceRoot: ctx.workspace.workspaceRoot });
      } catch {
        recipientPack = pack;
      }
    }
    const recipientPackConf = getPackKickoffConfirmation(storedRoster, recipientPackId);
    let freshWorkerPerTask = recipientPackConf?.fresh_worker_per_task;
    if (freshWorkerPerTask === undefined) {
      freshWorkerPerTask = storedRoster?.active_worker_policies?.[recipientPackId]?.fresh_worker_per_task;
    }
    if (freshWorkerPerTask === undefined) {
      try {
        freshWorkerPerTask = loadEffectiveConfig({ homeDir, workspaceRoot: ctx.workspace.workspaceRoot, packId: recipientPackId, allowUninitialized: true }).fresh_worker_per_task;
      } catch {
        freshWorkerPerTask = false;
      }
    }
    const wrappedBody = composeMailEnvelope({
      sender: senderActor,
      recipient: {
        role: verifiedRecipientRole || "unmanaged",
        display_name: recipientIsRouter ? "router" : (recipient.display_name || recipient.role || "未受管会话"),
        member_id: recipient.member_id || null,
        gen: recipient.gen ?? null,
        address: recipient.address,
        seat_role_tier: recipientSeat?.seat_role_tier || null
      },
      workspaceRoot: ctx.workspace.workspaceRoot,
      pack: recipientPack,
      kind: "light",
      skillEntries: skillResolution.entries,
      freshWorkerPerTask: Boolean(freshWorkerPerTask),
      replyToAddress: ctx.caller.address,
      body: rawBody
    });
    return sendLightMail({ ctx, recipient, body: wrappedBody, type: flags.type, subject: flags.subject,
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
