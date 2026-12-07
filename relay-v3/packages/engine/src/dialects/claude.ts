// Claude Code over ACP: its model and effort are found by ACP category; fast mode is its own option, the one value
// this dialect adds. It reports Anthropic usage with both cache counts, and resuming a session keeps its prompt cache.
import type { RunnerDialect } from '@relay-v3/contract';
import { option, reported } from './usage';

export const claude: RunnerDialect = {
  providerKey: 'claude',
  telemetryQuality: 'full',
  preservesCache: true,
  extraConfig: ({ speed }) => option('fast_mode', speed === undefined ? undefined : speed === 'fast' ? 'on' : 'off'),
  normalizeUsage: (raw) => ({
    inputTokens: reported(raw, 'input_tokens') ?? 0,
    outputTokens: reported(raw, 'output_tokens') ?? 0,
    cacheReadTokens: reported(raw, 'cache_read_input_tokens') ?? 0,
    cacheWriteTokens: reported(raw, 'cache_creation_input_tokens') ?? 0,
    quality: 'full',
  }),
};
