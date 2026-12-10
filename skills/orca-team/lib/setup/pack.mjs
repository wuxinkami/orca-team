import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import {
  inspectAllPacks,
  inspectPackConfiguration,
  readConfigIndexFile,
  resolveConfiguredActivePack
} from "../config/routing.mjs";
import { BUILTIN_SKILL_ROOT, listPresetPacks, loadPackForPreview, loadRunnablePack } from "../packs/registry.mjs";
import { normalizeAgentModelEffort } from "../orca/capabilities.mjs";
import { normalizeTaskWorktreeConfig } from "../packs/manifest.mjs";
import { publishStrategyFolder, withConfigIndexLock } from "./routing-file.mjs";

function checkWorkspaceOption(workspaceRoot) {
  if (workspaceRoot !== null && !workspaceRoot.trim()) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "--workspace requires a non-empty directory.");
  }
}

export function setupPackList({ homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const index = resolveConfiguredActivePack({ homeDir, workspaceRoot });
  const inspected = inspectAllPacks({ homeDir, workspaceRoot, skillRoot, resolvedIndex: index });
  const presets = new Set(listPresetPacks({ skillRoot }).map((p) => p.pack_id));

  const packs = inspected.map((info) => {
    const manifest = info.pack?.manifest;
    return {
      pack_id: info.pack_id,
      title: manifest?.title || info.pack_id,
      description: manifest?.description || "",
      user_entry_roles: manifest?.user_entry_roles || [],
      default_active_roles: manifest?.default_active_roles || [],
      configured: Boolean(info.configured),
      is_preset_template: !info.configured && presets.has(info.pack_id),
      has_preset_template: presets.has(info.pack_id),
      active_scope: info.active_scope || null,
      configured_scopes: info.configured_scopes || [],
      global_pack_dir: info.global_pack_dir || null,
      workspace_pack_dir: info.workspace_pack_dir || null,
      global_routing_file: info.global_routing_file || null,
      workspace_routing_file: info.workspace_routing_file || null,
      expected_global_dir: info.expected_global_dir || null,
      expected_workspace_dir: info.expected_workspace_dir || null,
      expected_global_file: info.expected_global_file || null,
      expected_workspace_file: info.expected_workspace_file || null,
      fresh_worker_per_task: info.fresh_worker_per_task ?? null,
      fresh_worker_per_task_source: info.fresh_worker_per_task_source ?? null,
      ...(info.error ? { config_error: info.error } : {})
    };
  });
  const configuredPacks = packs.filter((p) => p.configured).map((p) => p.pack_id);
  const activeEntry = packs.find((p) => p.pack_id === index.active_pack) || null;
  return {
    packs,
    configured_packs: configuredPacks,
    preset_templates: listPresetPacks({ skillRoot }),
    global_pack: index.global_pack,
    workspace_pack: index.workspace_pack,
    active_pack: index.active_pack,
    active_pack_configured: Boolean(activeEntry?.configured),
    source: index.source
  };
}

export function setupPackUse({ packId, homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  checkWorkspaceOption(workspaceRoot);
  const scope = workspaceRoot ? "workspace" : "global";
  return withConfigIndexLock({ homeDir, workspaceRoot, scope, apply: true }, ({ file }) => {
    // Strictly require a materialized runnable strategy folder (never built-in presets!)
    const pack = loadRunnablePack(packId, {
      homeDir,
      workspaceRoot: scope === "workspace" ? workspaceRoot : null,
      requireRouting: true
    });
    const inspected = inspectPackConfiguration({
      homeDir,
      workspaceRoot: scope === "workspace" ? workspaceRoot : null,
      packId: pack.pack_id,
      skillRoot
    });
    if (!inspected.configured) {
      throw new OrcaTeamError(
        "ERR_PACK_NOT_CONFIGURED",
        `Strategy "${pack.pack_id}" is not materialized under .agents/orca-team/orchestrations/${pack.pack_id}/. Built-in presets cannot be activated directly; run orca-team-setup first.`,
        {
          packId: pack.pack_id,
          scope,
          expectedGlobalDir: inspected.expected_global_dir,
          expectedWorkspaceDir: inspected.expected_workspace_dir
        }
      );
    }

    const existing = readConfigIndexFile(file, scope, scope === "workspace" ? workspaceRoot : null);
    const nextConfig = {
      ...(existing?.data || {}),
      schema_version: 2,
      active_pack: pack.pack_id
    };
    delete nextConfig.active_orchestration;
    atomicWriteJson(file, nextConfig);
    return {
      scope,
      active_pack: pack.pack_id,
      target_file: file,
      global_pack_dir: inspected.global_pack_dir,
      workspace_pack_dir: inspected.workspace_pack_dir,
      global_routing_file: inspected.global_routing_file,
      workspace_routing_file: inspected.workspace_routing_file
    };
  });
}

/**
 * Publishes one or more complete strategy folders from a JSON spec file or a setup UI draft file.
 */
export function setupPackPublish({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = null,
  fromJsonPath = null,
  draftPath = null,
  strategySpecs = null,
  activePack = null,
  apply = false,
  skillRoot = BUILTIN_SKILL_ROOT
} = {}) {
  let resolvedScope = scope;
  let specs = [];
  let desiredActivePack = activePack;

  if (Array.isArray(strategySpecs)) {
    specs = strategySpecs;
  } else if (fromJsonPath) {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(fromJsonPath), "utf8"));
    if (Array.isArray(parsed?.strategies)) {
      specs = parsed.strategies;
      resolvedScope = resolvedScope || parsed.scope || "global";
      desiredActivePack = desiredActivePack || parsed.active_pack || null;
    } else {
      specs = [parsed];
    }
  } else if (draftPath) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(draftPath), "utf8"));
    const payload = raw?.payload || raw;
    resolvedScope = resolvedScope || payload?.scope || "global";
    desiredActivePack = desiredActivePack || payload?.active_pack || null;
    for (const [packId, p] of Object.entries(payload?.packs || {})) {
      if (!p?.configure) continue;
      specs.push(buildStrategySpecFromDraftPack(packId, p, { homeDir, workspaceRoot, skillRoot }));
    }
  } else {
    throw new OrcaTeamError("ERR_MISSING_ARG", "setup pack publish requires --from-json <file> or --draft <file>.");
  }

  resolvedScope = resolvedScope || "global";
  if (specs.length === 0) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "No enabled strategies found to publish.");
  }

  const published = [];
  for (const spec of specs) {
    published.push(publishStrategyFolder({
      homeDir,
      workspaceRoot,
      scope: resolvedScope,
      strategySpec: spec,
      apply
    }));
  }

  let activated = null;
  if (apply && desiredActivePack) {
    try {
      activated = setupPackUse({
        packId: desiredActivePack,
        homeDir,
        workspaceRoot: resolvedScope === "workspace" ? workspaceRoot : null,
        skillRoot
      });
    } catch {
      activated = null;
    }
  }

  return {
    scope: resolvedScope,
    applied: Boolean(apply),
    published,
    activated
  };
}

export function buildStrategySpecFromDraftPack(packId, draftPack, { homeDir = os.homedir(), workspaceRoot = null, skillRoot = BUILTIN_SKILL_ROOT } = {}) {
  let basePack = null;
  try {
    basePack = loadPackForPreview(packId, { homeDir, workspaceRoot, skillRoot });
  } catch {
    basePack = null;
  }

  const draftRoles = Array.isArray(draftPack.roles) ? draftPack.roles : [];
  const manifestRoles = {};
  const rolesMd = {};
  const routingRoles = {};
  const defaultActiveRoles = [];
  const userEntryRoles = [];
  let designIssuer = null;
  let devIssuer = null;

  for (const r of draftRoles) {
    const roleName = String(r.role || "").trim();
    if (!roleName) continue;
    const baseRole = basePack?.manifest?.roles?.[roleName] || null;
    const writeMode = r.write_claim_mode ||
      (basePack?.manifest?.claim_policy?.dev_phase_issuer_role === roleName ? "all" :
        (basePack?.manifest?.claim_policy?.design_phase_issuer_role === roleName ? "design_artifacts" : "none"));
    if (writeMode === "all" && !devIssuer) devIssuer = roleName;
    if (writeMode === "design_artifacts" && !designIssuer) designIssuer = roleName;

    const primaryDeputy = Boolean(r.primary_deputy_mode ?? baseRole?.primary_deputy_mode);
    const userFacing = r.user_facing !== undefined ? Boolean(r.user_facing) : Boolean(baseRole?.user_facing ?? (roleName === "secretary" || primaryDeputy));
    manifestRoles[roleName] = {
      file: `${roleName}.md`,
      title: String(r.title || baseRole?.title || roleName).trim(),
      summary: String(r.summary || baseRole?.summary || r.title || roleName).trim(),
      headed_only: true,
      primary_deputy_mode: primaryDeputy,
      multi_candidate_lead_mode: Boolean(r.multi_candidate_lead_mode ?? baseRole?.multi_candidate_lead_mode ?? (writeMode === "design_artifacts" && primaryDeputy)),
      user_facing: userFacing
    };
    if (r.default_active) defaultActiveRoles.push(roleName);
    if (userFacing && roleName !== "secretary") userEntryRoles.push(roleName);

    const existingRoleMd = basePack?.roles?.[roleName]?.path && fs.existsSync(basePack.roles[roleName].path)
      ? fs.readFileSync(basePack.roles[roleName].path, "utf8")
      : "";
    rolesMd[roleName] = String(r.role_md !== undefined && r.role_md !== null ? r.role_md : existingRoleMd).trim();

    const cands = Array.isArray(r.candidates) ? r.candidates : [];
    const candMap = {};
    const participantIds = [];
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      const cid = String(c.candidate_id || (i === 0 ? (c.agent || "primary") : `deputy_${i}`)).trim();
      const agent = String(c.agent || "").trim();
      const rawModel = c.model ? String(c.model).trim() : null;
      const rawEffort = c.effort ? String(c.effort).trim() : null;
      const norm = normalizeAgentModelEffort({ agent, model: rawModel, effort: rawEffort });
      const entry = { enabled: c.enabled !== false, agent };
      if (norm.model) entry.model = norm.model;
      if (norm.effort) entry.effort = norm.effort;
      if (c.surface) entry.surface = String(c.surface).trim();
      candMap[cid] = entry;
      if (entry.enabled) participantIds.push(cid);
    }
    routingRoles[roleName] = {
      enabled: r.enabled !== false,
      default_active: Boolean(r.default_active),
      default_candidate: participantIds[0] || Object.keys(candMap)[0] || null,
      default_skills: Array.isArray(r.default_skills) ? r.default_skills : [],
      candidates: candMap,
      ...(primaryDeputy && participantIds.length > 0 ? { default_review: { lead: participantIds[0], participants: participantIds } } : {})
    };
  }

  const basePolicy = basePack?.manifest?.claim_policy || {};
  const designAllowlist = designIssuer
    ? (Array.isArray(draftPack.design_artifact_allowlist) && draftPack.design_artifact_allowlist.length > 0
        ? draftPack.design_artifact_allowlist
        : (basePolicy.design_artifact_allowlist?.length ? basePolicy.design_artifact_allowlist : ["GLOSSARY.md", "docs/", "specs/", "tickets/", ".scratch/"]))
    : [];

  const allowMultiPm = draftPack.allow_multi_pm !== undefined
    ? Boolean(draftPack.allow_multi_pm)
    : Boolean(basePack?.manifest?.allow_multi_pm ?? false);
  const manifest = {
    schema_version: 1,
    pack_id: packId,
    title: String(draftPack.title || basePack?.manifest?.title || packId).trim(),
    description: String(draftPack.description || basePack?.manifest?.description || `自定义编排策略 ${packId}`).trim(),
    orchestration_file: "orchestration.md",
    roles_dir: "roles",
    require_kickoff_confirmation: draftPack.require_kickoff_confirmation !== undefined
      ? Boolean(draftPack.require_kickoff_confirmation)
      : (basePack?.manifest?.require_kickoff_confirmation !== undefined ? Boolean(basePack.manifest.require_kickoff_confirmation) : true),
    allow_multi_pm: devIssuer ? allowMultiPm : false,
    single_pm_scope: devIssuer && !allowMultiPm ? "workspace" : null,
    user_entry_roles: userEntryRoles.length > 0 ? userEntryRoles : [Object.keys(manifestRoles)[0]].filter(Boolean),
    default_active_roles: defaultActiveRoles,
    role_aliases: basePack?.manifest?.role_aliases ? Object.fromEntries(
      Object.entries(basePack.manifest.role_aliases).filter(([, target]) => Object.hasOwn(manifestRoles, target))
    ) : {},
    claim_policy: {
      design_phase_issuer_role: designIssuer,
      design_phase_requires_lead: true,
      design_artifact_allowlist: designAllowlist,
      dev_phase_issuer_role: devIssuer,
      allow_pm_delegation: Boolean(devIssuer && allowMultiPm)
    },
    ...(basePack?.manifest?.action_skills ? { action_skills: structuredClone(basePack.manifest.action_skills) } : {}),
    roles: manifestRoles
  };
  if (basePack?.manifest?.phases) {
    const keptPhases = {};
    for (const [phaseId, spec] of Object.entries(basePack.manifest.phases)) {
      const validRoles = (spec.roles || []).filter((rn) => Object.hasOwn(manifestRoles, rn));
      if (validRoles.length > 0) {
        keptPhases[phaseId] = { roles: validRoles, requires_phase_confirmation: Boolean(spec.requires_phase_confirmation) };
      }
    }
    if (Object.keys(keptPhases).length > 0) manifest.phases = keptPhases;
  }

  const existingOrchMd = basePack?.orchestration_path && fs.existsSync(basePack.orchestration_path)
    ? fs.readFileSync(basePack.orchestration_path, "utf8")
    : "";
  const orchestrationMd = String(
    draftPack.orchestration_md !== undefined && draftPack.orchestration_md !== null
      ? draftPack.orchestration_md
      : existingOrchMd
  ).trim();

  const taskWorktree = draftPack.task_worktree !== undefined
    ? normalizeTaskWorktreeConfig(draftPack.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_CONFIG" })
    : (basePack?.manifest?.task_worktree ? normalizeTaskWorktreeConfig(basePack.manifest.task_worktree, { field: "task_worktree", errorCode: "ERR_INVALID_CONFIG" }) : { mode: "ask", base_branch: null });

  return {
    pack_id: packId,
    manifest,
    orchestration_md: orchestrationMd,
    roles_md: rolesMd,
    routing: {
      schema_version: 2,
      pack_id: packId,
      fresh_worker_per_task: Boolean(draftPack.fresh_worker_per_task),
      task_worktree: taskWorktree,
      roles: routingRoles
    }
  };
}
