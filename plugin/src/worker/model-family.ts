import type { ModelFamily } from '../shared/protocol.ts';

/** Display metadata only; unknown concrete models never inherit a misleading CLI avatar. */
export function mapModelFamily(model: string | null | undefined, agentCli = ''): ModelFamily {
  if (model?.trim()) {
    const patterns: [ModelFamily, RegExp][] = [
      ['claude', /(?:^|[\s/:_-])(?:claude|opus|sonnet|haiku)/i],
      ['gpt', /gpt|chatgpt|(?:^|[\s/:_-])(?:codex|o[134](?:$|[\s._:-]))/i],
      ['gemini', /gemini/i],
      ['deepseek', /(?:^|[\s/:_-])(?:deepseek|(?:r1|v3|v4)(?:$|[\s._:-]))/i],
      ['qwen', /qwen|qwq|tongyi/i],
      ['glm', /glm|chatglm|zhipu/i],
      ['kimi', /kimi|moonshot/i],
      ['grok', /grok|x-?ai/i],
      ['minimax', /minimax|mini-max|abab/i],
    ];
    return patterns.find(([, pattern]) => pattern.test(model))?.[0] ?? 'default';
  }
  const defaults: Record<string, ModelFamily> = {
    codex: 'gpt', claude: 'claude', 'claude-code': 'claude',
    antigravity: 'gemini', agy: 'gemini', gemini: 'gemini', 'gemini-cli': 'gemini',
    qwen: 'qwen', 'qwen-code': 'qwen', kimi: 'kimi', 'kimi-cli': 'kimi',
    grok: 'grok', deepseek: 'deepseek', glm: 'glm', minimax: 'minimax',
  };
  return defaults[agentCli.toLowerCase()] ?? 'default';
}
