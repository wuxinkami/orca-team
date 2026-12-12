import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapModelFamily } from '../../src/worker/model-family.ts';

test('actual model families take priority over the CLI and unknown models stay neutral', () => {
  for (const [model, expected] of [
    ['anthropic/claude-opus-4.5', 'claude'], ['openai/gpt-6.1-sol', 'gpt'],
    ['gemini-4-neon-xhigh', 'gemini'], ['deepseek-v4.1-flash', 'deepseek'],
    ['Qwen3-Coder', 'qwen'], ['z-ai/glm-4.7', 'glm'], ['moonshot/kimi-k2', 'kimi'],
    ['x-ai/grok-4', 'grok'], ['MiniMax-M2.1', 'minimax'], ['custom-model', 'default'],
    ['o3-mini', 'gpt'], ['o4-mini', 'gpt'], ['chatgpt-4o-latest', 'gpt'],
  ]) assert.equal(mapModelFamily(model, 'claude'), expected, model);
});

test('missing model information falls back to the known CLI family', () => {
  for (const [cli, expected] of [
    ['codex', 'gpt'], ['claude', 'claude'], ['antigravity', 'gemini'], ['gemini', 'gemini'],
    ['qwen-code', 'qwen'], ['kimi', 'kimi'], ['grok', 'grok'], ['opencode', 'default'],
  ]) assert.equal(mapModelFamily(null, cli), expected, cli);
  assert.equal(mapModelFamily('  ', 'codex'), 'gpt');
});
