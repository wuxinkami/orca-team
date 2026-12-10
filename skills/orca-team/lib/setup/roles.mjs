import fs from "node:fs";
import { ensureStrategyDocsMaterialized, readExistingPackRoutingRaw, withRoutingLock } from "./routing-file.mjs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { assertInsideDir, canonicalRoutingRoles, loadEffectiveConfig, normalizeRoleKey, removeLegacyActivationDefaults, validateRoleAliases } from "../config/routing.mjs";
import { AGENT_CAPABILITIES, normalizeSurface, validateLaunchPreferences } from "../orca/capabilities.mjs";
import { SECRETARY_ALLOWED_SKILLS, validateSkillName } from "../protocol/skills.mjs";
import { atomicWriteJson, writeExclusiveFile } from "../core/lock-store.mjs";

function normalizeOptionalOverride(val) {
  if (val === undefined) return { provided: false, value: undefined };
  if (val === null || val === "" || String(val).trim().toLowerCase() === "default") {
    return { provided: true, value: null };
  }
  return { provided: true, value: String(val).trim() };
}

function applySingleRolePatch(nextRaw, effectiveRoles, patch, scope) {
  const canonicalRole = normalizeRoleKey(patch.role);
  const effectiveRole = effectiveRoles?.[canonicalRole] || {};
  nextRaw.roles = nextRaw.roles || {};
  const existingRoleRaw = nextRaw.roles[canonicalRole] || {};
  const beforeView = structuredClone(existingRoleRaw);

  const roleObj = structuredClone(existingRoleRaw);
  if (roleObj.enabled === undefined) {
    roleObj.enabled = effectiveRole.enabled !== undefined ? effectiveRole.enabled : true;
  }
  if (patch.enabled !== undefined) {
    roleObj.enabled = Boolean(patch.enabled);
  }
  if (patch.default_active !== undefined) {
    roleObj.default_active = Boolean(patch.default_active);
  }
  const incomingSkills = patch.default_skills !== undefined ? patch.default_skills : patch.skills;
  if (incomingSkills !== undefined) {
    if (!Array.isArray(incomingSkills)) {
      throw new OrcaTeamError("ERR_INVALID_CONFIG", `Role "${canonicalRole}" default_skills must be an array of skill names.`);
    }
    const cleanSkills = Array.from(new Set(incomingSkills.map((s) => validateSkillName(String(s).trim()))));
    if (canonicalRole === "secretary") {
      const bad = cleanSkills.filter((s) => !SECRETARY_ALLOWED_SKILLS.has(s));
      if (bad.length > 0) {
        throw new OrcaTeamError("ERR_SECRETARY_SKILL_FORBIDDEN", `Secretary cannot bind non-Orca skills: ${bad.join(", ")}.`, { forbidden: bad });
      }
    }
    roleObj.default_skills = cleanSkills;
  }
  roleObj.candidates = roleObj.candidates || {};

  const applyCandidatePatch = (cid, candPatch) => {
    const existingCand = effectiveRole.candidates?.[cid] || {};
    const nextCand = { ...roleObj.candidates[cid] };

    const prevAgent = existingCand.agent || null;
    const prevModel = existingCand.model || null;

    if (candPatch.agent !== undefined) {
      nextCand.agent = String(candPatch.agent).trim();
    }
    const selectedAgent = nextCand.agent ?? prevAgent;
    if (!selectedAgent) {
      throw new OrcaTeamError("ERR_MISSING_AGENT", `Candidate "${cid}" under role "${canonicalRole}" requires an agent ID.`);
    }

    const modelOv = normalizeOptionalOverride(candPatch.model);
    if (modelOv.provided) {
      if (modelOv.value === null && scope === "global") delete nextCand.model;
      else nextCand.model = modelOv.value;
    }

    const agentChanged = prevAgent !== selectedAgent;
    const selectedModel = modelOv.provided ? modelOv.value :
      (Object.hasOwn(nextCand, "model") ? nextCand.model : agentChanged ? null : prevModel);
    const modelChanged = prevModel !== selectedModel;

    const effortOv = normalizeOptionalOverride(candPatch.effort);
    if (effortOv.provided) {
      if (effortOv.value === null && scope === "global") delete nextCand.effort;
      else nextCand.effort = effortOv.value;
    } else if (nextCand.effort != null && (agentChanged || modelChanged || !selectedModel)) {
      // A concrete effort belongs to the old model. A null override still means not to inherit.
      delete nextCand.effort;
    }

    const surface = candPatch.surface !== undefined ? normalizeSurface(candPatch.surface) : existingCand.surface;
    if (candPatch.surface !== undefined) {
      if (surface === null && scope === "global") delete nextCand.surface;
      else nextCand.surface = surface;
    }

    if (candPatch.enabled !== undefined) {
      nextCand.enabled = Boolean(candPatch.enabled);
    }

    // Validate against Orca v1.4.290 45-agent capability matrix BEFORE saving!
    const isSuffixEffortAgent = Boolean(AGENT_CAPABILITIES[selectedAgent]?.effortInModelSuffix);
    let modelToValidate = selectedModel;
    const effortToValidate = effortOv.provided ? effortOv.value : (agentChanged || modelChanged ? null : existingCand.effort);
    if (isSuffixEffortAgent && !modelOv.provided && effortOv.provided && effortOv.value && modelToValidate) {
      modelToValidate = modelToValidate.replace(/-(minimal|low|medium|high|xhigh|max|ultra)$/i, "");
    }
    const validated = validateLaunchPreferences({
      agent: selectedAgent,
      surface,
      model: modelToValidate,
      effort: effortToValidate
    });
    if (isSuffixEffortAgent) {
      if (validated.model) nextCand.model = validated.model;
      else if (modelOv.provided && modelOv.value === null && scope === "global") delete nextCand.model;
      delete nextCand.effort;
    }

    roleObj.candidates[cid] = nextCand;
  };

  if (patch.candidates && typeof patch.candidates === "object") {
    for (const [cid, candPatch] of Object.entries(patch.candidates)) {
      if (candPatch === null) {
        delete roleObj.candidates[cid];
      } else {
        applyCandidatePatch(cid, candPatch);
      }
    }
  } else if (
    patch.removeCandidate ||
    patch.candidateId !== undefined ||
    patch.agent !== undefined ||
    patch.model !== undefined ||
    patch.effort !== undefined ||
    patch.surface !== undefined
  ) {
    const defaultKeyForAgent = (ag) => {
      const clean = String(ag).trim();
      return clean === "antigravity" ? "agy" : clean;
    };
    const fallbackCid =
      patch.candidateId ||
      roleObj.default_candidate ||
      effectiveRole.default_candidate ||
      (patch.agent ? defaultKeyForAgent(patch.agent) : null);
    if (!fallbackCid) {
      throw new OrcaTeamError("ERR_MISSING_CANDIDATE", `Cannot determine candidate ID for role "${canonicalRole}"; pass --candidate or --agent.`);
    }
    if (patch.removeCandidate) {
      delete roleObj.candidates[fallbackCid];
    } else {
      applyCandidatePatch(fallbackCid, {
        agent: patch.agent,
        model: patch.model,
        effort: patch.effort,
        surface: patch.surface,
        enabled: patch.candidateEnabled
      });
      if (patch.setDefault || !roleObj.default_candidate) {
        roleObj.default_candidate = fallbackCid;
      }
    }
  }

  if (patch.default_candidate !== undefined) {
    roleObj.default_candidate = patch.default_candidate;
  }

  const incomingReview = patch.default_review !== undefined ? patch.default_review : patch.default_dual_review;
  const clearRev = patch.clearDualReview || incomingReview === null;
  if (clearRev) {
    delete roleObj.default_review;
    delete roleObj.default_dual_review;
  } else if (incomingReview || patch.dualReviewLead || (patch.dualReviewParticipants && patch.dualReviewParticipants.length > 0)) {
    const dr = incomingReview || {
      lead: patch.dualReviewLead,
      participants: patch.dualReviewParticipants || []
    };
    const participants = Array.isArray(dr.participants) ? dr.participants.map((p) => String(p).trim()).filter(Boolean) : [];
    const uniqueParticipants = Array.from(new Set(participants));
    if (uniqueParticipants.length < 1 || uniqueParticipants.length !== participants.length) {
      throw new OrcaTeamError("ERR_INVALID_REVIEW_CONFIG", `Role "${canonicalRole}" review requires at least 1 distinct participant (no duplicates).`);
    }
    const lead = dr.lead ? String(dr.lead).trim() : uniqueParticipants[0];
    if (!uniqueParticipants.includes(lead)) {
      throw new OrcaTeamError("ERR_INVALID_REVIEW_CONFIG", `Role "${canonicalRole}" review lead "${lead}" must be included in participants.`);
    }
    const mergedCandidates = { ...(effectiveRole.candidates || {}), ...(roleObj.candidates || {}) };
    for (const p of uniqueParticipants) {
      if (!mergedCandidates[p] || mergedCandidates[p].enabled === false) {
        throw new OrcaTeamError("ERR_CANDIDATE_NOT_FOUND", `Review participant "${p}" is missing or disabled under role "${canonicalRole}".`);
      }
    }
    roleObj.default_review = { lead, participants: uniqueParticipants };
    delete roleObj.default_dual_review;
  }

  nextRaw.roles[canonicalRole] = roleObj;
  return {
    role: canonicalRole,
    before: beforeView,
    after: structuredClone(roleObj)
  };
}

export function setupSetRole(options = {}) {
  return withRoutingLock(options, target => updateRoles(options, target));
}

function updateRoles({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  packId = null,
  skillRoot = undefined,
  role = null,
  candidateId = undefined,
  agent = undefined,
  model = undefined,
  effort = undefined,
  surface = undefined,
  enabled = undefined,
  defaultActive = undefined,
  candidateEnabled = undefined,
  setDefault = false,
  removeCandidate = false,
  dualReviewLead = undefined,
  dualReviewParticipants = [],
  clearDualReview = false,
  batchRoles = null,
  freshWorkerPerTask = undefined,
  apply = false
}, target) {
  const { dir: targetDir, file: targetFile, configFile, packId: resolvedPackId } = target;
  const effective = loadEffectiveConfig({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null,
    packId: resolvedPackId,
    skillRoot,
    allowUninitialized: true
  });

  const existingRaw = readExistingPackRoutingRaw(target, { homeDir, workspaceRoot, scope, skillRoot });
  const nextRaw = structuredClone(existingRaw);
  nextRaw.schema_version = 2;
  nextRaw.pack_id = resolvedPackId;
  delete nextRaw.active_pack;
  delete nextRaw.active_orchestration;
  nextRaw.roles = canonicalRoutingRoles(nextRaw.roles, effective.pack);

  const patches = [];
  if (batchRoles && typeof batchRoles === "object") {
    validateRoleAliases(batchRoles, { file: "--from-json", layer: scope }, effective.pack);
    for (const [roleKey, rolePatch] of Object.entries(canonicalRoutingRoles(batchRoles, effective.pack))) {
      if (!rolePatch || typeof rolePatch !== "object") {
        throw new OrcaTeamError("ERR_INVALID_CONFIG", `Batch role entry "${roleKey}" must be an object.`);
      }
      patches.push({ ...rolePatch, role: roleKey });
    }
  } else if (freshWorkerPerTask === undefined) {
    if (!role) {
      throw new OrcaTeamError("ERR_MISSING_ARG", "setup set-role requires --role <role> or --from-json <file>.");
    }
    patches.push({
      role,
      candidateId,
      agent,
      model,
      effort,
      surface,
      enabled,
      default_active: defaultActive,
      candidateEnabled,
      setDefault,
      removeCandidate,
      dualReviewLead,
      dualReviewParticipants,
      clearDualReview
    });
  }

  if (patches.some(patch => patch.default_active !== undefined)) {
    removeLegacyActivationDefaults(nextRaw, scope);
  }
  const changes = [];
  for (const patch of patches) {
    changes.push(applySingleRolePatch(nextRaw, effective.roles || {}, { ...patch, role: normalizeRoleKey(patch.role, effective.pack) }, scope));
  }
  if (typeof freshWorkerPerTask === "boolean") {
    nextRaw.fresh_worker_per_task = freshWorkerPerTask;
  } else if (freshWorkerPerTask === null) {
    delete nextRaw.fresh_worker_per_task;
  }

  if (apply) {
    fs.mkdirSync(targetDir, { recursive: true });
    if (scope === "workspace") {
      assertInsideDir(workspaceRoot, targetDir, "ERR_PROJECT_SECURITY_VIOLATION");
      assertInsideDir(workspaceRoot, targetFile, "ERR_PROJECT_SECURITY_VIOLATION");
    }
    ensureStrategyDocsMaterialized(target, { sourcePack: target.pack });
    atomicWriteJson(targetFile, nextRaw);
    if (scope === "global" && Object.keys(nextRaw.roles || {}).length > 0 && !fs.existsSync(configFile)) {
      try {
        writeExclusiveFile(configFile, JSON.stringify({ schema_version: 2, active_pack: resolvedPackId }, null, 2) + "\n");
      } catch (err) {
        if (err.code !== "ERR_ALREADY_EXISTS") throw err;
      }
    }
  }

  return {
    scope,
    pack_id: resolvedPackId,
    target_file: targetFile,
    applied: Boolean(apply),
    changes
  };
}
