import {
  BROADCAST_BLOCK_MESSAGE,
  buildQuoteRef,
  detectBroadcastMention,
  extractMentionTrigger,
  findActiveMemberByEndpoint,
  getActiveMentionMembers,
  stripMentionTrigger,
  toMentionTarget,
} from './composer.js';
import {
  getCopyableMemberId,
  getRoomMessages,
  isHostConfirmedDelivery,
  isViewingUnassigned,
  UNASSIGNED_CHATROOM_ID,
} from './messages.js';
import {
  formatMemberFullHierarchyId,
} from './identity.js';
import {
  findWorkspaceById,
  renderAvatarSpriteDefs,
  renderBanners,
  renderComposerSlot,
  renderHeader,
  renderHoverIdentityCard,
  renderMainBody,
  renderMemberStripSlot,
  renderMessageFilterBar,
  renderSingleMessage,
  renderTeamChatView,
  renderWorktreeFilterBar,
  resolveActiveChatroom,
} from './view.js';
import { filterTimelineMessages } from './messages.js';

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function isStrictlyOlderSnapshot(candidate, current) {
  if (!current || !candidate) return false;
  const currentRev = typeof current.stateRevision === 'number' && Number.isFinite(current.stateRevision)
    ? current.stateRevision
    : null;
  const candidateRev = typeof candidate.stateRevision === 'number' && Number.isFinite(candidate.stateRevision)
    ? candidate.stateRevision
    : null;
  if (currentRev !== null && candidateRev !== null) {
    return candidateRev < currentRev;
  }
  const currentMs = parseTimestampMs(current.lastRefreshedAt);
  const candidateMs = parseTimestampMs(candidate.lastRefreshedAt);
  if (currentMs !== null && candidateMs === null) return true;
  if (currentMs !== null && candidateMs !== null) return candidateMs < currentMs;
  return false;
}

function isRefreshRequiredEvent(payload) {
  return Boolean(payload && typeof payload === 'object' && payload.delta === 'refresh_required');
}

function isNewerInvalidation(event, currentSnapshot) {
  if (!currentSnapshot) return true;
  const eventRev = typeof event.stateRevision === 'number' && Number.isFinite(event.stateRevision)
    ? event.stateRevision
    : null;
  const currentRev = typeof currentSnapshot.stateRevision === 'number' && Number.isFinite(currentSnapshot.stateRevision)
    ? currentSnapshot.stateRevision
    : null;
  if (eventRev !== null && currentRev !== null) {
    return eventRev > currentRev;
  }
  const eventMs = parseTimestampMs(event.lastRefreshedAt);
  const currentMs = parseTimestampMs(currentSnapshot.lastRefreshedAt);
  if (eventMs !== null && currentMs !== null) {
    return eventMs > currentMs;
  }
  return true;
}

function findMainName(groups, nextMainId) {
  if (!nextMainId) return null;
  for (const group of groups) {
    for (const ws of group.workspaces) {
      if (ws.id === nextMainId) return ws.name;
      if (Array.isArray(ws.childWorktrees)) {
        const sub = ws.childWorktrees.find((wt) => wt && wt.id === nextMainId);
        if (sub) return sub.name || sub.shortBranch || ws.name;
      }
    }
  }
  return null;
}

function updateMainWorkspaceFlags(snapshot, nextMainId, fallbackMainName = null) {
  if (!snapshot) return snapshot;
  const groups = Array.isArray(snapshot.groups)
    ? snapshot.groups.map((group) => ({
        ...group,
        workspaces: Array.isArray(group.workspaces)
          ? group.workspaces.map((ws) => {
              const nextChildren = Array.isArray(ws.childWorktrees)
                ? ws.childWorktrees.map((wt) => ({
                    ...wt,
                    isMainFocused: Boolean(nextMainId && wt.id === nextMainId),
                  }))
                : undefined;
              const childHasMain = Boolean(nextChildren && nextChildren.some((wt) => wt.isMainFocused));
              return {
                ...ws,
                isMainFocused: Boolean((nextMainId && ws.id === nextMainId) || childHasMain),
                ...(nextChildren ? { childWorktrees: nextChildren } : {}),
              };
            })
          : [],
      }))
    : [];
  const nextMainName = findMainName(groups, nextMainId);
  const foundActive = snapshot.selectedWorkspaceId
    ? findWorkspaceById({ groups }, snapshot.selectedWorkspaceId)
    : null;
  let nextActiveChatroom = foundActive ?? snapshot.activeChatroom ?? null;
  if (
    foundActive
    && snapshot.activeChatroom
    && snapshot.activeChatroom.id === foundActive.id
    && Array.isArray(snapshot.activeChatroom.members)
    && !Array.isArray(foundActive.members)
  ) {
    nextActiveChatroom = { ...foundActive, members: snapshot.activeChatroom.members };
  }
  return {
    ...snapshot,
    groups,
    ...(snapshot.activeChatroom !== undefined ? { activeChatroom: nextActiveChatroom } : {}),
    mainWorkspaceId: nextMainId ?? null,
    mainWorkspaceName: nextMainName ?? fallbackMainName ?? snapshot.mainWorkspaceName ?? null,
  };
}

function updateRoomUnreadCount(snapshot, chatroomId, nextUnreadCount) {
  if (!snapshot || !chatroomId) return snapshot;
  const normalized = Number.isFinite(nextUnreadCount) ? Math.max(0, nextUnreadCount) : 0;
  const groups = Array.isArray(snapshot.groups)
    ? snapshot.groups.map((group) => ({
        ...group,
        workspaces: Array.isArray(group.workspaces)
          ? group.workspaces.map((ws) => (ws && ws.id === chatroomId ? { ...ws, unreadCount: normalized } : ws))
          : [],
      }))
    : [];
  const activeChatroom = snapshot.activeChatroom && snapshot.activeChatroom.id === chatroomId
    ? { ...snapshot.activeChatroom, unreadCount: normalized }
    : snapshot.activeChatroom;
  return {
    ...snapshot,
    groups,
    ...(snapshot.activeChatroom !== undefined ? { activeChatroom } : {}),
  };
}

function getLatestRoomMessage(snapshot, chatroomId) {
  if (!snapshot || !chatroomId || chatroomId === UNASSIGNED_CHATROOM_ID) return null;
  const messages = getRoomMessages({
    ...snapshot,
    selectedWorkspaceId: chatroomId,
    viewingUnassigned: false,
  });
  return messages.length > 0 ? messages[messages.length - 1] : null;
}

function createEmptyComposerState() {
  return {
    draft: '',
    target: null,
    quote: null,
    mentionOpen: false,
    mentionQuery: '',
    mentionActiveIndex: 0,
    mentionTrigger: null,
    safetyError: null,
    sendError: null,
  };
}

function createDefaultClock() {
  return {
    setTimeout(callback, delay) {
      const timer = setTimeout(callback, delay);
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      return timer;
    },
    clearTimeout(timer) {
      clearTimeout(timer);
    },
  };
}

function tryExecCommandCopy(doc, text) {
  if (!doc || typeof doc.createElement !== 'function' || !doc.body || typeof doc.execCommand !== 'function') {
    return false;
  }
  const prevActive = doc.activeElement;
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  if (typeof textarea.setAttribute === 'function') {
    textarea.setAttribute('aria-hidden', 'true');
  }
  textarea.tabIndex = -1;
  if (textarea.style) {
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
  }
  doc.body.appendChild(textarea);
  let ok = false;
  try {
    if (typeof textarea.focus === 'function') {
      textarea.focus({ preventScroll: true });
    }
    if (typeof textarea.select === 'function') {
      textarea.select();
    }
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, textarea.value.length);
    }
    ok = Boolean(doc.execCommand('copy'));
  } catch {
    ok = false;
  } finally {
    if (typeof textarea.remove === 'function') {
      textarea.remove();
    } else if (typeof doc.body.removeChild === 'function') {
      doc.body.removeChild(textarea);
    }
    if (prevActive && typeof prevActive.focus === 'function') {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors on detached elements.
      }
    }
  }
  return ok;
}

function createDefaultClipboard(doc = globalThis.document) {
  return {
    async writeText(text) {
      // Try synchronous execCommand('copy') first while transient user activation is active,
      // avoiding sandboxed iframe Clipboard.writeText permission denials in Orca panels.
      if (tryExecCommandCopy(doc, text)) {
        return;
      }
      if (globalThis.navigator?.clipboard && typeof globalThis.navigator.clipboard.writeText === 'function') {
        try {
          await globalThis.navigator.clipboard.writeText(text);
          return;
        } catch (err) {
          if (tryExecCommandCopy(doc, text)) {
            return;
          }
          throw err;
        }
      }
      throw new Error('当前环境不支持剪贴板写入');
    },
  };
}

/**
 * Deep stateful module for Team Chat right-sidebar panel.
 * Talks exclusively through the injected `bridge` adapter (no direct `window.orca` coupling).
 */
export function createTeamChatPanel({
  bridge,
  clock = createDefaultClock(),
  clipboard = createDefaultClipboard(),
  reconcileIntervalMs = null,
}) {
  if (!bridge || typeof bridge.request !== 'function' || typeof bridge.onState !== 'function') {
    throw new Error('createTeamChatPanel requires a bridge with request() and onState()');
  }

  let destroyed = false;
  let mounted = false;
  let panelVisible = true;
  let refreshInFlight = false;
  let reconcileTimer = null;
  let copyFeedbackTimer = null;
  let stateUnsub = null;
  let themeUnsub = null;
  let snapshotSeq = 0;
  let selectSeq = 0;
  let filterSeq = 0;
  let focusSeq = 0;
  let previewSeq = 0;
  let hasInitialSnapshot = false;
  let pendingMarkReadRoomId = null;
  let pendingInvalidationRequested = false;
  let pendingInvalidationRevision = null;

  const lastSeenMessageByRoom = new Map();
  const lastMarkedMessageByRoom = new Map();
  const unseenWhileHiddenRooms = new Set();
  const inFlightMarkReadKeys = new Set();

  const listeners = new Set();

  const state = {
    loading: true,
    loadError: null,
    snapshot: null,
    dropdownOpen: false,
    orgTreeOpen: false,
    retiredSectionOpen: false,
    hoveredMemberEndpointId: null,
    pendingMentionHandle: null,
    expandedEnvelopes: {},
    expandedBodies: {},
    copiedMessageId: null,
    filters: {
      memberEndpointId: null,
      keyword: '',
      importantOnly: false,
    },
    composer: createEmptyComposerState(),
    deferredHeldMessageIds: {},
    notice: null,
    theme: null,
    busy: {
      refresh: false,
      select: false,
      filter: false,
      preview: false,
      switchMain: false,
      recheckCli: false,
      focus: false,
      loadMore: false,
      send: false,
    },
  };

  const regionCache = {
    header: null,
    worktreeFilters: null,
    banners: null,
    memberStrip: null,
    memberStripAvatars: null,
    messageFilters: null,
    mainBody: null,
    mainBodyAvatars: null,
    composer: null,
    composerAvatars: null,
  };

  function invalidateRegions(change = 'full') {
    if (change === 'composer') {
      regionCache.composer = null;
      regionCache.composerAvatars = null;
      return;
    }
    if (change === 'hover-card') {
      regionCache.memberStrip = null;
      regionCache.memberStripAvatars = null;
      return;
    }
    if (change === 'header') {
      regionCache.header = null;
      return;
    }
    if (change === 'banners') {
      regionCache.banners = null;
      return;
    }
    if (change === 'filters') {
      regionCache.messageFilters = null;
      regionCache.mainBody = null;
      regionCache.mainBodyAvatars = null;
      return;
    }
    if (change && typeof change === 'object' && (change.type === 'message' || change.type === 'messages')) {
      regionCache.mainBody = null;
      regionCache.mainBodyAvatars = null;
      return;
    }
    regionCache.header = null;
    regionCache.worktreeFilters = null;
    regionCache.banners = null;
    regionCache.memberStrip = null;
    regionCache.memberStripAvatars = null;
    regionCache.messageFilters = null;
    regionCache.mainBody = null;
    regionCache.mainBodyAvatars = null;
    regionCache.composer = null;
    regionCache.composerAvatars = null;
  }

  function emit(change = 'full') {
    if (destroyed) return;
    invalidateRegions(change);
    for (const listener of [...listeners]) {
      listener(change);
    }
  }

  function resolveReconcileDelayMs() {
    if (typeof reconcileIntervalMs === 'number' && Number.isFinite(reconcileIntervalMs) && reconcileIntervalMs > 0) {
      return reconcileIntervalMs;
    }
    const pollSec = typeof state.snapshot?.pollIntervalSec === 'number' && Number.isFinite(state.snapshot.pollIntervalSec)
      ? Math.max(3, Math.min(60, state.snapshot.pollIntervalSec))
      : 15;
    return Math.max(15_000, pollSec * 3000);
  }

  function clearReconcileTimer() {
    if (reconcileTimer !== null) {
      clock.clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
  }

  function scheduleReconcile() {
    clearReconcileTimer();
    if (destroyed || !mounted || !panelVisible || refreshInFlight) return;
    reconcileTimer = clock.setTimeout(() => {
      reconcileTimer = null;
      return requestSnapshot(true);
    }, resolveReconcileDelayMs());
  }

  async function requestMarkRead(chatroomId, { manual = false, lastReadMessageId = null, lastReadAt = null } = {}) {
    const targetRoomId = typeof chatroomId === 'string' ? chatroomId.trim() : '';
    if (destroyed || !targetRoomId || targetRoomId === UNASSIGNED_CHATROOM_ID) return;

    const dedupeKey = `${targetRoomId}::${lastReadMessageId || ''}`;
    if (!manual && inFlightMarkReadKeys.has(dedupeKey)) return;
    inFlightMarkReadKeys.add(dedupeKey);
    const navAtStart = selectSeq;
    const filterAtStart = filterSeq;
    const focusAtStart = focusSeq;
    const previewAtStart = previewSeq;

    try {
      const payload = { chatroomId: targetRoomId };
      if (lastReadMessageId) payload.lastReadMessageId = lastReadMessageId;
      if (lastReadAt) payload.lastReadAt = lastReadAt;

      const result = await bridge.request('chat.markRead', payload);
      if (destroyed) return;
      if (result && result.ok === false) {
        if (manual) {
          state.notice = {
            tone: 'error',
            kind: 'mark-read-error',
            text: result.errorMessage || result.error || '标记已读失败',
          };
          emit();
        }
        return;
      }

      if (lastReadMessageId) {
        lastMarkedMessageByRoom.set(targetRoomId, lastReadMessageId);
        if (pendingMarkReadRoomId === targetRoomId) {
          pendingMarkReadRoomId = null;
        }
      }
      unseenWhileHiddenRooms.delete(targetRoomId);

      const stateMutatedDuringFlight = selectSeq !== navAtStart
        || filterSeq !== filterAtStart
        || focusSeq !== focusAtStart
        || previewSeq !== previewAtStart;
      const resultSnapshot = result?.snapshot && typeof result.snapshot === 'object' ? result.snapshot : null;
      const sameSelectedRoom = !state.snapshot
        || !resultSnapshot
        || resultSnapshot.selectedWorkspaceId === state.snapshot.selectedWorkspaceId;

      if (!stateMutatedDuringFlight && resultSnapshot && sameSelectedRoom && !isStrictlyOlderSnapshot(resultSnapshot, state.snapshot)) {
        applySnapshot(resultSnapshot, { skipAutoMarkRead: true });
      } else if (state.snapshot) {
        const roomInResult = resultSnapshot ? findWorkspaceById(resultSnapshot, targetRoomId) : null;
        const nextUnread = Number.isFinite(result?.unreadCount)
          ? result.unreadCount
          : (Number.isFinite(roomInResult?.unreadCount) ? roomInResult.unreadCount : 0);
        state.snapshot = updateRoomUnreadCount(state.snapshot, targetRoomId, nextUnread);
      }
      emit();
    } catch (error) {
      if (destroyed) return;
      if (manual) {
        state.notice = {
          tone: 'error',
          kind: 'mark-read-error',
          text: error instanceof Error ? error.message : String(error || '标记已读失败'),
        };
        emit();
      }
    } finally {
      inFlightMarkReadKeys.delete(dedupeKey);
    }
  }

  function syncActiveRoomReadState(reason) {
    if (destroyed || !state.snapshot || isViewingUnassigned(state.snapshot)) return;
    const chatroomId = state.snapshot.selectedWorkspaceId;
    if (!chatroomId || chatroomId === UNASSIGNED_CHATROOM_ID) return;

    const room = findWorkspaceById(state.snapshot, chatroomId) || state.snapshot.activeChatroom;
    const unreadCount = Number.isFinite(room?.unreadCount) ? Math.max(0, room.unreadCount) : 0;
    const latestMsg = getLatestRoomMessage(state.snapshot, chatroomId);
    const latestId = latestMsg?.id ? String(latestMsg.id) : null;
    const rawCreatedAt = typeof latestMsg?.createdAt === 'string' ? latestMsg.createdAt.trim() : '';
    const latestAt = rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt)) ? rawCreatedAt : null;
    const prevSeenId = lastSeenMessageByRoom.has(chatroomId) ? lastSeenMessageByRoom.get(chatroomId) : undefined;
    const prevMarkedId = lastMarkedMessageByRoom.get(chatroomId) ?? null;

    if (!panelVisible) {
      if (latestId && prevSeenId !== undefined && latestId !== prevSeenId) {
        unseenWhileHiddenRooms.add(chatroomId);
      }
      if (unreadCount > 0) {
        unseenWhileHiddenRooms.add(chatroomId);
      }
      if (latestId) {
        lastSeenMessageByRoom.set(chatroomId, latestId);
      }
      return;
    }

    if (latestId) {
      lastSeenMessageByRoom.set(chatroomId, latestId);
    }

    if (reason === 'room-switch') {
      if (!latestId) {
        pendingMarkReadRoomId = chatroomId;
      }
      void requestMarkRead(chatroomId, { lastReadMessageId: latestId, lastReadAt: latestAt });
      return;
    }

    if (reason === 'initial') {
      if (unreadCount > 0) {
        void requestMarkRead(chatroomId, { lastReadMessageId: latestId, lastReadAt: latestAt });
      }
      return;
    }

    if (reason === 'visible-resume') {
      if (unreadCount > 0 || unseenWhileHiddenRooms.has(chatroomId)) {
        unseenWhileHiddenRooms.delete(chatroomId);
        void requestMarkRead(chatroomId, { lastReadMessageId: latestId, lastReadAt: latestAt });
      }
      return;
    }

    // reason === 'snapshot' (live push or refresh)
    const hasNewMessage = Boolean(latestId && prevSeenId !== undefined && latestId !== prevSeenId && latestId !== prevMarkedId);
    const needsWatermarkSeal = Boolean(pendingMarkReadRoomId === chatroomId && latestId && latestId !== prevMarkedId);
    if (unreadCount > 0 || hasNewMessage || needsWatermarkSeal) {
      void requestMarkRead(chatroomId, { lastReadMessageId: latestId, lastReadAt: latestAt });
    }
  }

  function reconcileDeferredHeldIds(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const heldIds = state.deferredHeldMessageIds;
    if (!heldIds || Object.keys(heldIds).length === 0) return;
    let nextHeld = null;
    for (const msg of messages) {
      if (!msg?.id) continue;
      const key = String(msg.id);
      if (heldIds[key] === true && isHostConfirmedDelivery(msg)) {
        if (!nextHeld) nextHeld = { ...heldIds };
        delete nextHeld[key];
      }
    }
    if (nextHeld) {
      state.deferredHeldMessageIds = nextHeld;
    }
  }

  function applySnapshot(nextSnapshot, { skipAutoMarkRead = false } = {}) {
    if (!nextSnapshot || typeof nextSnapshot !== 'object') return;
    const isInitial = !hasInitialSnapshot;
    hasInitialSnapshot = true;
    reconcileDeferredHeldIds(nextSnapshot.messages);
    state.snapshot = nextSnapshot;
    state.loading = false;
    state.loadError = null;
    if (!skipAutoMarkRead) {
      syncActiveRoomReadState(isInitial ? 'initial' : 'snapshot');
    }
  }

  async function requestSnapshot(forceRefresh = false) {
    const reqSeq = ++snapshotSeq;
    clearReconcileTimer();
    refreshInFlight = true;
    state.busy.refresh = true;
    emit();
    try {
      const input = forceRefresh ? { forceRefresh: true } : {};
      const next = await bridge.request('chat.snapshot', input);
      if (destroyed || reqSeq !== snapshotSeq) return;
      if (!isStrictlyOlderSnapshot(next, state.snapshot)) {
        applySnapshot(next);
      }
    } catch (error) {
      if (destroyed || reqSeq !== snapshotSeq) return;
      pendingInvalidationRequested = false;
      pendingInvalidationRevision = null;
      const message = error instanceof Error ? error.message : String(error || '加载失败');
      state.loading = false;
      state.loadError = message;
    } finally {
      if (!destroyed && reqSeq === snapshotSeq) {
        refreshInFlight = false;
        state.busy.refresh = false;
        const currentRev = typeof state.snapshot?.stateRevision === 'number' && Number.isFinite(state.snapshot.stateRevision)
          ? state.snapshot.stateRevision
          : null;
        const shouldFollowUp = pendingInvalidationRequested && (
          pendingInvalidationRevision === null
            || currentRev === null
            || pendingInvalidationRevision > currentRev
        );
        pendingInvalidationRequested = false;
        pendingInvalidationRevision = null;
        emit();
        if (shouldFollowUp) {
          void requestSnapshot(false);
        } else {
          scheduleReconcile();
        }
      }
    }
  }

  function setVisible(visible) {
    if (destroyed) return;
    const nextVisible = Boolean(visible);
    if (nextVisible === panelVisible) return;
    panelVisible = nextVisible;
    if (!panelVisible) {
      clearReconcileTimer();
      return;
    }
    syncActiveRoomReadState('visible-resume');
    if (mounted && !refreshInFlight) {
      void requestSnapshot(true);
    } else {
      scheduleReconcile();
    }
  }

  async function mount() {
    if (destroyed) return;
    mounted = true;
    stateUnsub = bridge.onState((incoming) => {
      if (destroyed) return;
      if (isRefreshRequiredEvent(incoming)) {
        if (!isNewerInvalidation(incoming, state.snapshot)) {
          return;
        }
        const eventRev = typeof incoming.stateRevision === 'number' && Number.isFinite(incoming.stateRevision)
          ? incoming.stateRevision
          : null;
        if (refreshInFlight) {
          pendingInvalidationRequested = true;
          if (eventRev !== null) {
            pendingInvalidationRevision = pendingInvalidationRevision === null
              ? eventRev
              : Math.max(pendingInvalidationRevision, eventRev);
          }
          return;
        }
        void requestSnapshot(false);
        return;
      }
      if (!isStrictlyOlderSnapshot(incoming, state.snapshot)) {
        applySnapshot(incoming);
        if (
          pendingInvalidationRevision !== null
          && typeof incoming?.stateRevision === 'number'
          && Number.isFinite(incoming.stateRevision)
          && incoming.stateRevision >= pendingInvalidationRevision
        ) {
          pendingInvalidationRevision = null;
          pendingInvalidationRequested = false;
        }
        emit();
      }
      if (!refreshInFlight) {
        scheduleReconcile();
      }
    });
    if (typeof bridge.onTheme === 'function') {
      themeUnsub = bridge.onTheme((themePayload) => {
        if (destroyed) return;
        state.theme = themePayload?.colorScheme ?? null;
        emit();
      });
    }
    await requestSnapshot(false);
  }

  function clearCopyFeedbackTimer() {
    if (copyFeedbackTimer !== null) {
      clock.clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearReconcileTimer();
    clearCopyFeedbackTimer();
    if (typeof stateUnsub === 'function') {
      stateUnsub();
      stateUnsub = null;
    }
    if (typeof themeUnsub === 'function') {
      themeUnsub();
      themeUnsub = null;
    }
    listeners.clear();
  }

  async function handleSelectWorkspace(workspaceId, filterWorktreeId = undefined) {
    if (!workspaceId) return;
    const reqSeq = ++selectSeq;
    const normalizedFilter = typeof filterWorktreeId === 'string' && filterWorktreeId ? filterWorktreeId : null;
    const prevWorkspaceId = state.snapshot?.selectedWorkspaceId ?? null;
    state.dropdownOpen = false;
    state.hoveredMemberEndpointId = null;
    state.busy.select = true;
    emit();

    let needsMemberHydration = false;
    try {
      const payload = normalizedFilter
        ? { workspaceId, filterWorktreeId: normalizedFilter }
        : { workspaceId };
      const result = await bridge.request('chat.selectWorkspace', payload);
      if (destroyed || reqSeq !== selectSeq) return;

      if (result && result.ok === false) {
        if (state.snapshot && typeof result.selectedWorkspaceId === 'string') {
          state.snapshot = {
            ...state.snapshot,
            selectedWorkspaceId: result.selectedWorkspaceId,
            previewMode: typeof result.previewMode === 'boolean' ? result.previewMode : state.snapshot.previewMode,
          };
        }
        state.notice = {
          tone: 'error',
          text: result.error || '切换工作区失败',
        };
        return;
      }

      const nextSelectedId = result?.selectedWorkspaceId ?? workspaceId;
      if (prevWorkspaceId && nextSelectedId !== prevWorkspaceId) {
        state.orgTreeOpen = false;
        state.retiredSectionOpen = false;
        state.filters = {
          memberEndpointId: null,
          keyword: '',
          importantOnly: false,
        };
        state.composer = createEmptyComposerState();
      }

      if (state.snapshot) {
        const nextIsUnassigned = nextSelectedId === UNASSIGNED_CHATROOM_ID;
        const nextPreview = typeof result?.previewMode === 'boolean' ? result.previewMode : state.snapshot.previewMode;
        const foundRoom = nextIsUnassigned ? null : findWorkspaceById(state.snapshot, nextSelectedId);
        let nextChatroom = null;
        if (!nextIsUnassigned) {
          const existingActive = state.snapshot.activeChatroom?.id === nextSelectedId ? state.snapshot.activeChatroom : null;
          if (foundRoom && existingActive && Array.isArray(existingActive.members) && !Array.isArray(foundRoom.members)) {
            nextChatroom = { ...foundRoom, members: existingActive.members };
          } else {
            nextChatroom = foundRoom ?? existingActive ?? null;
          }
        }
        let updated = {
          ...state.snapshot,
          selectedWorkspaceId: nextSelectedId,
          selectedWorktreeId: nextIsUnassigned ? null : normalizedFilter,
          viewingUnassigned: nextIsUnassigned,
          ...(state.snapshot.activeChatroom !== undefined ? { activeChatroom: nextChatroom } : {}),
          previewMode: nextPreview,
        };
        if (result?.mainWindowSwitched && !nextIsUnassigned) {
          updated = updateMainWorkspaceFlags(updated, normalizedFilter || nextSelectedId);
        }
        state.snapshot = updated;
        const switchedBusinessRoom = !nextIsUnassigned && (prevWorkspaceId !== nextSelectedId || (nextChatroom?.unreadCount ?? 0) > 0);
        if (switchedBusinessRoom) {
          syncActiveRoomReadState('room-switch');
        }
        needsMemberHydration = Boolean(
          !nextIsUnassigned
            && state.snapshot.activeChatroom !== undefined
            && !Array.isArray(nextChatroom?.members)
            && !refreshInFlight,
        );
      }
      state.notice = null;
    } catch (error) {
      if (destroyed || reqSeq !== selectSeq) return;
      state.notice = {
        tone: 'error',
        text: error instanceof Error ? error.message : String(error || '切换工作区失败'),
      };
    } finally {
      if (!destroyed && reqSeq === selectSeq) {
        state.busy.select = false;
        emit();
      }
    }

    if (!destroyed && reqSeq === selectSeq && needsMemberHydration && !refreshInFlight) {
      void requestSnapshot(false);
    }
  }

  async function handleSetWorktreeFilter(worktreeId) {
    const normalizedId = typeof worktreeId === 'string' && worktreeId.trim() ? worktreeId.trim() : null;
    const reqSeq = ++filterSeq;
    state.busy.filter = true;
    emit();

    try {
      const result = await bridge.request('chat.setWorktreeFilter', { worktreeId: normalizedId });
      if (destroyed || reqSeq !== filterSeq) return;
      if (result && result.ok === false) {
        state.notice = {
          tone: 'error',
          text: result.error || '切换工作树筛选失败',
        };
        return;
      }
      if (state.snapshot) {
        const nextWtId = result && 'selectedWorktreeId' in result
          ? (result.selectedWorktreeId ?? null)
          : normalizedId;
        state.snapshot = {
          ...state.snapshot,
          selectedWorktreeId: nextWtId,
        };
      }
      state.notice = null;
    } catch (error) {
      if (destroyed || reqSeq !== filterSeq) return;
      state.notice = {
        tone: 'error',
        text: error instanceof Error ? error.message : String(error || '切换工作树筛选失败'),
      };
    } finally {
      if (!destroyed && reqSeq === filterSeq) {
        state.busy.filter = false;
        emit();
      }
    }
  }

  async function handleTogglePreview() {
    const nextEnabled = !Boolean(state.snapshot?.previewMode);
    const reqSeq = ++previewSeq;
    state.busy.preview = true;
    emit();
    try {
      const result = await bridge.request('chat.setPreviewMode', { enabled: nextEnabled });
      if (destroyed || reqSeq !== previewSeq) return;
      if (state.snapshot && result && typeof result === 'object') {
        let updated = {
          ...state.snapshot,
          previewMode: typeof result.previewMode === 'boolean' ? result.previewMode : nextEnabled,
        };
        if ('mainWorkspaceId' in result || 'mainWorkspaceName' in result) {
          updated = updateMainWorkspaceFlags(
            updated,
            result.mainWorkspaceId ?? updated.mainWorkspaceId,
            result.mainWorkspaceName ?? null,
          );
        }
        state.snapshot = updated;
      }
      state.notice = null;
    } catch (error) {
      if (destroyed || reqSeq !== previewSeq) return;
      state.notice = {
        tone: 'error',
        text: error instanceof Error ? error.message : String(error || '切换仅预览模式失败'),
      };
    } finally {
      if (!destroyed && reqSeq === previewSeq) {
        state.busy.preview = false;
        emit();
      }
    }
  }

  async function handleSwitchMainToSelected() {
    state.busy.switchMain = true;
    emit();
    try {
      const result = await bridge.request('chat.switchMainToSelected', {});
      if (destroyed) return;
      if (result && result.ok === false) {
        state.notice = {
          tone: 'error',
          text: result.error || '切换主窗失败',
        };
        return;
      }
      const switchedId = result?.switchedWorkspaceId ?? state.snapshot?.selectedWorkspaceId ?? null;
      if (state.snapshot && switchedId) {
        state.snapshot = updateMainWorkspaceFlags(state.snapshot, switchedId);
      }
      state.notice = null;
    } catch (error) {
      if (destroyed) return;
      state.notice = {
        tone: 'error',
        text: error instanceof Error ? error.message : String(error || '切换主窗失败'),
      };
    } finally {
      if (!destroyed) {
        state.busy.switchMain = false;
        emit();
      }
    }
  }

  async function handleRecheckCli() {
    state.busy.recheckCli = true;
    emit();
    let becameReady = false;
    try {
      const cliHealth = await bridge.request('chat.recheckCli', {});
      if (destroyed) return;
      if (cliHealth && typeof cliHealth === 'object') {
        if (state.snapshot) {
          state.snapshot = {
            ...state.snapshot,
            cli: cliHealth,
          };
        }
        becameReady = cliHealth.status === 'ready';
      }
      state.notice = null;
    } catch (error) {
      if (destroyed) return;
      state.notice = {
        tone: 'error',
        text: error instanceof Error ? error.message : String(error || '重新检测 Orca CLI 失败'),
      };
    } finally {
      if (!destroyed) {
        state.busy.recheckCli = false;
        emit();
      }
    }

    if (!destroyed && becameReady) {
      await requestSnapshot(true);
    }
  }

  async function handleFocusMember(endpointId, workspaceId = null) {
    const normalizedEndpoint = typeof endpointId === 'string' ? endpointId.trim() : '';
    if (!normalizedEndpoint) return;
    const normalizedWorkspace = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;
    const reqSeq = ++focusSeq;
    state.hoveredMemberEndpointId = null;
    state.orgTreeOpen = false;
    state.dropdownOpen = false;
    state.busy.focus = true;
    emit();

    try {
      const result = await bridge.request('chat.focusMember', {
        endpointId: normalizedEndpoint,
        workspaceId: normalizedWorkspace,
      });
      if (destroyed || reqSeq !== focusSeq) return;
      if (result?.superseded === true) return;

      if (state.snapshot && result && typeof result === 'object') {
        let updated = state.snapshot;
        if (result.exitedPreviewMode === true) {
          updated = {
            ...updated,
            previewMode: false,
          };
        }
        const targetWsId = result.workspaceId || normalizedWorkspace;
        const hostMovedMain = result.ok === true && (result.focused === true || result.degraded === true);
        if (hostMovedMain && targetWsId) {
          updated = updateMainWorkspaceFlags(updated, targetWsId);
        }
        state.snapshot = updated;
      }

      if (!result || result.ok === false) {
        const text = (typeof result?.toast === 'string' && result.toast.trim())
          || (typeof result?.error === 'string' && result.error.trim())
          || '未能聚焦目标成员面板（终端可能已关闭或不再可用）';
        state.notice = {
          tone: 'error',
          kind: 'focus-failed',
          text,
        };
      } else if (result.degraded === true) {
        const hint = typeof result.chatTabHint === 'string' && result.chatTabHint.trim()
          ? result.chatTabHint.trim()
          : '';
        let text = typeof result.toast === 'string' && result.toast.trim() ? result.toast.trim() : '';
        if (!text) {
          text = hint
            ? `已打开所属工作区，原生 Chat 面板不支持自动聚焦，请手动选择标签：${hint}`
            : '已打开所属工作区，原生 Chat 面板不支持自动聚焦，请手动切换对应 Chat 标签';
        } else if (hint && !text.includes(hint)) {
          text = `${text}（请手动点击 Chat 标签：${hint}）`;
        }
        state.notice = {
          tone: 'warn',
          kind: 'focus-degraded',
          text,
        };
      } else if (result.focused === false) {
        const text = (typeof result.toast === 'string' && result.toast.trim())
          || '未能聚焦目标成员面板（终端可能已关闭或不再可用）';
        state.notice = {
          tone: 'warn',
          kind: 'focus-failed',
          text,
        };
      } else {
        const toastText = typeof result.toast === 'string' && result.toast.trim()
          ? result.toast.trim()
          : (result.exitedPreviewMode === true ? '已退出仅预览模式并聚焦目标终端' : '');
        state.notice = toastText
          ? { tone: 'done', kind: 'focus-ok', text: toastText }
          : null;
      }
    } catch (error) {
      if (destroyed || reqSeq !== focusSeq) return;
      state.notice = {
        tone: 'error',
        kind: 'focus-error',
        text: error instanceof Error ? error.message : String(error || '聚焦目标成员失败'),
      };
    } finally {
      if (!destroyed && reqSeq === focusSeq) {
        state.busy.focus = false;
        emit();
      }
    }
  }

  async function handleLoadMore(step = 100) {
    if (state.busy.loadMore) return;
    const normalizedStep = Number.isFinite(step) && step > 0 ? Math.floor(step) : 100;
    const navAtStart = selectSeq;
    const filterAtStart = filterSeq;
    const roomAtStart = state.snapshot?.selectedWorkspaceId ?? null;
    state.busy.loadMore = true;
    emit();
    try {
      const result = await bridge.request('chat.loadMore', { step: normalizedStep });
      if (destroyed) return;
      const navigationChanged = selectSeq !== navAtStart || filterSeq !== filterAtStart;
      const currentRoomId = state.snapshot?.selectedWorkspaceId ?? null;
      const roomChanged = state.snapshot != null && currentRoomId !== roomAtStart;
      if (result?.snapshot && typeof result.snapshot === 'object') {
        const candidateSnapshot = {
          ...result.snapshot,
          ...(Number.isFinite(result.mailboxLimit) ? { mailboxLimit: result.mailboxLimit } : {}),
          ...(typeof result.mailboxHasMore === 'boolean' ? { mailboxHasMore: result.mailboxHasMore } : {}),
          ...(typeof result.mailboxCappedAtMax === 'boolean' ? { mailboxCappedAtMax: result.mailboxCappedAtMax } : {}),
        };
        const sameSelectedRoom = !state.snapshot
          || (candidateSnapshot.selectedWorkspaceId ?? null) === currentRoomId;
        const canApply = !navigationChanged
          && !roomChanged
          && sameSelectedRoom
          && !isStrictlyOlderSnapshot(candidateSnapshot, state.snapshot);
        if (canApply) {
          applySnapshot(candidateSnapshot);
          state.notice = null;
        }
      } else if (state.snapshot && result && typeof result === 'object' && !navigationChanged && !roomChanged) {
        state.snapshot = {
          ...state.snapshot,
          ...(Number.isFinite(result.mailboxLimit) ? { mailboxLimit: result.mailboxLimit } : {}),
          ...(typeof result.mailboxHasMore === 'boolean' ? { mailboxHasMore: result.mailboxHasMore } : {}),
          ...(typeof result.mailboxCappedAtMax === 'boolean' ? { mailboxCappedAtMax: result.mailboxCappedAtMax } : {}),
        };
        state.notice = null;
      }
    } catch (error) {
      if (destroyed) return;
      if (
        selectSeq === navAtStart
        && filterSeq === filterAtStart
        && (state.snapshot?.selectedWorkspaceId ?? null) === roomAtStart
      ) {
        state.notice = {
          tone: 'error',
          kind: 'load-more-error',
          text: error instanceof Error ? error.message : String(error || '加载更早消息失败'),
        };
      }
    } finally {
      if (!destroyed) {
        state.busy.loadMore = false;
        emit();
      }
    }
  }

  function handleQuoteMessage(messageId) {
    const msgId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!msgId || isViewingUnassigned(state.snapshot)) return;
    const chatroom = resolveActiveChatroom(state.snapshot);
    if (!chatroom) return;
    const messages = Array.isArray(state.snapshot?.messages) ? state.snapshot.messages : [];
    const targetMsg = messages.find((m) => m && String(m.id) === msgId);
    if (!targetMsg) return;

    const { quote, defaultTarget } = buildQuoteRef(targetMsg, chatroom);
    if (!quote) return;

    if (defaultTarget) {
      state.pendingMentionHandle = defaultTarget.mentionHandle;
    }
    state.composer = {
      ...state.composer,
      quote,
      target: defaultTarget ?? state.composer.target,
      mentionOpen: false,
      mentionQuery: '',
      mentionActiveIndex: 0,
      mentionTrigger: null,
      sendError: null,
    };
    emit('composer');
  }

  async function handleSendMention() {
    if (state.busy.send) return;
    const chatroom = resolveActiveChatroom(state.snapshot);
    if (!chatroom || isViewingUnassigned(state.snapshot)) return;

    const draft = typeof state.composer.draft === 'string' ? state.composer.draft : '';
    if (detectBroadcastMention(draft)) {
      state.composer = {
        ...state.composer,
        safetyError: BROADCAST_BLOCK_MESSAGE,
      };
      emit('composer');
      return;
    }

    const target = state.composer.target;
    if (!target || !target.endpointId) {
      state.composer = {
        ...state.composer,
        mentionOpen: true,
        mentionQuery: '',
        mentionActiveIndex: 0,
        mentionTrigger: null,
        safetyError: '请先选择单个活跃成员（输入 @ 或点击 @ 成员）',
      };
      emit('composer');
      return;
    }

    const body = draft.trim();
    if (!body) {
      state.composer = {
        ...state.composer,
        safetyError: '请输入要发送的消息内容',
      };
      emit('composer');
      return;
    }

    const quote = state.composer.quote
      ? {
          messageId: state.composer.quote.messageId,
          senderMention: state.composer.quote.senderMention,
          excerpt: state.composer.quote.excerpt,
        }
      : null;

    state.busy.send = true;
    state.composer = {
      ...state.composer,
      mentionOpen: false,
      mentionQuery: '',
      mentionTrigger: null,
      safetyError: null,
      sendError: null,
    };
    emit();

    const defaultFallback = {
      canCopyDraft: true,
      canFocusTarget: Boolean(target.endpointId),
      targetEndpointId: target.endpointId,
      workspaceId: target.workspaceId ?? chatroom.id ?? null,
    };

    try {
      const payload = {
        chatroomId: chatroom.id,
        targetEndpointId: target.endpointId,
        expectedMemberId: target.memberId ?? null,
        expectedGen: target.gen ?? null,
        expectedOrcaSessionId: target.orcaSessionId ?? null,
        body,
      };
      if (quote) {
        payload.quote = quote;
      }

      const result = await bridge.request('chat.sendMention', payload, { timeoutMs: 45_000 });
      if (destroyed) return;

      if (!result || result.ok === false) {
        const errorMessage = (typeof result?.errorMessage === 'string' && result.errorMessage.trim())
          || (typeof result?.error === 'string' && result.error.trim())
          || '发送失败，草稿已保留，可复制草稿并跳转聚焦目标';
        const fallbackAction = result?.fallbackAction && typeof result.fallbackAction === 'object'
          ? {
              canCopyDraft: true,
              canFocusTarget: Boolean(result.fallbackAction.canFocusTarget && result.fallbackAction.targetEndpointId),
              targetEndpointId: result.fallbackAction.targetEndpointId || target.endpointId,
              workspaceId: result.fallbackAction.workspaceId ?? target.workspaceId ?? chatroom.id ?? null,
            }
          : defaultFallback;
        state.composer = {
          ...state.composer,
          sendError: {
            errorCode: result?.errorCode || 'send_failed',
            errorMessage,
            fallbackAction,
          },
        };
        return;
      }

      if (result.deliveryHeld === true && result.messageId) {
        state.deferredHeldMessageIds = {
          ...state.deferredHeldMessageIds,
          [String(result.messageId)]: true,
        };
      }

      state.composer = {
        ...state.composer,
        draft: '',
        quote: null,
        mentionOpen: false,
        mentionQuery: '',
        mentionActiveIndex: 0,
        mentionTrigger: null,
        safetyError: null,
        sendError: null,
      };

      if (result.snapshot && typeof result.snapshot === 'object' && !isStrictlyOlderSnapshot(result.snapshot, state.snapshot)) {
        applySnapshot(result.snapshot, { skipAutoMarkRead: true });
      }

      const warnings = Array.isArray(result.warnings)
        ? [...new Set(
            result.warnings
              .filter((item) => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean),
          )]
        : [];

      if (result.deliveryHeld === true) {
        const heldBaseText = '宿主已收下，暂缓唤醒（如终端繁忙或有未发输入），不会自动重发。';
        const extraWarnings = warnings.filter((item) => item !== heldBaseText && !heldBaseText.includes(item));
        state.notice = {
          tone: 'warn',
          kind: 'send-deferred-held',
          text: extraWarnings.length > 0 ? `${heldBaseText} ${extraWarnings.join(' ')}` : heldBaseText,
        };
      } else if (warnings.length > 0) {
        const rawLabel = (typeof result.targetMentionHandle === 'string' && result.targetMentionHandle.trim())
          || target.mentionHandle;
        const targetLabel = rawLabel.startsWith('@') ? rawLabel : `@${rawLabel}`;
        state.notice = {
          tone: 'warn',
          kind: 'send-ok-warn',
          text: `已安全发送给 ${targetLabel}：${warnings.join('；')}`,
        };
      } else {
        const rawLabel = (typeof result.targetMentionHandle === 'string' && result.targetMentionHandle.trim())
          || target.mentionHandle;
        const targetLabel = rawLabel.startsWith('@') ? rawLabel : `@${rawLabel}`;
        state.notice = {
          tone: 'done',
          kind: 'send-ok',
          text: `已安全发送给 ${targetLabel}`,
        };
      }
    } catch (error) {
      if (destroyed) return;
      const errorMessage = error instanceof Error ? error.message : String(error || '发送失败');
      state.composer = {
        ...state.composer,
        sendError: {
          errorCode: 'bridge_error',
          errorMessage,
          fallbackAction: defaultFallback,
        },
      };
    } finally {
      if (!destroyed) {
        state.busy.send = false;
        emit();
      }
    }
  }

  async function handleFallbackCopyAndFocus() {
    const draft = typeof state.composer.draft === 'string' ? state.composer.draft : '';
    const fallback = state.composer.sendError?.fallbackAction
      || (state.composer.target
        ? {
            canCopyDraft: true,
            canFocusTarget: Boolean(state.composer.target.endpointId),
            targetEndpointId: state.composer.target.endpointId,
            workspaceId: state.composer.target.workspaceId ?? null,
          }
        : null);

    let copyError = null;
    if (draft) {
      try {
        await clipboard.writeText(draft);
      } catch (error) {
        copyError = error instanceof Error ? error.message : String(error || '无法写入剪贴板');
      }
    }
    if (destroyed) return;

    if (fallback?.canFocusTarget && fallback.targetEndpointId) {
      await handleFocusMember(fallback.targetEndpointId, fallback.workspaceId ?? null);
      if (destroyed) return;
      if (copyError) {
        const focusText = state.notice?.text ? `；${state.notice.text}` : '';
        state.notice = {
          tone: 'error',
          kind: 'fallback-copy-error',
          text: `复制草稿失败（${copyError}）${focusText}`,
        };
      } else if (state.notice && state.notice.text) {
        state.notice = {
          ...state.notice,
          text: `已复制草稿；${state.notice.text}`,
        };
      } else {
        state.notice = {
          tone: 'done',
          kind: 'fallback-copy-focus-ok',
          text: '已复制草稿并跳转聚焦目标成员',
        };
      }
      emit();
      return;
    }

    if (copyError) {
      state.notice = {
        tone: 'error',
        kind: 'fallback-copy-error',
        text: `复制草稿失败：${copyError}`,
      };
    } else {
      state.notice = {
        tone: 'done',
        kind: 'fallback-copy-ok',
        text: '已复制草稿到剪贴板',
      };
    }
    emit();
  }

  async function handleCopyMessage(messageId) {
    const msgId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!msgId) return;
    const messages = Array.isArray(state.snapshot?.messages) ? state.snapshot.messages : [];
    const target = messages.find((m) => m && String(m.id) === msgId);
    const activeChatroom = resolveActiveChatroom(state.snapshot);
    const text = getCopyableMemberId(target, activeChatroom);
    if (!text) return;

    try {
      await clipboard.writeText(text);
      if (destroyed) return;
      clearCopyFeedbackTimer();
      const prevCopiedId = state.copiedMessageId;
      state.copiedMessageId = msgId;
      emit(prevCopiedId && prevCopiedId !== msgId && !String(prevCopiedId).startsWith('hover:')
        ? { type: 'messages', ids: [prevCopiedId, msgId] }
        : { type: 'message', id: msgId });
      copyFeedbackTimer = clock.setTimeout(() => {
        copyFeedbackTimer = null;
        if (!destroyed && state.copiedMessageId === msgId) {
          state.copiedMessageId = null;
          emit({ type: 'message', id: msgId });
        }
      }, 1800);
    } catch (error) {
      if (destroyed) return;
      state.notice = {
        tone: 'error',
        kind: 'copy-error',
        text: `复制失败：${error instanceof Error ? error.message : String(error || '无法写入剪贴板')}`,
      };
      emit('banners');
    }
  }

  async function handleCopyMemberId(endpointId, explicitCopyId = '') {
    const epId = typeof endpointId === 'string' ? endpointId.trim() : '';
    const activeChatroom = resolveActiveChatroom(state.snapshot);
    const member = epId && Array.isArray(activeChatroom?.members)
      ? activeChatroom.members.find((m) => m && m.endpointId === epId)
      : null;
    const text = (typeof explicitCopyId === 'string' && explicitCopyId.trim())
      || (member ? formatMemberFullHierarchyId(member, activeChatroom) : '');
    if (!text) return;

    const feedbackKey = epId ? `hover:${epId}` : 'hover:member';
    try {
      await clipboard.writeText(text);
      if (destroyed) return;
      clearCopyFeedbackTimer();
      state.copiedMessageId = feedbackKey;
      emit('hover-card');
      copyFeedbackTimer = clock.setTimeout(() => {
        copyFeedbackTimer = null;
        if (!destroyed && state.copiedMessageId === feedbackKey) {
          state.copiedMessageId = null;
          emit('hover-card');
        }
      }, 1800);
    } catch (error) {
      if (destroyed) return;
      state.notice = {
        tone: 'error',
        kind: 'copy-error',
        text: `复制失败：${error instanceof Error ? error.message : String(error || '无法写入剪贴板')}`,
      };
      emit('banners');
    }
  }

  async function dispatch(action) {
    if (destroyed || !action || typeof action.type !== 'string') return;
    switch (action.type) {
      case 'toggle-dropdown': {
        const hadOtherOverlay = state.orgTreeOpen || Boolean(state.hoveredMemberEndpointId);
        state.dropdownOpen = !state.dropdownOpen;
        if (state.dropdownOpen) {
          state.orgTreeOpen = false;
          state.hoveredMemberEndpointId = null;
        }
        emit(hadOtherOverlay ? 'full' : 'header');
        return;
      }
      case 'close-dropdown':
        if (state.dropdownOpen) {
          state.dropdownOpen = false;
          emit('header');
        }
        return;
      case 'toggle-org-tree':
        state.orgTreeOpen = !state.orgTreeOpen;
        if (state.orgTreeOpen) {
          state.dropdownOpen = false;
          state.hoveredMemberEndpointId = null;
        }
        emit('full');
        return;
      case 'close-org-tree':
        if (state.orgTreeOpen) {
          state.orgTreeOpen = false;
          emit('full');
        }
        return;
      case 'show-hover-card': {
        const endpointId = typeof action.endpointId === 'string' ? action.endpointId.trim() : '';
        if (!endpointId || state.orgTreeOpen || state.dropdownOpen) return;
        if (state.hoveredMemberEndpointId !== endpointId) {
          state.hoveredMemberEndpointId = endpointId;
          emit('hover-card');
        }
        return;
      }
      case 'hide-hover-card':
      case 'close-hover-card': {
        const targetId = typeof action.endpointId === 'string' ? action.endpointId.trim() : '';
        if (state.hoveredMemberEndpointId && (!targetId || state.hoveredMemberEndpointId === targetId)) {
          state.hoveredMemberEndpointId = null;
          emit('hover-card');
        }
        return;
      }
      case 'mention-member': {
        const endpointId = typeof action.endpointId === 'string' ? action.endpointId.trim() : '';
        const handle = typeof action.mentionHandle === 'string' ? action.mentionHandle.trim() : '';
        const hadOverlay = Boolean(state.hoveredMemberEndpointId || state.orgTreeOpen);
        state.hoveredMemberEndpointId = null;
        state.orgTreeOpen = false;
        const chatroom = resolveActiveChatroom(state.snapshot);
        const activeMember = endpointId ? findActiveMemberByEndpoint(chatroom, endpointId) : null;
        if (activeMember) {
          const target = toMentionTarget(activeMember, chatroom);
          state.pendingMentionHandle = target.mentionHandle;
          state.composer = {
            ...state.composer,
            target,
            mentionOpen: false,
            mentionQuery: '',
            mentionActiveIndex: 0,
            mentionTrigger: null,
            safetyError: detectBroadcastMention(state.composer.draft) ? BROADCAST_BLOCK_MESSAGE : null,
            sendError: null,
          };
        } else {
          if (handle) state.pendingMentionHandle = handle;
          state.composer = {
            ...state.composer,
            mentionOpen: true,
            mentionQuery: '',
            mentionActiveIndex: 0,
            mentionTrigger: null,
            safetyError: endpointId ? '该成员已退场或暂不可用，请从下方选择活跃成员' : state.composer.safetyError,
          };
        }
        emit(hadOverlay ? 'full' : 'composer');
        return;
      }
      case 'composer-input': {
        const text = typeof action.text === 'string' ? action.text : '';
        const cursorPos = typeof action.cursorPos === 'number' ? action.cursorPos : text.length;
        const broadcastBlocked = detectBroadcastMention(text);
        const trigger = broadcastBlocked ? null : extractMentionTrigger(text, cursorPos);
        state.composer = {
          ...state.composer,
          draft: text,
          mentionOpen: Boolean(trigger),
          mentionQuery: trigger ? trigger.query : '',
          mentionActiveIndex: 0,
          mentionTrigger: trigger,
          safetyError: broadcastBlocked ? BROADCAST_BLOCK_MESSAGE : null,
          sendError: null,
        };
        emit('composer');
        return;
      }
      case 'toggle-mention-popover': {
        const nextOpen = !state.composer.mentionOpen;
        state.composer = {
          ...state.composer,
          mentionOpen: nextOpen,
          mentionQuery: '',
          mentionActiveIndex: 0,
          mentionTrigger: null,
        };
        emit('composer');
        return;
      }
      case 'close-mention-popover': {
        if (state.composer.mentionOpen) {
          state.composer = {
            ...state.composer,
            mentionOpen: false,
            mentionQuery: '',
            mentionActiveIndex: 0,
            mentionTrigger: null,
          };
          emit('composer');
        }
        return;
      }
      case 'mention-nav': {
        if (!state.composer.mentionOpen) return;
        const chatroom = resolveActiveChatroom(state.snapshot);
        const options = getActiveMentionMembers(chatroom, state.composer.mentionQuery);
        if (options.length === 0) return;
        const delta = Number(action.delta || 0);
        const nextIdx = ((state.composer.mentionActiveIndex + delta) % options.length + options.length) % options.length;
        state.composer = {
          ...state.composer,
          mentionActiveIndex: nextIdx,
        };
        emit('composer');
        return;
      }
      case 'mention-confirm-active': {
        if (!state.composer.mentionOpen) return;
        const chatroom = resolveActiveChatroom(state.snapshot);
        const options = getActiveMentionMembers(chatroom, state.composer.mentionQuery);
        if (options.length === 0) return;
        const idx = ((state.composer.mentionActiveIndex % options.length) + options.length) % options.length;
        const chosen = options[idx];
        const target = toMentionTarget(chosen, chatroom);
        const nextDraft = state.composer.mentionTrigger
          ? stripMentionTrigger(state.composer.draft, state.composer.mentionTrigger)
          : state.composer.draft;
        state.pendingMentionHandle = target.mentionHandle;
        state.composer = {
          ...state.composer,
          draft: nextDraft,
          target,
          mentionOpen: false,
          mentionQuery: '',
          mentionActiveIndex: 0,
          mentionTrigger: null,
          safetyError: detectBroadcastMention(nextDraft) ? BROADCAST_BLOCK_MESSAGE : null,
          sendError: null,
        };
        emit('composer');
        return;
      }
      case 'pick-mention': {
        const endpointId = typeof action.endpointId === 'string' ? action.endpointId.trim() : '';
        const chatroom = resolveActiveChatroom(state.snapshot);
        const member = findActiveMemberByEndpoint(chatroom, endpointId);
        if (!member) return;
        const target = toMentionTarget(member, chatroom);
        const nextDraft = state.composer.mentionTrigger
          ? stripMentionTrigger(state.composer.draft, state.composer.mentionTrigger)
          : state.composer.draft;
        state.pendingMentionHandle = target.mentionHandle;
        state.composer = {
          ...state.composer,
          draft: nextDraft,
          target,
          mentionOpen: false,
          mentionQuery: '',
          mentionActiveIndex: 0,
          mentionTrigger: null,
          safetyError: detectBroadcastMention(nextDraft) ? BROADCAST_BLOCK_MESSAGE : null,
          sendError: null,
        };
        emit('composer');
        return;
      }
      case 'clear-mention-target': {
        if (state.composer.target) {
          state.composer = {
            ...state.composer,
            target: null,
            sendError: null,
          };
          emit('composer');
        }
        return;
      }
      case 'quote-message':
        handleQuoteMessage(action.messageId);
        return;
      case 'clear-quote': {
        if (state.composer.quote) {
          state.composer = {
            ...state.composer,
            quote: null,
          };
          emit('composer');
        }
        return;
      }
      case 'send-mention':
        await handleSendMention();
        return;
      case 'fallback-copy-focus':
        await handleFallbackCopyAndFocus();
        return;
      case 'toggle-retired-section':
        state.retiredSectionOpen = !state.retiredSectionOpen;
        emit('full');
        return;
      case 'toggle-envelope': {
        const msgId = typeof action.messageId === 'string' ? action.messageId.trim() : '';
        if (!msgId) return;
        state.expandedEnvelopes = {
          ...state.expandedEnvelopes,
          [msgId]: !state.expandedEnvelopes[msgId],
        };
        emit({ type: 'message', id: msgId });
        return;
      }
      case 'toggle-body': {
        const msgId = typeof action.messageId === 'string' ? action.messageId.trim() : '';
        if (!msgId) return;
        state.expandedBodies = {
          ...state.expandedBodies,
          [msgId]: !state.expandedBodies[msgId],
        };
        emit({ type: 'message', id: msgId });
        return;
      }
      case 'load-more':
        await handleLoadMore(action.step ?? 100);
        return;
      case 'copy-message':
        await handleCopyMessage(action.messageId);
        return;
      case 'copy-member-id':
        await handleCopyMemberId(action.endpointId, action.copyId);
        return;
      case 'focus-member':
        await handleFocusMember(action.endpointId, action.workspaceId ?? null);
        return;
      case 'select-workspace':
        await handleSelectWorkspace(action.workspaceId);
        return;
      case 'select-worktree':
        await handleSelectWorkspace(action.workspaceId, action.worktreeId);
        return;
      case 'set-worktree-filter':
        await handleSetWorktreeFilter(action.worktreeId ?? null);
        return;
      case 'set-member-filter': {
        const nextMember = typeof action.memberEndpointId === 'string' && action.memberEndpointId.trim()
          ? action.memberEndpointId.trim()
          : null;
        if (state.filters.memberEndpointId !== nextMember) {
          state.filters = { ...state.filters, memberEndpointId: nextMember };
          emit('filters');
        }
        return;
      }
      case 'set-keyword-filter': {
        const nextKeyword = typeof action.keyword === 'string' ? action.keyword : '';
        if (state.filters.keyword !== nextKeyword) {
          state.filters = { ...state.filters, keyword: nextKeyword };
          emit('filters');
        }
        return;
      }
      case 'toggle-important-filter': {
        const nextImportant = typeof action.enabled === 'boolean'
          ? action.enabled
          : !state.filters.importantOnly;
        state.filters = { ...state.filters, importantOnly: nextImportant };
        emit('filters');
        return;
      }
      case 'mark-read': {
        const targetRoomId = typeof action.chatroomId === 'string' && action.chatroomId.trim()
          ? action.chatroomId.trim()
          : (state.snapshot && !isViewingUnassigned(state.snapshot) ? state.snapshot.selectedWorkspaceId : null);
        if (!targetRoomId || targetRoomId === UNASSIGNED_CHATROOM_ID) return;
        const latestMsg = getLatestRoomMessage(state.snapshot, targetRoomId);
        const rawCreatedAt = typeof latestMsg?.createdAt === 'string' ? latestMsg.createdAt.trim() : '';
        await requestMarkRead(targetRoomId, {
          manual: true,
          lastReadMessageId: latestMsg?.id ? String(latestMsg.id) : null,
          lastReadAt: rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt)) ? rawCreatedAt : null,
        });
        return;
      }
      case 'clear-filters': {
        const hadWorktreeFilter = Boolean(state.snapshot?.selectedWorktreeId);
        state.filters = {
          memberEndpointId: null,
          keyword: '',
          importantOnly: false,
        };
        if (hadWorktreeFilter) {
          await handleSetWorktreeFilter(null);
        } else {
          emit('filters');
        }
        return;
      }
      case 'toggle-preview':
        state.dropdownOpen = false;
        await handleTogglePreview();
        return;
      case 'switch-main-to-selected':
        state.dropdownOpen = false;
        await handleSwitchMainToSelected();
        return;
      case 'recheck-cli':
        state.dropdownOpen = false;
        await handleRecheckCli();
        return;
      case 'dismiss-notice':
        if (state.notice) {
          state.notice = null;
          emit('banners');
        }
        return;
      case 'refresh-snapshot':
        state.dropdownOpen = false;
        await requestSnapshot(true);
        return;
      default:
        return;
    }
  }

  function ensureFilterAndMainRegions() {
    if (regionCache.messageFilters !== null && regionCache.mainBody !== null) return;
    const snapshot = state.snapshot;
    const unassignedMode = isViewingUnassigned(snapshot);
    const activeChatroom = resolveActiveChatroom(snapshot);
    const filteredResult = snapshot && snapshot.cli?.status === 'ready' && (unassignedMode || activeChatroom)
      ? filterTimelineMessages(snapshot, { activeChatroom, filters: state.filters })
      : null;
    if (regionCache.messageFilters === null) {
      regionCache.messageFilters = renderMessageFilterBar(state, filteredResult);
    }
    if (regionCache.mainBody === null) {
      const avatars = new Set();
      regionCache.mainBody = renderMainBody(state, { filteredResult, usedAvatars: avatars });
      regionCache.mainBodyAvatars = avatars;
    }
  }

  function getRegionRender(region, id = null) {
    if (region === 'composer') {
      if (regionCache.composer === null) {
        const avatars = new Set();
        regionCache.composer = renderComposerSlot(state, avatars);
        regionCache.composerAvatars = avatars;
      }
      return { html: regionCache.composer, usedAvatars: regionCache.composerAvatars };
    }
    if (region === 'hover-card') {
      const avatars = new Set();
      const html = renderHoverIdentityCard(state, avatars);
      return { html, usedAvatars: avatars };
    }
    if (region === 'header') {
      if (regionCache.header === null) regionCache.header = renderHeader(state);
      return { html: regionCache.header, usedAvatars: null };
    }
    if (region === 'worktree-filters') {
      if (regionCache.worktreeFilters === null) regionCache.worktreeFilters = renderWorktreeFilterBar(state);
      return { html: regionCache.worktreeFilters, usedAvatars: null };
    }
    if (region === 'banners') {
      if (regionCache.banners === null) regionCache.banners = renderBanners(state);
      return { html: regionCache.banners, usedAvatars: null };
    }
    if (region === 'member-strip') {
      if (regionCache.memberStrip === null) {
        const avatars = new Set();
        regionCache.memberStrip = renderMemberStripSlot(state, avatars);
        regionCache.memberStripAvatars = avatars;
      }
      return { html: regionCache.memberStrip, usedAvatars: regionCache.memberStripAvatars };
    }
    if (region === 'message-filters') {
      ensureFilterAndMainRegions();
      return { html: regionCache.messageFilters, usedAvatars: null };
    }
    if (region === 'chat-feed') {
      ensureFilterAndMainRegions();
      return { html: regionCache.mainBody, usedAvatars: regionCache.mainBodyAvatars };
    }
    if (region === 'message') {
      const avatars = new Set();
      const html = renderSingleMessage(state, id, avatars);
      return { html, usedAvatars: avatars };
    }
    return { html: getHtml(), usedAvatars: null };
  }

  function getHtml() {
    const header = getRegionRender('header').html;
    const worktreeFilters = getRegionRender('worktree-filters').html;
    const banners = getRegionRender('banners').html;
    const strip = getRegionRender('member-strip');
    const messageFilters = getRegionRender('message-filters').html;
    const mainBody = getRegionRender('chat-feed');
    const composer = getRegionRender('composer');
    const allAvatars = new Set();
    for (const set of [strip.usedAvatars, mainBody.usedAvatars, composer.usedAvatars]) {
      if (!set) continue;
      for (const key of set) allAvatars.add(key);
    }
    const spriteHtml = renderAvatarSpriteDefs(allAvatars);
    return `
    <section class="tc-pane" data-variant="B" data-panel="team-chat">
      ${spriteHtml}
      ${header}
      ${worktreeFilters}
      ${banners}
      ${strip.html}
      ${messageFilters}
      ${mainBody.html}
      ${composer.html}
    </section>
  `;
  }

  function getState() {
    return {
      loading: state.loading,
      loadError: state.loadError,
      snapshot: state.snapshot,
      dropdownOpen: state.dropdownOpen,
      orgTreeOpen: state.orgTreeOpen,
      retiredSectionOpen: state.retiredSectionOpen,
      hoveredMemberEndpointId: state.hoveredMemberEndpointId,
      pendingMentionHandle: state.pendingMentionHandle,
      expandedEnvelopes: { ...state.expandedEnvelopes },
      expandedBodies: { ...state.expandedBodies },
      copiedMessageId: state.copiedMessageId,
      filters: { ...state.filters },
      composer: {
        ...state.composer,
        target: state.composer.target ? { ...state.composer.target } : null,
        quote: state.composer.quote ? { ...state.composer.quote } : null,
        sendError: state.composer.sendError
          ? {
              ...state.composer.sendError,
              fallbackAction: state.composer.sendError.fallbackAction
                ? { ...state.composer.sendError.fallbackAction }
                : null,
            }
          : null,
      },
      notice: state.notice,
      theme: state.theme,
      busy: { ...state.busy },
    };
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    mount,
    destroy,
    dispatch,
    setVisible,
    getHtml,
    getRegionRender,
    getState,
    subscribe,
  };
}

/**
 * Mounts Team Chat panel onto a DOM root element with delegated event handling,
 * theme syncing, and visibility backoff notifications to the worker.
 */
export function mountPanelToDom({
  root,
  bridge,
  doc = globalThis.document,
  clock = createDefaultClock(),
  clipboard = createDefaultClipboard(doc),
  reconcileIntervalMs = null,
}) {
  const panel = createTeamChatPanel({ bridge, clock, clipboard, reconcileIntervalMs });
  if (doc?.visibilityState === 'hidden') {
    panel.setVisible(false);
  }

  let hoverHideTimer = null;
  let restoringFocus = false;
  let composing = false;
  let pendingRenderAfterCompose = false;

  function clearHoverHideTimer() {
    if (hoverHideTimer !== null) {
      clock.clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
  }

  function scheduleHoverHide() {
    clearHoverHideTimer();
    hoverHideTimer = clock.setTimeout(() => {
      hoverHideTimer = null;
      void panel.dispatch({ type: 'hide-hover-card' });
    }, 140);
  }

  function captureDomPreservation() {
    if (typeof root.querySelector !== 'function') return null;
    const feed = root.querySelector('.tc-feed-scroll');
    const strip = root.querySelector('.strip-avatars');
    const orgScroll = root.querySelector('.overlay-org-scroll');
    const active = doc?.activeElement;
    const activeAttr = (name) => (active && typeof active.getAttribute === 'function' ? active.getAttribute(name) : null);
    const activeStripEndpoint = activeAttr('data-avatar-surface') === 'strip'
      ? activeAttr('data-endpoint-id')
      : null;
    let activeFieldSelector = null;
    if (activeAttr('data-filter-input') === 'keyword') {
      activeFieldSelector = '[data-filter-input="keyword"]';
    } else if (activeAttr('data-filter-select') === 'member') {
      activeFieldSelector = '[data-filter-select="member"]';
    } else if (activeAttr('data-composer-input') === 'body') {
      activeFieldSelector = '[data-composer-input="body"]';
    }
    const selectionStart = activeFieldSelector && typeof active?.selectionStart === 'number' ? active.selectionStart : null;
    const selectionEnd = activeFieldSelector && typeof active?.selectionEnd === 'number' ? active.selectionEnd : null;
    const selectionDirection = activeFieldSelector && typeof active?.selectionDirection === 'string' ? active.selectionDirection : null;

    return {
      feedTop: feed ? feed.scrollTop : null,
      stripLeft: strip ? strip.scrollLeft : null,
      orgTop: orgScroll ? orgScroll.scrollTop : null,
      activeStripEndpoint,
      activeFieldSelector,
      selectionStart,
      selectionEnd,
      selectionDirection,
    };
  }

  function restoreDomPreservation(saved) {
    if (!saved || typeof root.querySelector !== 'function') return;
    if (saved.feedTop !== null) {
      const feed = root.querySelector('.tc-feed-scroll');
      if (feed) feed.scrollTop = saved.feedTop;
    }
    if (saved.stripLeft !== null) {
      const strip = root.querySelector('.strip-avatars');
      if (strip) strip.scrollLeft = saved.stripLeft;
    }
    if (saved.orgTop !== null) {
      const orgScroll = root.querySelector('.overlay-org-scroll');
      if (orgScroll) orgScroll.scrollTop = saved.orgTop;
    }
    if (saved.activeFieldSelector) {
      const fieldEl = root.querySelector(saved.activeFieldSelector);
      if (fieldEl && typeof fieldEl.focus === 'function') {
        restoringFocus = true;
        try {
          fieldEl.focus({ preventScroll: true });
          if (saved.selectionStart !== null && typeof fieldEl.setSelectionRange === 'function') {
            const len = typeof fieldEl.value === 'string' ? fieldEl.value.length : 0;
            const start = Math.max(0, Math.min(len, saved.selectionStart));
            const end = saved.selectionEnd !== null ? Math.max(start, Math.min(len, saved.selectionEnd)) : start;
            fieldEl.setSelectionRange(start, end, saved.selectionDirection || undefined);
          }
        } finally {
          restoringFocus = false;
        }
      }
      return;
    }
    if (saved.activeStripEndpoint) {
      const buttons = root.querySelectorAll?.('[data-avatar-surface="strip"]');
      if (buttons) {
        for (const btn of buttons) {
          if (btn.getAttribute?.('data-endpoint-id') === saved.activeStripEndpoint && typeof btn.focus === 'function') {
            restoringFocus = true;
            try {
              btn.focus({ preventScroll: true });
            } finally {
              restoringFocus = false;
            }
            break;
          }
        }
      }
    }
  }

  function focusComposerInput() {
    if (typeof root.querySelector !== 'function') return;
    const inputEl = root.querySelector('[data-composer-input="body"]');
    if (inputEl && typeof inputEl.focus === 'function') {
      restoringFocus = true;
      try {
        inputEl.focus({ preventScroll: true });
        if (typeof inputEl.setSelectionRange === 'function' && typeof inputEl.value === 'string') {
          const end = inputEl.value.length;
          inputEl.setSelectionRange(end, end);
        }
      } finally {
        restoringFocus = false;
      }
    }
  }

  let lastChangeHint = 'full';
  const renderedRegionHtml = new Map();
  const renderedMessageHtml = new Map();
  const installedSpriteKeys = new Set();

  function canPatchDom() {
    return Boolean(
      typeof root.querySelector === 'function'
      && typeof doc?.createElement === 'function'
      && root.querySelector('[data-panel="team-chat"]'),
    );
  }

  function parseSingleElement(html) {
    const trimmed = typeof html === 'string' ? html.trim() : '';
    if (!trimmed) return null;
    const container = doc.createElement('div');
    container.innerHTML = trimmed;
    return container.firstElementChild || null;
  }

  function syncSpriteSymbols(usedAvatars) {
    void usedAvatars;
  }

  function patchComposerInPlace(composerHtml, usedAvatars) {
    syncSpriteSymbols(usedAvatars);
    if (renderedRegionHtml.get('composer') === composerHtml) return true;
    const current = root.querySelector('[data-region="composer"]');
    const nextEl = parseSingleElement(composerHtml);
    if (!current || !nextEl) return false;

    const currentMode = current.getAttribute?.('data-composer-mode');
    const nextMode = nextEl.getAttribute?.('data-composer-mode');
    if (currentMode === 'active' && nextMode === 'active') {
      const currentInput = current.querySelector?.('[data-composer-input="body"]');
      const nextInput = nextEl.querySelector?.('[data-composer-input="body"]');
      if (currentInput && nextInput && typeof current.insertBefore === 'function') {
        // Patch optional regions BEFORE the textarea without ever detaching or blurring the focused textarea!
        const syncSlot = (selector) => {
          const oldNode = current.querySelector?.(selector) ?? null;
          const newNode = nextEl.querySelector?.(selector) ?? null;
          if (!oldNode && !newNode) return;
          if (oldNode && !newNode) {
            oldNode.remove?.();
          } else if (!oldNode && newNode) {
            current.insertBefore(newNode, currentInput);
          } else if (oldNode.outerHTML !== newNode.outerHTML) {
            oldNode.replaceWith?.(newNode);
          }
        };
        syncSlot('[data-region="mention-popover"]');
        syncSlot('[data-region="composer-quote"]');
        syncSlot('[data-region="selected-target"]');
        syncSlot('[data-region="composer-safety-alert"]');
        syncSlot('[data-region="composer-send-error"]');

        const nextDraft = nextInput.value ?? nextInput.textContent ?? '';
        if (currentInput.value !== nextDraft) {
          currentInput.value = nextDraft;
        }
        const nextPlaceholder = nextInput.getAttribute?.('placeholder') ?? '';
        if (currentInput.getAttribute?.('placeholder') !== nextPlaceholder) {
          currentInput.setAttribute?.('placeholder', nextPlaceholder);
        }
        const nextDisabled = nextInput.hasAttribute?.('disabled') ?? false;
        if (Boolean(currentInput.disabled) !== nextDisabled) {
          currentInput.disabled = nextDisabled;
        }

        const currentFooter = current.querySelector?.('.composer-footer');
        const nextFooter = nextEl.querySelector?.('.composer-footer');
        if (currentFooter && nextFooter && currentFooter.outerHTML !== nextFooter.outerHTML) {
          currentFooter.replaceWith?.(nextFooter);
        }
        renderedRegionHtml.set('composer', composerHtml);
        return true;
      }
    }

    if (typeof current.replaceWith === 'function') {
      current.replaceWith(nextEl);
      renderedRegionHtml.set('composer', composerHtml);
      return true;
    }
    return false;
  }

  function patchHoverCardInPlace(hoverHtml, usedAvatars) {
    syncSpriteSymbols(usedAvatars);
    const strip = root.querySelector('[data-region="member-strip"]');
    if (!strip) return false;
    const existing = strip.querySelector?.('[data-region="member-hover-card"]') ?? null;
    const nextEl = parseSingleElement(hoverHtml);
    if (!existing && !nextEl) return true;
    if (existing && !nextEl) {
      existing.remove?.();
      return true;
    }
    if (!existing && nextEl) {
      if (typeof strip.appendChild !== 'function') return false;
      strip.appendChild(nextEl);
      return true;
    }
    if (existing.outerHTML !== nextEl.outerHTML && typeof existing.replaceWith === 'function') {
      existing.replaceWith(nextEl);
    }
    return true;
  }

  function patchSingleMessageInPlace(messageId) {
    const { html, usedAvatars } = panel.getRegionRender('message', messageId);
    if (!html) return false;
    syncSpriteSymbols(usedAvatars);
    const list = root.querySelector('[data-region="message-timeline"] .msg-list');
    if (!list || typeof list.querySelectorAll !== 'function') return false;
    let existing = null;
    for (const child of list.querySelectorAll('article[data-message-id]')) {
      if (child.getAttribute?.('data-message-id') === String(messageId)) {
        existing = child;
        break;
      }
    }
    if (!existing || typeof existing.replaceWith !== 'function') return false;
    const nextEl = parseSingleElement(html);
    if (!nextEl) return false;
    existing.replaceWith(nextEl);
    renderedMessageHtml.set(String(messageId), html);
    return true;
  }

  function reconcileMsgList(existingFeed, nextFeed) {
    const oldList = existingFeed.querySelector?.('.msg-list');
    const newList = nextFeed.querySelector?.('.msg-list');
    if (!oldList || !newList || typeof oldList.insertBefore !== 'function') return false;

    const oldOverlay = existingFeed.querySelector?.('[data-region="org-overlay"]');
    const newOverlay = nextFeed.querySelector?.('[data-region="org-overlay"]');
    if (oldOverlay && !newOverlay) oldOverlay.remove?.();
    else if (!oldOverlay && newOverlay) existingFeed.insertBefore(newOverlay, existingFeed.firstChild);
    else if (oldOverlay && newOverlay && oldOverlay.outerHTML !== newOverlay.outerHTML) oldOverlay.replaceWith?.(newOverlay);

    const oldTimeline = existingFeed.querySelector?.('[data-region="message-timeline"]');
    const newTimeline = nextFeed.querySelector?.('[data-region="message-timeline"]');
    if (!oldTimeline || !newTimeline) return false;
    const oldMode = oldTimeline.getAttribute?.('data-view-mode');
    const newMode = newTimeline.getAttribute?.('data-view-mode');
    if (oldMode !== newMode) return false;

    const syncTimelineHeader = (selector) => {
      const o = oldTimeline.querySelector?.(selector);
      const n = newTimeline.querySelector?.(selector);
      if (o && !n) o.remove?.();
      else if (!o && n) oldTimeline.insertBefore(n, oldList);
      else if (o && n && o.outerHTML !== n.outerHTML) o.replaceWith?.(n);
    };
    syncTimelineHeader('[data-region="unassigned-banner"]');
    syncTimelineHeader('.timeline-history-bar');

    const existingById = new Map();
    for (const el of [...(oldList.children || [])]) {
      const id = el.getAttribute?.('data-message-id');
      if (id) existingById.set(id, el);
    }

    const nextIds = new Set();
    const nextChildren = [...(newList.children || [])];
    let cursor = oldList.firstElementChild;
    for (const nextChild of nextChildren) {
      const id = nextChild.getAttribute?.('data-message-id');
      if (!id) return false;
      nextIds.add(id);
      const nextHtml = nextChild.outerHTML;
      const existing = existingById.get(id);
      if (existing) {
        if (renderedMessageHtml.get(id) !== nextHtml) {
          existing.replaceWith?.(nextChild);
          renderedMessageHtml.set(id, nextHtml);
          cursor = nextChild.nextElementSibling;
        } else {
          if (existing !== cursor) {
            oldList.insertBefore(existing, cursor);
          } else {
            cursor = existing.nextElementSibling;
          }
        }
      } else {
        oldList.insertBefore(nextChild, cursor);
        renderedMessageHtml.set(id, nextHtml);
      }
    }
    for (const [id, el] of existingById) {
      if (!nextIds.has(id)) {
        el.remove?.();
        renderedMessageHtml.delete(id);
      }
    }
    return true;
  }

  function patchFilterBarInPlace(filterHtml) {
    if (renderedRegionHtml.get('message-filters') === filterHtml) return true;
    const current = root.querySelector('[data-region="message-filters"]');
    const nextEl = parseSingleElement(filterHtml);
    if (!current || !nextEl) return false;

    const currentInput = current.querySelector?.('[data-filter-input="keyword"]');
    const nextInput = nextEl.querySelector?.('[data-filter-input="keyword"]');
    if (currentInput && nextInput) {
      const nextVal = nextInput.getAttribute?.('value') ?? '';
      if (currentInput.value !== nextVal) currentInput.value = nextVal;
      const oldBtn = current.querySelector?.('[data-action="toggle-important-filter"]');
      const newBtn = nextEl.querySelector?.('[data-action="toggle-important-filter"]');
      if (oldBtn && newBtn && oldBtn.outerHTML !== newBtn.outerHTML) oldBtn.replaceWith?.(newBtn);
      const oldSub = current.querySelector?.('.filter-row-sub');
      const newSub = nextEl.querySelector?.('.filter-row-sub');
      if (oldSub && newSub && oldSub.outerHTML !== newSub.outerHTML) oldSub.replaceWith?.(newSub);
      renderedRegionHtml.set('message-filters', filterHtml);
      return true;
    }
    if (typeof current.replaceWith === 'function') {
      current.replaceWith(nextEl);
      renderedRegionHtml.set('message-filters', filterHtml);
      return true;
    }
    return false;
  }

  function fullRender() {
    const saved = captureDomPreservation();
    const html = panel.getHtml();
    root.innerHTML = html;
    renderedRegionHtml.clear();
    renderedMessageHtml.clear();
    installedSpriteKeys.clear();
    if (typeof root.querySelectorAll === 'function') {
      for (const sym of root.querySelectorAll('[data-region="avatar-sprite"] symbol[id]')) {
        const id = sym.getAttribute?.('id') || '';
        const match = id.match(/^tc-av-([^-]+)-(.+)$/);
        if (match) installedSpriteKeys.add(`${match[1]}:${match[2]}`);
      }
      for (const art of root.querySelectorAll('[data-region="message-timeline"] .msg-list article[data-message-id]')) {
        const id = art.getAttribute?.('data-message-id');
        if (id) renderedMessageHtml.set(id, art.outerHTML);
      }
    }
    renderedRegionHtml.set('header', panel.getRegionRender('header').html);
    renderedRegionHtml.set('worktree-filters', panel.getRegionRender('worktree-filters').html);
    renderedRegionHtml.set('banners', panel.getRegionRender('banners').html);
    renderedRegionHtml.set('member-strip', panel.getRegionRender('member-strip').html);
    renderedRegionHtml.set('message-filters', panel.getRegionRender('message-filters').html);
    renderedRegionHtml.set('chat-feed', panel.getRegionRender('chat-feed').html);
    renderedRegionHtml.set('composer', panel.getRegionRender('composer').html);
    restoreDomPreservation(saved);
  }

  function tryPatchFullInPlace() {
    const headerR = panel.getRegionRender('header');
    const wtR = panel.getRegionRender('worktree-filters');
    const bannersR = panel.getRegionRender('banners');
    const stripR = panel.getRegionRender('member-strip');
    const filtersR = panel.getRegionRender('message-filters');
    const feedR = panel.getRegionRender('chat-feed');
    const composerR = panel.getRegionRender('composer');

    // Require matching optional top-level region presence; structural mode changes do fullRender().
    const hasWtDom = Boolean(root.querySelector('[data-region="worktree-filters"]'));
    const hasWtNext = Boolean(wtR.html.trim());
    const hasStripDom = Boolean(root.querySelector('[data-region="member-strip"]'));
    const hasStripNext = Boolean(stripR.html.trim());
    const hasFiltersDom = Boolean(root.querySelector('[data-region="message-filters"]'));
    const hasFiltersNext = Boolean(filtersR.html.trim());
    if (hasWtDom !== hasWtNext || hasStripDom !== hasStripNext || hasFiltersDom !== hasFiltersNext) {
      return false;
    }

    syncSpriteSymbols(stripR.usedAvatars);
    syncSpriteSymbols(feedR.usedAvatars);
    syncSpriteSymbols(composerR.usedAvatars);

    const replaceSimple = (key, selector, html) => {
      if (renderedRegionHtml.get(key) === html) return true;
      const el = root.querySelector(selector);
      const next = parseSingleElement(html);
      if (!el || !next || typeof el.replaceWith !== 'function') return false;
      el.replaceWith(next);
      renderedRegionHtml.set(key, html);
      return true;
    };

    if (!replaceSimple('header', '[data-region="header"]', headerR.html)) return false;
    if (hasWtNext && !replaceSimple('worktree-filters', '[data-region="worktree-filters"]', wtR.html)) return false;
    if (!replaceSimple('banners', '[data-region="banners"]', bannersR.html)) return false;
    if (hasStripNext && !replaceSimple('member-strip', '[data-region="member-strip"]', stripR.html)) return false;
    if (hasFiltersNext && !patchFilterBarInPlace(filtersR.html)) return false;

    if (renderedRegionHtml.get('chat-feed') !== feedR.html) {
      const existingFeed = root.querySelector('[data-region="chat-feed"]');
      const nextFeed = parseSingleElement(feedR.html);
      if (!existingFeed || !nextFeed) return false;
      if (!reconcileMsgList(existingFeed, nextFeed)) {
        if (typeof existingFeed.replaceWith !== 'function') return false;
        const saved = captureDomPreservation();
        existingFeed.replaceWith(nextFeed);
        renderedMessageHtml.clear();
        if (typeof root.querySelectorAll === 'function') {
          for (const art of root.querySelectorAll('[data-region="message-timeline"] .msg-list article[data-message-id]')) {
            const id = art.getAttribute?.('data-message-id');
            if (id) renderedMessageHtml.set(id, art.outerHTML);
          }
        }
        restoreDomPreservation(saved);
      }
      renderedRegionHtml.set('chat-feed', feedR.html);
    }

    if (!patchComposerInPlace(composerR.html, composerR.usedAvatars)) return false;
    return true;
  }

  function render(change = lastChangeHint) {
    if (composing) {
      pendingRenderAfterCompose = true;
      lastChangeHint = 'full';
      return;
    }
    pendingRenderAfterCompose = false;

    if (!canPatchDom()) {
      fullRender();
      return;
    }

    if (change === 'composer') {
      const { html, usedAvatars } = panel.getRegionRender('composer');
      if (patchComposerInPlace(html, usedAvatars)) return;
    } else if (change === 'hover-card') {
      const { html, usedAvatars } = panel.getRegionRender('hover-card');
      if (patchHoverCardInPlace(html, usedAvatars)) return;
    } else if (change === 'banners') {
      const { html } = panel.getRegionRender('banners');
      const el = root.querySelector('[data-region="banners"]');
      const next = parseSingleElement(html);
      if (el && next && typeof el.replaceWith === 'function') {
        if (renderedRegionHtml.get('banners') !== html) {
          el.replaceWith(next);
          renderedRegionHtml.set('banners', html);
        }
        return;
      }
    } else if (change === 'header') {
      const { html } = panel.getRegionRender('header');
      const el = root.querySelector('[data-region="header"]');
      const next = parseSingleElement(html);
      if (el && next && typeof el.replaceWith === 'function') {
        if (renderedRegionHtml.get('header') !== html) {
          el.replaceWith(next);
          renderedRegionHtml.set('header', html);
        }
        return;
      }
    } else if (change && typeof change === 'object' && change.type === 'message') {
      if (patchSingleMessageInPlace(change.id)) return;
    } else if (change && typeof change === 'object' && change.type === 'messages') {
      if (change.ids.every((id) => patchSingleMessageInPlace(id))) return;
    } else if (change === 'filters') {
      const filterRender = panel.getRegionRender('message-filters');
      const feedRender = panel.getRegionRender('chat-feed');
      syncSpriteSymbols(feedRender.usedAvatars);
      if (patchFilterBarInPlace(filterRender.html)) {
        const existingFeed = root.querySelector('[data-region="chat-feed"]');
        const nextFeed = parseSingleElement(feedRender.html);
        if (existingFeed && nextFeed) {
          if (reconcileMsgList(existingFeed, nextFeed)) {
            renderedRegionHtml.set('chat-feed', feedRender.html);
            return;
          }
          if (typeof existingFeed.replaceWith === 'function') {
            const saved = captureDomPreservation();
            existingFeed.replaceWith(nextFeed);
            renderedRegionHtml.set('chat-feed', feedRender.html);
            restoreDomPreservation(saved);
            return;
          }
        }
      }
    } else if (change === 'full') {
      if (tryPatchFullInPlace()) return;
    }

    fullRender();
  }

  function applyTheme(colorScheme) {
    if (doc?.documentElement?.dataset && (colorScheme === 'light' || colorScheme === 'dark')) {
      doc.documentElement.dataset.tcTheme = colorScheme;
    }
  }

  let lastTheme = null;
  const unsubRender = panel.subscribe((change) => {
    lastChangeHint = change ?? 'full';
    const nextTheme = panel.getState().theme;
    if (nextTheme && nextTheme !== lastTheme) {
      lastTheme = nextTheme;
      applyTheme(nextTheme);
    }
    render(lastChangeHint);
  });

  function handleRootClick(event) {
    const target = event?.target;
    const actionEl = target && typeof target.closest === 'function'
      ? target.closest('[data-action]')
      : null;

    const currentState = panel.getState();

    if (!actionEl) {
      const insideMenu = target && typeof target.closest === 'function'
        ? target.closest('.ws-select-wrap')
        : null;
      const insideOrg = target && typeof target.closest === 'function'
        ? target.closest('.overlay-org-panel') || target.closest('.strip-expand-btn')
        : null;
      const insideHover = target && typeof target.closest === 'function'
        ? target.closest('.member-hover-card') || target.closest('.strip-item')
        : null;
      const insideComposer = target && typeof target.closest === 'function'
        ? target.closest('.tc-composer')
        : null;
      if (!insideMenu && currentState.dropdownOpen) {
        void panel.dispatch({ type: 'close-dropdown' });
      }
      if (!insideOrg && currentState.orgTreeOpen) {
        void panel.dispatch({ type: 'close-org-tree' });
      }
      if (!insideHover && currentState.hoveredMemberEndpointId) {
        clearHoverHideTimer();
        void panel.dispatch({ type: 'close-hover-card' });
      }
      if (!insideComposer && currentState.composer?.mentionOpen) {
        void panel.dispatch({ type: 'close-mention-popover' });
      }
      return;
    }

    const action = actionEl.dataset?.action || actionEl.getAttribute?.('data-action');
    if (!action) return;

    if (
      currentState.orgTreeOpen
      && action !== 'toggle-org-tree'
      && action !== 'close-org-tree'
      && action !== 'toggle-retired-section'
      && action !== 'set-worktree-filter'
    ) {
      void panel.dispatch({ type: 'close-org-tree' });
    }

    if (action === 'toggle-envelope') {
      const messageId = actionEl.dataset?.messageId || actionEl.getAttribute?.('data-message-id');
      void panel.dispatch({ type: 'toggle-envelope', messageId });
      return;
    }

    if (action === 'toggle-body') {
      const messageId = actionEl.dataset?.messageId || actionEl.getAttribute?.('data-message-id');
      void panel.dispatch({ type: 'toggle-body', messageId });
      return;
    }

    if (action === 'copy-message') {
      const messageId = actionEl.dataset?.messageId || actionEl.getAttribute?.('data-message-id');
      void panel.dispatch({ type: 'copy-message', messageId });
      return;
    }

    if (action === 'copy-member-id') {
      const endpointId = actionEl.dataset?.endpointId || actionEl.getAttribute?.('data-endpoint-id') || '';
      const copyId = actionEl.dataset?.copyId || actionEl.getAttribute?.('data-copy-id') || '';
      void panel.dispatch({ type: 'copy-member-id', endpointId, copyId });
      return;
    }

    if (action === 'quote-message') {
      const messageId = actionEl.dataset?.messageId || actionEl.getAttribute?.('data-message-id');
      void panel.dispatch({ type: 'quote-message', messageId });
      focusComposerInput();
      return;
    }

    if (action === 'pick-mention') {
      const endpointId = actionEl.dataset?.endpointId || actionEl.getAttribute?.('data-endpoint-id');
      const mentionHandle = actionEl.dataset?.mentionHandle || actionEl.getAttribute?.('data-mention-handle') || '';
      void panel.dispatch({ type: 'pick-mention', endpointId, mentionHandle });
      focusComposerInput();
      return;
    }

    if (action === 'focus-member') {
      const endpointId = actionEl.dataset?.endpointId || actionEl.getAttribute?.('data-endpoint-id');
      const workspaceId = actionEl.dataset?.workspaceId || actionEl.getAttribute?.('data-workspace-id') || null;
      void panel.dispatch({ type: 'focus-member', endpointId, workspaceId });
      return;
    }

    if (action === 'mention-member') {
      const endpointId = actionEl.dataset?.endpointId || actionEl.getAttribute?.('data-endpoint-id');
      const mentionHandle = actionEl.dataset?.mentionHandle || actionEl.getAttribute?.('data-mention-handle') || '';
      void panel.dispatch({ type: 'mention-member', endpointId, mentionHandle });
      focusComposerInput();
      return;
    }

    if (action === 'select-workspace') {
      const workspaceId = actionEl.dataset?.workspaceId || actionEl.getAttribute?.('data-workspace-id');
      void panel.dispatch({ type: 'select-workspace', workspaceId });
      return;
    }

    if (action === 'select-worktree') {
      const workspaceId = actionEl.dataset?.workspaceId || actionEl.getAttribute?.('data-workspace-id');
      const worktreeId = actionEl.dataset?.worktreeId || actionEl.getAttribute?.('data-worktree-id');
      void panel.dispatch({ type: 'select-worktree', workspaceId, worktreeId });
      return;
    }

    if (action === 'mark-read') {
      const chatroomId = actionEl.dataset?.chatroomId || actionEl.getAttribute?.('data-chatroom-id') || null;
      void panel.dispatch({ type: 'mark-read', chatroomId });
      return;
    }

    if (action === 'set-worktree-filter') {
      const rawId = actionEl.dataset?.worktreeId ?? actionEl.getAttribute?.('data-worktree-id') ?? '';
      void panel.dispatch({ type: 'set-worktree-filter', worktreeId: rawId || null });
      return;
    }

    void panel.dispatch({ type: action });
  }

  function isInsideHoverZone(el) {
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(
      el.closest('.member-hover-card')
        || el.closest('[data-avatar-surface="strip"]')
        || el.closest('.strip-item'),
    );
  }

  function handleHoverEnter(event) {
    if (restoringFocus) return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.member-hover-card')) {
      clearHoverHideTimer();
      return;
    }
    const stripBtn = target.closest('[data-avatar-surface="strip"]');
    if (!stripBtn) return;
    clearHoverHideTimer();
    const endpointId = stripBtn.dataset?.endpointId || stripBtn.getAttribute?.('data-endpoint-id');
    if (endpointId) {
      void panel.dispatch({ type: 'show-hover-card', endpointId });
    }
  }

  function handleHoverLeave(event) {
    if (restoringFocus) return;
    const target = event?.target;
    if (!isInsideHoverZone(target)) return;
    const related = event?.relatedTarget;
    if (isInsideHoverZone(related)) {
      clearHoverHideTimer();
      return;
    }
    if (panel.getState().hoveredMemberEndpointId) {
      scheduleHoverHide();
    }
  }

  function syncFieldInput(el) {
    if (!el || typeof el.closest !== 'function') return;
    const filterInput = el.closest('[data-filter-input]');
    if (filterInput) {
      const field = filterInput.dataset?.filterInput || filterInput.getAttribute?.('data-filter-input');
      if (field === 'keyword') {
        void panel.dispatch({ type: 'set-keyword-filter', keyword: String(filterInput.value ?? '') });
      }
      return;
    }
    const composerInput = el.closest('[data-composer-input]');
    if (composerInput) {
      const field = composerInput.dataset?.composerInput || composerInput.getAttribute?.('data-composer-input');
      if (field === 'body') {
        const text = String(composerInput.value ?? '');
        const cursorPos = typeof composerInput.selectionStart === 'number' ? composerInput.selectionStart : text.length;
        void panel.dispatch({ type: 'composer-input', text, cursorPos });
      }
    }
  }

  function handleRootInput(event) {
    if (composing || event?.isComposing) return;
    syncFieldInput(event?.target);
  }

  function handleRootChange(event) {
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    const memberSelect = target.closest('[data-filter-select]');
    if (memberSelect) {
      const field = memberSelect.dataset?.filterSelect || memberSelect.getAttribute?.('data-filter-select');
      if (field === 'member') {
        const value = String(memberSelect.value ?? '').trim();
        void panel.dispatch({ type: 'set-member-filter', memberEndpointId: value || null });
      }
    }
  }

  function handleRootKeydown(event) {
    if (composing || event?.isComposing) return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    const composerInput = target.closest('[data-composer-input="body"]') || target.closest('[data-composer-input]');
    if (!composerInput) return;

    const currentState = panel.getState();
    if (currentState.composer?.mentionOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault?.();
        void panel.dispatch({ type: 'mention-nav', delta: 1 });
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault?.();
        void panel.dispatch({ type: 'mention-nav', delta: -1 });
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault?.();
        void panel.dispatch({ type: 'mention-confirm-active' });
        focusComposerInput();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault?.();
        void panel.dispatch({ type: 'close-mention-popover' });
        return;
      }
    }

    if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
      event.preventDefault?.();
      void panel.dispatch({ type: 'send-mention' });
    }
  }

  function handleCompositionStart() {
    composing = true;
  }

  function handleCompositionEnd(event) {
    composing = false;
    syncFieldInput(event?.target);
    if (pendingRenderAfterCompose) {
      render();
    }
  }

  function handleKeydown(event) {
    if (event?.key !== 'Escape') return;
    const currentState = panel.getState();
    if (currentState.dropdownOpen) {
      void panel.dispatch({ type: 'close-dropdown' });
    }
    if (currentState.orgTreeOpen) {
      void panel.dispatch({ type: 'close-org-tree' });
    }
    if (currentState.hoveredMemberEndpointId) {
      clearHoverHideTimer();
      void panel.dispatch({ type: 'close-hover-card' });
    }
    if (currentState.composer?.mentionOpen) {
      void panel.dispatch({ type: 'close-mention-popover' });
    }
  }

  function reportVisibility(visible) {
    Promise.resolve()
      .then(() => bridge.request('chat.setPanelVisible', { visible: Boolean(visible) }))
      .catch(() => {});
  }

  function handleVisibilityChange() {
    const visible = doc?.visibilityState !== 'hidden';
    panel.setVisible(visible);
    reportVisibility(visible);
  }

  root.addEventListener('click', handleRootClick);
  root.addEventListener('input', handleRootInput);
  root.addEventListener('change', handleRootChange);
  root.addEventListener('keydown', handleRootKeydown);
  root.addEventListener('compositionstart', handleCompositionStart);
  root.addEventListener('compositionend', handleCompositionEnd);
  root.addEventListener('mouseover', handleHoverEnter);
  root.addEventListener('mouseout', handleHoverLeave);
  root.addEventListener('focusin', handleHoverEnter);
  root.addEventListener('focusout', handleHoverLeave);
  doc?.addEventListener?.('keydown', handleKeydown);
  doc?.addEventListener?.('visibilitychange', handleVisibilityChange);

  render();
  const ready = panel.mount().then(() => {
    const currentTheme = panel.getState().theme;
    if (currentTheme) {
      lastTheme = currentTheme;
      applyTheme(currentTheme);
    }
    render();
    if (doc && typeof doc.visibilityState === 'string') {
      reportVisibility(doc.visibilityState !== 'hidden');
    }
  });

  function destroy() {
    clearHoverHideTimer();
    root.removeEventListener('click', handleRootClick);
    root.removeEventListener('input', handleRootInput);
    root.removeEventListener('change', handleRootChange);
    root.removeEventListener('keydown', handleRootKeydown);
    root.removeEventListener('compositionstart', handleCompositionStart);
    root.removeEventListener('compositionend', handleCompositionEnd);
    root.removeEventListener('mouseover', handleHoverEnter);
    root.removeEventListener('mouseout', handleHoverLeave);
    root.removeEventListener('focusin', handleHoverEnter);
    root.removeEventListener('focusout', handleHoverLeave);
    doc?.removeEventListener?.('keydown', handleKeydown);
    doc?.removeEventListener?.('visibilitychange', handleVisibilityChange);
    unsubRender();
    panel.destroy();
  }

  return {
    panel,
    ready,
    destroy,
  };
}
