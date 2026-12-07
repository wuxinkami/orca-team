import { OrcaTeamError } from "../core/errors.mjs";

const topKeys = [
  "schema_version", "pack_id", "title", "description", "orchestration_file", "roles_dir",
  "allow_multi_pm", "single_pm_scope", "user_entry_roles", "default_active_roles",
  "role_aliases", "claim_policy", "roles"
];
const policyKeys = [
  "design_phase_issuer_role", "design_phase_requires_lead", "design_artifact_allowlist",
  "dev_phase_issuer_role", "allow_pm_delegation"
];
const roleKeys = ["file", "title", "headed_only", "multi_candidate_lead_mode", "user_facing"];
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

function record(value, field, keys = null) {
  check(value && typeof value === "object" && !Array.isArray(value), field, "expected an object");
  if (!keys) return;
  for (const key of Object.keys(value)) check(keys.includes(key), `${field}.${key}`, "unknown field");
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

export function validatePackManifest(manifest, expectedId = manifest?.pack_id) {
  record(manifest, "manifest", topKeys);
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
    record(role, field, roleKeys);
    check(role.file === `${name}.md`, `${field}.file`, "expected the role's Markdown basename");
    textField(role.title, `${field}.title`);
    check(role.headed_only === true, `${field}.headed_only`, "a visible member is required");
    bool(role.multi_candidate_lead_mode, `${field}.multi_candidate_lead_mode`);
    bool(role.user_facing, `${field}.user_facing`);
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
  return manifest;
}
