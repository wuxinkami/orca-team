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
    effortLevels: ["low", "medium", "high", "xhigh"]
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
  if (effort && !model) {
    throw new OrcaTeamError(
      "ERR_UNSUPPORTED_EFFORT",
      `Agent "${agent}" cannot pass --effort "${effort}" without --model.`,
      { agent, effort }
    );
  }

  const cap = AGENT_CAPABILITIES[agent];
  if (!cap) {
    return { known: false, agent, surface, model: model || null, effort: effort || null };
  }

  if (model) {
    if (cap.launchModel === "none") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL",
        `Agent "${agent}" does not support launch-time --model selection in Orca v1.4.290.`,
        { agent, model }
      );
    }
    if (cap.launchModel === "terminal" && surface === "chat") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL_SURFACE",
        `Agent "${agent}" only supports launch-time --model in terminal surface.`,
        { agent, surface, model }
      );
    }
    if (cap.launchModel === "chat" && surface === "terminal") {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_MODEL_SURFACE",
        `Agent "${agent}" only supports launch-time --model in chat surface.`,
        { agent, surface, model }
      );
    }
    if (cap.requiresProviderSlashId && !/^[^/\s]+\/[^/\s]+$/.test(model)) {
      throw new OrcaTeamError(
        "ERR_INVALID_MODEL_FORMAT",
        `Agent "${agent}" requires model in "provider/id" format (got "${model}").`,
        { agent, model }
      );
    }
  }

  if (effort) {
    if (Array.isArray(cap.effortLevels) && cap.effortLevels.length === 0) {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_EFFORT",
        `Agent "${agent}" does not accept launch-time --effort in Orca v1.4.290.`,
        { agent, effort }
      );
    }
    if (Array.isArray(cap.effortLevels) && !cap.effortLevels.includes(effort)) {
      throw new OrcaTeamError(
        "ERR_UNSUPPORTED_EFFORT",
        `Effort "${effort}" is not in allowed effort levels for "${agent}": ${cap.effortLevels.join(", ")}.`,
        { agent, effort, allowed: cap.effortLevels }
      );
    }
    if (agent === "antigravity" && model) {
      const suffixMatch = model.match(/-(minimal|low|medium|high|xhigh|max|ultra)$/i);
      if (suffixMatch && suffixMatch[1].toLowerCase() !== effort.toLowerCase()) {
        throw new OrcaTeamError(
          "ERR_CONFLICTING_EFFORT",
          `Antigravity model "${model}" conflicts with --effort "${effort}".`,
          { agent, model, effort, modelSuffix: suffixMatch[1] }
        );
      }
    }
  }

  return { known: true, agent, surface, model: model || null, effort: effort || null, capability: cap };
}
