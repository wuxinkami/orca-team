import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { normalizeRoleKey, resolveActiveOrchestration, safeRealpath } from "../config.mjs";
import { callerSeatPackId, workspaceConfig } from "./round.mjs";
import { callerMatchesRecord, mailAddressMatchesRecord } from "../workspace.mjs";
import { acquireWorkspaceLock, safeJoinUnder, writeExclusiveFile } from "../lock.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { verifyPacketBeforeSend } from "../domain/mail.mjs";
import { readRoster } from "../roster.mjs";
import { getPackKickoffConfirmation } from "../domain/kickoff.mjs";
import { readWriteClaims } from "../write-claims.mjs";
import { getPackActionSkillSpec } from "../packs/registry.mjs";
import { formatPacket, mintPacketId, parsePacket, readImmutablePacketSnapshot, saveImmutablePacketSnapshot } from "../packet.mjs";
import { resolveRecipientSkills } from "../protocol/skills.mjs";
import { composeMailEnvelope, resolveSenderActor } from "../protocol/envelope.mjs";
import { readBody, resolveContext } from "./context.mjs";

function isInsideDir(childPath, dirPath) {
  const rel = path.relative(dirPath, childPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function writeSafePacketOut({ outPath, homeDir, workspaceRoot, content }) {
  const resolvedOut = safeRealpath(outPath);
  const protectedDirs = [safeRealpath(path.join(homeDir, ".agents", "orca-team"))];
  if (workspaceRoot) {
    protectedDirs.push(safeRealpath(path.join(workspaceRoot, ".agents", "orca-team")));
  }
  for (const dir of protectedDirs) {
    if (isInsideDir(resolvedOut, dir)) {
      throw new OrcaTeamError(
        "ERR_PROTECTED_PATH",
        `Refusing to export packet into protected orca-team config/runtime directory: "${outPath}".`,
        { outPath, protectedDir: dir }
      );
    }
  }
  writeExclusiveFile(resolvedOut, content);
  return resolvedOut;
}

export function packetConfig(ctx, homeDir, flags) {
  if (flags.pack !== undefined && flags["orchestration-id"] !== undefined && flags.pack !== flags["orchestration-id"]) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "--pack and --orchestration-id select different packs.");
  }
  return workspaceConfig(ctx, homeDir, flags.pack ?? flags["orchestration-id"] ?? callerSeatPackId(ctx));
}

const CANONICAL_KIND_ACTIONS = Object.freeze({
  handoff: "handoff.stop",
  handoff_verify: "handoff.verify",
  review: "review"
});

function resolvePacketAction(kind, explicitAction, pack) {
  const canonical = CANONICAL_KIND_ACTIONS[kind] || null;
  if (canonical) {
    if (explicitAction && explicitAction !== canonical) {
      throw new OrcaTeamError(
        "ERR_INVALID_ACTION",
        `Packet kind "${kind}" uses fixed formal action "${canonical}" and cannot be overridden with --action "${explicitAction}".`,
        { kind, expectedAction: canonical, providedAction: explicitAction }
      );
    }
    return { actionId: canonical, actionSpec: getPackActionSkillSpec(pack, canonical) };
  }
  if (explicitAction) {
    const spec = getPackActionSkillSpec(pack, explicitAction);
    if (!spec || !spec.declared) {
      throw new OrcaTeamError(
        "ERR_UNKNOWN_ACTION",
        `Action "${explicitAction}" is not declared in pack "${pack?.pack_id || "unknown"}" manifest action_skills.`,
        { action: explicitAction, packId: pack?.pack_id || null }
      );
    }
    return { actionId: explicitAction, actionSpec: spec };
  }
  return { actionId: null, actionSpec: null };
}

function resolveVerifiedTarget(roster, flags, claimRef) {
  const explicitMemberId = flags["to-member"] || claimRef?.recipient_member_id || null;
  if (explicitMemberId) {
    if (roster?.secretary?.member_id === explicitMemberId) {
      return { isSecretary: true, record: roster.secretary, seat: null };
    }
    const mem = roster?.members?.[explicitMemberId] || null;
    if (mem) {
      return { isSecretary: false, record: mem, seat: mem.seat_id ? roster?.seats?.[mem.seat_id] || null : null };
    }
  }
  const toAddr = flags["to-address"] || claimRef?.recipient_address || null;
  if (toAddr && roster) {
    if (roster.secretary && mailAddressMatchesRecord(toAddr, roster.secretary)) {
      return { isSecretary: true, record: roster.secretary, seat: null };
    }
    const matched = Object.values(roster.members || {}).find(
      (m) => m.status !== "retired" && mailAddressMatchesRecord(toAddr, m)
    );
    if (matched) {
      return { isSecretary: false, record: matched, seat: matched.seat_id ? roster?.seats?.[matched.seat_id] || null : null };
    }
  }
  return { isSecretary: false, record: null, seat: null };
}

export function preparePacket({ ctx, homeDir, flags, multi, eff, claimRef = null, env = process.env }) {
  const roster = readRoster(ctx.runtimeDir);
  const senderActor = resolveSenderActor(roster, ctx.caller);
  const fromMember = Object.values(roster?.members || {}).find((m) => m.status === "active" && callerMatchesRecord(ctx.caller, m));
  const verifiedSenderRole = senderActor?.role && senderActor.role !== "unmanaged"
    ? (senderActor.role === "secretary" ? "secretary" : normalizeRoleKey(senderActor.role, eff.pack))
    : null;
  if (flags["from-role"]) {
    if (verifiedSenderRole) {
      const requestedFromRole = flags["from-role"] === "secretary"
        ? "secretary"
        : normalizeRoleKey(flags["from-role"], eff.pack);
      if (requestedFromRole !== verifiedSenderRole) {
        throw new OrcaTeamError(
          "ERR_PACKET_SENDER_MISMATCH",
          `--from-role "${flags["from-role"]}" contradicts verified caller roster role "${verifiedSenderRole}".`,
          { providedFromRole: flags["from-role"], verifiedSenderRole }
        );
      }
    } else if (flags["from-role"] !== "unmanaged") {
      throw new OrcaTeamError(
        "ERR_PACKET_SENDER_MISMATCH",
        `Unmanaged caller cannot spoof --from-role "${flags["from-role"]}" in packet headers or envelope.`,
        { providedFromRole: flags["from-role"], verifiedSenderRole: "unmanaged" }
      );
    }
  }

  const resolvedTarget = resolveVerifiedTarget(roster, flags, claimRef);
  const targetMemberRec = resolvedTarget.record;
  const verifiedTargetRole = resolvedTarget.isSecretary
    ? "secretary"
    : (targetMemberRec?.role ? normalizeRoleKey(targetMemberRec.role, eff.pack) : null);
  if (flags["to-role"] && verifiedTargetRole) {
    const requestedToRole = flags["to-role"] === "secretary"
      ? "secretary"
      : normalizeRoleKey(flags["to-role"], eff.pack);
    if (requestedToRole !== verifiedTargetRole) {
      throw new OrcaTeamError(
        "ERR_PACKET_RECIPIENT_MISMATCH",
        `--to-role "${flags["to-role"]}" contradicts verified recipient roster role "${verifiedTargetRole}".`,
        { providedToRole: flags["to-role"], verifiedTargetRole }
      );
    }
  }

  const rawRole = verifiedTargetRole || flags["to-role"] || null;
  const roleKey = rawRole ? (rawRole === "secretary" ? "secretary" : normalizeRoleKey(rawRole, eff.pack)) : null;
  const kind = flags.kind || "dispatch";
  const { actionId, actionSpec } = resolvePacketAction(kind, flags.action || null, eff.pack);
  // Separate old-gen handoff stop action skills from unrelated role business defaults so they never pollute each other.
  const targetPackId = resolvedTarget.seat?.pack_id || targetMemberRec?.pack_id || eff.pack.pack_id;
  const packConf = getPackKickoffConfirmation(roster, targetPackId);
  const approvedRoleSkills = roleKey ? packConf?.approved_schedule?.roles?.[roleKey]?.default_skills : null;
  const roleDefaults = kind === "handoff"
    ? []
    : (Array.isArray(approvedRoleSkills) ? approvedRoleSkills : (eff.roles?.[roleKey]?.default_skills || []));

  // If continuing an unfinished handoff/superseded packet, preserve its sealed orchestration + skills!
  const continuesPacketId = flags["continues-packet"] || claimRef?.supersedes_packet_id || null;
  const continuedSnap = continuesPacketId ? readImmutablePacketSnapshot(ctx.runtimeDir, continuesPacketId) : null;
  if (flags["continues-packet"] && !continuedSnap) {
    throw new OrcaTeamError("ERR_SOURCE_PACKET_NOT_FOUND", `Cannot continue missing packet "${flags["continues-packet"]}".`);
  }

  let mode = flags["active-skills-mode"] || (multi.skill?.length ? "append" : "inherit");
  let skillResolution;
  if (continuedSnap && !flags["active-skills-mode"] && !multi.skill?.length) {
    mode = continuedSnap.effective_skills?.length ? "replace" : "inherit";
    skillResolution = resolveRecipientSkills({
      agent: targetMemberRec?.agent || null,
      recipientRole: roleKey,
      homeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      env,
      roleDefaults: [],
      actionSpec,
      mode,
      extraSkills: [...(continuedSnap.effective_skills || [])]
    });
  } else {
    skillResolution = resolveRecipientSkills({
      agent: targetMemberRec?.agent || null,
      recipientRole: roleKey,
      homeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      env,
      roleDefaults,
      actionSpec,
      mode,
      extraSkills: multi.skill || []
    });
  }
  const effectiveSkills = skillResolution.effective_skills;

  let orch;
  if (continuedSnap?.orchestration?.sha256 && flags.pack === undefined && flags["orchestration-id"] === undefined) {
    const sealedOrchPath = safeJoinUnder(ctx.runtimeDir, "orchestrations", `${continuedSnap.orchestration.sha256}.md`);
    if (!fs.existsSync(sealedOrchPath)) {
      throw new OrcaTeamError(
        "ERR_ORCHESTRATION_SNAPSHOT_MISSING",
        `Sealed orchestration snapshot "${continuedSnap.orchestration.sha256}" for continued packet "${continuesPacketId}" is missing.`
      );
    }
    orch = {
      id: continuedSnap.orchestration.id,
      source: continuedSnap.orchestration.source,
      sha256: continuedSnap.orchestration.sha256,
      content: fs.readFileSync(sealedOrchPath, "utf8")
    };
  } else {
    orch = resolveActiveOrchestration({
      homeDir,
      workspaceRoot: ctx.workspace.workspaceRoot,
      id: eff.active_pack,
      disabledOrchestrations: eff.disabled_orchestrations || []
    });
  }

  const packetId = flags["packet-id"] ?? flags["write-claim-id"] ?? mintPacketId("pkt");
  const rawBody = readBody(flags, { required: false });
  const inferredTaskId =
    flags.task ||
    claimRef?.task_id ||
    (targetMemberRec?.seat_id ? roster?.seats?.[targetMemberRec.seat_id]?.task_id : null) ||
    undefined;
  const inferredSeatId = flags.seat || claimRef?.seat_id || targetMemberRec?.seat_id || undefined;
  const inferredToRole = verifiedTargetRole || roleKey || undefined;
  const inferredToMember = targetMemberRec?.member_id || flags["to-member"] || claimRef?.recipient_member_id || undefined;
  const inferredToGen = flags["to-gen"] ? Number(flags["to-gen"]) : (claimRef?.recipient_gen ?? targetMemberRec?.gen ?? undefined);
  const inferredToAddress = flags["to-address"] || claimRef?.recipient_address || targetMemberRec?.address || undefined;
  const inferredWriteScope = multi["write-scope"]?.length
    ? multi["write-scope"]
    : (claimRef?.paths?.length ? claimRef.paths : undefined);
  // Both K:V from_role and scheduling envelope ALWAYS use the exact same verified roster identity.
  const envelopeSenderRole = verifiedSenderRole || "unmanaged";
  const inferredFromRole = envelopeSenderRole;
  const recipientSeat = resolvedTarget.seat;
  const recipientActor = {
    role: verifiedTargetRole || (resolvedTarget.record ? targetMemberRec.role : "unmanaged"),
    display_name: resolvedTarget.isSecretary
      ? "当值秘书"
      : (recipientSeat?.display_name || targetMemberRec?.display_name || verifiedTargetRole || "未受管会话"),
    member_id: targetMemberRec?.member_id || null,
    gen: targetMemberRec?.gen ?? null,
    address: targetMemberRec?.address || inferredToAddress || null
  };
  const freshPolicy = packConf?.fresh_worker_per_task ?? eff.fresh_worker_per_task ?? false;
  const targetWtId = targetMemberRec?.worktree_id || recipientSeat?.worktree_id || (inferredTaskId ? roster?.tasks?.[inferredTaskId]?.managed_worktree_id : null) || null;
  const targetTaskWorktree = (targetWtId && roster?.managed_worktrees?.[targetWtId])
    || (inferredTaskId && roster?.tasks?.[inferredTaskId]?.worktree_mode === "new" ? roster.tasks[inferredTaskId] : null);
  // Explicit protocol exception: kind === "receipt" carries structured K:V control headers parsed from line 1 by parseStructuredReply
  // and is not an outbound scheduling instruction, so its body is preserved verbatim without an outer scheduling envelope.
  const finalBody = kind === "receipt"
    ? rawBody
    : composeMailEnvelope({
        sender: { ...senderActor, role: envelopeSenderRole },
        recipient: recipientActor,
        workspaceRoot: ctx.workspace.workspaceRoot,
        pack: eff.pack,
        taskId: inferredTaskId || null,
        kind,
        skillEntries: skillResolution.entries,
        writeClaimId: flags["write-claim-id"] || null,
        writeScope: inferredWriteScope || [],
        freshWorkerPerTask: freshPolicy,
        taskWorktree: targetTaskWorktree,
        replyToAddress: ctx.caller.address,
        body: rawBody
      });

  const rawPacket = formatPacket({
    kind,
    packet_id: packetId,
    workspace_key: ctx.workspace.key,
    task_id: inferredTaskId,
    seat_id: inferredSeatId,
    round_id: flags.round || undefined,
    from_role: inferredFromRole,
    from_member: fromMember?.member_id || (senderActor?.role === "secretary" ? senderActor.member_id : undefined),
    from_address: ctx.caller.address,
    to_role: inferredToRole,
    to_member: inferredToMember,
    to_gen: inferredToGen,
    to_address: inferredToAddress,
    orchestration_id: orch.id,
    orchestration_source: orch.source,
    orchestration_sha256: orch.sha256,
    active_skills_mode: mode,
    active_skills: effectiveSkills,
    write_claim_id: flags["write-claim-id"] || undefined,
    write_scope: inferredWriteScope,
    require_ack: Boolean(flags["require-ack"]),
    in_reply_to_packet: flags["in-reply-to-packet"] || undefined,
    handoff_id: flags["handoff-id"] || undefined,
    phase: flags.phase || undefined,
    body: finalBody
  });
  return {
    packet_id: packetId,
    kind,
    raw_packet: rawPacket,
    effective_skills: effectiveSkills,
    skill_entries: skillResolution.entries,
    orchestration: orch,
    write_claim_id: flags["write-claim-id"] || null,
    metadata: {
      ...(continuesPacketId ? { continues_packet_id: continuesPacketId } : {}),
      ...(actionId ? { action_id: actionId } : {}),
      skill_entries: skillResolution.entries
    }
  };
}

export function sealPacket(ctx, pack, record) {
  const lock = acquireWorkspaceLock(ctx.runtimeDir);
  try {
    assertRuntimeConsistent(ctx.runtimeDir);
    const claimsDoc = readWriteClaims(ctx.runtimeDir);
    const reserved = claimsDoc.claims[record.packet_id];
    if (reserved && !record.write_claim_id) {
      throw new OrcaTeamError("ERR_CLAIM_PACKET_MISMATCH", "This packet ID is reserved for a write claim.");
    }
    if (record.write_claim_id) {
      if (record.kind !== "dispatch") throw new OrcaTeamError("ERR_INVALID_PACKET_KIND", "Only a dispatch may carry a write claim.");
      // Authorize the sender and the claim under the same lock as the immutable first write.
      verifyPacketBeforeSend({ runtimeDir: ctx.runtimeDir, workspaceRoot: ctx.workspace.workspaceRoot,
        roster: readRoster(ctx.runtimeDir), claimsDoc, pack, caller: ctx.caller, rawText: record.raw_packet, requireSnapshot: false });
    }
    return saveImmutablePacketSnapshot(ctx.runtimeDir, record);
  } finally {
    lock.release();
  }
}

export async function packetCommand({ sub, flags, multi, homeDir, context }) {
  if (sub === "parse") {
    if (!flags.file) throw new OrcaTeamError("ERR_MISSING_ARG", "packet parse requires --file.");
    return parsePacket(fs.readFileSync(flags.file, "utf8"));
  }
  const ctx = context ?? await resolveContext(flags, { homeDir });
  const eff = packetConfig(ctx, homeDir, flags);
  const claimRef = flags["write-claim-id"] ? readWriteClaims(ctx.runtimeDir).claims[flags["write-claim-id"]] : null;
  const record = preparePacket({ ctx, homeDir, flags, multi, eff, claimRef });
  const saved = sealPacket(ctx, eff.pack, record);
  if (flags.out) writeSafePacketOut({ outPath: flags.out, homeDir, workspaceRoot: ctx.workspace.workspaceRoot, content: record.raw_packet });
  return { packet_id: record.packet_id, out: flags.out || null, snapshot_path: saved.packetPath,
    effective_skills: record.effective_skills, orchestration: saved.snapshot.orchestration, raw_packet: record.raw_packet };
}
