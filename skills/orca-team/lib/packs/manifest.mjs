import { OrcaTeamError } from "../core/errors.mjs";

const requiredTopKeys = [
  "schema_version", "pack_id", "title", "description", "orchestration_file", "roles_dir", "roles"
];
const optionalTopKeys = [
  "allow_multi_pm", "single_pm_scope", "user_entry_roles", "default_active_roles",
  "role_aliases", "claim_policy", "action_skills", "phases", "worker_roles",
  "require_kickoff_confirmation", "task_worktree"
];
const actionSkillKeys = ["recommended_skills", "required_skills", "verify_mode"];
const phaseKeys = ["roles", "requires_phase_confirmation"];
const VALID_VERIFY_MODES = new Set(["none", "report", "if_installed", "required"]);
const VALID_WRITE_CLAIM_MODES = new Set(["none", "design_artifacts", "all"]);
const VALID_WORKTREE_PLACEMENTS = new Set(["home", "task"]);
const VALID_TASK_WORKTREE_MODES = new Set(["ask", "off", "auto"]);
const policyKeys = [
  "design_phase_issuer_role", "design_phase_requires_lead", "design_artifact_allowlist",
  "dev_phase_issuer_role", "allow_pm_delegation"
];
const requiredRoleKeys = ["file", "title"];
const optionalRoleKeys = [
  "headed_only", "multi_candidate_lead_mode", "user_facing",
  "summary", "primary_deputy_mode", "write_claim_mode", "worktree_placement"
];
const reservedNames = new Set([
  "__proto__", "constructor", "argv", "args", "env", "environment", "host", "shell",
  "command", "cmd", "bin", "executable", "sandbox", "permissions", "approval", "approvals",
  "orca_cli_path", "cli_path", "host_path", "pairing_code"
]);

export function invalidManifest(field, message) {
  return new OrcaTeamError("ERR_INVALID_PACK_MANIFEST", `Invalid pack manifest at ${field}: ${message}.`, { field });
}

function check(condition, field, message) {
  if (!condition) throw invalidManifest(field, message);
}

function record(value, field, keys = null, optionalKeys = []) {
  check(value && typeof value === "object" && !Array.isArray(value), field, "expected an object");
  if (!keys) return;
  const allowed = new Set([...keys, ...optionalKeys]);
  for (const key of Object.keys(value)) check(allowed.has(key), `${field}.${key}`, "unknown field");
  for (const key of keys) check(Object.hasOwn(value, key), `${field}.${key}`, "missing field");
}

function textField(value, field) {
  check(typeof value === "string" && value.trim().length > 0, field, "expected nonempty text");
}

function bool(value, field) {
  check(typeof value === "boolean", field, "expected a boolean");
}

export function isRoleName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]*$/.test(value) &&
    !reservedNames.has(value) && !/^(?:dangerously|skip[_-]?approval)/.test(value);
}

export const isPackId = isRoleName;

export function isValidBranchName(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || s.length > 128) return false;
  if (s.startsWith("-") || s.startsWith("/") || s.endsWith("/") || s.endsWith(".")) return false;
  if (/[\s~^:?*\[\\]|\.\.|@\{|\/\//.test(s)) return false;
  return true;
}

export function normalizeTaskWorktreeConfig(raw, { field = "task_worktree", errorCode = "ERR_INVALID_PACK_MANIFEST" } = {}) {
  if (raw === undefined || raw === null) return { mode: "ask", base_branch: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new OrcaTeamError(errorCode, `Field "${field}" must be an object.`, { field });
  }
  for (const key of Object.keys(raw)) {
    if (key !== "mode" && key !== "base_branch") {
      throw new OrcaTeamError(errorCode, `Unknown field "${field}.${key}".`, { field: `${field}.${key}` });
    }
  }
  const rawMode = raw.mode === undefined || raw.mode === null ? "ask" : String(raw.mode).trim().toLowerCase();
  if (!VALID_TASK_WORKTREE_MODES.has(rawMode)) {
    throw new OrcaTeamError(errorCode, `Field "${field}.mode" must be one of ask, off, or auto.`, { field: `${field}.mode`, value: raw.mode });
  }
  let baseBranch = null;
  if (raw.base_branch !== undefined && raw.base_branch !== null && String(raw.base_branch).trim() !== "") {
    const trimmed = String(raw.base_branch).trim();
    if (!isValidBranchName(trimmed)) {
      throw new OrcaTeamError(errorCode, `Invalid branch name "${trimmed}" in "${field}.base_branch".`, { field: `${field}.base_branch`, value: trimmed });
    }
    baseBranch = trimmed;
  }
  return { mode: rawMode, base_branch: baseBranch };
}

function nameList(value, field, validate) {
  check(Array.isArray(value) && value.length > 0, field, "expected a nonempty list");
  check(new Set(value).size === value.length && value.every(validate), field, "invalid or duplicate entry");
}

function artifactPath(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_./-]+$/.test(value)) return false;
  const segments = value.replace(/\/$/, "").split("/");
  return segments.every(segment => segment !== "" && segment !== "." && segment !== "..");
}

function isSkillName(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) && !value.includes("..");
}

function optionalNameList(value, field, validate) {
  check(Array.isArray(value), field, "expected a list");
  check(new Set(value).size === value.length && value.every(validate), field, "invalid or duplicate entry");
}

export function validatePackManifest(manifest, expectedId = manifest?.pack_id) {
  record(manifest, "manifest", requiredTopKeys, optionalTopKeys);
  check(manifest.schema_version === 1 || manifest.schema_version === 2, "schema_version", "expected version 1 or 2");
  check(isPackId(expectedId) && manifest.pack_id === expectedId, "pack_id", "expected the pack directory's identifier");
  textField(manifest.title, "title");
  textField(manifest.description, "description");
  check(manifest.orchestration_file === "orchestration.md", "orchestration_file", "expected orchestration.md");
  check(manifest.roles_dir === "roles", "roles_dir", "expected roles");

  record(manifest.roles, "roles");
  const roleEntries = Object.entries(manifest.roles);
  check(roleEntries.length > 0, "roles", "expected at least one role");
  const knownRole = role => isRoleName(role) && Object.hasOwn(manifest.roles, role);
  const normalizedRoles = {};
  for (const [name, role] of roleEntries) {
    const field = `roles.${name}`;
    check(isRoleName(name), field, "invalid role name");
    record(role, field, requiredRoleKeys, optionalRoleKeys);
    check(role.file === `${name}.md`, `${field}.file`, "expected the role's Markdown basename");
    textField(role.title, `${field}.title`);
    if (role.headed_only !== undefined) {
      check(role.headed_only === true, `${field}.headed_only`, "a visible member is required");
    }
    if (role.multi_candidate_lead_mode !== undefined) bool(role.multi_candidate_lead_mode, `${field}.multi_candidate_lead_mode`);
    if (role.user_facing !== undefined) bool(role.user_facing, `${field}.user_facing`);
    if (role.summary !== undefined) textField(role.summary, `${field}.summary`);
    if (role.primary_deputy_mode !== undefined) bool(role.primary_deputy_mode, `${field}.primary_deputy_mode`);
    if (role.write_claim_mode !== undefined) {
      check(VALID_WRITE_CLAIM_MODES.has(role.write_claim_mode), `${field}.write_claim_mode`, "expected none, design_artifacts, or all");
    }
    if (role.worktree_placement !== undefined) {
      check(VALID_WORKTREE_PLACEMENTS.has(role.worktree_placement), `${field}.worktree_placement`, "expected home or task");
    }
    normalizedRoles[name] = {
      ...role,
      headed_only: true,
      multi_candidate_lead_mode: Boolean(role.multi_candidate_lead_mode),
      user_facing: Boolean(role.user_facing),
      primary_deputy_mode: Boolean(role.primary_deputy_mode),
      ...(role.worktree_placement ? { worktree_placement: role.worktree_placement } : {})
    };
  }

  let userEntryRoles;
  if (manifest.user_entry_roles !== undefined) {
    nameList(manifest.user_entry_roles, "user_entry_roles", knownRole);
    userEntryRoles = [...manifest.user_entry_roles];
  } else {
    const facing = Object.keys(normalizedRoles).filter(r => r !== "secretary" && normalizedRoles[r].user_facing);
    userEntryRoles = facing.length > 0 ? facing : [Object.keys(normalizedRoles)[0]];
  }

  let defaultActiveRoles;
  if (manifest.default_active_roles !== undefined) {
    optionalNameList(manifest.default_active_roles, "default_active_roles", knownRole);
    defaultActiveRoles = [...manifest.default_active_roles];
  } else {
    defaultActiveRoles = [];
  }

  const roleAliases = {};
  if (manifest.role_aliases !== undefined) {
    record(manifest.role_aliases, "role_aliases");
    for (const [alias, target] of Object.entries(manifest.role_aliases)) {
      check(isRoleName(alias) && !knownRole(alias) && knownRole(target), `role_aliases.${alias}`, "invalid or ambiguous alias");
      roleAliases[alias] = target;
    }
  }

  let normalizedPolicy = {
    design_phase_issuer_role: null,
    design_phase_requires_lead: true,
    design_artifact_allowlist: [],
    dev_phase_issuer_role: null,
    allow_pm_delegation: false
  };
  if (manifest.claim_policy !== undefined && manifest.claim_policy !== null) {
    const policy = manifest.claim_policy;
    record(policy, "claim_policy", [], policyKeys);
    if (policy.design_phase_issuer_role !== undefined && policy.design_phase_issuer_role !== null) {
      check(knownRole(policy.design_phase_issuer_role), "claim_policy.design_phase_issuer_role", "unknown role");
    }
    if (policy.dev_phase_issuer_role !== undefined && policy.dev_phase_issuer_role !== null) {
      check(knownRole(policy.dev_phase_issuer_role), "claim_policy.dev_phase_issuer_role", "unknown role");
    }
    if (policy.design_phase_requires_lead !== undefined) {
      bool(policy.design_phase_requires_lead, "claim_policy.design_phase_requires_lead");
    }
    if (policy.allow_pm_delegation !== undefined) {
      bool(policy.allow_pm_delegation, "claim_policy.allow_pm_delegation");
    }
    if (policy.design_artifact_allowlist !== undefined) {
      if (policy.design_phase_issuer_role) {
        nameList(policy.design_artifact_allowlist, "claim_policy.design_artifact_allowlist", artifactPath);
      } else {
        optionalNameList(policy.design_artifact_allowlist, "claim_policy.design_artifact_allowlist", artifactPath);
      }
    } else if (policy.design_phase_issuer_role) {
      throw invalidManifest("claim_policy.design_artifact_allowlist", "missing design artifact allowlist for design issuer");
    }
    normalizedPolicy = {
      design_phase_issuer_role: policy.design_phase_issuer_role ?? null,
      design_phase_requires_lead: policy.design_phase_requires_lead !== undefined ? policy.design_phase_requires_lead : true,
      design_artifact_allowlist: Array.isArray(policy.design_artifact_allowlist) ? [...policy.design_artifact_allowlist] : [],
      dev_phase_issuer_role: policy.dev_phase_issuer_role ?? null,
      allow_pm_delegation: Boolean(policy.allow_pm_delegation)
    };
  }

  const allowMultiPm = manifest.allow_multi_pm !== undefined ? manifest.allow_multi_pm : false;
  if (manifest.allow_multi_pm !== undefined) bool(manifest.allow_multi_pm, "allow_multi_pm");
  const expectedSingleScope = (!allowMultiPm && normalizedPolicy.dev_phase_issuer_role) ? "workspace" : null;
  if (manifest.single_pm_scope !== undefined) {
    if (normalizedPolicy.dev_phase_issuer_role) {
      check(manifest.single_pm_scope === expectedSingleScope, "single_pm_scope", "inconsistent PM scope");
    } else {
      check(manifest.single_pm_scope === null, "single_pm_scope", "must be null when no dev_phase_issuer_role is declared");
    }
  }
  const singlePmScope = manifest.single_pm_scope !== undefined ? manifest.single_pm_scope : expectedSingleScope;

  if (manifest.require_kickoff_confirmation !== undefined) {
    bool(manifest.require_kickoff_confirmation, "require_kickoff_confirmation");
  }
  const requireKickoffConfirmation = manifest.require_kickoff_confirmation !== undefined
    ? manifest.require_kickoff_confirmation
    : true;

  if (manifest.action_skills !== undefined) {
    record(manifest.action_skills, "action_skills");
    for (const [actionId, spec] of Object.entries(manifest.action_skills)) {
      check(/^[a-z][a-z0-9_.-]*$/.test(actionId), `action_skills.${actionId}`, "invalid action id");
      record(spec, `action_skills.${actionId}`, [], actionSkillKeys);
      if (spec.recommended_skills !== undefined) {
        optionalNameList(spec.recommended_skills, `action_skills.${actionId}.recommended_skills`, isSkillName);
      }
      if (spec.required_skills !== undefined) {
        optionalNameList(spec.required_skills, `action_skills.${actionId}.required_skills`, isSkillName);
      }
      if (spec.verify_mode !== undefined) {
        check(VALID_VERIFY_MODES.has(spec.verify_mode), `action_skills.${actionId}.verify_mode`, "expected none, report, if_installed, or required");
      }
    }
  }
  if (manifest.phases !== undefined) {
    record(manifest.phases, "phases");
    for (const [phaseId, spec] of Object.entries(manifest.phases)) {
      check(isRoleName(phaseId), `phases.${phaseId}`, "invalid phase id");
      record(spec, `phases.${phaseId}`, ["roles"], ["requires_phase_confirmation"]);
      nameList(spec.roles, `phases.${phaseId}.roles`, knownRole);
      if (spec.requires_phase_confirmation !== undefined) {
        bool(spec.requires_phase_confirmation, `phases.${phaseId}.requires_phase_confirmation`);
      }
    }
  }
  if (manifest.worker_roles !== undefined) {
    optionalNameList(manifest.worker_roles, "worker_roles", knownRole);
  }
  const taskWorktree = manifest.task_worktree !== undefined
    ? normalizeTaskWorktreeConfig(manifest.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_PACK_MANIFEST" })
    : undefined;

  return {
    ...manifest,
    allow_multi_pm: allowMultiPm,
    single_pm_scope: singlePmScope,
    user_entry_roles: userEntryRoles,
    default_active_roles: defaultActiveRoles,
    role_aliases: roleAliases,
    claim_policy: normalizedPolicy,
    require_kickoff_confirmation: requireKickoffConfirmation,
    ...(taskWorktree ? { task_worktree: taskWorktree } : {}),
    roles: normalizedRoles
  };
}

export function getPackActionSkillSpec(pack, actionId) {
  const raw = pack?.manifest?.action_skills?.[actionId];
  if (!raw) return { action_id: actionId, declared: false, recommended_skills: [], required_skills: [], verify_mode: "none" };
  return {
    action_id: actionId,
    declared: true,
    recommended_skills: [...(raw.recommended_skills || [])],
    required_skills: [...(raw.required_skills || [])],
    verify_mode: raw.verify_mode || "none"
  };
}

export function getPackWorkerRoles(pack) {
  if (Array.isArray(pack?.manifest?.worker_roles)) return new Set(pack.manifest.worker_roles);
  const excluded = new Set([
    "secretary",
    "translator",
    pack?.manifest?.claim_policy?.dev_phase_issuer_role,
    pack?.manifest?.claim_policy?.design_phase_issuer_role
  ].filter(Boolean));
  return new Set(Object.keys(pack?.manifest?.roles || {}).filter((role) => !excluded.has(role)));
}

export function getRolePhase(pack, roleName) {
  const phases = pack?.manifest?.phases;
  if (!phases || typeof phases !== "object") return { phase: "default", requires_phase_confirmation: false };
  for (const [phaseId, spec] of Object.entries(phases)) {
    if (Array.isArray(spec.roles) && spec.roles.includes(roleName)) {
      return { phase: phaseId, requires_phase_confirmation: Boolean(spec.requires_phase_confirmation) };
    }
  }
  return { phase: "default", requires_phase_confirmation: false };
}

/**
 * Determines whether a role runs in the Home Workspace ("home") or inside the task's
 * Managed Task Worktree ("task") when the task uses worktree_mode === "new" (ADR 0007).
 * Control, PM, translator, and design-phase roles default to "home"; code execution,
 * testing, review, and merge roles default to "task".
 */
export function getRoleWorktreePlacement(pack, roleName) {
  const explicit = pack?.roles?.[roleName]?.worktree_placement || pack?.manifest?.roles?.[roleName]?.worktree_placement;
  if (explicit === "home" || explicit === "task") return explicit;
  if (!roleName) return "home";
  const devRole = pack?.manifest?.claim_policy?.dev_phase_issuer_role || null;
  const designRole = pack?.manifest?.claim_policy?.design_phase_issuer_role || null;
  if (roleName === "secretary" || roleName === "translator" || roleName === devRole || roleName === designRole) {
    return "home";
  }
  const phase = getRolePhase(pack, roleName).phase;
  if (phase === "design") return "home";
  if (["grill", "research", "searcher", "prototype", "designer"].includes(roleName)) {
    return "home";
  }
  return "task";
}
