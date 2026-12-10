import { OrcaTeamError } from "../core/errors.mjs";

const DUAL_SURFACE_AGENTS = {
  claude: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: ["low", "medium", "high", "xhigh", "max"]
  },
  codex: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
  },
  antigravity: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: ["low", "medium", "high", "xhigh"],
    effortInModelSuffix: true
  },
  pi: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    requiresProviderSlashId: true,
    requiredHostCapability: "agent.launch.pi-model"
  },
  omp: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: null
  },
  opencode: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: []
  },
  cursor: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: null
  },
  grok: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: null
  },
  copilot: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: null
  },
  codebuddy: {
    launchModel: "both",
    nativeChat: true,
    effortLevels: null
  }
};

const TERMINAL_ONLY_AGENTS = {
  muse: {
    launchModel: "terminal",
    nativeChat: false,
    effortLevels: null
  }
};

const CHAT_ONLY_AGENTS = {
  dsh: {
    launchModel: "chat",
    nativeChat: true,
    effortLevels: null
  }
};

const NO_MODEL_AGENT_IDS = [
  "aider", "goose", "amp", "kilo", "kiro", "crush", "aug", "cline", "kimi",
  "qwen-code", "droid", "hermes", "trae", "zcode", "continue", "devin", "rovo",
  "openclaw", "mistral-vibe", "autohand", "codebuff", "freebuff", "command-code",
  "ante", "prime-agent", "reasonix", "jcode", "openclaude", "opencode2",
  "mimo-code", "qoder", "qoder-cn", "claude-agent-teams"
];

const NO_MODEL_AGENTS = Object.fromEntries(
  NO_MODEL_AGENT_IDS.map((id) => [
    id,
    {
      launchModel: "none",
      nativeChat: null,
      effortLevels: [],
      chatCannotRunOrcaCommands: id === "hermes"
    }
  ])
);

export const AGENT_CAPABILITIES = Object.freeze({
  ...DUAL_SURFACE_AGENTS,
  ...TERMINAL_ONLY_AGENTS,
  ...CHAT_ONLY_AGENTS,
  ...NO_MODEL_AGENTS
});

export function normalizeSurface(rawSurface) {
  if (rawSurface == null) return null;
  if (typeof rawSurface === "string") {
    const name = rawSurface.trim().toLowerCase();
    if (!name || name === "auto" || name === "default") return null;
    if (name === "chat") return "chat";
    if (name === "cli" || name === "terminal") return "terminal";
  }
  throw new OrcaTeamError("ERR_INVALID_SURFACE", "Choose chat, terminal (cli), or auto.", { surface: rawSurface });
}

const MODEL_EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max|ultra)$/i;

/**
 * For agents whose thinking effort is baked into the launch model ID suffix
 * (e.g. Antigravity: `gemini-4-neon` + `xhigh` -> `gemini-4-neon-xhigh`, `effort: null`),
 * fold `effort` onto the end of `model` and clear `effort` so persisted routing,
 * Session Schedules, and `orca agent launch` always emit the exact suffixed model ID
 * with no `--effort` flag.
 */
export function normalizeAgentModelEffort({ agent, model = null, effort = null } = {}) {
  const cleanModel = model != null && String(model).trim() ? String(model).trim() : null;
  const cleanEffort = effort != null && String(effort).trim() ? String(effort).trim() : null;
  const cap = agent ? AGENT_CAPABILITIES[agent] : null;
  if (!cap?.effortInModelSuffix) {
    return { model: cleanModel, effort: cleanEffort, folded: false };
  }
  if (!cleanModel || !cleanEffort) {
    return { model: cleanModel, effort: cleanEffort, folded: false };
  }
  const suffixMatch = cleanModel.match(MODEL_EFFORT_SUFFIX_RE);
  if (suffixMatch) {
    if (suffixMatch[1].toLowerCase() !== cleanEffort.toLowerCase()) {
      throw new OrcaTeamError(
        "ERR_CONFLICTING_EFFORT",
        `Antigravity model "${cleanModel}" conflicts with --effort "${cleanEffort}".`,
        { agent, model: cleanModel, effort: cleanEffort, modelSuffix: suffixMatch[1] }
      );
    }
    return { model: cleanModel, effort: null, folded: true };
  }
  return {
    model: `${cleanModel}-${cleanEffort.toLowerCase()}`,
    effort: null,
    folded: true
  };
}

/**
 * Expands Orca `agent models` catalog entries into directly launchable model IDs.
 * For `antigravity` (where `orca agent models` reports base IDs + `efforts[]` while
 * launch expects `<id>-<effort>`), expands each model with its real reported efforts.
 */
export function expandAgentModelsCatalog(agent, rawModels = []) {
  const cap = agent ? AGENT_CAPABILITIES[agent] : null;
  const out = [];
  const seen = new Set();
  const push = (id) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const item of Array.isArray(rawModels) ? rawModels : []) {
    if (typeof item === "string") {
      push(item);
      continue;
    }
    const id = String(item?.id || "").trim();
    if (!id) continue;
    if (cap?.effortInModelSuffix && Array.isArray(item.efforts) && item.efforts.length > 0 && !MODEL_EFFORT_SUFFIX_RE.test(id)) {
      let addedAny = false;
      for (const ef of item.efforts) {
        const lv = String(typeof ef === "string" ? ef : (ef?.value || "")).trim().toLowerCase();
        if (!lv) continue;
        push(`${id}-${lv}`);
        addedAny = true;
      }
      if (!addedAny) push(id);
    } else {
      push(id);
    }
  }
  return out;
}

export function validateLaunchPreferences({
  agent,
  surface: rawSurface = null,
  model,
  effort
} = {}) {
  const surface = normalizeSurface(rawSurface);
  if (!agent || typeof agent !== "string") {
    throw new OrcaTeamError("ERR_INVALID_AGENT", "Agent ID must be a non-empty string.");
  }
  const cleanModel = model != null && String(model).trim() ? String(model).trim() : null;
  const cleanEffort = effort != null && String(effort).trim() ? String(effort).trim() : null;
  if (cleanEffort && !cleanModel) {
    throw new OrcaTeamError(
      "ERR_UNSUPPORTED_EFFORT",
      `Agent "${agent}" cannot pass --effort "${cleanEffort}" without --model.`,
      { agent, effort: cleanEffort }
    );
  }

  const cap = AGENT_CAPABILITIES[agent];
  if (!cap) {
    return { known: false, agent, surface, model: cleanModel, effort: cleanEffort };
  }

  if (cleanModel) {
    if (cap.launchModel === "none") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL",
        `Agent "${agent}" does not support launch-time --model selection in Orca v1.4.290.`,
        { agent, model: cleanModel }
      );
    }
    if (cap.launchModel === "terminal" && surface === "chat") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL_SURFACE",
        `Agent "${agent}" only supports launch-time --model in terminal surface.`,
        { agent, surface, model: cleanModel }
      );
    }
    if (cap.launchModel === "chat" && surface === "terminal") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL_SURFACE",
        `Agent "${agent}" only supports launch-time --model in chat surface.`,
        { agent, surface, model: cleanModel }
      );
    }
    if (cap.requiresProviderSlashId && !/^[^/\s]+\/[^/\s]+$/.test(cleanModel)) {
      throw new OrcaTeamError(
        "ERR_INVALID_MODEL_FORMAT",
        `Agent "${agent}" requires model in "provider/id" format (got "${cleanModel}").`,
        { agent, model: cleanModel }
      );
    }
  }

  if (cleanEffort) {
    if (Array.isArray(cap.effortLevels) && cap.effortLevels.length === 0) {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_EFFORT",
        `Agent "${agent}" does not accept launch-time --effort in Orca v1.4.290.`,
        { agent, effort: cleanEffort }
      );
    }
    if (Array.isArray(cap.effortLevels) && !cap.effortLevels.includes(cleanEffort)) {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_EFFORT",
        `Effort "${cleanEffort}" is not in allowed effort levels for "${agent}": ${cap.effortLevels.join(", ")}.`,
        { agent, effort: cleanEffort, allowed: cap.effortLevels }
      );
    }
  }

  const norm = normalizeAgentModelEffort({ agent, model: cleanModel, effort: cleanEffort });
  return { known: true, agent, surface, model: norm.model, effort: norm.effort, capability: cap };
}
