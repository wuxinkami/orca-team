/**
 * Pure message timeline renderer for Team Chat (Variant B).
 * Handles room/worktree scoping, chronological ordering, authoritative participant attribution,
 * [orca-team] envelope folding, long-body folding, honest four-state delivery badges,
 * load-more pagination bounds, and read-only unassigned orphan views.
 */

import {
  normalizeAvatarCacheKey,
  normalizeAvatarState,
  renderPixelAvatarUse,
  resolveMemberAvatarFamily,
} from './avatars.js';
import {
  cleanWorkspaceLabel,
  ensureGenerationSuffix,
  formatMemberChineseIdentity,
  formatMemberFullHierarchyId,
  resolveMemberRuntimeMeta,
  sanitizeMentionHandle,
} from './identity.js';

export const UNASSIGNED_CHATROOM_ID = '__unassigned__';
const USER_HANDLE = 'user:team-chat';
const USER_DISPLAY_NAME = '用户（Team Chat）';
const LONG_BODY_MAX_LINES = 6;
const LONG_BODY_MAX_CHARS = 320;
const MAILBOX_MAX_LIMIT = 500;

const DELIVERY_META = {
  queued: { label: '已入箱待唤醒', cls: 'delivery-queued' },
  waking: { label: '正在唤醒终端', cls: 'delivery-waking' },
  delivered: { label: '已标记投递', cls: 'delivery-delivered' },
  read: { label: '对方已读', cls: 'delivery-read' },
  deferred_held: { label: '宿主已收下，暂缓唤醒', cls: 'delivery-deferred' },
};

const MESSAGE_TYPE_LABELS = {
  dispatch: '派工',
  receipt: '回执',
  skill_check: '技能核对',
  question: '提问',
  status: '状态',
  escalation: '升级',
  handoff: '换代',
  decision_gate: '决策门禁',
  merge_ready: '待合入',
  alert: '告警',
  error: '错误',
};

const IMPORTANT_TYPES = new Set([
  'question',
  'dispatch',
  'escalation',
  'handoff',
  'decision_gate',
  'merge_ready',
  'alert',
  'error',
]);

const IMPORTANT_ENVELOPE_KINDS = new Set([
  'dispatch',
  'receipt',
  'escalation',
  'handoff',
  'decision_gate',
  'merge_ready',
  'skill_check',
  'question',
]);

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isViewingUnassigned(snapshot) {
  if (!snapshot) return false;
  return Boolean(snapshot.viewingUnassigned === true || snapshot.selectedWorkspaceId === UNASSIGNED_CHATROOM_ID);
}

function isUserParticipant(participant) {
  if (!participant) return false;
  return Boolean(
    participant.kind === 'user'
      || participant.handle === USER_HANDLE
      || participant.endpointId === USER_HANDLE,
  );
}

function parseCreatedMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function formatMessageTime(value) {
  const ms = parseCreatedMs(value);
  if (ms === null) return '';
  const dt = new Date(ms);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function pushMemberIndexEntry(index, key, member) {
  if (!key) return;
  const list = index.get(key);
  if (!list) {
    index.set(key, [member]);
  } else if (!list.includes(member)) {
    list.push(member);
  }
}

function buildMemberIndex(chatroom) {
  const index = new Map();
  if (!Array.isArray(chatroom?.members)) return index;
  for (const member of chatroom.members) {
    if (!member) continue;
    if (member.endpointId) pushMemberIndexEntry(index, member.endpointId, member);
    if (member.terminalId) pushMemberIndexEntry(index, member.terminalId, member);
    if (member.orcaSessionId) {
      pushMemberIndexEntry(index, `orca_session_id:${member.orcaSessionId}`, member);
    }
  }
  return index;
}

function isMemberRetiredRecord(member) {
  if (!member) return false;
  return Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
}

function hasParticipantIdentityConflict(participant, member) {
  if (!participant || !member) return false;
  if (participant.memberId != null && member.memberId != null && participant.memberId !== member.memberId) {
    return true;
  }
  if (participant.gen != null && member.gen != null && participant.gen !== member.gen) {
    return true;
  }
  if (participant.memberId != null && member.memberId == null) {
    return true;
  }
  if (participant.gen != null && member.gen == null) {
    return true;
  }
  return false;
}

/**
 * Resolves authoritative sender/recipient display metadata strictly from host participant ref
 * (optionally enriched by matching live member index on explicit endpointId when identity matches).
 * Never consults untrusted envelope self-reported claimedFrom/claimedTo fields,
 * and never re-binds explicit `unknown` or null-endpoint participants by bare handle.
 */
function resolveParticipantDisplay(participant, memberIndex, activeChatroom = null, selectedWorktreeId = null) {
  if (!participant || typeof participant !== 'object') {
    return {
      isUser: false,
      endpointId: null,
      workspaceId: null,
      kind: 'unknown',
      label: '未知成员',
      fullId: '未知成员',
      copyId: '未知成员',
      mentionLabel: '@未知成员',
      title: '未知成员',
      runtimeMeta: { cliLabel: '', modelId: '', effort: '' },
      modelFamily: 'default',
      avatarState: { state: 'idle', retired: false },
      gen: null,
      isRetired: false,
    };
  }

  if (isUserParticipant(participant)) {
    return {
      isUser: true,
      endpointId: null,
      workspaceId: null,
      kind: 'user',
      label: USER_DISPLAY_NAME,
      fullId: `@${USER_DISPLAY_NAME}`,
      copyId: USER_HANDLE,
      mentionLabel: `@${USER_DISPLAY_NAME}`,
      title: '用户本人直发（user:team-chat）',
      runtimeMeta: { cliLabel: '', modelId: '', effort: '' },
      modelFamily: 'default',
      avatarState: { state: 'idle', retired: false },
      gen: null,
      isRetired: false,
    };
  }

  const explicitEndpointId = typeof participant.endpointId === 'string' && participant.endpointId.trim()
    ? participant.endpointId.trim()
    : null;
  const isExplicitUnknown = participant.kind === 'unknown' || explicitEndpointId === null;

  let live = null;
  let hasActiveEndpointConflict = false;
  if (!isExplicitUnknown) {
    const candidates = memberIndex.get(explicitEndpointId) || [];
    for (const candidate of candidates) {
      if (hasParticipantIdentityConflict(participant, candidate)) {
        if (!isMemberRetiredRecord(candidate)) {
          hasActiveEndpointConflict = true;
        }
        continue;
      }
      if (!live) {
        live = candidate;
      }
    }
  }

  const isRetired = Boolean(participant.isRetired || participant.state === 'retired');
  const gen = Number.isInteger(participant.gen) ? participant.gen : (Number.isInteger(live?.gen) ? live.gen : null);
  const workspaceId = participant.workspaceId ?? live?.workspaceId ?? null;
  const kind = participant.kind === 'unknown'
    ? 'unknown'
    : (participant.kind || live?.kind || 'unknown');

  const rawDisplay = typeof participant.displayName === 'string' ? participant.displayName.trim() : '';
  const rawWt = (typeof participant.worktreeShortName === 'string' && participant.worktreeShortName.trim())
    || (typeof live?.worktreeShortName === 'string' && live.worktreeShortName.trim())
    || '';
  const fallbackName = rawDisplay || live?.displayName || explicitEndpointId || participant.handle || '未知成员';

  const effectiveAgentCli = isExplicitUnknown || hasActiveEndpointConflict
    ? (participant.agentCli ?? null)
    : (participant.agentCli ?? live?.agentCli ?? null);
  const effectiveModel = isExplicitUnknown || hasActiveEndpointConflict
    ? (participant.model ?? null)
    : (participant.model ?? live?.model ?? null);
  const effectiveEffort = isExplicitUnknown || hasActiveEndpointConflict
    ? (participant.effort ?? null)
    : (participant.effort ?? live?.effort ?? null);

  const identityRecord = {
    endpointId: explicitEndpointId || live?.endpointId || null,
    handle: participant.handle || null,
    workspaceId,
    worktreeShortName: cleanWorkspaceLabel(rawWt) || rawWt,
    displayName: fallbackName,
    mentionHandle: participant.mentionHandle || live?.mentionHandle || '',
    role: participant.role ?? live?.role ?? null,
    roleTier: participant.roleTier ?? live?.roleTier ?? null,
    agentCli: effectiveAgentCli,
    model: effectiveModel,
    effort: effectiveEffort,
    gen,
    isRetired,
    state: isRetired ? 'retired' : (participant.state || live?.state || 'idle'),
  };

  const chineseLabel = isExplicitUnknown
    ? ensureGenerationSuffix(cleanWorkspaceLabel(fallbackName) || fallbackName, gen, isRetired)
    : formatMemberChineseIdentity(identityRecord, activeChatroom, selectedWorktreeId);
  const fullHierarchyId = isExplicitUnknown
    ? ensureGenerationSuffix(cleanWorkspaceLabel(fallbackName) || fallbackName, gen, isRetired)
    : formatMemberFullHierarchyId(identityRecord, activeChatroom);
  const cleanMention = sanitizeMentionHandle(identityRecord, activeChatroom);
  const runtimeMeta = isExplicitUnknown
    ? { cliLabel: '', modelId: '', effort: '' }
    : resolveMemberRuntimeMeta(identityRecord);

  const familySource = {
    modelFamily: participant.modelFamily || live?.modelFamily,
    model: effectiveModel,
    agentCli: effectiveAgentCli,
  };
  const familyInfo = resolveMemberAvatarFamily(familySource);
  const effectiveState = isRetired ? 'retired' : (participant.state || live?.state || 'idle');
  const avatarState = normalizeAvatarState(effectiveState, isRetired);
  const resolvedEndpointId = isExplicitUnknown || hasActiveEndpointConflict
    ? null
    : (explicitEndpointId || live?.endpointId || null);

  return {
    isUser: false,
    endpointId: resolvedEndpointId,
    workspaceId,
    kind,
    label: chineseLabel,
    fullId: fullHierarchyId,
    copyId: fullHierarchyId,
    mentionLabel: cleanMention,
    title: `${chineseLabel} · ${fullHierarchyId}${participant.handle ? ` (${participant.handle})` : ''}`,
    runtimeMeta,
    modelFamily: familyInfo.family,
    familyLabel: familyInfo.label,
    avatarState,
    gen,
    isRetired,
  };
}

function dedupeMessagesById(messages) {
  const byId = new Map();
  const order = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const key = msg.id ? String(msg.id) : `__idx_${i}`;
    if (!byId.has(key)) {
      order.push(key);
    }
    byId.set(key, { msg, index: i });
  }
  return order.map((key) => byId.get(key));
}

export function isImportantMessage(message) {
  if (!message || typeof message !== 'object') return false;
  const env = message.envelope && typeof message.envelope === 'object' ? message.envelope : null;
  const envKind = typeof env?.kind === 'string' ? env.kind.trim().toLowerCase() : '';
  const msgType = typeof message.type === 'string' ? message.type.trim().toLowerCase() : '';

  if (envKind && IMPORTANT_ENVELOPE_KINDS.has(envKind)) return true;
  if (env && (env.packetId || env.phase || env.writesStopped === true)) {
    return true;
  }
  if (msgType && IMPORTANT_TYPES.has(msgType)) return true;
  if (!msgType || msgType === 'status') return false;
  return true;
}

function buildMemberAliasSet(memberEndpointId, activeChatroom) {
  const aliases = new Set();
  const target = typeof memberEndpointId === 'string' ? memberEndpointId.trim() : '';
  if (!target) return aliases;
  aliases.add(target);
  if (Array.isArray(activeChatroom?.members)) {
    const matched = activeChatroom.members.find((m) => (
      m && (
        m.endpointId === target
        || m.terminalId === target
        || m.memberId === target
        || (m.orcaSessionId && `orca_session_id:${m.orcaSessionId}` === target)
      )
    ));
    if (matched) {
      if (matched.endpointId) aliases.add(matched.endpointId);
      if (matched.terminalId) aliases.add(matched.terminalId);
      if (matched.memberId) aliases.add(matched.memberId);
      if (matched.orcaSessionId) aliases.add(`orca_session_id:${matched.orcaSessionId}`);
    }
  }
  return aliases;
}

function participantMatchesMember(participant, aliases, isUserFilter) {
  if (!participant || typeof participant !== 'object') return false;
  if (isUserFilter) return isUserParticipant(participant);
  if (participant.endpointId && aliases.has(participant.endpointId)) return true;
  if (participant.handle && aliases.has(participant.handle)) return true;
  if (participant.memberId && aliases.has(participant.memberId)) return true;
  return false;
}

function messageMatchesKeyword(message, loweredKeyword, memberIndex, activeChatroom = null) {
  if (!loweredKeyword) return true;
  const senderView = resolveParticipantDisplay(message.sender, memberIndex, activeChatroom);
  const recipientView = resolveParticipantDisplay(message.recipient, memberIndex, activeChatroom);
  const fields = [
    message.subject,
    message.body,
    message.rawBody,
    message.envelope?.rawEnvelope,
    message.sender?.displayName,
    message.sender?.mentionHandle,
    message.sender?.worktreeShortName,
    message.sender?.handle,
    senderView.label,
    senderView.fullId,
    senderView.mentionLabel,
    senderView.runtimeMeta?.cliLabel,
    senderView.runtimeMeta?.modelId,
    senderView.runtimeMeta?.effort,
    message.recipient?.displayName,
    message.recipient?.mentionHandle,
    message.recipient?.worktreeShortName,
    message.recipient?.handle,
    recipientView.label,
    recipientView.fullId,
    recipientView.mentionLabel,
    message.envelope?.packetId,
    message.envelope?.taskId,
    message.envelope?.kind,
    message.envelope?.phase,
  ];
  for (const field of fields) {
    if (typeof field === 'string' && field.toLowerCase().includes(loweredKeyword)) {
      return true;
    }
  }
  return false;
}

const roomMessagesCache = new WeakMap();

export function getRoomMessages(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.messages)) return [];
  const unassignedMode = isViewingUnassigned(snapshot);
  const selectedWorkspaceId = snapshot.selectedWorkspaceId ?? null;
  const cacheKey = `${unassignedMode ? '1' : '0'}:${selectedWorkspaceId ?? ''}`;
  const cachedEntry = roomMessagesCache.get(snapshot);
  if (cachedEntry && cachedEntry.cacheKey === cacheKey && cachedEntry.messagesRef === snapshot.messages) {
    return cachedEntry.result;
  }

  const deduped = dedupeMessagesById(snapshot.messages);
  const scoped = [];
  for (const entry of deduped) {
    const { msg } = entry;
    const hasChatroomIds = Array.isArray(msg.chatroomIds);
    const roomIds = hasChatroomIds
      ? msg.chatroomIds.filter((id) => typeof id === 'string' && id && id !== UNASSIGNED_CHATROOM_ID)
      : [];
    const isOrphan = hasChatroomIds
      ? roomIds.length === 0
      : (msg.chatroomId === null || msg.chatroomId === UNASSIGNED_CHATROOM_ID);

    let keep;
    if (unassignedMode) {
      keep = isOrphan || (!hasChatroomIds && msg.chatroomId === undefined);
    } else if (isOrphan) {
      keep = false;
    } else if (hasChatroomIds) {
      keep = !selectedWorkspaceId || roomIds.includes(selectedWorkspaceId);
    } else if (typeof msg.chatroomId === 'string' && msg.chatroomId && selectedWorkspaceId && msg.chatroomId !== selectedWorkspaceId) {
      keep = false;
    } else {
      keep = true;
    }
    if (keep) {
      scoped.push({ msg, index: entry.index, ms: parseCreatedMs(msg.createdAt) });
    }
  }

  scoped.sort((a, b) => {
    if (a.ms !== null && b.ms !== null && a.ms !== b.ms) {
      return a.ms - b.ms;
    }
    return a.index - b.index;
  });

  const result = scoped.map((entry) => entry.msg);
  roomMessagesCache.set(snapshot, { cacheKey, messagesRef: snapshot.messages, result });
  return result;
}

export function filterTimelineMessages(snapshot, { activeChatroom = null, filters = null } = {}) {
  const unassignedMode = isViewingUnassigned(snapshot);
  const selectedWorktreeId = unassignedMode ? null : (snapshot?.selectedWorktreeId ?? null);
  const memberEndpointId = typeof filters?.memberEndpointId === 'string' && filters.memberEndpointId.trim()
    ? filters.memberEndpointId.trim()
    : null;
  const keyword = typeof filters?.keyword === 'string' ? filters.keyword.trim() : '';
  const loweredKeyword = keyword.toLowerCase();
  const importantOnly = Boolean(filters?.importantOnly);

  const roomMessages = getRoomMessages(snapshot);
  const memberIndex = buildMemberIndex(activeChatroom);
  const memberAliases = memberEndpointId ? buildMemberAliasSet(memberEndpointId, activeChatroom) : null;
  const isUserFilter = memberEndpointId === USER_HANDLE;

  const messages = roomMessages.filter((msg) => {
    if (selectedWorktreeId) {
      const wtIds = Array.isArray(msg.worktreeIds) ? msg.worktreeIds.filter(Boolean) : [];
      const wtMatch = wtIds.length > 0
        ? wtIds.includes(selectedWorktreeId)
        : (msg.sender?.workspaceId === selectedWorktreeId || msg.recipient?.workspaceId === selectedWorktreeId);
      if (!wtMatch) return false;
    }
    if (memberAliases) {
      const matchesMember = participantMatchesMember(msg.sender, memberAliases, isUserFilter)
        || participantMatchesMember(msg.recipient, memberAliases, isUserFilter);
      if (!matchesMember) return false;
    }
    if (importantOnly && !isImportantMessage(msg)) {
      return false;
    }
    if (loweredKeyword && !messageMatchesKeyword(msg, loweredKeyword, memberIndex, activeChatroom)) {
      return false;
    }
    return true;
  });

  const activeFilterCount = (selectedWorktreeId ? 1 : 0)
    + (memberEndpointId ? 1 : 0)
    + (keyword ? 1 : 0)
    + (importantOnly ? 1 : 0);

  return {
    roomMessages,
    messages,
    totalCount: roomMessages.length,
    matchedCount: messages.length,
    activeFilterCount,
    hasActiveFilters: activeFilterCount > 0,
  };
}

export function getFilterableMembers(activeChatroom, roomMessages = [], selectedWorktreeId = null, currentMemberFilter = null) {
  const options = [];
  const seen = new Set();

  const members = Array.isArray(activeChatroom?.members) ? activeChatroom.members.filter(Boolean) : [];
  for (const member of members) {
    if (!member.endpointId || seen.has(member.endpointId)) continue;
    if (selectedWorktreeId && member.workspaceId !== selectedWorktreeId && member.endpointId !== currentMemberFilter) {
      continue;
    }
    seen.add(member.endpointId);
    const cnIdentity = formatMemberChineseIdentity(member, activeChatroom, selectedWorktreeId);
    const isRetired = Boolean(member.isRetired || member.state === 'retired' || member.orgLayer === 'retired');
    const suffix = isRetired ? '（已退场）' : '';
    options.push({
      value: member.endpointId,
      label: `${cnIdentity}${suffix}`,
    });
  }

  let hasUserMessages = false;
  for (const msg of roomMessages) {
    for (const part of [msg?.sender, msg?.recipient]) {
      if (!part) continue;
      if (isUserParticipant(part)) {
        hasUserMessages = true;
        continue;
      }
      const key = (typeof part.endpointId === 'string' && part.endpointId.trim())
        || (typeof part.handle === 'string' && part.handle.trim())
        || '';
      if (!key || seen.has(key)) continue;
      if (selectedWorktreeId && part.workspaceId && part.workspaceId !== selectedWorktreeId && key !== currentMemberFilter) {
        continue;
      }
      seen.add(key);
      const cnPart = formatMemberChineseIdentity(part, activeChatroom, selectedWorktreeId);
      options.push({
        value: key,
        label: cnPart,
      });
    }
  }

  if (hasUserMessages && !seen.has(USER_HANDLE)) {
    seen.add(USER_HANDLE);
    options.push({
      value: USER_HANDLE,
      label: `@${USER_DISPLAY_NAME}`,
    });
  }

  if (currentMemberFilter && !seen.has(currentMemberFilter)) {
    options.push({
      value: currentMemberFilter,
      label: currentMemberFilter === USER_HANDLE ? `@${USER_DISPLAY_NAME}` : currentMemberFilter,
    });
  }

  return options;
}

export function getVisibleMessages(snapshot, options = {}) {
  return filterTimelineMessages(snapshot, options).messages;
}

export function getCopyableMemberId(message, activeChatroom = null) {
  if (!message || typeof message !== 'object') return '';
  const memberIndex = getCachedMemberIndex(activeChatroom);
  const senderView = resolveParticipantDisplay(message.sender, memberIndex, activeChatroom);
  if (senderView.isUser && message.recipient && !isUserParticipant(message.recipient)) {
    const recipientView = resolveParticipantDisplay(message.recipient, memberIndex, activeChatroom);
    if (recipientView.copyId && recipientView.copyId !== '未知成员') {
      return recipientView.copyId;
    }
  }
  return senderView.copyId || '';
}

export function getCopyablePrompt(message, activeChatroom = null) {
  return getCopyableMemberId(message, activeChatroom);
}

const WAKING_POINTER_PENDING_VALUES = new Set([1, 2, 3]);

function isHostConfirmedRead(message) {
  const explicit = typeof message?.deliveryState === 'string' ? message.deliveryState.trim() : '';
  return message?.read === true || message?.read === 1 || explicit === 'read';
}

function isHostConfirmedDelivered(message) {
  const explicit = typeof message?.deliveryState === 'string' ? message.deliveryState.trim() : '';
  return explicit === 'delivered' || (message?.deliveredAt != null && message.deliveredAt !== '');
}

export function isHostConfirmedDelivery(message) {
  return isHostConfirmedRead(message) || isHostConfirmedDelivered(message);
}

function resolveDeliveryState(message, deferredHeldMessageIds = null) {
  const explicit = typeof message?.deliveryState === 'string' ? message.deliveryState.trim() : '';
  const rawPending = message?.pointerEnterPending ?? 0;
  const pointerEnterPending = Number.isFinite(Number(rawPending)) ? Number(rawPending) : 0;

  if (isHostConfirmedRead(message)) {
    return 'read';
  }
  if (explicit === 'waking' || WAKING_POINTER_PENDING_VALUES.has(pointerEnterPending)) {
    return 'waking';
  }
  const hasDeliveredAt = message?.deliveredAt != null && message.deliveredAt !== '';
  if (pointerEnterPending === 0 && (explicit === 'delivered' || hasDeliveredAt)) {
    return 'delivered';
  }
  if (
    (message?.id && deferredHeldMessageIds && deferredHeldMessageIds[String(message.id)] === true)
    || explicit === 'deferred_held'
  ) {
    return 'deferred_held';
  }
  return 'queued';
}

function formatMessageTypeBadge(message) {
  const envelopeKind = typeof message?.envelope?.kind === 'string' ? message.envelope.kind.trim().toLowerCase() : '';
  const rawType = typeof message?.type === 'string' ? message.type.trim().toLowerCase() : '';
  const key = envelopeKind || rawType;
  if (!key) return '';
  const label = MESSAGE_TYPE_LABELS[key] || message?.envelope?.kind || message?.type;
  return `<span class="msg-type-badge msg-type-${escapeHtml(key)}">${escapeHtml(label)}</span>`;
}

function renderMessageSenderAvatar(senderView, usedAvatars = null) {
  if (senderView.isUser) {
    return `<span class="px-avatar-user" title="${escapeHtml(senderView.title)}" aria-label="用户直发">我</span>`;
  }
  const svg = renderPixelAvatarUse(senderView.modelFamily, senderView.avatarState.state, usedAvatars);
  const stateClass = senderView.avatarState.retired ? 'state-retired' : `state-${senderView.avatarState.state}`;

  if (senderView.endpointId) {
    return `<button type="button" class="px-avatar-btn msg-avatar-btn ${stateClass}" data-action="focus-member" data-avatar-surface="message" data-endpoint-id="${escapeHtml(senderView.endpointId)}" data-workspace-id="${escapeHtml(senderView.workspaceId || '')}" data-member-kind="${escapeHtml(senderView.kind)}" data-model-family="${escapeHtml(senderView.modelFamily)}" data-member-state="${escapeHtml(senderView.avatarState.retired ? 'retired' : senderView.avatarState.state)}" title="${escapeHtml(senderView.title)} — 点击聚焦面板" aria-label="聚焦 ${escapeHtml(senderView.mentionLabel)}">${svg}</button>`;
  }

  return `<span class="px-avatar-btn msg-avatar-btn ${stateClass}" data-avatar-surface="message" data-model-family="${escapeHtml(senderView.modelFamily)}" data-member-state="${escapeHtml(senderView.avatarState.retired ? 'retired' : senderView.avatarState.state)}" title="${escapeHtml(senderView.title)}">${svg}</span>`;
}

function renderSenderName(senderView) {
  if (!senderView.isUser && senderView.endpointId) {
    return `<button type="button" class="msg-sender msg-sender-btn mono" data-action="focus-member" data-avatar-surface="sender-name" data-endpoint-id="${escapeHtml(senderView.endpointId)}" data-workspace-id="${escapeHtml(senderView.workspaceId || '')}" title="点击跳转：${escapeHtml(senderView.fullId)}">${escapeHtml(senderView.label)}</button>`;
  }
  return `<span class="msg-sender ${senderView.isUser ? 'is-user' : 'mono'}" title="${escapeHtml(senderView.title)}">${escapeHtml(senderView.label)}</span>`;
}

function renderSenderRuntimeMeta(senderView) {
  if (!senderView || senderView.isUser) return '';
  const { cliLabel, modelId, effort } = senderView.runtimeMeta || {};
  if (!cliLabel && !modelId && !effort) return '';
  const chips = [];
  if (cliLabel) chips.push(`<span class="msg-runtime-chip msg-runtime-cli">${escapeHtml(cliLabel)}</span>`);
  if (modelId) chips.push(`<span class="msg-runtime-chip msg-runtime-model">${escapeHtml(modelId)}</span>`);
  if (effort) chips.push(`<span class="msg-runtime-chip msg-runtime-effort">思考:${escapeHtml(effort)}</span>`);
  return `<div class="msg-runtime-meta mono" data-region="message-runtime-meta">${chips.join('')}</div>`;
}

function renderTargetArrowSvg() {
  return '<svg class="msg-target-arrow-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 8h10.5M9 4l4.5 4L9 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function renderRecipientBadge(recipientView) {
  if (!recipientView) return '';
  const targetText = recipientView.fullId || recipientView.mentionLabel;
  if (recipientView.isUser || !recipientView.endpointId) {
    return `<span class="msg-mention-target ${recipientView.isUser ? 'is-user' : ''}" title="${escapeHtml(recipientView.title)}">${escapeHtml(targetText)}</span>`;
  }
  return `<button type="button" class="msg-mention-target" data-action="focus-member" data-avatar-surface="mention" data-endpoint-id="${escapeHtml(recipientView.endpointId)}" data-workspace-id="${escapeHtml(recipientView.workspaceId || '')}" title="点击跳转：${escapeHtml(recipientView.label)}">${escapeHtml(targetText)}</button>`;
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }
  return [];
}

function renderEnvelopeBlock(message, expanded) {
  const env = message?.envelope;
  if (!env || typeof env !== 'object') return '';

  const chips = [];
  const kind = typeof env.kind === 'string' && env.kind.trim() ? env.kind.trim() : '';
  const phase = typeof env.phase === 'string' && env.phase.trim() ? env.phase.trim() : '';
  const taskId = typeof env.taskId === 'string' && env.taskId.trim() ? env.taskId.trim() : '';
  const packetId = typeof env.packetId === 'string' && env.packetId.trim() ? env.packetId.trim() : '';
  const inReplyTo = typeof env.inReplyToPacket === 'string' && env.inReplyToPacket.trim() ? env.inReplyToPacket.trim() : '';
  const activeSkills = normalizeStringArray(env.activeSkills);

  if (kind) {
    const kindLabel = MESSAGE_TYPE_LABELS[kind.toLowerCase()] || kind;
    chips.push(`<span class="env-chip env-chip-kind">${escapeHtml(kindLabel)}</span>`);
  }
  if (phase) {
    chips.push(`<span class="env-chip env-chip-phase mono">phase:${escapeHtml(phase)}</span>`);
  }
  if (env.writesStopped === true) {
    chips.push('<span class="env-chip env-chip-stopped">已停写</span>');
  }
  if (taskId) {
    chips.push(`<span class="env-chip mono">任务 ${escapeHtml(taskId)}</span>`);
  }
  if (packetId) {
    chips.push(`<span class="env-chip mono">${escapeHtml(packetId)}</span>`);
  }
  if (inReplyTo) {
    chips.push(`<span class="env-chip mono">回复 ${escapeHtml(inReplyTo)}</span>`);
  }
  if (activeSkills.length > 0) {
    chips.push(`<span class="env-chip env-chip-skill mono">技能 ${escapeHtml(activeSkills.join(', '))}</span>`);
  }

  const rawText = typeof env.rawEnvelope === 'string' ? env.rawEnvelope : '';
  const labelPrefix = kind.toLowerCase() === 'receipt' ? '[orca-team 回执]' : '[orca-team 调度指令]';

  return `
    <div class="env-box" data-region="message-envelope" data-envelope-expanded="${expanded ? 'true' : 'false'}">
      <button
        type="button"
        class="env-toggle"
        data-action="toggle-envelope"
        data-message-id="${escapeHtml(message.id || '')}"
        aria-expanded="${expanded ? 'true' : 'false'}"
      >
        <span class="env-toggle-left">
          <span class="env-banner-label mono">${escapeHtml(labelPrefix)}</span>
          <span class="env-chips">${chips.join('')}</span>
        </span>
        <span class="env-action">${expanded ? '收起信封 ▴' : '原始信封 ▾'}</span>
      </button>
      ${expanded ? `<pre class="env-raw mono" data-region="raw-envelope">${escapeHtml(rawText)}</pre>` : ''}
    </div>
  `;
}

function buildCollapsedBodyPreview(body) {
  if (body.length <= LONG_BODY_MAX_CHARS && !body.includes('\n')) {
    return { isLong: false, lineCount: 1, charCount: body.length, preview: body };
  }
  const lines = body.split(/\r?\n/);
  const exceedsLines = lines.length > LONG_BODY_MAX_LINES;
  if (!exceedsLines && body.length <= LONG_BODY_MAX_CHARS) {
    return { isLong: false, lineCount: lines.length, charCount: body.length, preview: body };
  }
  const chars = [...body];
  const isLong = exceedsLines || chars.length > LONG_BODY_MAX_CHARS;
  if (!isLong) {
    return { isLong: false, lineCount: lines.length, charCount: chars.length, preview: body };
  }

  let preview = lines.slice(0, LONG_BODY_MAX_LINES).join('\n');
  const previewChars = [...preview];
  if (previewChars.length > LONG_BODY_MAX_CHARS) {
    preview = previewChars.slice(0, LONG_BODY_MAX_CHARS).join('').trimEnd();
  }
  return {
    isLong: true,
    lineCount: lines.length,
    charCount: chars.length,
    preview: `${preview}…`,
  };
}

const bubbleRenderCache = new WeakMap();
const memberIndexCache = new WeakMap();

function getCachedMemberIndex(activeChatroom) {
  if (!activeChatroom || typeof activeChatroom !== 'object') return new Map();
  const membersRef = activeChatroom.members;
  const cached = memberIndexCache.get(activeChatroom);
  if (cached && cached.membersRef === membersRef) return cached.index;
  const index = buildMemberIndex(activeChatroom);
  memberIndexCache.set(activeChatroom, { membersRef, index });
  return index;
}

function renderMessageBody(message, expanded) {
  const body = typeof message?.body === 'string' && message.body.length > 0
    ? message.body
    : (typeof message?.rawBody === 'string' ? message.rawBody : '');
  const subject = typeof message?.subject === 'string' ? message.subject.trim() : '';
  const subjectHtml = subject
    ? `<div class="msg-subject">${escapeHtml(subject)}</div>`
    : '';

  if (!body) {
    return subjectHtml;
  }

  const analysis = buildCollapsedBodyPreview(body);
  const shownText = analysis.isLong && !expanded ? analysis.preview : body;
  const expandLabel = expanded
    ? '收起'
    : `展开全文（共 ${analysis.lineCount} 行）`;

  return `
    ${subjectHtml}
    <p class="msg-text ${analysis.isLong && !expanded ? 'is-clamped' : ''}" data-body-collapsed="${analysis.isLong && !expanded ? 'true' : 'false'}">${escapeHtml(shownText)}</p>
    ${analysis.isLong ? `
      <button
        type="button"
        class="msg-expand-btn"
        data-action="toggle-body"
        data-message-id="${escapeHtml(message.id || '')}"
        aria-expanded="${expanded ? 'true' : 'false'}"
      >${escapeHtml(expandLabel)}</button>
    ` : ''}
  `;
}

export function renderMessageBubble(
  message,
  {
    memberIndex,
    activeChatroom = null,
    selectedWorktreeId = null,
    expandedEnvelopes,
    expandedBodies,
    copiedMessageId,
    unassignedMode = false,
    deferredHeldMessageIds = null,
    usedAvatars = null,
  },
) {
  const envExpanded = Boolean(expandedEnvelopes?.[message.id]);
  const bodyExpanded = Boolean(expandedBodies?.[message.id]);
  const isCopied = copiedMessageId === message.id;
  const isDeferredHeld = Boolean(message?.id && deferredHeldMessageIds && deferredHeldMessageIds[String(message.id)] === true);
  const useSprite = Boolean(usedAvatars);
  const chatroomKey = activeChatroom?.id ? `${activeChatroom.id}:${activeChatroom.name || ''}` : '';
  const wtKey = selectedWorktreeId ? String(selectedWorktreeId) : '';
  const flagsKey = `${envExpanded ? 1 : 0}${bodyExpanded ? 1 : 0}${isCopied ? 1 : 0}${isDeferredHeld ? 1 : 0}${unassignedMode ? 1 : 0}${useSprite ? 1 : 0}:${chatroomKey}:${wtKey}`;

  if (message && typeof message === 'object') {
    const byIndex = bubbleRenderCache.get(message);
    if (byIndex && byIndex.memberIndex === memberIndex && byIndex.flagsKey === flagsKey) {
      if (usedAvatars && byIndex.avatarKey) usedAvatars.add(byIndex.avatarKey);
      return byIndex.html;
    }
  }

  const senderView = resolveParticipantDisplay(message.sender, memberIndex, activeChatroom, selectedWorktreeId);
  const recipientView = resolveParticipantDisplay(message.recipient, memberIndex, activeChatroom, selectedWorktreeId);
  const deliveryState = resolveDeliveryState(message, deferredHeldMessageIds);
  const deliveryMeta = DELIVERY_META[deliveryState] || DELIVERY_META.queued;
  const timeText = formatMessageTime(message.createdAt);
  const deferredNoteHtml = deliveryState === 'deferred_held'
    ? '<div class="msg-deferred-note" role="status" data-region="deferred-delivery-note">宿主已收下，暂缓唤醒（如终端繁忙或有未发输入），不会自动重发。</div>'
    : '';
  const quoteBtnHtml = !unassignedMode
    ? `<button type="button" class="msg-mini-btn msg-quote-btn" data-action="quote-message" data-message-id="${escapeHtml(message.id || '')}" title="引用此消息回复">引用</button>`
    : '';

  const avatarKey = !senderView.isUser
    ? normalizeAvatarCacheKey(senderView.modelFamily, senderView.avatarState.state).cacheKey
    : null;

  const html = `<article class="msg-row" data-message-id="${escapeHtml(message.id || '')}"><div class="msg-avatar-col">${renderMessageSenderAvatar(senderView, usedAvatars)}</div><div class="msg-body"><div class="msg-head"><span class="msg-head-left">${renderSenderName(senderView)}${formatMessageTypeBadge(message)}</span><span class="msg-head-right"><button type="button" class="msg-mini-btn msg-copy-btn ${isCopied ? 'is-copied' : ''}" data-action="copy-message" data-message-id="${escapeHtml(message.id || '')}" data-copy-id="${escapeHtml(senderView.copyId)}" title="复制标识 ID：${escapeHtml(senderView.copyId)}">${isCopied ? '已复制 ✓' : '复制ID'}</button>${timeText ? `<time class="msg-time mono">${escapeHtml(timeText)}</time>` : ''}</span></div>${renderSenderRuntimeMeta(senderView)}<div class="msg-target-row"><span class="msg-target-arrow" aria-hidden="true">${renderTargetArrowSvg()}</span>${renderRecipientBadge(recipientView)}</div>${renderEnvelopeBlock(message, envExpanded)}${renderMessageBody(message, bodyExpanded)}${deferredNoteHtml}<div class="msg-foot ${quoteBtnHtml ? 'has-actions' : ''}">${quoteBtnHtml}<span class="delivery-badge ${deliveryMeta.cls}" data-delivery-state="${escapeHtml(deliveryState)}">${escapeHtml(deliveryMeta.label)}</span></div></div></article>`;

  if (message && typeof message === 'object') {
    bubbleRenderCache.set(message, { memberIndex, flagsKey, avatarKey, html });
  }
  return html;
}

function renderHistoryBar(snapshot, busy) {
  const limit = Number.isFinite(snapshot?.mailboxLimit) ? Math.max(1, snapshot.mailboxLimit) : 100;
  const hasMore = Boolean(snapshot?.mailboxHasMore);
  const capped = Boolean(snapshot?.mailboxCappedAtMax);

  if (capped) {
    return `
      <div class="timeline-history-bar is-capped" role="status" data-region="mailbox-cap-notice">
        <span>已达历史窗口上限（最多 ${MAILBOX_MAX_LIMIT} 条），受 Orca inbox 窗口边界限制无法继续加载更早消息。</span>
      </div>
    `;
  }

  if (hasMore) {
    return `
      <div class="timeline-history-bar" data-region="load-more-bar">
        <button
          type="button"
          class="timeline-load-more-btn"
          data-action="load-more"
          ${busy?.loadMore ? 'disabled' : ''}
        >${busy?.loadMore ? '正在加载更早消息…' : `加载更早（当前 ${limit} 条 / 上限 ${MAILBOX_MAX_LIMIT}）`}</button>
      </div>
    `;
  }

  return '';
}

export function renderSingleMessageHtml(state, messageId, { activeChatroom, usedAvatars = null } = {}) {
  if (!messageId || !state?.snapshot) return null;
  const messages = getRoomMessages(state.snapshot);
  const target = messages.find((m) => m && String(m.id) === String(messageId));
  if (!target) return null;
  const memberIndex = getCachedMemberIndex(activeChatroom);
  return renderMessageBubble(target, {
    memberIndex,
    activeChatroom,
    selectedWorktreeId: isViewingUnassigned(state.snapshot) ? null : (state.snapshot?.selectedWorktreeId ?? null),
    expandedEnvelopes: state.expandedEnvelopes,
    expandedBodies: state.expandedBodies,
    copiedMessageId: state.copiedMessageId,
    unassignedMode: isViewingUnassigned(state.snapshot),
    deferredHeldMessageIds: state.deferredHeldMessageIds,
    usedAvatars,
  });
}

export function renderChatTimeline(state, { activeChatroom, formatBranchName, filteredResult = null, usedAvatars = null }) {
  const { snapshot, busy, expandedEnvelopes, expandedBodies, copiedMessageId, filters } = state;
  const unassignedMode = isViewingUnassigned(snapshot);
  const resolvedFilter = filteredResult ?? filterTimelineMessages(snapshot, { activeChatroom, filters });
  const { messages, hasActiveFilters } = resolvedFilter;
  const historyBarHtml = renderHistoryBar(snapshot, busy);

  const unassignedIntroHtml = unassignedMode
    ? `
      <div class="unassigned-banner" role="status" data-region="unassigned-banner">
        <span class="tc-pill tc-pill-readonly">只读 · 未归属消息</span>
        <span class="unassigned-banner-desc">以下消息两端均无法归属当前活跃工作区，仅支持只读查看，不会混入任何业务聊天室。</span>
      </div>
    `
    : '';

  if (messages.length === 0) {
    if (hasActiveFilters) {
      return `
        <div class="tc-feed-scroll" data-region="message-timeline" data-view-mode="${unassignedMode ? 'unassigned' : 'chatroom'}">
          ${unassignedIntroHtml}
          ${historyBarHtml}
          <div class="tc-state-card tc-feed-empty-card" data-empty-kind="filtered-empty">
            <div class="tc-state-title">当前筛选条件下无匹配消息</div>
            <p class="tc-state-desc">当前子工作树、成员、关键词或重要消息筛选下暂无匹配的 orchestration 通讯记录。</p>
            <div class="tc-state-actions">
              <button type="button" class="tc-btn tc-btn-secondary" data-action="clear-filters">清除筛选</button>
            </div>
          </div>
        </div>
      `;
    }

    if (unassignedMode) {
      return `
        <div class="tc-feed-scroll" data-region="message-timeline" data-view-mode="unassigned">
          ${unassignedIntroHtml}
          ${historyBarHtml}
          <div class="tc-state-card tc-feed-empty-card" data-empty-kind="no-unassigned-messages">
            <div class="tc-state-title">当前暂无未归属消息</div>
            <p class="tc-state-desc">来自已关闭终端或无法映射到活跃工作区的历史孤儿消息会集中在此只读呈现。</p>
          </div>
        </div>
      `;
    }

    const selected = activeChatroom;
    const selectedBranch = selected
      ? (formatBranchName(selected.branch) || (selected.kind === 'folder' ? '文件夹' : '工作树'))
      : '';
    const cliVersion = snapshot?.cli?.version ? `Orca CLI ${snapshot.cli.version}` : 'Orca CLI 已就绪';
    const onlineMembers = selected
      ? (Number.isFinite(selected.activeMemberCount)
        ? Math.max(0, selected.activeMemberCount)
        : Math.max(0, Number(selected.activeAgentCount || 0)))
      : 0;

    return `
      <div class="tc-feed-scroll" data-region="message-timeline">
        ${historyBarHtml}
        <div class="tc-state-card tc-feed-empty-card" data-empty-kind="ready-workspace">
          <div class="tc-state-title">${selected ? escapeHtml(selected.name) : '已就绪'}</div>
          ${selected ? `
            <dl class="tc-kv-list">
              <div class="tc-kv-row"><dt>分支/类型</dt><dd class="mono">${escapeHtml(selectedBranch)}</dd></div>
              <div class="tc-kv-row"><dt>路径</dt><dd class="mono tc-path-val">${escapeHtml(selected.path || '-')}</dd></div>
              <div class="tc-kv-row"><dt>在线成员</dt><dd class="mono">${onlineMembers}</dd></div>
              <div class="tc-kv-row"><dt>CLI 状态</dt><dd class="mono">${escapeHtml(cliVersion)}</dd></div>
            </dl>
          ` : ''}
          <p class="tc-state-desc">当前聊天室暂无 orchestration 通讯消息。</p>
        </div>
      </div>
    `;
  }

  const selectedWorktreeId = unassignedMode ? null : (snapshot?.selectedWorktreeId ?? null);
  const memberIndex = getCachedMemberIndex(activeChatroom);
  const listHtml = messages
    .map((msg) => renderMessageBubble(msg, {
      memberIndex,
      activeChatroom,
      selectedWorktreeId,
      expandedEnvelopes,
      expandedBodies,
      copiedMessageId,
      unassignedMode,
      deferredHeldMessageIds: state.deferredHeldMessageIds,
      usedAvatars,
    }))
    .join('');

  return `
    <div class="tc-feed-scroll" data-region="message-timeline" data-stream="true" data-view-mode="${unassignedMode ? 'unassigned' : 'chatroom'}">
      ${unassignedIntroHtml}
      ${historyBarHtml}
      <div class="msg-list" role="log" aria-label="${unassignedMode ? '只读未归属消息流' : '群聊消息时间线'}">
        ${listHtml}
      </div>
    </div>
  `;
}
