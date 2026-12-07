import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { safeRealpath } from "../core/paths.mjs";
import { resolveActiveSkills } from "./packet.mjs";

export const SECRETARY_ALLOWED_SKILLS = Object.freeze(new Set(["orca-team", "orca-team-setup"]));

const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateSkillName(skillName) {
  if (typeof skillName !== "string" || !SAFE_SKILL_NAME_RE.test(skillName) || skillName.includes("..")) {
    throw new OrcaTeamError(
      "ERR_INVALID_SKILL_NAME",
      `Invalid skill name "${String(skillName)}": must be a single directory name matching [A-Za-z0-9][A-Za-z0-9._-]*.`,
      { skill: skillName }
    );
  }
  return skillName;
}

export function getRecipientSkillSearchDirs({
  agent = null,
  homeDir = os.homedir(),
  workspaceRoot = null,
  env = process.env
} = {}) {
  const normalized = String(agent || "").trim().toLowerCase();
  const claudeBase = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(homeDir, ".claude");
  const dirs = [];
  const push = (scope, dir) => {
    if (dir) dirs.push({ scope, dir });
  };

  if (normalized === "claude") {
    if (workspaceRoot) push("workspace_claude", path.join(workspaceRoot, ".claude", "skills"));
    push("claude_global", path.join(claudeBase, "skills"));
    if (workspaceRoot) push("workspace_shared", path.join(workspaceRoot, ".agents", "skills"));
  } else if (normalized === "antigravity" || normalized === "gemini") {
    if (workspaceRoot) push("workspace_gemini", path.join(workspaceRoot, ".gemini", "skills"));
    push("gemini_global", path.join(homeDir, ".gemini", "skills"));
    if (workspaceRoot) push("workspace_shared", path.join(workspaceRoot, ".agents", "skills"));
  } else if (normalized === "cursor") {
    if (workspaceRoot) push("workspace_cursor", path.join(workspaceRoot, ".cursor", "skills"));
    push("cursor_global", path.join(homeDir, ".cursor", "skills"));
    if (workspaceRoot) push("workspace_shared", path.join(workspaceRoot, ".agents", "skills"));
  } else if (normalized === "opencode") {
    if (workspaceRoot) push("workspace_opencode", path.join(workspaceRoot, ".opencode", "skills"));
    push("opencode_global", path.join(homeDir, ".config", "opencode", "skills"));
    if (workspaceRoot) push("workspace_shared", path.join(workspaceRoot, ".agents", "skills"));
  } else {
    // codex, pi, or generic agent -> standard .agents/skills
    if (workspaceRoot) push("workspace_shared", path.join(workspaceRoot, ".agents", "skills"));
    push("global_shared", path.join(homeDir, ".agents", "skills"));
  }
  return dirs;
}

function locateSkillForRecipient(skillName, searchDirs) {
  validateSkillName(skillName);
  const hits = [];
  const seenReal = new Set();
  for (const { scope, dir } of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    // Keep candidate strictly a direct child of dir (while allowing explicitly installed symlinks at <dir>/<skillName>).
    const entryDir = path.join(dir, skillName);
    if (path.dirname(entryDir) !== path.resolve(dir)) continue;
    const candidateMd = path.join(entryDir, "SKILL.md");
    if (!fs.existsSync(candidateMd)) continue;
    let realMd;
    try {
      realMd = safeRealpath(candidateMd);
    } catch {
      continue;
    }
    if (seenReal.has(realMd)) continue;
    seenReal.add(realMd);
    hits.push({ scope, skill_md_path: realMd });
  }
  if (hits.length === 0) {
    return { status: "not_found", source_scope: null, skill_md_path: null, candidates: [] };
  }
  // Highest-priority scope wins; if workspace + global both exist, workspace overrides cleanly while keeping candidates transparent.
  return {
    status: "resolved",
    source_scope: hits[0].scope,
    skill_md_path: hits[0].skill_md_path,
    candidates: hits
  };
}

/**
 * Resolves effective skills for a specific recipient and action purely from metadata
 * (never reading SKILL.md bodies into the caller/secretary context).
 */
export function resolveRecipientSkills({
  agent = null,
  recipientRole = null,
  homeDir = os.homedir(),
  workspaceRoot = null,
  env = process.env,
  roleDefaults = [],
  actionSpec = null,
  mode = "inherit",
  extraSkills = []
} = {}) {
  const recommended = Array.isArray(actionSpec?.recommended_skills) ? actionSpec.recommended_skills : [];
  const required = Array.isArray(actionSpec?.required_skills) ? actionSpec.required_skills : [];
  const actionVerifyMode = actionSpec?.verify_mode || "none";
  const requiredSet = new Set(required);
  const actionSkillSet = new Set([...recommended, ...required]);

  if (recipientRole === "secretary") {
    const requested = resolveActiveSkills({
      defaultSkills: (roleDefaults || []).filter((s) => SECRETARY_ALLOWED_SKILLS.has(s)),
      mode,
      skills: extraSkills
    });
    const forbidden = requested.filter((s) => !SECRETARY_ALLOWED_SKILLS.has(s));
    if (forbidden.length > 0) {
      throw new OrcaTeamError(
        "ERR_SECRETARY_SKILL_FORBIDDEN",
        `Secretary may only load explicit Orca team skills (${Array.from(SECRETARY_ALLOWED_SKILLS).join(", ")}); refused: ${forbidden.join(", ")}.`,
        { forbidden }
      );
    }
    const searchDirs = getRecipientSkillSearchDirs({ agent, homeDir, workspaceRoot, env });
    return {
      effective_skills: requested,
      verify_mode: "none",
      entries: requested.map((skill) => ({
        skill,
        required: false,
        verify_mode: "none",
        ...locateSkillForRecipient(skill, searchDirs)
      }))
    };
  }

  const baseDefaults = Array.from(new Set([...(roleDefaults || []), ...recommended, ...required]));
  const effective = resolveActiveSkills({
    defaultSkills: baseDefaults,
    mode,
    skills: extraSkills
  });

  // Action-required skills can never be stripped via clear/replace!
  const missingRequired = required.filter((s) => !effective.includes(s));
  if (missingRequired.length > 0) {
    throw new OrcaTeamError(
      "ERR_REQUIRED_SKILL_CLEARED",
      `Action "${actionSpec?.action_id || "action"}" requires skill(s) [${missingRequired.join(", ")}] which cannot be removed by mode "${mode}".`,
      { actionId: actionSpec?.action_id || null, mode, missingRequired }
    );
  }

  const searchDirs = getRecipientSkillSearchDirs({ agent, homeDir, workspaceRoot, env });
  const entries = effective.map((skill) => {
    const isReq = requiredSet.has(skill);
    const inAction = actionSkillSet.has(skill);
    const entryVerifyMode = isReq
      ? (actionVerifyMode === "none" ? "required" : actionVerifyMode)
      : (inAction ? actionVerifyMode : "none");
    return {
      skill,
      required: isReq,
      verify_mode: entryVerifyMode,
      ...locateSkillForRecipient(skill, searchDirs)
    };
  });

  return {
    effective_skills: effective,
    verify_mode: actionVerifyMode,
    entries
  };
}

export function requiredSkillsForVerification(skillEntries = []) {
  return (skillEntries || []).filter((entry) => {
    if (!entry?.skill) return false;
    if (entry.verify_mode === "required") return true;
    if (entry.verify_mode === "if_installed" && entry.status === "resolved") return true;
    return false;
  });
}

export function verifySkillEvidenceReceipt({
  skillEntries = [],
  receiptFields = {},
  contextLabel = "receipt"
} = {}) {
  const mustVerify = requiredSkillsForVerification(skillEntries);
  if (mustVerify.length === 0) {
    return { verified: true, required_skills: [], evidence: [] };
  }

  const rawEvidence = receiptFields.skill_evidence;
  let parsedEvidence = null;
  if (Array.isArray(rawEvidence)) {
    parsedEvidence = rawEvidence;
  } else if (typeof rawEvidence === "string" && rawEvidence.trim()) {
    try {
      const parsed = JSON.parse(rawEvidence);
      if (Array.isArray(parsed)) parsedEvidence = parsed;
    } catch {
      parsedEvidence = null;
    }
  }

  if (!parsedEvidence || parsedEvidence.length === 0) {
    const reqList = mustVerify.map((e) => e.skill);
    throw new OrcaTeamError(
      "ERR_MISSING_SKILL_EVIDENCE",
      `${contextLabel} must include skill_evidence JSON array proving usage of [${reqList.join(", ")}].`,
      { requiredSkills: reqList, missingSkills: reqList }
    );
  }

  const bySkill = new Map();
  for (const item of parsedEvidence) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.skill !== "string" || typeof item.source !== "string" || typeof item.rule !== "string") continue;
    if (item.status === "missing" || item.status === "blocked") continue;
    const sk = item.skill.trim();
    const src = item.source.trim();
    const rule = item.rule.trim();
    if (sk && src.length >= 3 && rule.length >= 4) {
      bySkill.set(sk, { skill: sk, source: src, rule });
    }
  }

  const missing = [];
  const accepted = [];
  for (const entry of mustVerify) {
    const found = bySkill.get(entry.skill);
    if (!found) {
      missing.push(entry.skill);
    } else {
      accepted.push(found);
    }
  }
  if (missing.length > 0) {
    throw new OrcaTeamError(
      "ERR_MISSING_SKILL_EVIDENCE",
      `${contextLabel} is missing concrete string skill_evidence (skill, source>=3 chars, rule>=4 chars) for: ${missing.join(", ")}.`,
      { requiredSkills: mustVerify.map((e) => e.skill), missingSkills: missing }
    );
  }
  return {
    verified: true,
    attestation: "self_reported_receipt",
    required_skills: mustVerify.map((e) => e.skill),
    evidence: accepted
  };
}
