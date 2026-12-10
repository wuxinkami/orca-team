import { OrcaTeamError } from "../core/errors.mjs";
import { normalizeWorkspacePath } from "../core/paths.mjs";
import { normalizeRoleKey } from "../config/routing.mjs";
import { acquireWriteClaim, readWriteClaims } from "../domain/claims.mjs";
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
  const workspaceRoot = ctx.workspace.workspaceRoot;
  const eff = packetConfig(ctx, homeDir, flags);
  const liveRoster = await listRoster(ctx);
  const packetId = flags["packet-id"] ?? flags["write-claim-id"] ?? mintPacketId();
  if (flags["write-claim-id"] && flags["write-claim-id"] !== packetId) {
    throw new OrcaTeamError("ERR_CLAIM_PACKET_MISMATCH", "A dispatch can only use its own write claim.");
  }
  const previous = readImmutablePacketSnapshot(ctx.runtimeDir, packetId);
  const previousHeader = previous ? parsePacket(previous.raw_packet).header : {};
  const claim = readWriteClaims(ctx.runtimeDir).claims[packetId];
  const selector = flags.to || flags["to-member"] || flags["to-address"] || claim?.recipient_address || previousHeader.to_address;
  const target = resolveMailTarget(liveRoster, selector, eff.pack);
  const targetRole = target.role ? normalizeRoleKey(target.role, eff.pack) : null;
  if ((flags["to-address"] && flags["to-address"] !== target.address) ||
      (flags["to-member"] && flags["to-member"] !== target.member_id) ||
      (flags["to-gen"] && Number(flags["to-gen"]) !== target.gen) ||
      (flags.seat && flags.seat !== target.seat_id) ||
      (flags["to-role"] && targetRole && normalizeRoleKey(flags["to-role"], eff.pack) !== targetRole)) {
    throw new OrcaTeamError("ERR_PACKET_RECIPIENT_MISMATCH", "The supplied recipient identifiers do not describe the same current member.");
  }

  const paths = [...(multi.path || []), ...(multi["write-scope"] || [])];
  const targetWorktreeRoot = target.worktree_path || liveRoster.seats.find(seat => seat.seat_id === target.seat_id)?.worktree_path || workspaceRoot;
  const normalized = [...new Set(paths.map(entry => normalizeWorkspacePath(entry, { workspaceRoot: targetWorktreeRoot })))].sort();
  const taskId = flags.task || claim?.task_id || liveRoster.seats.find(seat => seat.seat_id === target.seat_id)?.task_id || target.task_id || null;
  const kind = flags.kind || previousHeader.kind || "dispatch";
  // Pre-check fresh_worker_per_task before sealing an unused snapshot (authoritative lock-internal checks ALSO run in acquireWriteClaim & beginLockedMailDelivery).
  if (kind === "dispatch" && !previous && target.member_id) {
    const storedRoster = readRoster(ctx.runtimeDir);
    assertFreshWorkerPolicyAllowed({
      runtimeDir: ctx.runtimeDir,
      roster: storedRoster,
      claimsDoc: readWriteClaims(ctx.runtimeDir),
      pack: eff.pack,
      targetMember: storedRoster?.members?.[target.member_id] || target,
      taskId,
      packetId,
      existingClaim: claim || null,
      existingDelivery: null
    });
  }
  packetMailOptions({ runtimeDir: ctx.runtimeDir, to: target.address, packetId, kind, subject: flags.subject, type: flags.type });
  if (flags["write-claim-id"] && !claim && !normalized.length) throw new OrcaTeamError("ERR_CLAIM_NOT_ACTIVE", "The named write claim does not exist.");
  if (kind !== "dispatch" && (claim || normalized.length)) throw new OrcaTeamError("ERR_INVALID_PACKET_KIND", "Only a dispatch may issue a write claim.");
  if (claim && (claim.status !== "active" || claim.recipient_address !== target.address || claim.task_id !== taskId)) {
    throw new OrcaTeamError("ERR_CLAIM_PACKET_MISMATCH", "The existing write claim no longer matches this dispatch.");
  }
  // A retry with just the original ID uses the exact sealed bytes, even after a pack switch.
  const intentKeys = ["body", "body-file", "task", "kind", "active-skills-mode", "skill", "require-ack", "path", "write-scope", "orchestration-id", "pack", "round", "continues-packet"];
  let rawText = previous?.raw_packet;
  try {
    if (!previous || intentKeys.some(key => Object.hasOwn(flags, key))) {
      if (flags.body === undefined && flags["body-file"] === undefined) {
        throw new OrcaTeamError("ERR_MISSING_ARG", "A new dispatch requires --body or --body-file.");
      }
      const draftFlags = { ...flags, kind, task: taskId, "packet-id": packetId,
        "to-role": targetRole || flags["to-role"], "to-member": target.member_id || undefined,
        "to-gen": target.gen, "to-address": target.address, seat: target.seat_id,
        "write-claim-id": normalized.length || claim ? packetId : undefined };
      const record = preparePacket({ ctx, homeDir, eff, flags: draftFlags, claimRef: claim,
        multi: { ...multi, "write-scope": normalized.length ? normalized : claim?.paths } });
      verifySnapshot(previous, record);
      if (normalized.length) {
        acquireWriteClaim({ ...ctx, workspaceRoot, packetId, taskId, to: target.member_id || target.address,
          unmanagedSessionRef: target.session_ref, paths: normalized, pack: eff.pack, scopeKind: flags["scope-kind"] });
      }
      if (!previous) {
        try {
          sealPacket(ctx, eff.pack, record);
        } catch (err) {
          if (err.code !== "ERR_ALREADY_EXISTS") throw err;
          verifySnapshot(readImmutablePacketSnapshot(ctx.runtimeDir, packetId), record);
        }
      }
      rawText = record.raw_packet;
    }
    const receipt = await sendPacketMail({ ctx, pack: eff.pack, liveRoster, rawText, to: target.address,
      subject: flags.subject, type: flags.type, retryRequest: flags["retry-request"] });
    return { packet_id: packetId, write_claim_id: parsePacket(rawText).header.write_claim_id ?? null, ...receipt };
  } catch (err) {
    // Do not free a live writer's reservation on uncertain delivery. The same ID can resume it.
    throw new OrcaTeamError(err.code || "ERR_DISPATCH_FAILED", err.message, { ...err.details, packet_id: packetId });
  }
}
