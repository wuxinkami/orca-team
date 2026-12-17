import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireWorkspaceLock } from "../core/lock-store.mjs";
import { assertRuntimeConsistent } from "../runtime/intents.mjs";
import { canonicalRoutingRoles, loadEffectiveConfig, normalizeRoleKey } from "../config/routing.mjs";
import { normalizeAgentModelEffort, normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { validateSkillName } from "../protocol/skills.mjs";
import { getRolePhase, listOtherPackExclusiveRoles } from "../packs/registry.mjs";
import { isValidBranchName } from "../packs/manifest.mjs";
import { assertControlCaller, readRoster } from "../runtime/roster-store.mjs";
import { buildColdStartRoster, ensureActiveRoundInRoster, saveRosterWithSessionLogs, withSessionLogWarning } from "./rounds.mjs";
import { resolveHomeCurrentBranch } from "./worktrees.mjs";

function sha256Json(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function normalizeCandidateSpec(cid, raw = {}, defaultSource = "config") {
  const enabled = raw.enabled !== false;
  const agent = raw.agent ? String(raw.agent).trim() : null;
  let model = raw.model ? String(raw.model).trim() : null;
  let effort = raw.effort ? String(raw.effort).trim() : null;
  const surface = normalizeSurface(raw.surface);
  const surfaceSource = raw.provenance?.surface || raw.surface_source || (surface ? defaultSource : "orca_default");
  if (enabled && agent) {
    const prefs = validateLaunchPreferences({ agent, surface, model: model || undefined, effort: effort || undefined });
    model = prefs.model;
    effort = prefs.effort;
  } else if (agent) {
    const norm = normalizeAgentModelEffort({ agent, model, effort });
    model = norm.model;
    effort = norm.effort;
  }
  return {
    candidate_id: cid,
    enabled,
    agent,
    model,
    effort,
    surface,
    surface_source: surfaceSource
  };
}

function normalizeSkillList(skills) {
  if (!Array.isArray(skills)) return [];
  return Array.from(new Set(skills.map((s) => validateSkillName(String(s).trim())))).sort();
}

function applyScheduleOverrides(baseRoles, pack, scheduleInput) {
  const roles = structuredClone(baseRoles);
  if (!scheduleInput || typeof scheduleInput !== "object") return roles;
  const rawRoles = scheduleInput.roles && typeof scheduleInput.roles === "object" && !Array.isArray(scheduleInput.roles)
    ? scheduleInput.roles
    : scheduleInput;

  for (const [rawKey, patch] of Object.entries(rawRoles)) {
    if (["fresh_worker_per_task", "pack_id", "phase", "note", "user_reply", "worktree_choice", "base_branch"].includes(rawKey)) continue;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new OrcaTeamError("ERR_INVALID_SCHEDULE", `Schedule entry for "${rawKey}" must be an object.`);
    }
    const roleName = pack?.manifest?.role_aliases ? normalizeRoleKey(rawKey, pack) : normalizeRoleKey(rawKey);
    const current = roles[roleName] || {
      role: roleName,
      enabled: true,
      default_active: Boolean(pack?.manifest?.default_active_roles?.includes(roleName)),
      default_candidate: null,
      default_skills: [],
      candidates: {},
      phase: getRolePhase(pack, roleName).phase
    };

    if (patch.enabled !== undefined) current.enabled = Boolean(patch.enabled);
    if (patch.default_active !== undefined) current.default_active = Boolean(patch.default_active);
    if (patch.default_skills !== undefined) current.default_skills = normalizeSkillList(patch.default_skills);
    else if (patch.skills !== undefined) current.default_skills = normalizeSkillList(patch.skills);

    if (patch.candidates && typeof patch.candidates === "object") {
      for (const [cid, cPatch] of Object.entries(patch.candidates)) {
        if (cPatch === null) {
          delete current.candidates[cid];
          continue;
        }
        const merged = { ...(current.candidates[cid] || {}), ...cPatch };
        current.candidates[cid] = normalizeCandidateSpec(cid, merged, "confirmed_schedule");
      }
      if (patch.default_candidate !== undefined) current.default_candidate = patch.default_candidate;
    } else if (patch.agent !== undefined || patch.candidate !== undefined || patch.candidate_id !== undefined ||
        patch.model !== undefined || patch.effort !== undefined || patch.surface !== undefined) {
      const cid = String(
        patch.candidate_id ||
        patch.candidate ||
        current.default_candidate ||
        (patch.agent === "antigravity" ? "agy" : patch.agent) ||
        "default"
      ).trim();
      const prev = current.candidates[cid] || {};
      const nextAgent = patch.agent !== undefined ? String(patch.agent).trim() : prev.agent;
      const agentChanged = Boolean(prev.agent && nextAgent && prev.agent !== nextAgent);
      const nextModel = patch.model !== undefined
        ? (patch.model === "default" || patch.model === "" ? null : patch.model)
        : (agentChanged ? null : prev.model);
      const modelChanged = Boolean(prev.model !== nextModel);
      const nextEffort = patch.effort !== undefined
        ? (patch.effort === "default" || patch.effort === "" ? null : patch.effort)
        : (agentChanged || modelChanged ? null : prev.effort);
      const nextSurface = patch.surface !== undefined ? normalizeSurface(patch.surface) : prev.surface;
      current.candidates[cid] = normalizeCandidateSpec(cid, {
        enabled: patch.candidate_enabled !== undefined ? Boolean(patch.candidate_enabled) : true,
        agent: nextAgent,
        model: nextModel,
        effort: nextEffort,
        surface: nextSurface,
        surface_source: patch.surface !== undefined ? (nextSurface ? "confirmed_schedule" : "orca_default") : prev.surface_source
      }, "confirmed_schedule");
      current.default_candidate = cid;
    }
    if (!current.default_candidate) {
      const firstEnabled = Object.values(current.candidates).find((c) => c.enabled);
      if (firstEnabled) current.default_candidate = firstEnabled.candidate_id;
    }
    roles[roleName] = current;
  }
  return roles;
}

function computeDiskRoleHash(packId, roleName, roleObj) {
  if (!roleObj) return null;
  return sha256Json({
    pack_id: packId,
    role: roleName,
    enabled: roleObj.enabled,
    default_candidate: roleObj.default_candidate,
    default_skills: roleObj.default_skills,
    candidates: Object.fromEntries(
      Object.entries(roleObj.candidates || {})
        .map(([cid, c]) => [cid, {
          enabled: c.enabled, agent: c.agent, model: c.model, effort: c.effort, surface: c.surface
        }])
    )
  });
}

export function buildCanonicalSchedule({ effective, pack = effective.pack, scheduleInput = null, priorConfirmation = null } = {}) {
  const excluded = pack?.roles ? listOtherPackExclusiveRoles(pack) : new Set();
  const canonicalEffectiveRoles = pack?.manifest?.role_aliases ? canonicalRoutingRoles(effective?.roles || {}, pack) : (effective?.roles || {});
  const roleNames = Array.from(new Set([
    ...Object.keys(pack?.roles || {}),
    ...Object.keys(canonicalEffectiveRoles).filter((r) => !excluded.has(r))
  ])).sort();

  const hasRuntimeRouting = Boolean(effective?.sources?.runtime);
  const diskRoles = {};
  const diskRoleHashes = {};
  const startingRoles = {};
  for (const roleName of roleNames) {
    const cfg = canonicalEffectiveRoles[roleName] || null;
    const candidates = {};
    for (const cid of Object.keys(cfg?.candidates || {}).sort()) {
      candidates[cid] = normalizeCandidateSpec(cid, cfg.candidates[cid], cfg.candidates[cid]?.provenance?.surface || "config");
    }
    const diskRole = {
      role: roleName,
      enabled: cfg ? cfg.enabled !== false : false,
      default_active: cfg?.default_active !== undefined ? Boolean(cfg.default_active) : Boolean(pack?.manifest?.default_active_roles?.includes(roleName)),
      default_candidate: cfg?.default_candidate || null,
      default_skills: normalizeSkillList(cfg?.default_skills || []),
      candidates,
      phase: getRolePhase(pack, roleName).phase
    };
    diskRoles[roleName] = diskRole;
    diskRoleHashes[roleName] = computeDiskRoleHash(pack.pack_id, roleName, diskRole);

    // When a per-team on-disk runtime routing.json exists, it is the single authoritative source of truth.
    // Only fall back to preserving prior in-round overrides for synthetic in-memory schedules without a runtime file.
    const priorApproved = !hasRuntimeRouting ? priorConfirmation?.approved_schedule?.roles?.[roleName] : null;
    const priorDiskHash = priorConfirmation?.source_disk_role_hashes?.[roleName];
    if (priorApproved && priorDiskHash === diskRoleHashes[roleName]) {
      startingRoles[roleName] = structuredClone(priorApproved);
    } else {
      startingRoles[roleName] = structuredClone(diskRole);
    }
  }

  const finalRoles = applyScheduleOverrides(startingRoles, pack, scheduleInput);
  const diskFresh = Boolean(effective?.fresh_worker_per_task);
  let freshWorkerPerTask;
  if (scheduleInput && typeof scheduleInput.fresh_worker_per_task === "boolean") {
    freshWorkerPerTask = scheduleInput.fresh_worker_per_task;
  } else if (
    !hasRuntimeRouting &&
    priorConfirmation &&
    priorConfirmation.source_disk_fresh_worker_per_task !== undefined &&
    Boolean(priorConfirmation.source_disk_fresh_worker_per_task) === diskFresh
  ) {
    freshWorkerPerTask = Boolean(priorConfirmation.fresh_worker_per_task);
  } else {
    freshWorkerPerTask = diskFresh;
  }

  const sortedRoles = {};
  const roleHashes = {};
  for (const roleName of Object.keys(finalRoles).sort()) {
    const r = finalRoles[roleName];
    const sortedCands = {};
    for (const cid of Object.keys(r.candidates || {}).sort()) {
      sortedCands[cid] = r.candidates[cid];
    }
    sortedRoles[roleName] = { ...r, candidates: sortedCands };
    roleHashes[roleName] = sha256Json({
      pack_id: pack.pack_id,
      fresh_worker_per_task: freshWorkerPerTask,
      role: roleName,
      enabled: r.enabled,
      default_candidate: r.default_candidate,
      default_skills: r.default_skills,
      candidates: Object.fromEntries(
        Object.entries(sortedCands).map(([cid, c]) => [cid, {
          enabled: c.enabled, agent: c.agent, model: c.model, effort: c.effort, surface: c.surface
        }])
      )
    });
    if (!Object.hasOwn(diskRoleHashes, roleName)) {
      diskRoleHashes[roleName] = computeDiskRoleHash(pack.pack_id, roleName, diskRoles[roleName]);
    }
  }

  const schedule = {
    pack_id: pack.pack_id,
    fresh_worker_per_task: freshWorkerPerTask,
    roles: sortedRoles
  };
  const planHash = sha256Json({
    pack_id: pack.pack_id,
    fresh_worker_per_task: freshWorkerPerTask,
    role_hashes: roleHashes
  });
  return {
    plan_hash: planHash,
    role_hashes: roleHashes,
    disk_role_hashes: diskRoleHashes,
    disk_fresh_worker_per_task: diskFresh,
    fresh_worker_per_task: freshWorkerPerTask,
    schedule
  };
}

function inferConfirmedPhases(pack, explicitPhase, previousPhases = []) {
  const result = new Set(previousPhases);
  result.add("default");
  const phases = pack?.manifest?.phases;
  if (!phases || typeof phases !== "object") {
    return Array.from(result).sort();
  }
  for (const [phaseId, spec] of Object.entries(phases)) {
    if (!spec.requires_phase_confirmation) result.add(phaseId);
  }
  if (explicitPhase === "all") {
    for (const p of Object.keys(phases)) result.add(p);
    return Array.from(result).sort();
  }
  if (explicitPhase) {
    if (!Object.hasOwn(phases, explicitPhase)) {
      throw new OrcaTeamError("ERR_INVALID_PHASE", `Unknown phase "${explicitPhase}" for pack "${pack.pack_id}".`, {
        phase: explicitPhase, availablePhases: Object.keys(phases)
      });
    }
    result.add(explicitPhase);
  }
  return Array.from(result).sort();
}

function selectTargetRoundForPack(roster, packId) {
  const activeRound = ensureActiveRoundInRoster(roster, { packId });
  if (!activeRound.pack_id || activeRound.pack_id === packId) return activeRound;
  const matching = Object.values(roster.rounds || {})
    .filter((r) => r.pack_id === packId)
    .sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")));
  return matching[0] || activeRound;
}

export function getPackKickoffConfirmation(roster, packId, { roundId = null } = {}) {
  if (!roster) return null;
  const activeRoundId = roundId || roster.active_round_id || null;
  const round = activeRoundId ? roster.rounds?.[activeRoundId] : null;
  // 1. Prefer round-scoped Session Schedule matching the requested pack (ADR 0006)
  if (round?.kickoff_confirmation && round.kickoff_confirmation.pack_id === packId) {
    return round.kickoff_confirmation;
  }
  // 2. Fallback to pack-keyed confirmation if it belongs to the active round or a legacy workspace without round_id
  const byPack = roster.kickoff_confirmations && Object.hasOwn(roster.kickoff_confirmations, packId)
    ? roster.kickoff_confirmations[packId]
    : (roster.kickoff_confirmation?.pack_id === packId ? roster.kickoff_confirmation : null);
  if (!byPack) return null;
  if (activeRoundId && byPack.round_id && byPack.round_id !== activeRoundId && round?.pack_id === packId) {
    // A brand-new round for the same pack starts with a clean Session Schedule until confirmed
    return null;
  }
  return byPack;
}

export function confirmKickoffSchedule({
  runtimeDir,
  workspace = null,
  homeDir = null,
  sessionDir = null,
  caller,
  effective,
  pack = effective.pack,
  planHash = null,
  scheduleInput = null,
  phase = null,
  note = null,
  worktreeChoice = null,
  baseBranch = null,
  onValidatedBeforeWrite = null,
  lockOptions = {}
} = {}) {
  const lock = acquireWorkspaceLock(runtimeDir, lockOptions);
  try {
    assertRuntimeConsistent(runtimeDir);
    let roster = readRoster(runtimeDir);
    if (!roster) {
      if (!workspace) {
        throw new OrcaTeamError("ERR_ROSTER_NOT_INITIALIZED", "No roster exists for this workspace and workspace metadata was not provided.");
      }
      roster = buildColdStartRoster({ workspace, caller, pack, packId: pack.pack_id });
    }
    const ctrl = assertControlCaller(roster, caller, { action: "kickoff" });
    const round = selectTargetRoundForPack(roster, pack.pack_id);

    const prev = getPackKickoffConfirmation(roster, pack.pack_id, { roundId: round.round_id });
    const sameRoundAndPack = Boolean(prev && prev.pack_id === pack.pack_id && (!prev.round_id || prev.round_id === round.round_id));
    const priorConfirmation = sameRoundAndPack ? prev : null;

    // Preview baseline MUST match buildKickoffPlan 100% (disk + non-drifted same-round overrides).
    const previewBaseline = buildCanonicalSchedule({ effective, pack, priorConfirmation });
    if (planHash && planHash !== previewBaseline.plan_hash) {
      throw new OrcaTeamError(
        "ERR_KICKOFF_PLAN_STALE",
        "The effective configuration changed after kickoff-plan was generated; regenerate roster kickoff-plan and re-confirm with the user.",
        { providedPlanHash: planHash, currentPlanHash: previewBaseline.plan_hash }
      );
    }

    const explicitPhase = phase || scheduleInput?.phase || null;
    const confirmedPhases = inferConfirmedPhases(
      pack,
      explicitPhase,
      sameRoundAndPack ? (prev.confirmed_phases || []) : []
    );

    // ADR 0007: Enforce explicit task worktree choice during kickoff on Git worktrees when task_worktree.mode === "ask".
    const rawChoiceInput = worktreeChoice ?? scheduleInput?.worktree_choice ?? null;
    const rawBaseInput = baseBranch ?? scheduleInput?.base_branch ?? null;
    const VALID_CHOICES = new Set(["local", "new", "per_task"]);
    let explicitChoice = null;
    if (rawChoiceInput !== null && rawChoiceInput !== undefined && String(rawChoiceInput).trim() !== "") {
      explicitChoice = String(rawChoiceInput).trim().toLowerCase();
      if (!VALID_CHOICES.has(explicitChoice)) {
        throw new OrcaTeamError(
          "ERR_INVALID_ARG",
          `Invalid --worktree-choice "${rawChoiceInput}". Expected local, new, or per_task.`,
          { worktreeChoice: rawChoiceInput }
        );
      }
    }
    let explicitBase = null;
    if (rawBaseInput !== null && rawBaseInput !== undefined && String(rawBaseInput).trim() !== "") {
      explicitBase = String(rawBaseInput).trim();
      if (!isValidBranchName(explicitBase)) {
        throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid --base-branch "${explicitBase}".`, { baseBranch: explicitBase });
      }
    }

    const isFolderWorkspace = workspace?.workspaceType === "folder";
    const isGitWorktree = workspace?.workspaceType === "worktree";
    const twPolicy = effective?.task_worktree || { mode: "ask", base_branch: null };
    let resolvedWorktreeChoice = null;
    let resolvedBaseBranch = null;
    if (isFolderWorkspace) {
      resolvedWorktreeChoice = "local";
      resolvedBaseBranch = null;
    } else {
      resolvedWorktreeChoice = explicitChoice
        ?? (sameRoundAndPack ? (prev.worktree_choice || null) : null)
        ?? (twPolicy.mode === "off" ? "local" : twPolicy.mode === "auto" ? "new" : null);
      if (isGitWorktree && !resolvedWorktreeChoice) {
        throw new OrcaTeamError(
          "ERR_WORKTREE_CHOICE_REQUIRED",
          "Kickoff confirmation requires the user's explicit task worktree choice (--worktree-choice local|new|per_task). Show kickoff-plan to the user and pass their answer to orca-team.mjs.",
          { packId: pack.pack_id, taskWorktreeMode: twPolicy.mode, defaultBaseBranch: twPolicy.base_branch || null }
        );
      }
      const homeCurrentBranch = isGitWorktree ? resolveHomeCurrentBranch(workspace) : null;
      resolvedBaseBranch = explicitBase
        ?? (sameRoundAndPack ? (prev.base_branch || null) : null)
        ?? twPolicy.base_branch
        ?? homeCurrentBranch
        ?? null;
      if (resolvedWorktreeChoice === "new" && !resolvedBaseBranch) {
        throw new OrcaTeamError(
          "ERR_BASE_BRANCH_REQUIRED",
          "Kickoff confirmation with --worktree-choice new requires --base-branch <branch> (e.g. dev).",
          { packId: pack.pack_id }
        );
      }
    }

    let canonical = scheduleInput
      ? buildCanonicalSchedule({ effective, pack, scheduleInput, priorConfirmation })
      : previewBaseline;

    let rollbackSave = null;
    if (typeof onValidatedBeforeWrite === "function") {
      const saveOutcome = onValidatedBeforeWrite({ canonical, confirmedPhases, roster, controller: ctrl });
      const postSaveEffective = saveOutcome?.postSaveEffective ?? saveOutcome ?? null;
      rollbackSave = typeof saveOutcome?.rollback === "function" ? saveOutcome.rollback : null;
      if (postSaveEffective) {
        const postDisk = buildCanonicalSchedule({ effective: postSaveEffective, pack });
        canonical = {
          ...canonical,
          disk_role_hashes: postDisk.disk_role_hashes,
          disk_fresh_worker_per_task: postDisk.disk_fresh_worker_per_task
        };
      }
    }

    const now = new Date().toISOString();
    const record = {
      confirmation_id: `kcf_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      recorded_by: ctrl.is_router ? "router_record" : "workspace_session",
      recorded_by_address: ctrl.address || null,
      recorded_by_role: ctrl.role || null,
      workspace_key: roster.workspace_key,
      tenure_id: ctrl.tenure_id || null,
      pack_id: pack.pack_id,
      round_id: round.round_id,
      plan_hash: canonical.plan_hash,
      confirmed_phases: confirmedPhases,
      fresh_worker_per_task: canonical.fresh_worker_per_task,
      worktree_choice: resolvedWorktreeChoice || "local",
      base_branch: resolvedBaseBranch,
      note: note ? String(note).trim() : null,
      confirmed_at: now,
      approved_schedule: canonical.schedule,
      role_hashes: canonical.role_hashes,
      source_disk_role_hashes: canonical.disk_role_hashes,
      source_disk_fresh_worker_per_task: canonical.disk_fresh_worker_per_task
    };
    roster.kickoff_confirmations = roster.kickoff_confirmations || {};
    roster.kickoff_confirmations[pack.pack_id] = record;
    roster.kickoff_confirmation = record;
    roster.active_worker_policies = roster.active_worker_policies || {};
    roster.active_worker_policies[pack.pack_id] = {
      fresh_worker_per_task: record.fresh_worker_per_task,
      updated_at: now
    };
    if (!round.pack_id || round.pack_id === pack.pack_id) {
      round.kickoff_confirmation = { ...record };
      round.updated_at = now;
    }

    let logRes;
    try {
      logRes = saveRosterWithSessionLogs({ runtimeDir, roster, homeDir, sessionDir, roundIds: [round.round_id] });
    } catch (writeErr) {
      if (rollbackSave) {
        try {
          rollbackSave();
        } catch {
          // surface original roster write error
        }
      }
      throw writeErr;
    }
    return withSessionLogWarning({
      ...record,
      session_log_path: round.session_log_path || null
    }, logRes);
  } finally {
    lock.release();
  }
}

export function reloadDiskEffectiveIfApplicable({ effective, homeDir = null, workspaceRoot = null, packId = null, runtimeDir = null } = {}) {
  if (!effective || !effective.sources) return effective;
  return loadEffectiveConfig({
    homeDir: homeDir || undefined,
    workspaceRoot: workspaceRoot || null,
    packId: packId || effective.active_pack || null,
    allowUninitialized: true,
    runtimeDir
  });
}

export function assertKickoffApprovedForLaunch({
  roster,
  pack,
  role,
  candidate,
  requestedSurface = undefined,
  effective = null
} = {}) {
  const canonicalRole = pack?.manifest?.role_aliases ? normalizeRoleKey(role, pack) : normalizeRoleKey(role);
  if (canonicalRole === "router") return { approved: true };

  if (effective && effective.pack_configured === false) {
    throw new OrcaTeamError(
      "ERR_PACK_NOT_CONFIGURED",
      `Strategy "${pack.pack_id}" is not materialized under .agents/orca-team/orchestrations/${pack.pack_id}/. Built-in presets cannot run directly; run orca-team-setup first.`,
      { packId: pack.pack_id, role: canonicalRole }
    );
  }

  const conf = getPackKickoffConfirmation(roster, pack.pack_id);
  const requireConfirmation = pack?.manifest?.require_kickoff_confirmation !== false;

  // Optional opt-out for strategies that explicitly declare require_kickoff_confirmation: false
  // when no explicit Session Schedule has been pinned yet for this round.
  if (!conf && !requireConfirmation) {
    const rolePhase = getRolePhase(pack, canonicalRole);
    if (!rolePhase.requires_phase_confirmation) {
      return { approved: true, confirmation: null, approvedRole: null, approvedCandidate: candidate };
    }
  }

  if (!conf || conf.pack_id !== pack.pack_id) {
    throw new OrcaTeamError(
      "ERR_KICKOFF_CONFIRMATION_REQUIRED",
      `Session Schedule for strategy "${pack.pack_id}" has not been confirmed in this round. Run "roster kickoff-plan --markdown", show the full role/tool/model/effort/surface/skills table to the user, and run "roster kickoff-confirm" before opening members.`,
      { packId: pack.pack_id, role: canonicalRole }
    );
  }

  const rolePhase = getRolePhase(pack, canonicalRole);
  if (rolePhase.requires_phase_confirmation && !(conf.confirmed_phases || []).includes(rolePhase.phase)) {
    throw new OrcaTeamError(
      "ERR_KICKOFF_PHASE_CONFIRMATION_REQUIRED",
      `Entering phase "${rolePhase.phase}" (role "${canonicalRole}") in pack "${pack.pack_id}" requires explicit kickoff confirmation (--phase ${rolePhase.phase}). Show the confirmation table to the user first.`,
      { packId: pack.pack_id, role: canonicalRole, phase: rolePhase.phase, confirmedPhases: conf.confirmed_phases || [] }
    );
  }

  // ADR 0010 (updated): Per-round kickoff and phase confirmation gates remain enforced above,
  // while the team's on-disk runtime routing.json (`effective.roles`) is the single authoritative
  // source of truth for active role/candidate/model/effort/surface bindings.
  // Fall back to `conf.approved_schedule` only when no `effective.roles` was supplied (synthetic domain tests).
  const hasEffectiveRoles = Boolean(effective && typeof effective.roles === "object" && effective.roles !== null);
  const authoritativeRole = hasEffectiveRoles
    ? ((pack?.manifest?.role_aliases ? canonicalRoutingRoles(effective.roles, pack) : effective.roles)[canonicalRole] || null)
    : (conf.approved_schedule?.roles?.[canonicalRole] || null);
  const authorityLabel = hasEffectiveRoles ? "this team's runtime routing file" : "the active round's Session Schedule";
  if (!authoritativeRole || !authoritativeRole.enabled) {
    throw new OrcaTeamError(
      "ERR_KICKOFF_ROLE_UNAPPROVED",
      `Role "${canonicalRole}" is not enabled in ${authorityLabel}.`,
      { packId: pack.pack_id, role: canonicalRole }
    );
  }

  const launchSurface = requestedSurface !== undefined ? normalizeSurface(requestedSurface) : normalizeSurface(candidate?.surface);
  const normLaunch = normalizeAgentModelEffort({
    agent: candidate?.agent || null,
    model: candidate?.model || null,
    effort: candidate?.effort || null
  });
  const launchModel = normLaunch.model;
  const launchEffort = normLaunch.effort;
  const approvedCands = Object.values(authoritativeRole.candidates || {}).filter((c) => c.enabled);
  const matched = approvedCands.find((c) => {
    const normApproved = normalizeAgentModelEffort({ agent: c.agent, model: c.model || null, effort: c.effort || null });
    return (
      (!candidate?.candidate_id || c.candidate_id === candidate.candidate_id) &&
      c.agent === candidate?.agent &&
      normApproved.model === launchModel &&
      normApproved.effort === launchEffort &&
      normalizeSurface(c.surface) === launchSurface
    );
  });
  if (!matched) {
    throw new OrcaTeamError(
      "ERR_KICKOFF_PLAN_MISMATCH",
      `Launch parameters for role "${canonicalRole}" (${candidate?.agent || "unknown"} / ${launchModel || "CLI default"} / ${launchEffort || "default"} / ${launchSurface || "auto"}) do not match ${authorityLabel}.`,
      {
        packId: pack.pack_id,
        role: canonicalRole,
        requested: {
          candidate_id: candidate?.candidate_id || null,
          agent: candidate?.agent || null,
          model: launchModel,
          effort: launchEffort,
          surface: launchSurface
        },
        approvedCandidates: approvedCands
      }
    );
  }
  return { approved: true, confirmation: conf, approvedRole: authoritativeRole, approvedCandidate: matched };
}

export function resolveEffectiveRoleFromSchedule({ roster, effective, pack, role }) {
  const canonicalRole = normalizeRoleKey(role, pack);
  if (effective && typeof effective.roles === "object" && effective.roles !== null) {
    const canonicalEffectiveRoles = pack?.manifest?.role_aliases
      ? canonicalRoutingRoles(effective.roles, pack)
      : effective.roles;
    const diskRole = canonicalEffectiveRoles[canonicalRole] || null;
    return diskRole
      ? {
          ...diskRole,
          candidates: { ...(diskRole.candidates || {}) },
          from_confirmed_schedule: false
        }
      : null;
  }
  const conf = getPackKickoffConfirmation(roster, pack.pack_id);
  if (conf && conf.pack_id === pack.pack_id) {
    const approvedRole = conf.approved_schedule?.roles?.[canonicalRole];
    if (approvedRole) {
      return {
        ...approvedRole,
        candidates: { ...(approvedRole.candidates || {}) },
        from_confirmed_schedule: true
      };
    }
  }
  return null;
}

export function parseScheduleInput({ scheduleJson = null, fromJsonPath = null } = {}) {
  if (scheduleJson && fromJsonPath) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Use --schedule-json or --from-json, not both.");
  }
  if (fromJsonPath) {
    const resolved = path.resolve(fromJsonPath);
    return JSON.parse(fs.readFileSync(resolved, "utf8"));
  }
  if (scheduleJson) {
    return JSON.parse(scheduleJson);
  }
  return null;
}
