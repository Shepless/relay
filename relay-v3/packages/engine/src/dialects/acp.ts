// Any ACP tool Relay has no built-in dialect for: its model and thinking level are found by ACP category, so it needs
// no option of its own. It reports ACP usage (camelCase), or the snake_case shapes some tools send instead; a count it
// leaves out stays unreported. Resuming is assumed to save nothing, since nothing says it keeps a prompt cache.
import type { RunnerDialect, RunnerKind } from '@relay-v3/contract';
import { reported } from './usage';

/** The first of `keys` that `raw` reports, or null when it reports none of them. */
const firstReported = (raw: unknown, ...keys: readonly string[]): number | null =>
  keys.reduce<number | null>((found, key) => found ?? reported(raw, key), null);

export function genericAcpDialect(providerKey: RunnerKind): RunnerDialect {
  return {
    providerKey,
    telemetryQuality: 'partial',
    preservesCache: false,
    normalizeUsage: (raw) => ({
      inputTokens: firstReported(raw, 'inputTokens', 'input_tokens') ?? 0,
      outputTokens: firstReported(raw, 'outputTokens', 'output_tokens') ?? 0,
      cacheReadTokens: firstReported(raw, 'cachedReadTokens', 'cache_read_input_tokens', 'cached_input_tokens'),
      cacheWriteTokens: firstReported(raw, 'cachedWriteTokens'),
      quality: 'partial',
    }),
  };
}
