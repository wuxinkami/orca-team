import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamChatPanel, mountPanelToDom } from '../../panel/panel.js';

function makeHeavySnapshot(messageCount = 500) {
  const families = ['claude', 'gpt', 'gemini', 'deepseek', 'qwen', 'glm', 'kimi', 'grok', 'minimax', 'default'];
  const states = ['working', 'blocked', 'done', 'idle'];
  const members = Array.from({ length: 12 }, (_, idx) => ({
    endpointId: `term_m${idx}`,
    terminalId: `term_m${idx}`,
    memberId: `mem_${idx}`,
    gen: 1,
    kind: 'terminal',
    workspaceId: 'ws-main',
    worktreeShortName: 'main',
    displayName: `dev-${idx}`,
    mentionHandle: `@main-dev-${idx}`,
    agentCli: idx % 2 === 0 ? 'codex' : 'claude',
    model: `model-${families[idx % families.length]}`,
    modelFamily: families[idx % families.length],
    state: states[idx % states.length],
    orgLayer: idx === 0 ? 'management' : 'execution',
    isRetired: false,
  }));

  const messages = Array.from({ length: messageCount }, (_, idx) => {
    const sender = members[idx % members.length];
    const recipient = members[(idx + 1) % members.length];
    return {
      id: `msg_${String(idx).padStart(4, '0')}`,
      type: 'dispatch',
      subject: `派工 #${idx}`,
      body: `请处理第 ${idx} 项任务并补充测试验证结果。`,
      rawBody: `schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_${idx}\n\n请处理第 ${idx} 项任务并补充测试验证结果。`,
      envelope: {
        format: 'packet-v1',
        kind: 'dispatch',
        packetId: `pkt_${idx}`,
        taskId: `t${idx % 10}`,
        activeSkills: [],
        phase: null,
        writesStopped: null,
        inReplyToPacket: null,
        claimedFrom: sender.endpointId,
        claimedTo: recipient.endpointId,
        rawEnvelope: `schema: orca-team/packet/v1\nkind: dispatch\npacket_id: pkt_${idx}\n\n`,
      },
      sender: {
        handle: sender.endpointId,
        endpointId: sender.endpointId,
        memberId: sender.memberId,
        gen: 1,
        kind: 'terminal',
        workspaceId: 'ws-main',
        worktreeShortName: 'main',
        displayName: sender.displayName,
        mentionHandle: sender.mentionHandle,
        agentCli: sender.agentCli,
        model: sender.model,
        modelFamily: sender.modelFamily,
        state: sender.state,
        isRetired: false,
      },
      recipient: {
        handle: recipient.endpointId,
        endpointId: recipient.endpointId,
        memberId: recipient.memberId,
        gen: 1,
        kind: 'terminal',
        workspaceId: 'ws-main',
        worktreeShortName: 'main',
        displayName: recipient.displayName,
        mentionHandle: recipient.mentionHandle,
        agentCli: recipient.agentCli,
        model: recipient.model,
        modelFamily: recipient.modelFamily,
        state: recipient.state,
        isRetired: false,
      },
      chatroomId: 'ws-main',
      chatroomIds: ['ws-main'],
      worktreeIds: ['ws-main'],
      createdAt: new Date(Date.UTC(2026, 11, 12, 0, 0, idx)).toISOString(),
      deliveredAt: null,
      read: idx % 2 === 0,
      pointerEnterPending: 0,
      deliveryState: idx % 2 === 0 ? 'read' : 'delivered',
    };
  });

  const room = {
    id: 'ws-main',
    name: 'orca-team',
    path: '/repo/orca-team',
    branch: 'refs/heads/main',
    kind: 'worktree',
    projectId: 'proj-1',
    projectName: 'orca-team',
    status: 'working',
    isMainFocused: true,
    activeAgentCount: 6,
    activeMemberCount: members.length,
    blockedCount: 3,
    unreadCount: 0,
    isOrcaTeam: true,
    packId: 'mattpocock',
    members,
  };

  return {
    schemaVersion: 1,
    stateRevision: 1,
    cli: { status: 'ready', cliPath: '/opt/orca', version: '1.4.290', source: 'probe' },
    pollIntervalSec: 15,
    previewMode: false,
    mainWorkspaceId: 'ws-main',
    mainWorkspaceName: 'orca-team',
    selectedWorkspaceId: 'ws-main',
    selectedWorktreeId: null,
    activeChatroom: room,
    mailboxLimit: 500,
    mailboxHasMore: false,
    mailboxCappedAtMax: true,
    viewingUnassigned: false,
    unassignedCount: 0,
    messages,
    groups: [{ projectId: 'proj-1', projectName: 'orca-team', workspaces: [{ ...room, members: undefined }] }],
    truncated: { workspaces: false, projects: false, status: false },
    stale: false,
    lastRefreshedAt: '2026-12-12T05:00:00.000Z',
    warning: null,
  };
}

function makeFakeBridge(snapshot) {
  const listeners = new Set();
  return {
    bridge: {
      async request(name) {
        if (name === 'chat.snapshot') return structuredClone(snapshot);
        if (name === 'chat.markRead') return { ok: true, chatroomId: 'ws-main', unreadCount: 0 };
        if (name === 'chat.setPanelVisible') return { visible: true };
        return { ok: true };
      },
      onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      onTheme() { return () => {}; },
    },
    emitState(next) { for (const fn of listeners) fn(structuredClone(next)); },
  };
}

test('500-message panel HTML uses compact SVG symbol sprites (>100x avatar byte reduction) and targeted composer patch stays ~1 KiB', async () => {
  const snap = makeHeavySnapshot(500);
  const harness = makeFakeBridge(snap);
  const panel = createTeamChatPanel({ bridge: harness.bridge });
  await panel.mount();

  const fullHtml = panel.getHtml();
  const rectCount = (fullHtml.match(/<rect\b/g) || []).length;
  const pathCount = (fullHtml.match(/<path\b/g) || []).length;
  const useCount = (fullHtml.match(/<use\b/g) || []).length;
  const symbolCount = (fullHtml.match(/<symbol\b/g) || []).length;
  const spriteHtml = fullHtml.match(/<svg class="tc-avatar-sprite"[\s\S]*?<\/svg>/)?.[0] || '';
  const useBytes = [...fullHtml.matchAll(/<svg viewBox="0 0 32 32"[\s\S]*?<\/svg>/g)]
    .reduce((sum, match) => sum + Buffer.byteLength(match[0], 'utf8'), 0);
  const totalAvatarBytes = Buffer.byteLength(spriteHtml, 'utf8') + useBytes;

  // Previously 500 messages generated ~14.8 MB HTML (~13.46 MB avatars, ~237,474 <rect> tags).
  assert.ok(Buffer.byteLength(fullHtml, 'utf8') < 1800 * 1024, `expected 500-msg HTML < 1.8 MiB, got ${Buffer.byteLength(fullHtml, 'utf8')} B`);
  assert.ok(totalAvatarBytes < 130 * 1024, `expected total avatar SVG bytes < 130 KiB (>100x reduction from 13.46 MB), got ${totalAvatarBytes} B`);
  assert.ok(rectCount <= 40, `expected <= 40 <rect> background nodes inside symbols, got ${rectCount}`);
  assert.ok(rectCount + pathCount + useCount < 1500, `expected < 1500 total SVG elements (>150x fewer than 237k), got ${rectCount + pathCount + useCount}`);
  assert.ok(symbolCount >= 1 && symbolCount <= 40, `expected deduplicated symbols, got ${symbolCount}`);
  assert.ok(useCount >= 500, `expected >= 500 <use> avatar instances, got ${useCount}`);

  // Every <use href="#id"> must resolve to a <symbol id="id"> inside the sprite defs.
  const symbolIds = new Set([...fullHtml.matchAll(/<symbol id="([^"]+)"/g)].map(m => m[1]));
  for (const match of fullHtml.matchAll(/<use href="#([^"]+)"/g)) {
    assert.ok(symbolIds.has(match[1]), `missing symbol definition for ${match[1]}`);
  }

  // Composer typing notifies with 'composer' hint and renders ONLY ~1-2 KiB instead of rebuilding 500 messages!
  const hints = [];
  panel.subscribe(hint => hints.push(hint));
  await panel.dispatch({ type: 'composer-input', text: 'hello world', cursorPos: 11 });
  assert.deepEqual(hints, ['composer']);
  const composerPatch = panel.getRegionRender('composer');
  const composerBytes = Buffer.byteLength(composerPatch.html, 'utf8');
  assert.ok(composerBytes < 4096, `expected composer patch < 4 KiB, got ${composerBytes} B`);

  // Hover card and single-message toggle emit narrow region hints.
  hints.length = 0;
  await panel.dispatch({ type: 'show-hover-card', endpointId: 'term_m0' });
  await panel.dispatch({ type: 'toggle-envelope', messageId: 'msg_0005' });
  assert.deepEqual(hints, ['hover-card', { type: 'message', id: 'msg_0005' }]);
  const singleMsg = panel.getRegionRender('message', 'msg_0005');
  assert.match(singleMsg.html, /data-message-id="msg_0005"/);
  assert.match(singleMsg.html, /data-envelope-expanded="true"/);

  panel.destroy();
});

test('mountPanelToDom patches composer, hover-card, and single message in place without rewriting root.innerHTML or detaching textarea', async () => {
  // Minimal DOM element tree sufficient to exercise real-DOM incremental patching paths.
  class FakeEl {
    tagName;
    attrs = new Map();
    children = [];
    parent = null;
    value = '';
    disabled = false;
    _rawHtml = '';
    constructor(tagName, rawHtml = '') {
      this.tagName = tagName;
      this._rawHtml = rawHtml;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    hasAttribute(k) { return this.attrs.has(k); }
    get outerHTML() { return this._rawHtml; }
    get textContent() { return this.value; }
    get firstElementChild() { return this.children[0] ?? null; }
    get firstChild() { return this.children[0] ?? null; }
    get nextElementSibling() {
      if (!this.parent) return null;
      const i = this.parent.children.indexOf(this);
      return i >= 0 ? (this.parent.children[i + 1] ?? null) : null;
    }
    appendChild(child) {
      if (child.parent) child.remove();
      child.parent = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parent) child.remove();
      child.parent = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
    replaceWith(next) {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (next.parent) next.remove();
      next.parent = this.parent;
      this.parent.children[idx] = next;
      this.parent = null;
    }
    insertAdjacentHTML(_pos, html) {
      this._rawHtml += html;
    }
    matches(selector) {
      const m = selector.match(/^([a-z]+)?(?:\[([^=\]]+)(?:="([^"]+)")?\])?(?:\.([a-z0-9_-]+))?$/i);
      if (!m) return false;
      const [, tag, attr, val, cls] = m;
      if (tag && this.tagName !== tag.toLowerCase()) return false;
      if (attr) {
        if (!this.attrs.has(attr)) return false;
        if (val !== undefined && this.attrs.get(attr) !== val) return false;
      }
      if (cls && !(this.attrs.get('class') || '').split(/\s+/).includes(cls)) return false;
      return true;
    }
    querySelector(selector) {
      const parts = selector.trim().split(/\s+/);
      const search = (node, depth) => {
        for (const child of node.children) {
          if (child.matches(parts[depth])) {
            if (depth === parts.length - 1) return child;
            const nested = search(child, depth + 1);
            if (nested) return nested;
          }
          const deeper = search(child, depth);
          if (deeper) return deeper;
        }
        return null;
      };
      return search(this, 0);
    }
    querySelectorAll(selector) {
      const out = [];
      const parts = selector.trim().split(/\s+/);
      const last = parts[parts.length - 1];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(last)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  function parseHtmlIntoFakeTree(html) {
    const wrapper = new FakeEl('div', html);
    const add = (parent, tag, attrs, raw = '') => {
      const el = new FakeEl(tag, raw);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      parent.appendChild(el);
      return el;
    };
    if (html.includes('data-panel="team-chat"')) {
      const pane = add(wrapper, 'section', { 'data-panel': 'team-chat' }, html);
      const sprite = add(pane, 'svg', { 'data-region': 'avatar-sprite' });
      add(sprite, 'defs', {});
      add(pane, 'header', { 'data-region': 'header' }, 'header');
      add(pane, 'div', { 'data-region': 'banners' }, 'banners');
      add(pane, 'section', { 'data-region': 'member-strip' }, 'strip');
      add(pane, 'section', { 'data-region': 'message-filters' }, 'filters');
      const feed = add(pane, 'main', { 'data-region': 'chat-feed' }, 'feed');
      const timeline = add(feed, 'div', { 'data-region': 'message-timeline', 'data-view-mode': 'chatroom' });
      const list = add(timeline, 'div', { class: 'msg-list' });
      for (const m of html.matchAll(/<article class="msg-row" data-message-id="([^"]+)"[\s\S]*?<\/article>/g)) {
        add(list, 'article', { class: 'msg-row', 'data-message-id': m[1] }, m[0]);
      }
      const composerMatch = html.match(/<footer[\s\S]*<\/footer>/);
      const composer = add(pane, 'footer', { 'data-region': 'composer', 'data-composer-mode': 'active' }, composerMatch ? composerMatch[0] : '');
      const ta = add(composer, 'textarea', { 'data-composer-input': 'body', placeholder: 'init' }, '<textarea/>');
      ta.value = '';
      add(composer, 'div', { class: 'composer-footer' }, '<div class="composer-footer">init</div>');
    } else if (html.includes('data-region="composer"')) {
      const composer = add(wrapper, 'footer', { 'data-region': 'composer', 'data-composer-mode': 'active' }, html);
      if (html.includes('data-region="mention-popover"')) add(composer, 'div', { 'data-region': 'mention-popover' }, '<div data-region="mention-popover"/>');
      if (html.includes('data-region="composer-safety-alert"')) add(composer, 'div', { 'data-region': 'composer-safety-alert' }, '<div data-region="composer-safety-alert"/>');
      const valMatch = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/);
      const ta = add(composer, 'textarea', { 'data-composer-input': 'body', placeholder: 'init' }, '<textarea/>');
      ta.value = valMatch ? valMatch[1] : '';
      const footerMatch = html.match(/<div class="composer-footer">[\s\S]*?<\/div>\s*<\/footer>/);
      add(composer, 'div', { class: 'composer-footer' }, footerMatch ? footerMatch[0] : '<div class="composer-footer"/>');
    } else if (html.includes('data-region="member-hover-card"')) {
      add(wrapper, 'div', { 'data-region': 'member-hover-card' }, html);
    } else if (html.includes('data-message-id=')) {
      const idMatch = html.match(/data-message-id="([^"]+)"/);
      add(wrapper, 'article', { class: 'msg-row', 'data-message-id': idMatch ? idMatch[1] : '' }, html);
    }
    return wrapper;
  }

  let innerHtmlWrites = 0;
  const rootEl = new FakeEl('div');
  const root = {
    get innerHTML() { return rootEl._rawHtml; },
    set innerHTML(val) {
      innerHtmlWrites++;
      rootEl._rawHtml = val;
      rootEl.children = parseHtmlIntoFakeTree(val).children;
      for (const c of rootEl.children) c.parent = rootEl;
    },
    querySelector: (s) => rootEl.querySelector(s),
    querySelectorAll: (s) => rootEl.querySelectorAll(s),
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    createElement() {
      const holder = new FakeEl('div');
      Object.defineProperty(holder, 'innerHTML', {
        set(val) {
          holder._rawHtml = val;
          holder.children = parseHtmlIntoFakeTree(val).children;
          for (const c of holder.children) c.parent = holder;
        },
        get() { return holder._rawHtml; },
      });
      return holder;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const snap = makeHeavySnapshot(200);
  const harness = makeFakeBridge(snap);
  const mounted = mountPanelToDom({ root, bridge: harness.bridge, doc });
  await mounted.ready;

  const writesAfterMount = innerHtmlWrites;
  const textareaRef = root.querySelector('[data-composer-input="body"]');
  const msg0Ref = root.querySelector('article[data-message-id="msg_0000"]');
  const msg1Ref = root.querySelector('article[data-message-id="msg_0001"]');
  assert.ok(textareaRef && msg0Ref && msg1Ref);

  // Typing 20 characters in composer must NEVER rewrite root.innerHTML or replace the textarea or message nodes!
  for (let i = 1; i <= 20; i++) {
    await mounted.panel.dispatch({ type: 'composer-input', text: 'a'.repeat(i), cursorPos: i });
  }
  assert.equal(innerHtmlWrites, writesAfterMount, 'composer typing must NOT rewrite root.innerHTML');
  assert.equal(root.querySelector('[data-composer-input="body"]'), textareaRef, 'textarea node must stay attached in place');
  assert.equal(root.querySelector('article[data-message-id="msg_0000"]'), msg0Ref);

  // Opening hover card patches only inside member-strip, never rewriting root.innerHTML.
  await mounted.panel.dispatch({ type: 'show-hover-card', endpointId: 'term_m0' });
  assert.equal(innerHtmlWrites, writesAfterMount);
  assert.ok(root.querySelector('[data-region="member-hover-card"]'));
  await mounted.panel.dispatch({ type: 'hide-hover-card' });
  assert.equal(root.querySelector('[data-region="member-hover-card"]'), null);
  assert.equal(innerHtmlWrites, writesAfterMount);

  // Toggling envelope on msg_0000 replaces ONLY msg_0000 while leaving msg_0001 untouched!
  await mounted.panel.dispatch({ type: 'toggle-envelope', messageId: 'msg_0000' });
  assert.equal(innerHtmlWrites, writesAfterMount);
  assert.notEqual(root.querySelector('article[data-message-id="msg_0000"]'), msg0Ref);
  assert.equal(root.querySelector('article[data-message-id="msg_0001"]'), msg1Ref);

  mounted.destroy();
});
