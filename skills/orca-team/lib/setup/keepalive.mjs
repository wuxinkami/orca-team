import os from "node:os";
import { OrcaTeamError } from "../core/errors.mjs";
import { atomicWriteJson } from "../core/lock-store.mjs";
import {
  DEFAULT_KEEPALIVE_ROLES,
  isKeepaliveActive,
  mergeKeepaliveConfigs,
  normalizeKeepaliveAgentId,
  normalizeKeepaliveConfig,
  validateKeepaliveAgentMinutes,
  validateKeepaliveDefaultMinutes,
  validateKeepaliveMaxConsecutivePings,
  validateKeepalivePollIntervalSeconds,
  validateKeepaliveRoles,
  validateKeepaliveUiPort
} from "../config/keepalive.mjs";
import { getConfigIndexPath, getGlobalConfigDir, readConfigIndexFile, resolveKeepaliveConfig } from "../config/routing.mjs";
import { withConfigIndexLock } from "./routing-file.mjs";

function parseNumberArg(raw, flagName) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new OrcaTeamError("ERR_INVALID_ARG", `${flagName} must be a finite number.`);
    }
    return raw;
  }
  const clean = String(raw ?? "").trim();
  if (!clean || !/^-?\d+(?:\.\d+)?$/.test(clean)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `${flagName} must be a number (got "${raw}").`, { flag: flagName, value: raw });
  }
  const num = Number(clean);
  if (!Number.isFinite(num)) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `${flagName} must be a finite number (got "${raw}").`, { flag: flagName, value: raw });
  }
  return num;
}

export function setupSetKeepalive(options = {}) {
  return withConfigIndexLock(
    {
      homeDir: options.homeDir ?? os.homedir(),
      workspaceRoot: options.workspaceRoot ?? null,
      scope: options.scope || "global",
      apply: Boolean(options.apply)
    },
    (target) => updateKeepaliveConfig(options, target)
  );
}

function updateKeepaliveConfig({
  homeDir = os.homedir(),
  workspaceRoot = null,
  scope = "global",
  defaultMinutes,
  agent,
  minutes,
  removeAgent = false,
  roles = [],
  resetRoles = false,
  pollSeconds,
  maxConsecutivePings,
  uiPort,
  subject,
  prompt,
  apply = false
}, target) {
  const hasDefault = defaultMinutes !== undefined;
  const hasAgent = agent !== undefined && String(agent).trim() !== "";
  const hasMinutes = minutes !== undefined;
  const hasRoles = Array.isArray(roles) && roles.length > 0;
  const hasPoll = pollSeconds !== undefined;
  const hasMaxPings = maxConsecutivePings !== undefined;
  const hasUiPort = uiPort !== undefined;
  const hasSubject = subject !== undefined;
  const hasPrompt = prompt !== undefined;

  if (!hasDefault && !hasAgent && !hasRoles && !resetRoles && !hasPoll && !hasMaxPings && !hasUiPort && !hasSubject && !hasPrompt) {
    throw new OrcaTeamError(
      "ERR_MISSING_ARG",
      "setup set-keepalive requires at least one of --default-minutes, --agent/--minutes, --role, --reset-roles, --poll-seconds, --max-consecutive-pings, --ui-port, --subject, or --prompt."
    );
  }
  if (hasAgent && !removeAgent && !hasMinutes) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "--agent requires --minutes <N> (or --remove-agent).");
  }
  if ((hasMinutes || removeAgent) && !hasAgent) {
    throw new OrcaTeamError("ERR_MISSING_ARG", "--minutes and --remove-agent require --agent <id>.");
  }
  if (removeAgent && hasMinutes) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Use either --minutes or --remove-agent, not both.");
  }
  if (hasRoles && resetRoles) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Use either --role or --reset-roles, not both.");
  }

  const boundaryRoot = scope === "workspace" ? workspaceRoot : null;
  const existing = readConfigIndexFile(target.file, scope, boundaryRoot);
  const beforeEffective = resolveKeepaliveConfig({
    homeDir,
    workspaceRoot: scope === "workspace" ? workspaceRoot : null
  });

  const nextConfig = {
    ...(existing?.data || {}),
    schema_version: existing?.data?.schema_version || 2
  };
  const nextKeepalive = nextConfig.keepalive && typeof nextConfig.keepalive === "object" && !Array.isArray(nextConfig.keepalive)
    ? structuredClone(nextConfig.keepalive)
    : {};

  if (hasDefault) {
    const num = parseNumberArg(defaultMinutes, "--default-minutes");
    nextKeepalive.default_minutes = validateKeepaliveDefaultMinutes(num, { file: target.file, layer: scope });
  }

  if (hasAgent) {
    const canonicalAgent = normalizeKeepaliveAgentId(agent, { file: target.file, layer: scope });
    const rawAgents = nextKeepalive.agents && typeof nextKeepalive.agents === "object" && !Array.isArray(nextKeepalive.agents)
      ? { ...nextKeepalive.agents }
      : {};
    // Clean any alias spelling of the same agent before writing canonical ID
    for (const k of Object.keys(rawAgents)) {
      if (k !== canonicalAgent) {
        try {
          if (normalizeKeepaliveAgentId(k) === canonicalAgent) delete rawAgents[k];
        } catch {
          // leave unrelated invalid key for schema check
        }
      }
    }
    if (removeAgent) {
      delete rawAgents[canonicalAgent];
    } else {
      const num = parseNumberArg(minutes, "--minutes");
      rawAgents[canonicalAgent] = validateKeepaliveAgentMinutes(num, canonicalAgent, { file: target.file, layer: scope });
    }
    nextKeepalive.agents = rawAgents;
  }

  if (resetRoles) {
    if (scope === "workspace") {
      delete nextKeepalive.roles;
    } else {
      nextKeepalive.roles = [...DEFAULT_KEEPALIVE_ROLES];
    }
  } else if (hasRoles) {
    nextKeepalive.roles = validateKeepaliveRoles(roles, { file: target.file, layer: scope });
  }

  if (hasPoll) {
    const num = parseNumberArg(pollSeconds, "--poll-seconds");
    nextKeepalive.poll_interval_seconds = validateKeepalivePollIntervalSeconds(num, { file: target.file, layer: scope });
  }

  if (hasMaxPings) {
    const num = parseNumberArg(maxConsecutivePings, "--max-consecutive-pings");
    nextKeepalive.max_consecutive_pings = validateKeepaliveMaxConsecutivePings(num, { file: target.file, layer: scope });
  }

  if (hasUiPort) {
    const num = parseNumberArg(uiPort, "--ui-port");
    nextKeepalive.ui_port = validateKeepaliveUiPort(num, { file: target.file, layer: scope });
  }

  if (hasSubject) {
    nextKeepalive.subject = String(subject).trim();
  }

  if (hasPrompt) {
    nextKeepalive.prompt = String(prompt).trim();
  }

  // Validate full keepalive block (including workspace security constraints!)
  normalizeKeepaliveConfig(nextKeepalive, { layer: scope, file: target.file });
  nextConfig.keepalive = nextKeepalive;

  if (apply) {
    atomicWriteJson(target.file, nextConfig);
  }

  const afterEffective = apply
    ? resolveKeepaliveConfig({ homeDir, workspaceRoot: scope === "workspace" ? workspaceRoot : null })
    : (() => {
        if (scope === "global") {
          const globalNorm = normalizeKeepaliveConfig(nextKeepalive, { layer: "global", file: target.file });
          const merged = mergeKeepaliveConfigs(globalNorm, null);
          return {
            ...merged,
            active: isKeepaliveActive(merged),
            sources: beforeEffective.sources
          };
        }
        const globalFile = getConfigIndexPath(getGlobalConfigDir(homeDir));
        const globalExisting = readConfigIndexFile(globalFile, "global", null);
        const globalNorm = normalizeKeepaliveConfig(globalExisting?.data?.keepalive, { layer: "global", file: globalFile });
        const wsNorm = normalizeKeepaliveConfig(nextKeepalive, { layer: "workspace", file: target.file });
        const merged = mergeKeepaliveConfigs(globalNorm, wsNorm);
        return {
          ...merged,
          active: isKeepaliveActive(merged),
          sources: beforeEffective.sources
        };
      })();

  return {
    scope,
    target_file: target.file,
    applied: Boolean(apply),
    stored_keepalive: nextKeepalive,
    before_keepalive: beforeEffective,
    after_keepalive: afterEffective
  };
}

/**
 * Replaces the `keepalive` section of global ~/.agents/orca-team/config.json atomically
 * under config index lock while preserving schema_version, active_pack, and other keys.
 */
export function saveGlobalKeepaliveConfig({ homeDir = os.homedir(), keepalive } = {}) {
  return withConfigIndexLock({ homeDir, workspaceRoot: null, scope: "global", apply: true }, (target) => {
    const existing = readConfigIndexFile(target.file, "global", null);
    const normalized = normalizeKeepaliveConfig(keepalive, { layer: "global", file: target.file });
    const stored = {
      default_minutes: normalized.default_minutes,
      agents: normalized.agents,
      roles: normalized.roles,
      poll_interval_seconds: normalized.poll_interval_seconds,
      max_consecutive_pings: normalized.max_consecutive_pings,
      ui_port: normalized.ui_port,
      subject: normalized.subject,
      prompt: normalized.prompt
    };
    const nextConfig = {
      ...(existing?.data || {}),
      schema_version: existing?.data?.schema_version || 2,
      keepalive: stored
    };
    atomicWriteJson(target.file, nextConfig);
    return {
      target_file: target.file,
      stored_keepalive: stored,
      effective_keepalive: resolveKeepaliveConfig({ homeDir })
    };
  });
}
