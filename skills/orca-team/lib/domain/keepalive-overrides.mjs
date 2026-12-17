import os from "node:os";
import path from "node:path";
import { OrcaTeamError } from "../core/errors.mjs";
import { acquireLaunchLock, atomicWriteJson, readJsonIfExists } from "../core/lock-store.mjs";
import { resolveAgentKeepalivePolicy, roleMatchesKeepalive } from "../config/keepalive.mjs";
import { getGlobalConfigDir } from "../config/routing.mjs";

export function getKeepaliveOverridesPath(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), "runtime", "keepalive", "overrides.json");
}

function getOverridesLockDir(homeDir = os.homedir()) {
  return path.join(getGlobalConfigDir(homeDir), "runtime", "keepalive", ".overrides-lock");
}

export function defaultKeepaliveOverrides() {
  return {
    schema_version: 1,
    updated_at: null,
    paused: false,
    workspaces: {},
    members: {}
  };
}

/**
 * Stable runtime override key for a team member.
 * - Seated members key by seat_id so handoffs and reclaims keep the user's toggle/minutes.
 * - Router keys by role:router so tenure transfer/reclaim keeps the workspace router toggle.
 * - Unseated non-router members fall back to member_id/address.
 */
export function overrideKeyForMember(workspaceKey, member) {
  const role = member?.role === "secretary" ? "router" : (member?.role || null);
  if (member?.seat_id) {
    return `${workspaceKey}:seat:${member.seat_id}`;
  }
  if (role === "router") {
    return `${workspaceKey}:role:router`;
  }
  return `${workspaceKey}:member:${member?.member_id || member?.address || "unknown"}`;
}

export function readKeepaliveOverrides(homeDir = os.homedir()) {
  const file = getKeepaliveOverridesPath(homeDir);
  try {
    const raw = readJsonIfExists(file, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return defaultKeepaliveOverrides();
    }
    const workspaces = {};
    if (raw.workspaces && typeof raw.workspaces === "object" && !Array.isArray(raw.workspaces)) {
      for (const [k, v] of Object.entries(raw.workspaces)) {
        if (!v || typeof v !== "object" || typeof v.enabled !== "boolean") continue;
        workspaces[k] = {
          enabled: v.enabled,
          updated_at: typeof v.updated_at === "string" ? v.updated_at : null
        };
      }
    }
    const members = {};
    if (raw.members && typeof raw.members === "object" && !Array.isArray(raw.members)) {
      for (const [k, v] of Object.entries(raw.members)) {
        if (!v || typeof v !== "object") continue;
        const enabled = typeof v.enabled === "boolean" ? v.enabled : null;
        const minutes = typeof v.minutes === "number" && Number.isFinite(v.minutes) && v.minutes > 0 ? v.minutes : null;
        if (enabled === null && minutes === null) continue;
        members[k] = {
          enabled,
          minutes,
          updated_at: typeof v.updated_at === "string" ? v.updated_at : null
        };
      }
    }
    return {
      schema_version: 1,
      updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
      paused: Boolean(raw.paused),
      workspaces,
      members
    };
  } catch {
    return defaultKeepaliveOverrides();
  }
}

async function mutateOverrides(homeDir, mutator) {
  const lock = await acquireLaunchLock(getOverridesLockDir(homeDir), { opId: "keepalive_overrides" });
  try {
    const current = readKeepaliveOverrides(homeDir);
    const next = mutator(current) || current;
    next.schema_version = 1;
    next.updated_at = new Date().toISOString();
    atomicWriteJson(getKeepaliveOverridesPath(homeDir), next);
    return next;
  } finally {
    lock.release();
  }
}

export async function setKeepalivePaused({ homeDir = os.homedir(), paused } = {}) {
  if (typeof paused !== "boolean") {
    throw new OrcaTeamError("ERR_INVALID_ARG", "paused must be a boolean.");
  }
  return mutateOverrides(homeDir, (state) => {
    state.paused = paused;
    return state;
  });
}

export async function setWorkspaceKeepaliveOverride({ homeDir = os.homedir(), workspaceKey, enabled } = {}) {
  if (!workspaceKey || typeof workspaceKey !== "string" || !/^ws_[a-f0-9]{16,64}$/.test(workspaceKey.trim())) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid workspaceKey "${workspaceKey}".`, { workspaceKey });
  }
  const key = workspaceKey.trim();
  if (enabled !== null && enabled !== undefined && typeof enabled !== "boolean") {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Workspace override enabled must be true, false, or null (reset).");
  }
  return mutateOverrides(homeDir, (state) => {
    if (enabled === null || enabled === undefined) {
      delete state.workspaces[key];
    } else {
      state.workspaces[key] = {
        enabled,
        updated_at: new Date().toISOString()
      };
    }
    return state;
  });
}

export async function setMemberKeepaliveOverride({
  homeDir = os.homedir(),
  overrideKey,
  enabled = undefined,
  minutes = undefined,
  reset = false
} = {}) {
  if (!overrideKey || typeof overrideKey !== "string" || !overrideKey.trim()) {
    throw new OrcaTeamError("ERR_INVALID_ARG", "overrideKey must be a non-empty string.");
  }
  const key = overrideKey.trim();
  if (!reset && enabled !== undefined && enabled !== null && typeof enabled !== "boolean") {
    throw new OrcaTeamError("ERR_INVALID_ARG", "Member override enabled must be true, false, or null.");
  }
  if (!reset && minutes !== undefined && minutes !== null) {
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
      throw new OrcaTeamError("ERR_INVALID_ARG", "Member override minutes must be a positive number or null (inherit).");
    }
  }
  return mutateOverrides(homeDir, (state) => {
    if (reset) {
      delete state.members[key];
      return state;
    }
    const prev = state.members[key] || { enabled: null, minutes: null };
    const nextEnabled = enabled !== undefined ? enabled : prev.enabled;
    const nextMinutes = minutes !== undefined ? minutes : prev.minutes;
    if (nextEnabled === null && nextMinutes === null) {
      delete state.members[key];
    } else {
      state.members[key] = {
        enabled: nextEnabled,
        minutes: nextMinutes,
        updated_at: new Date().toISOString()
      };
    }
    return state;
  });
}

export async function cleanupOverridesForWorkspace({ homeDir = os.homedir(), workspaceKey } = {}) {
  if (!workspaceKey || typeof workspaceKey !== "string" || !/^ws_[a-f0-9]{16,64}$/.test(workspaceKey.trim())) {
    throw new OrcaTeamError("ERR_INVALID_ARG", `Invalid workspaceKey "${workspaceKey}".`, { workspaceKey });
  }
  const key = workspaceKey.trim();
  const prefix = `${key}:`;
  let removedWorkspace = false;
  let removedMembers = 0;
  await mutateOverrides(homeDir, (state) => {
    if (Object.hasOwn(state.workspaces, key)) {
      delete state.workspaces[key];
      removedWorkspace = true;
    }
    for (const mk of Object.keys(state.members)) {
      if (mk.startsWith(prefix)) {
        delete state.members[mk];
        removedMembers++;
      }
    }
    return state;
  });
  return {
    workspace_key: key,
    removed_workspace_override: removedWorkspace,
    removed_member_overrides: removedMembers
  };
}

export function lookupMemberOverride(overrides, workspaceKey, member) {
  if (!overrides?.members) return null;
  const canonicalKey = overrideKeyForMember(workspaceKey, member);
  if (Object.hasOwn(overrides.members, canonicalKey)) {
    return { key: canonicalKey, override: overrides.members[canonicalKey] };
  }
  // Fallback if caller wrote a member_id-keyed override for a seated member
  if (member?.member_id) {
    const legacyMemberKey = `${workspaceKey}:member:${member.member_id}`;
    if (Object.hasOwn(overrides.members, legacyMemberKey)) {
      return { key: legacyMemberKey, override: overrides.members[legacyMemberKey] };
    }
  }
  return null;
}

/**
 * Resolves effective keepalive decision for a specific member combining:
 *   global pause > workspace override > member/seat override > config.json (role + agent > global).
 */
export function resolveMemberKeepaliveEffective({
  teamConfig,
  overrides = null,
  workspaceKey,
  member,
  effectiveAgent = null
} = {}) {
  const ov = overrides || defaultKeepaliveOverrides();
  const role = member?.role === "secretary" ? "router" : (member?.role || null);
  const canonicalOverrideKey = overrideKeyForMember(workspaceKey, member);
  const wsOverride = ov.workspaces?.[workspaceKey] || null;
  const memberMatch = lookupMemberOverride(ov, workspaceKey, member);
  const memberOverride = memberMatch?.override || null;

  const agentPolicy = resolveAgentKeepalivePolicy(teamConfig, effectiveAgent ?? member?.agent ?? null);
  const roleMatches = roleMatchesKeepalive(teamConfig, role);
  const baseMinutes = agentPolicy.minutes > 0
    ? agentPolicy.minutes
    : (teamConfig?.default_minutes > 0 ? teamConfig.default_minutes : 0);
  const effectiveMinutes = memberOverride?.minutes != null && memberOverride.minutes > 0
    ? memberOverride.minutes
    : (memberOverride?.enabled === true ? baseMinutes : agentPolicy.minutes);

  let ruleActive = false;
  let policySource = agentPolicy.source;

  if (wsOverride?.enabled === false) {
    ruleActive = false;
    policySource = "workspace_disabled";
  } else if (memberOverride?.enabled === false) {
    ruleActive = false;
    policySource = "member_disabled";
  } else if (memberOverride?.enabled === true) {
    if (effectiveMinutes > 0) {
      ruleActive = true;
      policySource = memberOverride.minutes != null ? "member_override" : "member_enabled";
    } else {
      ruleActive = false;
      policySource = "missing_minutes";
    }
  } else if (memberOverride?.minutes != null && memberOverride.minutes > 0) {
    // Explicit per-member minutes without disabling: activates if role matches or member explicitly pinned minutes
    if (roleMatches) {
      ruleActive = true;
      policySource = "member_minutes_override";
    } else {
      ruleActive = false;
      policySource = "role_not_monitored";
    }
  } else if (!roleMatches) {
    ruleActive = false;
    policySource = "role_not_monitored";
  } else if (agentPolicy.enabled && effectiveMinutes > 0) {
    ruleActive = true;
    policySource = agentPolicy.source;
  } else {
    ruleActive = false;
    policySource = agentPolicy.source;
  }

  return {
    override_key: canonicalOverrideKey,
    workspace_override: wsOverride,
    member_override: memberOverride,
    agent_policy: agentPolicy,
    role_matches: roleMatches,
    rule_active: ruleActive,
    effective_active: ruleActive && !ov.paused,
    paused: Boolean(ov.paused),
    effective_minutes: effectiveMinutes,
    policy_source: policySource
  };
}
