import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AVATAR_STATES,
  MODEL_FAMILIES,
  MODEL_PROFILES,
  normalizeAvatarState,
  renderPixelAvatarSvg,
  resolveMemberAvatarFamily,
  resolveModelFamily,
} from '../../panel/avatars.js';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOTICE_PATH = path.join(PLUGIN_DIR, 'THIRD_PARTY_NOTICES.md');
const AVATARS_PATH = path.join(PLUGIN_DIR, 'panel/avatars.js');

test('THIRD_PARTY_NOTICES.md preserves herdr-lead MIT license text and copyright notice', () => {
  assert.ok(fs.existsSync(NOTICE_PATH), 'plugin/THIRD_PARTY_NOTICES.md must exist');
  const notice = fs.readFileSync(NOTICE_PATH, 'utf8');

  assert.match(notice, /yly6518\/herdr-lead/);
  assert.match(notice, /mods\/team-board\/pixel-avatars\.js/);
  assert.match(notice, /Copyright \(c\) 2026 herdr-lead contributors/);
  assert.match(notice, /MIT License/);
  assert.match(notice, /Permission is hereby granted, free of charge/i);
  assert.match(notice, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('offline pixel avatar engine renders all 10 model families x 4 states as distinct crispEdges SVGs with zero network references', () => {
  const expectedFamilies = [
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
  ];
  const expectedStates = ['idle', 'working', 'blocked', 'done'];

  assert.deepEqual([...MODEL_FAMILIES], expectedFamilies);
  assert.deepEqual([...AVATAR_STATES], expectedStates);

  const uniqueSvgs = new Set();
  for (const family of expectedFamilies) {
    assert.ok(MODEL_PROFILES[family]?.name, `profile name missing for ${family}`);
    const familySvgs = new Set();

    for (const state of expectedStates) {
      const svg = renderPixelAvatarSvg(family, state);
      assert.match(svg, /^<svg\b[^>]*viewBox="0 0 32 32"[^>]*shape-rendering="crispEdges"/);
      assert.match(svg, /<rect\b/);
      assert.match(svg, /<\/svg>$/);
      assert.doesNotMatch(svg, /https?:\/\/|<image\b|xlink:href/i);
      familySvgs.add(svg);
      uniqueSvgs.add(svg);
    }

    assert.equal(familySvgs.size, 4, `all 4 states must render distinct pixel expressions for ${family}`);
  }

  assert.equal(uniqueSvgs.size, 40, 'all 10 families x 4 states must produce 40 distinct SVGs');

  // Unknown family or state falls back safely without throwing
  assert.equal(renderPixelAvatarSvg('unknown-family', 'mystery'), renderPixelAvatarSvg('default', 'idle'));

  // Module source itself has zero external network requests or remote URLs
  const source = fs.readFileSync(AVATARS_PATH, 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|src="https?:|href="https?:/i);
});

test('resolveModelFamily matches specific models first and falls back to Agent CLI defaults', () => {
  // Specific model overrides CLI default (e.g. Claude CLI running DeepSeek)
  assert.equal(resolveModelFamily('deepseek-v4.1-flash', 'claude').family, 'deepseek');
  assert.equal(resolveModelFamily('gpt-6.1-sol', 'antigravity').family, 'gpt');
  assert.equal(resolveModelFamily('o3-mini', 'claude').family, 'gpt');
  assert.equal(resolveModelFamily('gemini-4-neon-xhigh', 'codex').family, 'gemini');
  assert.equal(resolveModelFamily('claude-sonnet-4.6', 'codex').family, 'claude');
  assert.equal(resolveModelFamily('qwen3-coder-plus', 'claude').family, 'qwen');
  assert.equal(resolveModelFamily('glm-4.7', 'opencode').family, 'glm');
  assert.equal(resolveModelFamily('kimi-k2', 'opencode').family, 'kimi');
  assert.equal(resolveModelFamily('grok-4', 'opencode').family, 'grok');
  assert.equal(resolveModelFamily('minimax-m1', 'opencode').family, 'minimax');

  // When model is unavailable or unrecognized, fall back to Agent CLI default family
  assert.equal(resolveModelFamily(null, 'codex').family, 'gpt');
  assert.equal(resolveModelFamily('', 'claude').family, 'claude');
  assert.equal(resolveModelFamily(undefined, 'antigravity').family, 'gemini');
  assert.equal(resolveModelFamily(null, 'gemini').family, 'gemini');
  assert.equal(resolveModelFamily(null, 'qwen-code').family, 'qwen');
  assert.equal(resolveModelFamily(null, 'kimi').family, 'kimi');
  assert.equal(resolveModelFamily(null, 'grok').family, 'grok');

  // Unknown concrete model never inherits a misleading CLI default (aligned with worker/model-family.ts)
  assert.deepEqual(resolveModelFamily('custom-local-r2', 'opencode'), { family: 'default', label: 'AI', source: 'default' });
  assert.deepEqual(resolveModelFamily('custom-local-r2', 'claude'), { family: 'default', label: 'AI', source: 'default' });
  assert.deepEqual(resolveModelFamily('llama-3.3-70b', 'codex'), { family: 'default', label: 'AI', source: 'default' });
  assert.equal(resolveModelFamily(null, null).family, 'default');
});

test('resolveMemberAvatarFamily respects explicit Worker modelFamily including default and falls back only when omitted or invalid', () => {
  // Explicit Worker 'default' is respected even when agentCli is known and model is null
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'default', model: null, agentCli: 'claude' }),
    { family: 'default', label: 'AI', source: 'default' },
  );
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'default', model: 'custom-local-llm', agentCli: 'codex' }),
    { family: 'default', label: 'AI', source: 'default' },
  );

  // Explicit non-default Worker family is respected directly
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'deepseek', model: 'deepseek-v4', agentCli: 'claude' }),
    { family: 'deepseek', label: 'DeepSeek', source: 'model' },
  );
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'gpt', model: null, agentCli: 'codex' }),
    { family: 'gpt', label: 'GPT', source: 'cli-fallback' },
  );

  // Missing or invalid modelFamily derives from model first, then CLI only when model is empty
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: undefined, model: 'gemini-4-neon-xhigh', agentCli: 'codex' }),
    { family: 'gemini', label: 'Gemini', source: 'model' },
  );
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'invalid-family', model: 'custom-unknown-model', agentCli: 'claude' }),
    { family: 'default', label: 'AI', source: 'default' },
  );
  assert.deepEqual(
    resolveMemberAvatarFamily({ modelFamily: 'invalid-family', model: null, agentCli: 'codex' }),
    { family: 'gpt', label: 'GPT', source: 'cli-fallback' },
  );
});

test('normalizeAvatarState maps waiting/active/retired onto 4 expressions plus retired flag', () => {
  assert.deepEqual(normalizeAvatarState('working', false), { state: 'working', retired: false });
  assert.deepEqual(normalizeAvatarState('active', false), { state: 'working', retired: false });
  assert.deepEqual(normalizeAvatarState('blocked', false), { state: 'blocked', retired: false });
  assert.deepEqual(normalizeAvatarState('waiting', false), { state: 'blocked', retired: false });
  assert.deepEqual(normalizeAvatarState('done', false), { state: 'done', retired: false });
  assert.deepEqual(normalizeAvatarState('idle', false), { state: 'idle', retired: false });
  assert.deepEqual(normalizeAvatarState('retired', false), { state: 'idle', retired: true });
  assert.deepEqual(normalizeAvatarState('working', true), { state: 'working', retired: true });
});
