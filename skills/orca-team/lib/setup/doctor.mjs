import os from "node:os";
import { inspectAllPacks, loadEffectiveConfig, loadHostConfig } from "../config/routing.mjs";
import { discoverOrchestrations } from "../config/documents.mjs";
import { AGENT_CAPABILITIES } from "../orca/capabilities.mjs";
import { resolveOrcaCli } from "../orca/client.mjs";
import { getKeepaliveDaemonStatus } from "../domain/keepalive.mjs";
import { inspectSessionHooks } from "./hooks.mjs";
import { scanLocalSkillCandidates } from "./skills.mjs";

export async function setupDoctor({
  homeDir = os.homedir(),
  workspaceRoot = null,
  orcaClient = null,
  env = process.env,
  platform = process.platform
} = {}) {
  const hostConfig = loadHostConfig({ homeDir });
  let cliInfo = null;
  let cliError = null;
  if (orcaClient) {
    cliInfo = { command: orcaClient.command, source: orcaClient.source || "injected_client" };
  } else {
    try {
      cliInfo = resolveOrcaCli({ platform, env, hostConfig });
    } catch (err) {
      cliError = { code: err.code, message: err.message };
    }
  }

  let installedAgents = null;
  let installedAgentsError = null;
  let orcaStatus = null;
  if (orcaClient) {
    try {
      const st = await orcaClient.status({ allowErrorEnvelope: true });
      orcaStatus = st?.ok === true ? st.result : null;
    } catch {
      orcaStatus = null;
    }
    try {
      // NOTE: NEVER call `agent models` in doctor (may start ephemeral discovery sessions!)
      const inst = await orcaClient.agentInstalled({ allowErrorEnvelope: true });
      if (inst?.ok === true) {
        installedAgents = inst.result?.agents || [];
      } else {
        installedAgents = null;
        installedAgentsError = inst?.error || { code: "ERR_AGENT_INSTALLED_FAILED", message: "agent installed returned ok:false" };
      }
    } catch (err) {
      installedAgents = null;
      installedAgentsError = { code: err.code || "ERR_AGENT_INSTALLED_FAILED", message: err.message };
    }
  }

  let configView;
  let configError = null;
  try {
    configView = loadEffectiveConfig({ homeDir, workspaceRoot, allowUninitialized: true });
  } catch (err) {
    configError = { code: err.code, message: err.message, details: err.details || {} };
    configView = { initialized: false, roles: {} };
  }

  let orchestrations = { items: {} };
  let orchestrationError = null;
  try {
    orchestrations = discoverOrchestrations({
      homeDir,
      workspaceRoot,
      disabledOrchestrations: configView.disabled_orchestrations || []
    });
  } catch (err) {
    orchestrationError = { code: err.code, message: err.message, details: err.details || {} };
  }

  const installedIds = new Set(
    Array.isArray(installedAgents) ? installedAgents.map((a) => (typeof a === "string" ? a : a.id)).filter(Boolean) : []
  );

  const roleHealth = {};
  for (const [roleName, roleCfg] of Object.entries(configView.roles || {})) {
    const candidates = {};
    for (const [cid, c] of Object.entries(roleCfg.candidates || {})) {
      candidates[cid] = {
        ...c,
        known_official_id: Boolean(AGENT_CAPABILITIES[c.agent]),
        host_installed: installedIds.size > 0 ? installedIds.has(c.agent) : null
      };
    }
    roleHealth[roleName] = {
      enabled: roleCfg.enabled,
      source: roleCfg.source,
      default_candidate: roleCfg.default_candidate,
      default_review: roleCfg.default_review,
      default_skills: roleCfg.default_skills,
      candidates
    };
  }

  const skillCandidates = scanLocalSkillCandidates(homeDir, workspaceRoot, env);

  let packStatuses = [];
  try {
    packStatuses = inspectAllPacks({ homeDir, workspaceRoot }).map((p) => ({
      pack_id: p.pack_id,
      configured: Boolean(p.configured),
      configured_scopes: p.configured_scopes || [],
      global_routing_file: p.global_routing_file || null,
      workspace_routing_file: p.workspace_routing_file || null,
      fresh_worker_per_task: p.fresh_worker_per_task ?? null,
      ...(p.error ? { error: p.error } : {})
    }));
  } catch {
    packStatuses = [];
  }

  const keepaliveDaemon = getKeepaliveDaemonStatus({ homeDir });
  const sessionHooks = inspectSessionHooks({ homeDir, env });

  return {
    scope: workspaceRoot ? "global+workspace" : "global_only",
    workspace_root: workspaceRoot,
    cli: cliInfo,
    cli_error: cliError,
    orca_status: orcaStatus,
    installed_agents: installedAgents,
    installed_agents_error: installedAgentsError,
    config: {
      initialized: Boolean(configView.initialized),
      pack_configured: Boolean(configView.pack_configured ?? configView.initialized),
      configured_packs: packStatuses.filter((p) => p.configured).map((p) => p.pack_id),
      packs: packStatuses,
      sources: configView.sources || { global: null, workspace: null },
      active_pack: configView.active_pack || configView.active_orchestration || "default",
      active_orchestration: configView.active_orchestration || "default",
      disabled_orchestrations: configView.disabled_orchestrations || [],
      keepalive: configView.keepalive || null,
      roles: roleHealth,
      error: configError
    },
    keepalive: {
      config: configView.keepalive || null,
      daemon: keepaliveDaemon
    },
    session_hooks: sessionHooks,
    orchestrations: {
      ids: Object.keys(orchestrations.items || {}),
      items: Object.fromEntries(
        Object.entries(orchestrations.items || {}).map(([id, item]) => [
          id,
          { id, source: item.source, file: item.file, disabled: item.disabled, sha256: item.sha256 }
        ])
      ),
      error: orchestrationError
    },
    skill_candidates: skillCandidates,
    skill_verification_note: "Disk candidate discovery does not prove a running CLI session has loaded or enabled a skill."
  };
}
