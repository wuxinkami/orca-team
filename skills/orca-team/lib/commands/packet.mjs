import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../errors.mjs";
import { normalizeRoleKey, resolveActiveOrchestration, safeRealpath } from "../config.mjs";
import { callerSeatPackId, workspaceConfig } from "./round.mjs";
import { callerMatchesRecord } from "../workspace.mjs";
import { acquireWorkspaceLock, safeJoinUnder, writeExclusiveFile } from "../lock.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { verifyPacketBeforeSend } from "../domain/mail.mjs";
import { readRoster } from "../roster.mjs";
import { readWriteClaims } from "../write-claims.mjs";
import { formatPacket, mintPacketId, parsePacket, readImmutablePacketSnapshot, resolveActiveSkills, saveImmutablePacketSnapshot } from "../packet.mjs";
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

export function preparePacket({ ctx, homeDir, flags, multi, eff, claimRef = null }) {
  const roster = readRoster(ctx.runtimeDir);
  const fromMember = Object.values(roster?.members || {}).find((m) => m.status === "active" && callerMatchesRecord(ctx.caller, m));
  const targetMemberRec = flags["to-member"]
    ? roster?.members?.[flags["to-member"]]
    : claimRef?.recipient_member_id
      ? roster?.members?.[claimRef.recipient_member_id]
      : null;
  const rawRole = flags["to-role"] || targetMemberRec?.role;
  const roleKey = rawRole ? normalizeRoleKey(rawRole, eff.pack) : null;
  const roleDefaults = eff.roles?.[roleKey]?.default_skills || [];

  // If continuing an unfinished handoff/superseded packet, preserve its sealed orchestration + skills!
  const continuesPacketId = flags["continues-packet"] || claimRef?.supersedes_packet_id || null;
  const continuedSnap = continuesPacketId ? readImmutablePacketSnapshot(ctx.runtimeDir, continuesPacketId) : null;
  if (flags["continues-packet"] && !continuedSnap) {
    throw new OrcaTeamError("ERR_SOURCE_PACKET_NOT_FOUND", `Cannot continue missing packet "${flags["continues-packet"]}".`);
  }

  let mode = flags["active-skills-mode"] || (multi.skill?.length ? "append" : "inherit");
  let effectiveSkills;
  if (continuedSnap && !flags["active-skills-mode"] && !multi.skill?.length) {
    mode = continuedSnap.effective_skills?.length ? "replace" : "inherit";
    effectiveSkills = [...(continuedSnap.effective_skills || [])];
  } else {
    effectiveSkills = resolveActiveSkills({ defaultSkills: roleDefaults, mode, skills: multi.skill || [] });
  }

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
  const body = readBody(flags, { required: false });
  const inferredTaskId =
    flags.task ||
    claimRef?.task_id ||
    (targetMemberRec?.seat_id ? roster?.seats?.[targetMemberRec.seat_id]?.task_id : null) ||
    undefined;
  const inferredSeatId = flags.seat || claimRef?.seat_id || targetMemberRec?.seat_id || undefined;
  const inferredToRole = roleKey || targetMemberRec?.role || undefined;
  const inferredToMember = flags["to-member"] || claimRef?.recipient_member_id || undefined;
  const inferredToGen = flags["to-gen"] ? Number(flags["to-gen"]) : (claimRef?.recipient_gen ?? targetMemberRec?.gen ?? undefined);
  const inferredToAddress = flags["to-address"] || claimRef?.recipient_address || targetMemberRec?.address || undefined;
  const inferredWriteScope = multi["write-scope"]?.length
    ? multi["write-scope"]
    : (claimRef?.paths?.length ? claimRef.paths : undefined);
  const rawPacket = formatPacket({
    kind: flags.kind || "dispatch",
    packet_id: packetId,
    workspace_key: ctx.workspace.key,
    task_id: inferredTaskId,
    seat_id: inferredSeatId,
    round_id: flags.round || undefined,
    from_role: fromMember?.role || flags["from-role"] || "secretary",
    from_member: fromMember?.member_id || undefined,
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
    body
  });
  return {
    packet_id: packetId,
    kind: flags.kind || "dispatch",
    raw_packet: rawPacket,
    effective_skills: effectiveSkills,
    orchestration: orch,
    write_claim_id: flags["write-claim-id"] || null,
    metadata: continuesPacketId ? { continues_packet_id: continuesPacketId } : {}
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
