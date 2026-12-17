import { OrcaTeamError } from "../core/errors.mjs";

export const DEFAULT_KEEPALIVE_ROLES = Object.freeze(["router", "pm"]);
export const DEFAULT_KEEPALIVE_POLL_INTERVAL_SECONDS = 30;
export const DEFAULT_KEEPALIVE_MAX_CONSECUTIVE_PINGS = 0;
export const DEFAULT_KEEPALIVE_UI_PORT = 18790;
export const DEFAULT_KEEPALIVE_SUBJECT = "[keepalive] ping";
export const DEFAULT_KEEPALIVE_PROMPT =
  "[orca-team 缓存保活] ping — 请直接回复 pong 以刷新模型缓存，无需执行其他任务、无需修改文件，也无需调用 orchestration reply。";
export const KEEPALIVE_SENDER_HANDLE = "user:orca-team-keepalive";

const AGENT_ID_ALIASES = Object.freeze({
  agy: "antigravity"
});

const WORKSPACE_FORBIDDEN_KEEPALIVE_KEYS = new Set([
  "prompt",
  "subject",
  "poll_interval_seconds",
  "ui_port"
]);

function normalizeSimpleRole(role, { field = "keepalive.roles", file = null, layer = null } = {}) {
  if (typeof role !== "string" || !role.trim()) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Every entry in "${field}" must be a non-empty string.`,
      { field, file, layer, value: role }
    );
  }
  const clean = role.trim();
  if (clean === "*") return "*";
  if (clean.includes("/") || clean.includes("\\") || clean.includes("..")) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Invalid role name "${role}" in "${field}".`,
      { field, file, layer, role }
    );
  }
  return clean === "secretary" ? "router" : clean;
}

export function normalizeKeepaliveAgentId(rawAgent, { field = "keepalive.agents", file = null, layer = null } = {}) {
  if (typeof rawAgent !== "string" || !rawAgent.trim()) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "${field}" requires a non-empty agent tool name.`,
      { field, file, layer, value: rawAgent }
    );
  }
  const clean = rawAgent.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(clean)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Invalid agent tool name "${rawAgent}" in "${field}".`,
      { field, file, layer, agent: rawAgent }
    );
  }
  return AGENT_ID_ALIASES[clean] || clean;
}

export function validateKeepaliveDefaultMinutes(value, { file = null, layer = null } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.default_minutes" must be a finite number >= 0 (0 disables global keepalive).`,
      { field: "keepalive.default_minutes", file, layer, value }
    );
  }
  return value;
}

export function validateKeepaliveAgentMinutes(value, agentKey, { file = null, layer = null } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || (value < 0 && value !== -1)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.agents.${agentKey}" must be > 0 (override minutes), 0 (disable), or -1 (inherit global).`,
      { field: `keepalive.agents.${agentKey}`, file, layer, agent: agentKey, value }
    );
  }
  return value;
}

export function validateKeepaliveRoles(rawRoles, { file = null, layer = null } = {}) {
  if (!Array.isArray(rawRoles)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.roles" must be an array of role names (or ["*"]).`,
      { field: "keepalive.roles", file, layer, value: rawRoles }
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of rawRoles) {
    const canonical = normalizeSimpleRole(item, { field: "keepalive.roles", file, layer });
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

export function validateKeepalivePollIntervalSeconds(value, { file = null, layer = null } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 3600) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.poll_interval_seconds" must be a finite number between 1 and 3600.`,
      { field: "keepalive.poll_interval_seconds", file, layer, value }
    );
  }
  return value;
}

export function validateKeepaliveMaxConsecutivePings(value, { file = null, layer = null } = {}) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.max_consecutive_pings" must be an integer >= 0 (0 means unlimited).`,
      { field: "keepalive.max_consecutive_pings", file, layer, value }
    );
  }
  return value;
}

export function validateKeepaliveUiPort(value, { file = null, layer = null } = {}) {
  if (typeof value !== "number" || !Number.isInteger(value) || (value !== 0 && (value < 1024 || value > 65535))) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive.ui_port" must be 0 (disable UI server) or an integer between 1024 and 65535.`,
      { field: "keepalive.ui_port", file, layer, value }
    );
  }
  return value;
}

function validateNonEmptyString(value, field, { file = null, layer = null } = {}) {
  if (typeof value !== "string" || !value.trim()) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "${field}" must be a non-empty string.`,
      { field, file, layer, value }
    );
  }
  return value.trim();
}

/**
 * Validates and normalizes a single `keepalive` block from a config.json file.
 * Returns both the normalized values and explicit-presence flags for layer merging.
 */
export function normalizeKeepaliveConfig(raw, { layer = "global", file = null } = {}) {
  if (raw === undefined || raw === null) {
    return {
      default_minutes: 0,
      agents: {},
      roles: [...DEFAULT_KEEPALIVE_ROLES],
      poll_interval_seconds: DEFAULT_KEEPALIVE_POLL_INTERVAL_SECONDS,
      max_consecutive_pings: DEFAULT_KEEPALIVE_MAX_CONSECUTIVE_PINGS,
      ui_port: DEFAULT_KEEPALIVE_UI_PORT,
      subject: DEFAULT_KEEPALIVE_SUBJECT,
      prompt: DEFAULT_KEEPALIVE_PROMPT,
      explicit: {
        default_minutes: false,
        agents: false,
        roles: false,
        poll_interval_seconds: false,
        max_consecutive_pings: false,
        ui_port: false,
        subject: false,
        prompt: false
      }
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new OrcaTeamError(
      "ERR_CONFIG_INVALID_SCHEMA",
      `Field "keepalive" in "${file || layer}" must be a JSON object.`,
      { field: "keepalive", file, layer }
    );
  }

  if (layer === "workspace") {
    for (const forbidden of WORKSPACE_FORBIDDEN_KEEPALIVE_KEYS) {
      if (Object.hasOwn(raw, forbidden) && raw[forbidden] !== undefined) {
        throw new OrcaTeamError(
          "ERR_PROJECT_SECURITY_VIOLATION",
          `Workspace configuration "${file || "config.json"}" cannot set "keepalive.${forbidden}"; configure it in global ~/.agents/orca-team/config.json instead.`,
          { field: `keepalive.${forbidden}`, file, layer }
        );
      }
    }
  }

  const defaultMinutes = raw.default_minutes !== undefined
    ? validateKeepaliveDefaultMinutes(raw.default_minutes, { file, layer })
    : 0;

  const agents = {};
  const agentSourceKey = new Map();
  if (raw.agents !== undefined) {
    if (!raw.agents || typeof raw.agents !== "object" || Array.isArray(raw.agents)) {
      throw new OrcaTeamError(
        "ERR_CONFIG_INVALID_SCHEMA",
        `Field "keepalive.agents" must be an object mapping agent tool IDs to minutes.`,
        { field: "keepalive.agents", file, layer }
      );
    }
    for (const [rawKey, rawVal] of Object.entries(raw.agents)) {
      const canonical = normalizeKeepaliveAgentId(rawKey, { field: "keepalive.agents", file, layer });
      const minutes = validateKeepaliveAgentMinutes(rawVal, rawKey, { file, layer });
      if (agentSourceKey.has(canonical) && agents[canonical] !== minutes) {
        throw new OrcaTeamError(
          "ERR_CONFIG_INVALID_SCHEMA",
          `Conflicting keepalive.agents entries for "${canonical}" ("${agentSourceKey.get(canonical)}"=${agents[canonical]} vs "${rawKey}"=${minutes}).`,
          { field: "keepalive.agents", file, layer, agent: canonical }
        );
      }
      agentSourceKey.set(canonical, rawKey);
      agents[canonical] = minutes;
    }
  }

  const roles = raw.roles !== undefined
    ? validateKeepaliveRoles(raw.roles, { file, layer })
    : [...DEFAULT_KEEPALIVE_ROLES];

  const pollIntervalSeconds = raw.poll_interval_seconds !== undefined
    ? validateKeepalivePollIntervalSeconds(raw.poll_interval_seconds, { file, layer })
    : DEFAULT_KEEPALIVE_POLL_INTERVAL_SECONDS;

  const maxConsecutivePings = raw.max_consecutive_pings !== undefined
    ? validateKeepaliveMaxConsecutivePings(raw.max_consecutive_pings, { file, layer })
    : DEFAULT_KEEPALIVE_MAX_CONSECUTIVE_PINGS;

  const uiPort = raw.ui_port !== undefined
    ? validateKeepaliveUiPort(raw.ui_port, { file, layer })
    : DEFAULT_KEEPALIVE_UI_PORT;

  const subject = raw.subject !== undefined
    ? validateNonEmptyString(raw.subject, "keepalive.subject", { file, layer })
    : DEFAULT_KEEPALIVE_SUBJECT;

  const prompt = raw.prompt !== undefined
    ? validateNonEmptyString(raw.prompt, "keepalive.prompt", { file, layer })
    : DEFAULT_KEEPALIVE_PROMPT;

  return {
    default_minutes: defaultMinutes,
    agents,
    roles,
    poll_interval_seconds: pollIntervalSeconds,
    max_consecutive_pings: maxConsecutivePings,
    ui_port: uiPort,
    subject,
    prompt,
    explicit: {
      default_minutes: raw.default_minutes !== undefined,
      agents: raw.agents !== undefined,
      roles: raw.roles !== undefined,
      poll_interval_seconds: raw.poll_interval_seconds !== undefined,
      max_consecutive_pings: raw.max_consecutive_pings !== undefined,
      ui_port: raw.ui_port !== undefined,
      subject: raw.subject !== undefined,
      prompt: raw.prompt !== undefined
    }
  };
}

export function mergeKeepaliveConfigs(globalNormalized, workspaceNormalized = null) {
  if (!workspaceNormalized) {
    return {
      default_minutes: globalNormalized.default_minutes,
      agents: { ...globalNormalized.agents },
      roles: [...globalNormalized.roles],
      poll_interval_seconds: globalNormalized.poll_interval_seconds,
      max_consecutive_pings: globalNormalized.max_consecutive_pings,
      ui_port: globalNormalized.ui_port,
      subject: globalNormalized.subject,
      prompt: globalNormalized.prompt
    };
  }
  const exp = workspaceNormalized.explicit || {};
  return {
    default_minutes: exp.default_minutes ? workspaceNormalized.default_minutes : globalNormalized.default_minutes,
    agents: { ...globalNormalized.agents, ...workspaceNormalized.agents },
    roles: exp.roles ? [...workspaceNormalized.roles] : [...globalNormalized.roles],
    poll_interval_seconds: globalNormalized.poll_interval_seconds,
    max_consecutive_pings: exp.max_consecutive_pings ? workspaceNormalized.max_consecutive_pings : globalNormalized.max_consecutive_pings,
    ui_port: globalNormalized.ui_port,
    subject: globalNormalized.subject,
    prompt: globalNormalized.prompt
  };
}

/**
 * Resolves the effective keepalive interval in minutes for a single agent tool.
 * Precedence: per-agent (>0 override, 0 disable, -1 inherit global) > global default_minutes (>0 enable, 0 disable).
 */
export function resolveAgentKeepalivePolicy(keepaliveConfig, rawAgentId) {
  const cfg = keepaliveConfig || normalizeKeepaliveConfig(null);
  const defaultMinutes = typeof cfg.default_minutes === "number" && Number.isFinite(cfg.default_minutes) && cfg.default_minutes > 0
    ? cfg.default_minutes
    : 0;
  let normalizedAgent = null;
  if (typeof rawAgentId === "string" && rawAgentId.trim()) {
    try {
      normalizedAgent = normalizeKeepaliveAgentId(rawAgentId);
    } catch {
      normalizedAgent = rawAgentId.trim().toLowerCase();
    }
  }
  const agentsMap = cfg.agents && typeof cfg.agents === "object" ? cfg.agents : {};
  const hasExplicit = normalizedAgent != null && Object.hasOwn(agentsMap, normalizedAgent);
  const configured = hasExplicit ? agentsMap[normalizedAgent] : null;

  if (hasExplicit) {
    if (configured === 0) {
      return { agent: normalizedAgent, minutes: 0, enabled: false, source: "agent_disabled", configured: 0 };
    }
    if (configured > 0) {
      return { agent: normalizedAgent, minutes: configured, enabled: true, source: "agent", configured };
    }
    if (configured === -1) {
      return defaultMinutes > 0
        ? { agent: normalizedAgent, minutes: defaultMinutes, enabled: true, source: "global_inherited", configured: -1 }
        : { agent: normalizedAgent, minutes: 0, enabled: false, source: "global_disabled", configured: -1 };
    }
  }

  return defaultMinutes > 0
    ? { agent: normalizedAgent, minutes: defaultMinutes, enabled: true, source: "global", configured: null }
    : { agent: normalizedAgent, minutes: 0, enabled: false, source: "global_disabled", configured: null };
}

export function isKeepaliveActive(keepaliveConfig) {
  if (!keepaliveConfig || typeof keepaliveConfig !== "object") return false;
  const roles = Array.isArray(keepaliveConfig.roles) ? keepaliveConfig.roles : DEFAULT_KEEPALIVE_ROLES;
  if (roles.length === 0) return false;
  if (typeof keepaliveConfig.default_minutes === "number" && keepaliveConfig.default_minutes > 0) {
    return true;
  }
  const agents = keepaliveConfig.agents && typeof keepaliveConfig.agents === "object" ? keepaliveConfig.agents : {};
  return Object.values(agents).some((v) => typeof v === "number" && v > 0);
}

export function roleMatchesKeepalive(keepaliveConfig, rawRole) {
  if (!keepaliveConfig || !rawRole || typeof rawRole !== "string") return false;
  const roles = Array.isArray(keepaliveConfig.roles) ? keepaliveConfig.roles : DEFAULT_KEEPALIVE_ROLES;
  if (roles.length === 0) return false;
  if (roles.includes("*")) return true;
  const clean = rawRole.trim();
  const canonical = clean === "secretary" ? "router" : clean;
  return roles.includes(canonical);
}
