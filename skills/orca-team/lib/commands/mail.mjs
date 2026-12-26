import fs from "node:fs";
import { OrcaTeamError } from "../core/errors.mjs";
import { loadEffectiveConfig } from "../config/routing.mjs";
import { resolveWorkspacePackId } from "../domain/rounds.mjs";
import { getPackKickoffConfirmation } from "../domain/kickoff.mjs";
import { listRoster } from "../domain/roster.mjs";
import {
  fetchInboundMessageById,
  listCallerMailInbox,
  replyPacketMail,
  resolveMailTarget,
  sendLightMail,
  sendPacketMail,
  showCallerMailMessage
} from "../domain/mail.mjs";
import { autoSyncAndRebindTeamFromHost, captureRosterFingerprints } from "../domain/session-binding.mjs";
import { getActiveManagedWorktrees, managedWorktreeToWorkspaceObject } from "../domain/worktrees.mjs";
import { fetchHostLists, uniqueWorkspaces } from "../orca/host-lists.mjs";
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
    return loadEffectiveConfig({ homeDir, workspaceRoot: ctx.workspace.workspaceRoot, allowUninitialized: true, runtimeDir: ctx.runtimeDir }).pack;
  } catch (error) {
    // A sealed address or an exact roster ID needs no role alias. The send still verifies liveness.
    const members = [roster.router, ...roster.seats.map(seat => seat.current_member), ...roster.unmanaged];
    const exact = selector == null || members.some(member => member && (selector === member.member_id ||
      selector === member.seat_id || mailAddressMatchesRecord(selector, member)));
    if (exact) return null;
    throw error;
  }
}

function bareOrcaId(value) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/^orca_session_id:/, "").trim();
  return clean || null;
}

function recipientHasResumedUnmanagedSibling(liveRoster, recipient) {
  const targetOrca = bareOrcaId(recipient?.orca_session_id);
  if (!targetOrca || !Array.isArray(liveRoster?.unmanaged)) return false;
  return liveRoster.unmanaged.some(
    (u) =>
      u &&
      u.surface === "terminal" &&
      u.deliverable !== false &&
      u.address &&
      u.address !== recipient.address &&
      bareOrcaId(u.orca_session_id) === targetOrca
  );
}

async function tryAutoRebindForTeam({ ctx, homeDir }) {
  if (!ctx?.orcaClient || !ctx?.workspace) return null;
  const stored = readRoster(ctx.runtimeDir);
  if (!stored) return null;
  const expectedFingerprints = captureRosterFingerprints(stored);
  const teamWorkspaces = uniqueWorkspaces([
    ctx.workspace,
    ...getActiveManagedWorktrees(stored).map((wt) => managedWorktreeToWorkspaceObject(wt, ctx.workspace))
  ]);
  const { terminals, agents } = await fetchHostLists({ orcaClient: ctx.orcaClient, workspaces: teamWorkspaces, fresh: true });
  return autoSyncAndRebindTeamFromHost({
    runtimeDir: ctx.runtimeDir,
    workspace: ctx.workspace,
    orcaClient: ctx.orcaClient,
    terminals,
    agents,
    expectedFingerprints,
    homeDir,
    allowRebind: true,
    allowRename: true
  });
}

async function resolveTargetWithAutoRebind({ ctx, liveRoster, selector, pack, homeDir }) {
  try {
    const recipient = resolveMailTarget(liveRoster, selector, pack);
    // Even if old handle stayed open (e.g. router or member dropped back to plain bash shell),
    // sync before accepting the stale handle whenever a live unmanaged tab carries the same Orca session!
    if (recipientHasResumedUnmanagedSibling(liveRoster, recipient)) {
      try {
        const syncRes = await tryAutoRebindForTeam({ ctx, homeDir });
        if (syncRes && syncRes.rebound.length > 0) {
          const refreshedRoster = await listRoster(ctx);
          return { recipient: resolveMailTarget(refreshedRoster, selector, pack), liveRoster: refreshedRoster };
        }
      } catch {
        // Best-effort sync; fall back to originally resolved live recipient if sync fails or is blocked.
      }
    }
    return { recipient, liveRoster };
  } catch (err) {
    if (err?.code !== "ERR_RECIPIENT_NOT_DELIVERABLE" || !ctx?.orcaClient || !ctx?.workspace) {
      throw err;
    }
    let syncRes = null;
    try {
      syncRes = await tryAutoRebindForTeam({ ctx, homeDir });
    } catch {
      throw err;
    }
    if (!syncRes || syncRes.rebound.length === 0) throw err;
    const refreshedRoster = await listRoster(ctx);
    return { recipient: resolveMailTarget(refreshedRoster, selector, pack), liveRoster: refreshedRoster };
  }
}

export async function mailCommand({ sub, flags, multi = {}, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, forMail: true });
  const retryRequest = flags["retry-request"];
  if (sub === "inbox") {
    return listCallerMailInbox({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      limit: flags.limit !== undefined ? flags.limit : 10,
      packetId: flags["packet-id"] || null,
      unreadOnly: Boolean(flags.unread)
    });
  }
  if (sub === "show") {
    return showCallerMailMessage({
      orcaClient: ctx.orcaClient,
      callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle || null,
      msgId: flags["msg-id"]
    });
  }
  if (sub === "stage-early-receipt") {
    const msg = await fetchInboundMessageById({ orcaClient: ctx.orcaClient, callerAddress: ctx.caller.address,
      callerTerminalHandle: ctx.caller.terminalHandle, msgId: flags["msg-id"] });
    return stageEarlyReceipt(ctx.runtimeDir, { packetId: flags["packet-id"], preAllocatedMemberId: flags["member-id"],
      senderAddress: msg.from, phase: flags.phase || "accepted", msgId: msg.id, rawBody: msg.body });
  }
  if (sub === "quick-send") {
    const rawBody = readBody(flags);
    assertNoReceiptHeaders(rawBody);
    const initialRoster = await listRoster(ctx);
    const pack = mailPack(ctx, homeDir, flags.pack, initialRoster, flags.to);
    const { recipient } = await resolveTargetWithAutoRebind({
      ctx,
      liveRoster: initialRoster,
      selector: flags.to,
      pack,
      homeDir
    });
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
    let freshWorkerPerTask;
    try {
      const targetEff = loadEffectiveConfig({
        homeDir,
        workspaceRoot: ctx.workspace.workspaceRoot,
        packId: recipientPackId,
        allowUninitialized: true,
        runtimeDir: ctx.runtimeDir
      });
      if (typeof targetEff?.fresh_worker_per_task === "boolean" && (targetEff.sources?.runtime || targetEff.initialized)) {
        freshWorkerPerTask = targetEff.fresh_worker_per_task;
      }
    } catch {
      freshWorkerPerTask = undefined;
    }
    if (freshWorkerPerTask === undefined) {
      const recipientPackConf = getPackKickoffConfirmation(storedRoster, recipientPackId);
      freshWorkerPerTask = recipientPackConf?.fresh_worker_per_task;
    }
    if (freshWorkerPerTask === undefined) {
      freshWorkerPerTask = storedRoster?.active_worker_policies?.[recipientPackId]?.fresh_worker_per_task ?? false;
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
  const initialRoster = await listRoster(ctx);
  const selector = flags.to === header.to_address ? null : flags.to;
  const pack = mailPack(ctx, homeDir, flags.pack, initialRoster, selector);
  // A sealed handoff address can belong to a frozen member; sendPacketMail verifies that case itself.
  let liveRoster = initialRoster;
  let to = flags.to;
  if (selector != null) {
    const resolved = await resolveTargetWithAutoRebind({ ctx, liveRoster, selector, pack, homeDir });
    liveRoster = resolved.liveRoster;
    to = resolved.recipient.address;
  }
  return sendPacketMail({ ctx, liveRoster, pack, rawText, to,
    stage: flags.stage, retryRequest, subject: flags.subject, type: flags.type });
}
