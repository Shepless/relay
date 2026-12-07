// Claude Code over ACP: model, effort and fast mode are all session options, and it reports Anthropic usage with
// both cache counts. Resuming a session keeps its prompt cache.
import type { RunnerDialect } from '@relay-v3/contract';
import { option, reported } from './usage';

export const claude: RunnerDialect = {
  providerKey: 'claude',
  telemetryQuality: 'full',
  preservesCache: true,
  extraConfig: ({ model, effort, speed }) => [
    { configId: 'model', value: model },
    ...option('effort', effort),
    ...option('fast_mode', speed === undefined ? undefined : speed === 'fast' ? 'on' : 'off'),
  ],
  normalizeUsage: (raw) => ({
    inputTokens: reported(raw, 'input_tokens') ?? 0,
    outputTokens: reported(raw, 'output_tokens') ?? 0,
    cacheReadTokens: reported(raw, 'cache_read_input_tokens') ?? 0,
    cacheWriteTokens: reported(raw, 'cache_creation_input_tokens') ?? 0,
    quality: 'full',
  }),
};
