import type { ModelFamily } from '../shared/protocol.ts';

/** Display metadata only; unknown concrete models never inherit a misleading CLI avatar. */
export function mapModelFamily(model: string | null | undefined, agentCli = ''): ModelFamily {
  if (model?.trim()) {
    const patterns: [ModelFamily, RegExp][] = [
      ['claude', /claude/i], ['gpt', /gpt|(?:^|[\s/:_-])o[134](?:$|[\s._:-])/i],
      ['gemini', /gemini/i], ['deepseek', /deepseek/i], ['qwen', /qwen/i], ['glm', /glm/i],
      ['kimi', /kimi|moonshot/i], ['grok', /grok/i], ['minimax', /minimax|mini-max/i],
    ];
    return patterns.find(([, pattern]) => pattern.test(model))?.[0] ?? 'default';
  }
  const defaults: Record<string, ModelFamily> = {
    codex: 'gpt', claude: 'claude', antigravity: 'gemini', gemini: 'gemini',
    'qwen-code': 'qwen', kimi: 'kimi', grok: 'grok',
  };
  return defaults[agentCli.toLowerCase()] ?? 'default';
}
