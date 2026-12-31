// Claude Code over ACP: its model and effort are found by ACP category; fast mode is its own option, the one value
// this dialect adds. claude-agent-acp reports ACP usage with both cache counts (camelCase), and resuming a session keeps
// its prompt cache.
import type { RunnerDialect } from '@relay-v3/contract';
import { acpUsage, option } from './usage';

export const claude: RunnerDialect = {
  providerKey: 'claude',
  telemetryQuality: 'full',
  preservesCache: true,
  isolatedNoTools: false,
  extraConfig: ({ speed }) => option('fast_mode', speed === undefined ? undefined : speed === 'fast' ? 'on' : 'off'),
  normalizeUsage: (raw) => {
    const usage = acpUsage(raw);
    return {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      thoughtTokens: usage.thoughtTokens,
      quality: 'full',
    };
  },
};
