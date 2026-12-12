import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { packetMailOptions, resolveMailTarget, sendPacketMail } from "../domain/mail.mjs";
import { assertFreshWorkerPolicyAllowed } from "../domain/policy.mjs";
import { listRoster, readRoster } from "../domain/roster.mjs";
import { mintPacketId, parsePacket } from "../protocol/packet.mjs";
import { readImmutablePacketSnapshot } from "../protocol/snapshots.mjs";
import { packetConfig, preparePacket, sealPacket } from "./packet.mjs";
import { resolveContext } from "./context.mjs";

function verifySnapshot(existing, record) {
  if (existing && existing.raw_packet !== record.raw_packet) {
    throw new OrcaTeamError("ERR_PACKET_TAMPERED", "This packet ID already has a different immutable dispatch.", {
      packet_id: record.packet_id
    });
  }
}

export async function dispatchCommand({ flags, multi, homeDir, context }) {
  const ctx = context ?? await resolveContext(flags, { homeDir, forMail: true });
  const eff = packetConfig(ctx, homeDir, flags);
  const liveRoster = await listRoster(ctx);
  const packetId = flags["packet-id"] ?? mintPacketId();
  const previous = readImmutablePacketSnapshot(ctx.runtimeDir, packetId);
  const previousHeader = previous ? parsePacket(previous.raw_packet).header : {};
  const selector = flags.to || flags["to-member"] || flags["to-address"] || previousHeader.to_address;
  const target = resolveMailTarget(liveRoster, selector, eff.pack);
  const targetRole = target.role ? normalizeRoleKey(target.role, eff.pack) : null;
  if ((flags["to-address"] && flags["to-address"] !== target.address) ||
      (flags["to-member"] && flags["to-member"] !== target.member_id) ||
      (flags["to-gen"] && Number(flags["to-gen"]) !== target.gen) ||
      (flags.seat && flags.seat !== target.seat_id) ||
      (flags["to-role"] && targetRole && normalizeRoleKey(flags["to-role"], eff.pack) !== targetRole)) {
    throw new OrcaTeamError("ERR_PACKET_RECIPIENT_MISMATCH", "The supplied recipient identifiers do not describe the same current member.");
  }

  const taskId = flags.task || liveRoster.seats.find(seat => seat.seat_id === target.seat_id)?.task_id || target.task_id || null;
  const kind = flags.kind || previousHeader.kind || "dispatch";
  // Check before sealing. Delivery rechecks the same policy under lock.
  if (kind === "dispatch" && !previous && target.member_id) {
    const storedRoster = readRoster(ctx.runtimeDir);
    assertFreshWorkerPolicyAllowed({
      runtimeDir: ctx.runtimeDir,
      roster: storedRoster,
      pack: eff.pack,
      targetMember: storedRoster?.members?.[target.member_id] || target,
      taskId,
      packetId,
      existingDelivery: null
    });
  }
  packetMailOptions({ runtimeDir: ctx.runtimeDir, to: target.address, packetId, kind, subject: flags.subject, type: flags.type });
  // A retry with just the original ID uses the exact sealed bytes, even after a pack switch.
  const intentKeys = ["body", "body-file", "task", "kind", "active-skills-mode", "skill", "require-ack", "path", "orchestration-id", "pack", "round", "continues-packet"];
  let rawText = previous?.raw_packet;
  try {
    if (!previous || intentKeys.some(key => Object.hasOwn(flags, key))) {
      if (flags.body === undefined && flags["body-file"] === undefined) {
        throw new OrcaTeamError("ERR_MISSING_ARG", "A new dispatch requires --body or --body-file.");
      }
      const draftFlags = { ...flags, kind, task: taskId, "packet-id": packetId,
        "to-role": targetRole || flags["to-role"], "to-member": target.member_id || undefined,
        "to-gen": target.gen, "to-address": target.address, seat: target.seat_id };
      const record = preparePacket({ ctx, homeDir, eff, flags: draftFlags, multi });
      verifySnapshot(previous, record);
      if (!previous) {
        try {
          sealPacket(ctx, record);
        } catch (err) {
          if (err.code !== "ERR_ALREADY_EXISTS") throw err;
          verifySnapshot(readImmutablePacketSnapshot(ctx.runtimeDir, packetId), record);
        }
      }
      rawText = record.raw_packet;
    }
    const receipt = await sendPacketMail({ ctx, pack: eff.pack, liveRoster, rawText, to: target.address,
      subject: flags.subject, type: flags.type, retryRequest: flags["retry-request"] });
    return { packet_id: packetId, ...receipt };
  } catch (err) {
    throw new OrcaTeamError(err.code || "ERR_DISPATCH_FAILED", err.message, { ...err.details, packet_id: packetId });
  }
}
