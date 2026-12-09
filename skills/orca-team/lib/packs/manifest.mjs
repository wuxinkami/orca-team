import { OrcaTeamError } from "../core/errors.mjs";

const topKeys = [
  "schema_version", "pack_id", "title", "description", "orchestration_file", "roles_dir",
  "allow_multi_pm", "single_pm_scope", "user_entry_roles", "default_active_roles",
  "role_aliases", "claim_policy", "roles"
];
const optionalTopKeys = ["action_skills", "phases", "worker_roles"];
const actionSkillKeys = ["recommended_skills", "required_skills", "verify_mode"];
const phaseKeys = ["roles", "requires_phase_confirmation"];
const VALID_VERIFY_MODES = new Set(["none", "report", "if_installed", "required"]);
const policyKeys = [
  "design_phase_issuer_role", "design_phase_requires_lead", "design_artifact_allowlist",
  "dev_phase_issuer_role", "allow_pm_delegation"
];
const roleKeys = ["file", "title", "headed_only", "multi_candidate_lead_mode", "user_facing"];
const optionalRoleKeys = ["summary", "primary_deputy_mode"];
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
  record(manifest, "manifest", topKeys, optionalTopKeys);
  check(manifest.schema_version === 1, "schema_version", "expected version 1");
  check(isPackId(expectedId) && manifest.pack_id === expectedId, "pack_id", "expected the pack directory's identifier");
  textField(manifest.title, "title");
  textField(manifest.description, "description");
  check(manifest.orchestration_file === "orchestration.md", "orchestration_file", "expected orchestration.md");
  check(manifest.roles_dir === "roles", "roles_dir", "expected roles");
  bool(manifest.allow_multi_pm, "allow_multi_pm");
  check(manifest.single_pm_scope === (manifest.allow_multi_pm ? null : "workspace"), "single_pm_scope", "inconsistent PM scope");

  record(manifest.roles, "roles");
  const knownRole = role => isRoleName(role) && Object.hasOwn(manifest.roles, role);
  for (const [name, role] of Object.entries(manifest.roles)) {
    const field = `roles.${name}`;
    check(isRoleName(name), field, "invalid role name");
    record(role, field, roleKeys, optionalRoleKeys);
    check(role.file === `${name}.md`, `${field}.file`, "expected the role's Markdown basename");
    textField(role.title, `${field}.title`);
    check(role.headed_only === true, `${field}.headed_only`, "a visible member is required");
    bool(role.multi_candidate_lead_mode, `${field}.multi_candidate_lead_mode`);
    bool(role.user_facing, `${field}.user_facing`);
    if (role.summary !== undefined) textField(role.summary, `${field}.summary`);
    if (role.primary_deputy_mode !== undefined) bool(role.primary_deputy_mode, `${field}.primary_deputy_mode`);
  }
  nameList(manifest.user_entry_roles, "user_entry_roles", knownRole);
  nameList(manifest.default_active_roles, "default_active_roles", knownRole);
  record(manifest.role_aliases, "role_aliases");
  for (const [alias, target] of Object.entries(manifest.role_aliases)) {
    check(isRoleName(alias) && !knownRole(alias) && knownRole(target), `role_aliases.${alias}`, "invalid or ambiguous alias");
  }
  const policy = manifest.claim_policy;
  record(policy, "claim_policy", policyKeys);
  check(policy.design_phase_issuer_role === null || knownRole(policy.design_phase_issuer_role),
    "claim_policy.design_phase_issuer_role", "unknown role");
  check(knownRole(policy.dev_phase_issuer_role), "claim_policy.dev_phase_issuer_role", "unknown role");
  bool(policy.design_phase_requires_lead, "claim_policy.design_phase_requires_lead");
  bool(policy.allow_pm_delegation, "claim_policy.allow_pm_delegation");
  nameList(policy.design_artifact_allowlist, "claim_policy.design_artifact_allowlist", artifactPath);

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
  return manifest;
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
