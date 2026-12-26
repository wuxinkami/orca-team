/**
 * Offline 128x128 crisp pixel moe avatar renderer for Team Chat panel.
 * Assets adapted from yly6518/herdr-lead (mods/team-board/avatars/*.svg & mods/team-board/pixel-avatars.js).
 * MIT License — Copyright (c) 2026 herdr-lead contributors.
 * See ../THIRD_PARTY_NOTICES.md for the full license notice.
 */

export const MODEL_FAMILIES = Object.freeze([
  'claude',
  'gpt',
  'gemini',
  'deepseek',
  'qwen',
  'glm',
  'kimi',
  'grok',
  'minimax',
  'default',
]);

export const AVATAR_STATES = Object.freeze([
  'idle',
  'working',
  'blocked',
  'done',
]);

function makeProfile(name, accent) {
  return Object.freeze({ name, accent });
}

export const MODEL_PROFILES = Object.freeze({
  claude: makeProfile('Claude', '#b86149'),
  gpt: makeProfile('GPT', '#648792'),
  gemini: makeProfile('Gemini', '#7bb4fa'),
  deepseek: makeProfile('DeepSeek', '#2d64d4'),
  qwen: makeProfile('Qwen', '#9b72e3'),
  glm: makeProfile('GLM', '#645087'),
  kimi: makeProfile('Kimi', '#4868a8'),
  grok: makeProfile('Grok', '#aa4665'),
  minimax: makeProfile('MiniMax', '#eb8ca4'),
  default: makeProfile('AI', '#658e94'),
});

const FAMILY_PATTERNS = [
  ['gemini', /(?:^|[\s/_:-])gemini/i],
  ['gpt', /(?:^|[\s/_:-])(?:gpt|codex|o[134](?:$|[-._\s])|chatgpt)/i],
  ['claude', /(?:^|[\s/_:-])(?:claude|opus|sonnet|haiku)/i],
  ['deepseek', /(?:^|[\s/_:-])(?:deepseek|(?:r1|v3|v4)(?:$|[-._:\s]))/i],
  ['qwen', /(?:^|[\s/_:-])(?:qwen|qwq|tongyi)/i],
  ['glm', /(?:^|[\s/_:-])(?:glm|chatglm|zhipu)/i],
  ['kimi', /(?:^|[\s/_:-])(?:kimi|moonshot)/i],
  ['grok', /(?:^|[\s/_:-])(?:grok|xai)/i],
  ['minimax', /(?:^|[\s/_:-])(?:minimax|mini-max|abab)/i],
];

const CLI_FALLBACK_FAMILY = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'gpt',
  antigravity: 'gemini',
  agy: 'gemini',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  qwen: 'qwen',
  'qwen-code': 'qwen',
  kimi: 'kimi',
  'kimi-cli': 'kimi',
  grok: 'grok',
  deepseek: 'deepseek',
  glm: 'glm',
  minimax: 'minimax',
};

export function resolveModelFamily(model, agentCli) {
  const modelText = typeof model === 'string' ? model.trim() : '';
  if (modelText) {
    for (const [family, rx] of FAMILY_PATTERNS) {
      if (rx.test(modelText)) {
        return { family, label: MODEL_PROFILES[family].name, source: 'model' };
      }
    }
    return { family: 'default', label: MODEL_PROFILES.default.name, source: 'default' };
  }

  const cliKey = typeof agentCli === 'string' ? agentCli.trim().toLowerCase() : '';
  if (cliKey && Object.hasOwn(CLI_FALLBACK_FAMILY, cliKey)) {
    const family = CLI_FALLBACK_FAMILY[cliKey];
    return { family, label: MODEL_PROFILES[family].name, source: 'cli-fallback' };
  }

  return { family: 'default', label: MODEL_PROFILES.default.name, source: 'default' };
}

export function resolveMemberAvatarFamily(member) {
  const explicit = typeof member?.modelFamily === 'string' ? member.modelFamily.trim().toLowerCase() : '';
  if (explicit && Object.hasOwn(MODEL_PROFILES, explicit)) {
    const hasModel = typeof member?.model === 'string' && member.model.trim().length > 0;
    const source = explicit === 'default'
      ? 'default'
      : (hasModel ? 'model' : (member?.agentCli ? 'cli-fallback' : 'default'));
    return {
      family: explicit,
      label: MODEL_PROFILES[explicit].name,
      source,
    };
  }
  return resolveModelFamily(member?.model ?? null, member?.agentCli ?? null);
}

export function normalizeAvatarState(state, isRetired = false) {
  const raw = typeof state === 'string'
    ? state
    : (state && typeof state === 'object' && typeof state.state === 'string' ? state.state : '');
  const lowered = raw.trim().toLowerCase();
  const retired = Boolean(isRetired || lowered === 'retired');

  if (lowered === 'working' || lowered === 'active') {
    return { state: 'working', retired };
  }
  if (lowered === 'blocked' || lowered === 'waiting' || lowered === 'permission') {
    return { state: 'blocked', retired };
  }
  if (lowered === 'done') {
    return { state: 'done', retired };
  }
  return { state: 'idle', retired };
}

const VALID_EXPRESSIONS = new Set(AVATAR_STATES);
const imgMarkupCache = new Map();

export function normalizeAvatarCacheKey(modelFamily, state = 'idle') {
  const key = typeof modelFamily === 'string' && Object.hasOwn(MODEL_PROFILES, modelFamily)
    ? modelFamily
    : 'default';
  const expr = typeof state === 'string' && VALID_EXPRESSIONS.has(state)
    ? state
    : normalizeAvatarState(state).state;
  return {
    key,
    expr,
    cacheKey: `${key}:${expr}`,
    assetPath: `./avatars/${key}-${expr}.png`,
    symbolId: `tc-av-${key}-${expr}`,
  };
}

export function getAvatarAssetPath(modelFamily, state = 'idle') {
  return normalizeAvatarCacheKey(modelFamily, state).assetPath;
}

export function renderPixelAvatarImg(modelFamily, state = 'idle') {
  const { key, expr, cacheKey, assetPath } = normalizeAvatarCacheKey(modelFamily, state);
  const cached = imgMarkupCache.get(cacheKey);
  if (cached) return cached;
  const html = `<img class="px-avatar-img" src="${assetPath}" width="128" height="128" decoding="async" draggable="false" data-avatar-family="${key}" data-avatar-expr="${expr}" alt="" aria-hidden="true"/>`;
  imgMarkupCache.set(cacheKey, html);
  return html;
}

export function renderPixelAvatarSvg(modelFamily, state = 'idle') {
  return renderPixelAvatarImg(modelFamily, state);
}

export function renderPixelAvatarSymbol(modelFamily, state = 'idle') {
  void modelFamily;
  void state;
  return '';
}

export function renderPixelAvatarUse(modelFamily, state = 'idle', usedAvatars = null) {
  const { cacheKey } = normalizeAvatarCacheKey(modelFamily, state);
  if (usedAvatars) usedAvatars.add(cacheKey);
  return renderPixelAvatarImg(modelFamily, state);
}

export function renderAvatarSpriteDefs(usedAvatars) {
  void usedAvatars;
  return '';
}
