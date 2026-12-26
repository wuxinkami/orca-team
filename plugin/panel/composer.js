/**
 * Deep pure module for Team Chat safe @worktree-nickname composer.
 * Encapsulates active-member mention autocomplete, @all/@全员 broadcast blocking,
 * quote-reply excerpt + counterpart resolution, and offline Variant B composer rendering.
 */

import {
  normalizeAvatarState,
  renderPixelAvatarUse,
  resolveMemberAvatarFamily,
} from './avatars.js';
import {
  formatMemberChineseIdentity,
  formatMemberFullHierarchyId,
  sanitizeMentionHandle,
} from './identity.js';
import { isViewingUnassigned } from './messages.js';

export const BROADCAST_BLOCK_MESSAGE = '一期不支持 @all / @全员 群发广播，请选择单个活跃成员';
const USER_HANDLE = 'user:team-chat';
const USER_DISPLAY_NAME = '用户（Team Chat）';
const QUOTE_EXCERPT_MAX_CHARS = 96;

const STATE_LABELS = {
  working: '工作中',
  blocked: '等待/阻塞',
  done: '已完成',
  idle: '待命',
  retired: '已退场',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isMemberRetired(member) {
  if (!member) return true;
  return Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
}

export function formatMemberMentionHandle(member, activeChatroom = null) {
  return sanitizeMentionHandle(member, activeChatroom);
}

export function toMentionTarget(member, activeChatroom = null) {
  if (!member || typeof member !== 'object' || !member.endpointId) return null;
  const cnIdentity = formatMemberChineseIdentity(member, activeChatroom);
  const fullId = formatMemberFullHierarchyId(member, activeChatroom);
  return {
    endpointId: String(member.endpointId),
    mentionHandle: formatMemberMentionHandle(member, activeChatroom),
    chineseLabel: cnIdentity,
    fullId,
    workspaceId: member.workspaceId ?? null,
    displayName: typeof member.displayName === 'string' ? member.displayName : String(member.endpointId),
    kind: member.kind === 'chat' ? 'chat' : 'terminal',
    memberId: member.memberId ?? null,
    gen: Number.isInteger(member.gen) ? member.gen : null,
    orcaSessionId: member.orcaSessionId ?? null,
  };
}

/**
 * Blocks v1 group-wide broadcasts (`@all` / `@全员`) without false-positives on normal handles
 * like `@alice`, `@all-tests`, or `user@all.example`.
 */
export function detectBroadcastMention(text) {
  if (typeof text !== 'string' || !text.includes('@')) return false;
  return /(?:^|[^\w.-])@(?:all(?=$|[^\w-])|全员)/i.test(text);
}

/**
 * Returns only currently active (non-retired) members in the active chatroom,
 * optionally filtered by an autocomplete query.
 */
export function getActiveMentionMembers(activeChatroom, query = '') {
  const members = Array.isArray(activeChatroom?.members) ? activeChatroom.members : [];
  const lowered = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const result = [];
  const seen = new Set();

  for (const member of members) {
    if (!member || !member.endpointId || isMemberRetired(member)) continue;
    if (seen.has(member.endpointId)) continue;
    seen.add(member.endpointId);

    if (!lowered) {
      result.push(member);
      continue;
    }
    const handle = formatMemberMentionHandle(member, activeChatroom).toLowerCase();
    const cnIdentity = formatMemberChineseIdentity(member, activeChatroom);
    const fullId = formatMemberFullHierarchyId(member, activeChatroom);
    const haystacks = [
      handle,
      handle.replace(/^@/, ''),
      cnIdentity,
      fullId,
      member.displayName,
      member.worktreeShortName,
      member.role,
      member.agentCli,
      member.model,
    ];
    if (haystacks.some((field) => typeof field === 'string' && field.toLowerCase().includes(lowered))) {
      result.push(member);
    }
  }

  return result;
}

export function findActiveMemberByEndpoint(activeChatroom, endpointId) {
  const target = typeof endpointId === 'string' ? endpointId.trim() : '';
  if (!target) return null;
  const active = getActiveMentionMembers(activeChatroom, '');
  return active.find((m) => (
    m.endpointId === target
      || m.terminalId === target
      || (m.orcaSessionId && `orca_session_id:${m.orcaSessionId}` === target)
  )) ?? null;
}

export function extractMentionTrigger(text, cursorPos = null) {
  if (typeof text !== 'string') return null;
  const pos = typeof cursorPos === 'number' && Number.isFinite(cursorPos)
    ? Math.max(0, Math.min(text.length, Math.floor(cursorPos)))
    : text.length;
  const before = text.slice(0, pos);
  const match = before.match(/(?:^|[\s([（【，。；：、])(@([^\s@]*))$/);
  if (!match) return null;
  const token = match[1];
  const query = match[2] ?? '';
  const start = pos - token.length;
  return { start, end: pos, query };
}

export function stripMentionTrigger(text, trigger) {
  if (typeof text !== 'string') return '';
  if (!trigger || typeof trigger.start !== 'number' || typeof trigger.end !== 'number') {
    return text;
  }
  const start = Math.max(0, Math.min(text.length, trigger.start));
  const end = Math.max(start, Math.min(text.length, trigger.end));
  return `${text.slice(0, start)}${text.slice(end)}`;
}

function isUserParticipant(participant) {
  if (!participant) return false;
  return Boolean(
    participant.kind === 'user'
      || participant.handle === USER_HANDLE
      || participant.endpointId === USER_HANDLE,
  );
}

function hasParticipantIdentityConflict(participant, member) {
  if (!participant || !member) return false;
  if (participant.memberId != null && member.memberId !== participant.memberId) {
    return true;
  }
  if (participant.gen != null && member.gen !== participant.gen) {
    return true;
  }
  return false;
}

function resolveParticipantMentionLabel(participant, activeChatroom) {
  if (!participant) return '@未知成员';
  if (isUserParticipant(participant)) return `@${USER_DISPLAY_NAME}`;
  const explicitEndpointId = typeof participant.endpointId === 'string' && participant.endpointId.trim()
    ? participant.endpointId.trim()
    : null;
  if (participant.kind !== 'unknown' && explicitEndpointId) {
    const active = findActiveMemberByEndpoint(activeChatroom, explicitEndpointId);
    if (active && !hasParticipantIdentityConflict(participant, active)) {
      const label = formatMemberChineseIdentity(active, activeChatroom);
      return label.startsWith('@') ? label : `@${label}`;
    }
  }
  if (participant.kind === 'unknown' || !explicitEndpointId) {
    const raw = (typeof participant.mentionHandle === 'string' && participant.mentionHandle.trim())
      || (typeof participant.displayName === 'string' && participant.displayName.trim())
      || participant.handle
      || '未知成员';
    return raw.startsWith('@') ? raw : `@${raw}`;
  }
  const label = formatMemberChineseIdentity(participant, activeChatroom);
  return label.startsWith('@') ? label : `@${label}`;
}

function buildQuoteExcerpt(message) {
  const source = (typeof message?.body === 'string' && message.body.trim())
    || (typeof message?.subject === 'string' && message.subject.trim())
    || (typeof message?.rawBody === 'string' && message.rawBody.trim())
    || '';
  const singleLine = source.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '（无正文）';
  const chars = [...singleLine];
  if (chars.length <= QUOTE_EXCERPT_MAX_CHARS) return singleLine;
  return `${chars.slice(0, QUOTE_EXCERPT_MAX_CHARS - 1).join('').trimEnd()}…`;
}

function matchActiveMemberForParticipant(participant, activeChatroom) {
  if (!participant || isUserParticipant(participant)) return null;
  if (participant.kind === 'unknown') return null;
  const endpointId = typeof participant.endpointId === 'string' && participant.endpointId.trim()
    ? participant.endpointId.trim()
    : null;
  if (!endpointId) return null;

  const active = getActiveMentionMembers(activeChatroom, '');
  const matched = active.find((m) => (
    m.endpointId === endpointId
      || m.terminalId === endpointId
      || (m.orcaSessionId && `orca_session_id:${m.orcaSessionId}` === endpointId)
  ));
  if (!matched) return null;
  if (hasParticipantIdentityConflict(participant, matched)) return null;
  return toMentionTarget(matched, activeChatroom);
}

export function buildQuoteRef(message, activeChatroom) {
  if (!message || !message.id) return { quote: null, defaultTarget: null };
  const quote = {
    messageId: String(message.id),
    senderMention: resolveParticipantMentionLabel(message.sender, activeChatroom),
    excerpt: buildQuoteExcerpt(message),
  };

  let defaultTarget = null;
  if (isUserParticipant(message.sender)) {
    defaultTarget = matchActiveMemberForParticipant(message.recipient, activeChatroom);
  } else {
    defaultTarget = matchActiveMemberForParticipant(message.sender, activeChatroom)
      || matchActiveMemberForParticipant(message.recipient, activeChatroom);
  }

  return { quote, defaultTarget };
}

function renderMentionPopover(composer, activeChatroom, usedAvatars = null) {
  if (!composer.mentionOpen) return '';
  const options = getActiveMentionMembers(activeChatroom, composer.mentionQuery);
  const activeIdx = options.length > 0
    ? ((composer.mentionActiveIndex % options.length) + options.length) % options.length
    : 0;

  if (options.length === 0) {
    return `
      <div class="mention-popover" role="listbox" aria-label="选择单个活跃成员" data-region="mention-popover">
        <div class="mention-pop-title">选择单个活跃成员（不含已退场）</div>
        <div class="mention-pop-empty">当前聊天室暂无匹配的活跃成员</div>
      </div>
    `;
  }

  const optionsHtml = options.map((member, index) => {
    const handle = formatMemberMentionHandle(member, activeChatroom);
    const cnIdentity = formatMemberChineseIdentity(member, activeChatroom);
    const fullId = formatMemberFullHierarchyId(member, activeChatroom);
    const familyInfo = resolveMemberAvatarFamily(member);
    const avatarState = normalizeAvatarState(member.state, false);
    const svg = renderPixelAvatarUse(familyInfo.family, avatarState.state, usedAvatars);
    const stateLabel = STATE_LABELS[avatarState.state] || STATE_LABELS.idle;
    const isActive = index === activeIdx;
    const subParts = [];
    if (member.kind === 'chat') subParts.push('Chat');
    subParts.push(stateLabel);

    return `
      <button
        type="button"
        role="option"
        aria-selected="${isActive ? 'true' : 'false'}"
        class="mention-option ${isActive ? 'is-active' : ''}"
        data-action="pick-mention"
        data-endpoint-id="${escapeHtml(member.endpointId)}"
        data-mention-handle="${escapeHtml(handle)}"
        title="${escapeHtml(`${cnIdentity} · ${fullId}`)}"
      >
        <span class="mention-opt-left">
          <span class="mention-opt-avatar state-${escapeHtml(avatarState.state)}" aria-hidden="true">${svg}</span>
          <span class="mention-opt-labels">
            <span class="mention-opt-handle">${escapeHtml(cnIdentity)}</span>
            <span class="mention-opt-fullid mono">${escapeHtml(fullId)}</span>
          </span>
        </span>
        <span class="mention-opt-sub">${escapeHtml(subParts.join(' · '))}</span>
      </button>
    `;
  }).join('');

  return `
    <div class="mention-popover" role="listbox" aria-label="选择单个活跃成员" data-region="mention-popover">
      <div class="mention-pop-title">选择单个活跃成员（↑↓ 选择 · Enter/Tab 确认）</div>
      ${optionsHtml}
    </div>
  `;
}

export function renderComposer(state, { activeChatroom, usedAvatars = null }) {
  const snapshot = state?.snapshot;
  const unassignedMode = isViewingUnassigned(snapshot);

  if (unassignedMode) {
    return `
      <footer class="tc-composer-slot tc-composer-readonly" data-region="composer" data-composer-mode="readonly" aria-label="只读视图禁用发送">
        <div class="tc-composer-placeholder">
          <span class="tc-composer-hint">只读 · 未归属消息视图不支持直接发送</span>
        </div>
      </footer>
    `;
  }

  if (!snapshot || snapshot.cli?.status !== 'ready' || !activeChatroom) {
    return `
      <footer class="tc-composer-slot tc-composer-readonly" data-region="composer" data-composer-mode="standby" aria-label="等待聊天室就绪">
        <div class="tc-composer-placeholder">
          <span class="tc-composer-hint">等待聊天室就绪后即可使用安全 @工作区-昵称 直发</span>
        </div>
      </footer>
    `;
  }

  const composer = state.composer || {
    draft: '',
    target: null,
    quote: null,
    mentionOpen: false,
    mentionQuery: '',
    mentionActiveIndex: 0,
    safetyError: null,
    sendError: null,
  };
  const sending = Boolean(state.busy?.send);
  const broadcastBlocked = detectBroadcastMention(composer.draft);
  const safetyErrorText = broadcastBlocked
    ? BROADCAST_BLOCK_MESSAGE
    : (typeof composer.safetyError === 'string' && composer.safetyError.trim() ? composer.safetyError.trim() : '');

  const quoteHtml = composer.quote
    ? `
      <div class="composer-reply-bar" data-region="composer-quote" data-quote-message-id="${escapeHtml(composer.quote.messageId)}">
        <span class="composer-reply-text" title="引用 ${escapeHtml(composer.quote.senderMention)}：${escapeHtml(composer.quote.excerpt)}">
          <strong class="mono">引用 ${escapeHtml(composer.quote.senderMention)}</strong>：${escapeHtml(composer.quote.excerpt)}
        </span>
        <button
          type="button"
          class="tc-dismiss-btn"
          data-action="clear-quote"
          aria-label="取消引用"
          title="取消引用"
        >×</button>
      </div>
    `
    : '';

  const targetDisplayLabel = composer.target
    ? (composer.target.chineseLabel || composer.target.mentionHandle)
    : '';
  const targetFullTitle = composer.target
    ? (composer.target.fullId ? `${targetDisplayLabel} · ${composer.target.fullId}` : targetDisplayLabel)
    : '';
  const targetHtml = composer.target
    ? `
      <div class="composer-target-row" data-region="selected-target" data-target-endpoint-id="${escapeHtml(composer.target.endpointId)}">
        <span class="composer-target-label">发送给</span>
        <span class="composer-target-chip" title="${escapeHtml(targetFullTitle)}">
          <span class="composer-target-handle">${escapeHtml(targetDisplayLabel)}</span>
          <button
            type="button"
            class="composer-target-clear"
            data-action="clear-mention-target"
            aria-label="更换接收成员"
            title="更换接收成员"
            ${sending ? 'disabled' : ''}
          >×</button>
        </span>
      </div>
    `
    : '';

  const safetyHtml = safetyErrorText
    ? `
      <div class="composer-alert composer-alert-warn" role="alert" data-region="composer-safety-alert">
        <span class="composer-alert-text">${escapeHtml(safetyErrorText)}</span>
      </div>
    `
    : '';

  const sendError = composer.sendError;
  const fallbackLabel = sendError?.fallbackAction?.canFocusTarget
    ? '复制草稿并跳转聚焦目标'
    : '复制草稿';
  const sendErrorHtml = sendError && sendError.errorMessage
    ? `
      <div class="composer-alert composer-alert-error" role="alert" data-region="composer-send-error" data-error-code="${escapeHtml(sendError.errorCode || '')}">
        <div class="composer-alert-text">${escapeHtml(sendError.errorMessage)}</div>
        <div class="composer-alert-actions">
          <button
            type="button"
            class="composer-fallback-btn"
            data-action="fallback-copy-focus"
          >${escapeHtml(fallbackLabel)}</button>
        </div>
      </div>
    `
    : '';

  const canSubmit = !sending && !broadcastBlocked && Boolean(composer.target?.endpointId) && Boolean(composer.draft.trim());
  const placeholder = composer.target
    ? `向 ${targetDisplayLabel} 发送消息（Enter 发送 · Shift+Enter 换行）`
    : '输入 @ 选择单个活跃成员后发送（绝不强行注入终端）…';

  return `
    <footer class="tc-composer-slot tc-composer" data-region="composer" data-composer-mode="active" aria-label="安全单成员直发输入区">
      ${renderMentionPopover(composer, activeChatroom, usedAvatars)}
      ${quoteHtml}
      ${targetHtml}
      ${safetyHtml}
      ${sendErrorHtml}
      <textarea
        class="composer-input"
        data-composer-input="body"
        rows="2"
        placeholder="${escapeHtml(placeholder)}"
        aria-label="安全发送消息正文"
        ${sending ? 'disabled' : ''}
      >${escapeHtml(composer.draft)}</textarea>
      <div class="composer-footer">
        <div class="composer-left-tools">
          <button
            type="button"
            class="composer-tool-btn ${composer.mentionOpen ? 'is-active' : ''}"
            data-action="toggle-mention-popover"
            aria-expanded="${composer.mentionOpen ? 'true' : 'false'}"
            ${sending ? 'disabled' : ''}
            title="选择当前聊天室的单个活跃成员"
          >@ 成员</button>
          <span class="composer-safe-tag" title="经 orca orchestration send --from user:team-chat 安全发送">单成员直发</span>
        </div>
        <button
          type="button"
          class="composer-send-btn"
          data-action="send-mention"
          ${canSubmit ? '' : 'disabled'}
        >${sending ? '发送中…' : '发送'}</button>
      </div>
    </footer>
  `;
}
