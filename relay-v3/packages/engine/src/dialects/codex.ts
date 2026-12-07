// Codex over ACP: model and reasoning effort are session options; it has no speed option. It reports OpenAI usage:
// cached input tokens but never a cache-write count. Resuming its thread keeps the cached prefix.
import type { RunnerDialect } from '@relay-v3/contract';
import { option, reported } from './usage';

export const codex: RunnerDialect = {
  providerKey: 'codex',
  telemetryQuality: 'partial',
  preservesCache: true,
  extraConfig: ({ model, effort }) => [{ configId: 'model', value: model }, ...option('reasoning_effort', effort)],
  normalizeUsage: (raw) => ({
    inputTokens: reported(raw, 'input_tokens') ?? 0,
    outputTokens: reported(raw, 'output_tokens') ?? 0,
    cacheReadTokens: reported(raw, 'cached_input_tokens'),
    cacheWriteTokens: null,
    quality: 'partial',
  }),
};
