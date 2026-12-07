// Antigravity over ACP: the model and its thinking level are session options; it has no speed option. It reports
// ACP usage, a cache-read count only sometimes and never a cache-write count. A resumed session is re-sent in full,
// so resuming saves nothing over a fresh start.
import type { RunnerDialect } from '@relay-v3/contract';
import { option, reported } from './usage';

export const agy: RunnerDialect = {
  providerKey: 'agy',
  telemetryQuality: 'partial',
  preservesCache: false,
  extraConfig: ({ model, effort }) => [{ configId: 'model', value: model }, ...option('thought_level', effort)],
  normalizeUsage: (raw) => ({
    inputTokens: reported(raw, 'inputTokens') ?? 0,
    outputTokens: reported(raw, 'outputTokens') ?? 0,
    cacheReadTokens: reported(raw, 'cachedReadTokens'),
    cacheWriteTokens: null,
    quality: 'partial',
  }),
};
