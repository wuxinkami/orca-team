/**
 * Shared pure identity, workspace hierarchy & runtime model/effort formatter for Team Chat panel.
 *
 * Naming rules:
 * 1. Workspace labels always reflect the Orca workspace name (never git `refs/heads/` or `orca-team/` prefixes).
 * 2. Concise role labels use familiar short terms (`主grill`, `副grill`, `主PM`, `副PM`, `router`, `前端`, `后端`, `主审`, `副审`, etc.).
 * 3. Line 1 sender identity:
 *    - At top-level workspace (`selectedWorktreeId === null`): `<workspace>/<身份>` (e.g. `wf04-public-cloud-chart/副grill`, `codebase/主PM-Wayfinder定型`).
 *    - Inside a selected worktree (`selectedWorktreeId === member.workspaceId`): `<身份>` only (e.g. `副grill`).
 * 4. Line 2 jump target & Copy ID (`复制ID`) use the full Orca left-sidebar hierarchy path:
 *    `<homeWorkspace>/<childWorkspace>/<memberDisplayName>` (or `<homeWorkspace>/<memberDisplayName>` on home).
 */

const ROLE_SHORT_TITLES = Object.freeze({
  router: 'router',
  secretary: 'router',
  pm: 'PM',
  grill: 'grill',
  research: '调研',
  searcher: '调研',
  prototype: '原型',
  frontend: '前端',
  backend: '后端',
  reviewer: '审',
  designer: '设计',
  merger: 'merger',
  merge: 'merger',
  translator: '翻译',
});

const CLI_DISPLAY_LABELS = Object.freeze({
  claude: 'Claude Code',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  'gemini-cli': 'Gemini CLI',
  qwen: 'Qwen Code',
  'qwen-code': 'Qwen Code',
  kimi: 'Kimi CLI',
  'kimi-cli': 'Kimi CLI',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  glm: 'GLM',
  minimax: 'MiniMax',
});

const KNOWN_ROLE_PREFIX_RX = /^(router|secretary|pm|grill|research|searcher|prototype|frontend|backend|reviewer|designer|merger|merge|translator)(?:[-_](.+))?$/i;
const HAN_CHAR_RX = /[\u4e00-\u9fff]/;
const FOLDED_EFFORT_SUFFIX_RX = /(?:[-_](minimal|low|medium|high|xhigh|max)|\((minimal|low|medium|high|xhigh|max)\))\s*$/i;

export function cleanWorkspaceLabel(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^refs\/heads\//, '').replace(/^orca-team\//, '').trim();
}

function isOpaqueWorkspaceId(raw) {
  return /^(?:identity:|id:)/.test(raw) || raw.includes('::');
}

function basenameOfPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

export function getWorktreeShortLabel(wt) {
  if (!wt) return '';
  const rawName = typeof wt.name === 'string' ? wt.name.trim() : '';
  if (rawName && !isOpaqueWorkspaceId(rawName)) {
    return cleanWorkspaceLabel(rawName) || rawName;
  }
  const fromPath = cleanWorkspaceLabel(basenameOfPath(wt.path));
  if (fromPath) return fromPath;
  const fromShortBranch = cleanWorkspaceLabel(wt.shortBranch);
  if (fromShortBranch) return fromShortBranch;
  const fromShortName = cleanWorkspaceLabel(wt.shortName);
  if (fromShortName) return fromShortName;
  const fromBranch = cleanWorkspaceLabel(wt.branch);
  if (fromBranch) return fromBranch;
  return cleanWorkspaceLabel(rawName) || rawName || String(wt.id || '');
}

export function resolveMemberWorkspaceLabel(chatroom, workspaceId, fallbackShortName = '') {
  if (workspaceId && Array.isArray(chatroom?.childWorktrees)) {
    const matched = chatroom.childWorktrees.find((wt) => wt && wt.id === workspaceId);
    if (matched) {
      const label = getWorktreeShortLabel(matched);
      if (label) return label;
    }
  }
  if (chatroom && workspaceId && chatroom.id === workspaceId) {
    const homeLabel = getWorktreeShortLabel(chatroom);
    if (homeLabel) return homeLabel;
  }
  const cleanFallback = cleanWorkspaceLabel(fallbackShortName);
  if (cleanFallback && !isOpaqueWorkspaceId(cleanFallback)) return cleanFallback;
  return cleanFallback || String(fallbackShortName || '').trim();
}

export function ensureGenerationSuffix(text, gen, isRetired) {
  const raw = String(text || '').trim();
  if (!raw) return raw;
  if (Number.isInteger(gen) && (isRetired || gen > 1) && !raw.includes(`#g${gen}`)) {
    return `${raw}#g${gen}`;
  }
  return raw;
}

function resolveTierPrefix(roleTier) {
  const tier = typeof roleTier === 'string' ? roleTier.trim().toLowerCase() : '';
  if (tier === 'primary' || tier === 'lead') return '主';
  if (tier === 'deputy' || tier === 'co' || tier === 'member') return '副';
  return '';
}

function formatRoleWithTier(roleKey, roleTier) {
  const lowered = typeof roleKey === 'string' ? roleKey.trim().toLowerCase() : '';
  if (!Object.hasOwn(ROLE_SHORT_TITLES, lowered)) return '';
  const base = ROLE_SHORT_TITLES[lowered];
  const tierPrefix = resolveTierPrefix(roleTier);
  if (!tierPrefix) {
    if (lowered === 'reviewer') return '审查';
    return base;
  }
  return `${tierPrefix}${base}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Derives the concise short identity (without workspace prefix) for a member.
 * Examples:
 * - { displayName: '主PM-Wayfinder定型', role: 'pm', roleTier: 'primary', ws: 'codebase' } -> '主PM-Wayfinder定型'
 * - { displayName: 'grill-wf04-public-cloud-chart-01', role: 'grill', roleTier: 'lead', ws: 'wf04-public-cloud-chart' } -> '主grill'
 * - { displayName: 'grill-wf04-public-cloud-chart-02', role: 'grill', roleTier: 'member', ws: 'wf04-public-cloud-chart' } -> '副grill'
 * - { displayName: 'pm-t01-01', role: 'pm', roleTier: 'primary', ws: '应用商店' } -> '主PM-t01'
 * - { displayName: '评审-t01-979a-03', role: 'reviewer', roleTier: 'lead', ws: 't01-979a' } -> '主审-03'
 * - { displayName: '后端-t01-977-01', role: 'backend', roleTier: null, ws: 't01-977' } -> '后端'
 */
export function deriveMemberChineseRoleName(member, memberWsLabel = '') {
  const rawDisplay = typeof member?.displayName === 'string' ? member.displayName.trim() : '';
  const explicitRole = typeof member?.role === 'string' ? member.role.trim().toLowerCase() : '';
  const roleTier = member?.roleTier ?? null;
  const ws = cleanWorkspaceLabel(memberWsLabel || member?.worktreeShortName || '');

  if (explicitRole === 'router' || explicitRole === 'secretary' || rawDisplay.toLowerCase() === 'router') {
    return ROLE_SHORT_TITLES.router;
  }

  let stripped = rawDisplay;
  let embeddedWsStripped = false;
  if (ws && stripped) {
    const wsPattern = new RegExp(`[-_]${escapeRegExp(ws)}(?=$|[-_])`, 'i');
    if (wsPattern.test(stripped)) {
      stripped = stripped.replace(wsPattern, '');
      embeddedWsStripped = true;
    }
  }

  let indexStr = '';
  let indexNum = null;
  const idxMatch = stripped.match(/^(.*?)[-_](0?\d+)$/);
  let coreName = stripped;
  if (idxMatch && idxMatch[1]) {
    coreName = idxMatch[1].trim();
    indexStr = idxMatch[2];
    indexNum = Number.parseInt(indexStr, 10);
  }

  const tierPrefix = resolveTierPrefix(roleTier);
  const roleFromCoreMatch = coreName.match(KNOWN_ROLE_PREFIX_RX);
  const effectiveRole = explicitRole || (roleFromCoreMatch ? roleFromCoreMatch[1].toLowerCase() : '');
  const shortRole = formatRoleWithTier(effectiveRole, roleTier);

  const shouldAppendIndex = indexNum !== null && (
    tierPrefix
      ? indexNum > 2
      : indexNum > 1
  );
  const indexSuffix = shouldAppendIndex ? `-${indexStr}` : '';

  // Case A: Custom Chinese display name without embedded worktree slug (e.g. '主PM-Wayfinder定型', '项目经理')
  if (HAN_CHAR_RX.test(rawDisplay) && !embeddedWsStripped && !roleFromCoreMatch) {
    return rawDisplay;
  }

  // Case B: Auto-generated Chinese prefix + embedded worktree slug (e.g. '评审-t01-979a-01', '后端-t01-977-01')
  if (HAN_CHAR_RX.test(coreName) && embeddedWsStripped) {
    if (shortRole) {
      return `${shortRole}${indexSuffix}`;
    }
    if (tierPrefix && !coreName.startsWith(tierPrefix)) {
      return `${tierPrefix}${coreName}${indexSuffix}`;
    }
    return `${coreName}${indexSuffix}`;
  }

  // Case C: Known role prefix with extra task tag (e.g. 'pm-t01-01' on home workspace '应用商店')
  if (roleFromCoreMatch) {
    const remainder = (roleFromCoreMatch[2] || '').trim();
    const cleanRemainder = ws && remainder.toLowerCase() === ws.toLowerCase() ? '' : remainder;
    if (shortRole) {
      return cleanRemainder
        ? `${shortRole}-${cleanRemainder}${indexSuffix}`
        : `${shortRole}${indexSuffix}`;
    }
  }

  // Case D: Explicit role known, coreName is just the role slug or empty
  if (shortRole && (!coreName || coreName.toLowerCase() === effectiveRole)) {
    return `${shortRole}${indexSuffix}`;
  }

  // Case E: Fallback (unmanaged terminal or custom title)
  if (rawDisplay) {
    return cleanWorkspaceLabel(rawDisplay) || rawDisplay;
  }
  if (shortRole) return shortRole;
  return String(member?.endpointId || member?.handle || '未知成员');
}

/**
 * Formats Line 1 sender identity:
 * - At workspace top (`selectedWorktreeId == null`): `<workspace>/<短身份>[#gN]` (e.g. `wf04-public-cloud-chart/副grill`, `codebase/主PM-Wayfinder定型`)
 * - Inside a selected worktree (`selectedWorktreeId` matches `member.workspaceId`): `<短身份>[#gN]` (e.g. `副grill`)
 */
export function formatMemberChineseIdentity(member, chatroom = null, selectedWorktreeId = null) {
  if (!member || typeof member !== 'object') return '未知成员';
  const isRetired = Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
  const gen = Number.isInteger(member.gen) ? member.gen : null;
  const wsLabel = resolveMemberWorkspaceLabel(chatroom, member.workspaceId, member.worktreeShortName);
  const roleTitle = deriveMemberChineseRoleName(member, wsLabel);

  const activeWtFilter = typeof selectedWorktreeId === 'string' && selectedWorktreeId.trim()
    ? selectedWorktreeId.trim()
    : null;
  const inFilteredWorktree = Boolean(
    activeWtFilter && (!member.workspaceId || member.workspaceId === activeWtFilter),
  );

  let combined = roleTitle;
  if (!inFilteredWorktree && wsLabel && !isOpaqueWorkspaceId(wsLabel)) {
    const lowerTitle = roleTitle.toLowerCase();
    const lowerWs = wsLabel.toLowerCase();
    if (!lowerTitle.startsWith(`${lowerWs}/`) && !lowerTitle.startsWith(`${lowerWs}-`) && lowerTitle !== lowerWs) {
      combined = `${wsLabel}/${roleTitle}`;
    }
  }
  return ensureGenerationSuffix(combined, gen, isRetired);
}

/**
 * Compact role caption for the persistent top pixel-avatar strip:
 * - At workspace top (`selectedWorktreeId == null`) when multiple worktrees exist: keeps strip caption short (`主grill`, `副grill`, `主PM-Wayfinder定型`).
 */
export function formatMemberStripCaption(member, chatroom = null) {
  if (!member || typeof member !== 'object') return '';
  const wsLabel = resolveMemberWorkspaceLabel(chatroom, member.workspaceId, member.worktreeShortName);
  return deriveMemberChineseRoleName(member, wsLabel);
}

/**
 * Extracts normalized Agent CLI tool name, Model ID, and Thinking Effort (including Antigravity folded effort suffixes).
 */
export function resolveMemberRuntimeMeta(member) {
  if (!member || typeof member !== 'object') {
    return { cliLabel: '', modelId: '', effort: '' };
  }
  const rawCli = typeof member.agentCli === 'string' ? member.agentCli.trim() : '';
  const cliKey = rawCli.toLowerCase();
  const cliLabel = !rawCli || cliKey === 'unknown'
    ? ''
    : (Object.hasOwn(CLI_DISPLAY_LABELS, cliKey) ? CLI_DISPLAY_LABELS[cliKey] : rawCli);

  const modelId = typeof member.model === 'string' ? member.model.trim() : '';
  let effort = typeof member.effort === 'string' ? member.effort.trim() : '';
  if (!effort && modelId) {
    const folded = modelId.match(FOLDED_EFFORT_SUFFIX_RX);
    if (folded) {
      effort = (folded[1] || folded[2] || '').toLowerCase();
    }
  }

  return { cliLabel, modelId, effort };
}

/**
 * Formats Line 2 full jump target & Copy ID (`复制ID`), matching Orca's left-sidebar workspace hierarchy:
 * - Child worktree member: `<homeWorkspace>/<childWorkspace>/<memberDisplayName>`
 *   e.g. `codebase/wf04-public-cloud-chart/grill-wf04-public-cloud-chart-01`
 * - Home workspace member: `<homeWorkspace>/<memberDisplayName>`
 *   e.g. `codebase/主PM-Wayfinder定型`
 */
export function formatMemberFullHierarchyId(member, chatroom = null) {
  if (!member || typeof member !== 'object') return '未知成员';
  const isRetired = Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
  const gen = Number.isInteger(member.gen) ? member.gen : null;

  const homeLabel = chatroom ? getWorktreeShortLabel(chatroom) : '';
  const memberWsLabel = resolveMemberWorkspaceLabel(chatroom, member.workspaceId, member.worktreeShortName);

  const rawDisplay = typeof member.displayName === 'string' && member.displayName.trim()
    ? cleanWorkspaceLabel(member.displayName)
    : '';
  const fallbackLeaf = (typeof member.endpointId === 'string' && member.endpointId.trim())
    || (typeof member.handle === 'string' && member.handle.trim())
    || '未知成员';
  const leaf = ensureGenerationSuffix(rawDisplay || fallbackLeaf, gen, isRetired);

  const segments = [];
  if (homeLabel && !isOpaqueWorkspaceId(homeLabel)) {
    segments.push(homeLabel);
  }
  if (memberWsLabel && memberWsLabel !== homeLabel) {
    segments.push(memberWsLabel);
  }
  if (leaf) {
    const prev = segments[segments.length - 1];
    if (prev && leaf.startsWith(`${prev}/`)) {
      segments.push(leaf.slice(prev.length + 1));
    } else {
      segments.push(leaf);
    }
  }
  return segments.join('/') || leaf;
}

/**
 * Sanitizes `@mention` handle (removing any `orca-team/` prefix and avoiding `<ws>-<name>` duplication).
 */
export function sanitizeMentionHandle(member, chatroom = null) {
  if (!member || typeof member !== 'object') return '@未知成员';
  const isRetired = Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
  const gen = Number.isInteger(member.gen) ? member.gen : null;
  const wsLabel = resolveMemberWorkspaceLabel(chatroom, member.workspaceId, member.worktreeShortName);
  const rawMention = typeof member.mentionHandle === 'string' ? member.mentionHandle.trim().replace(/^@/, '') : '';
  const cleanedMention = cleanWorkspaceLabel(rawMention);
  const rawDisplay = typeof member.displayName === 'string' ? cleanWorkspaceLabel(member.displayName) : '';

  if (wsLabel && rawDisplay && rawDisplay.toLowerCase().includes(wsLabel.toLowerCase())) {
    return `@${ensureGenerationSuffix(rawDisplay, gen, isRetired)}`;
  }
  if (cleanedMention) {
    if (wsLabel && cleanedMention.toLowerCase().startsWith(`${wsLabel.toLowerCase()}-`)) {
      const rest = cleanedMention.slice(wsLabel.length + 1);
      if (rest && rest.toLowerCase().includes(wsLabel.toLowerCase())) {
        return `@${ensureGenerationSuffix(rest, gen, isRetired)}`;
      }
    }
    return `@${ensureGenerationSuffix(cleanedMention, gen, isRetired)}`;
  }
  const base = wsLabel && rawDisplay ? `${wsLabel}-${rawDisplay}` : (rawDisplay || member.endpointId || member.handle || 'member');
  return `@${ensureGenerationSuffix(base, gen, isRetired)}`;
}
