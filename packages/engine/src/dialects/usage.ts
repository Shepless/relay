// The small rules every dialect shares: reading token counts out of a runner's raw ACP usage payload, and writing an
// ACP config value only when the choice names one.
import type { AcpConfigValue } from '@relay-v3/contract';


/**
 * The count `key` in `raw`, or null when the runner did not report it (a missing field, a non-object payload, or a
 * value that is not a whole number of 0 or more), so "not reported" is never read as "none used".
 */
function reported(raw: unknown, key: string): number | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The first of `keys` that `raw` reports, or null when it reports none of them. */
const firstReported = (raw: unknown, ...keys: readonly string[]): number | null =>
  keys.reduce<number | null>((found, key) => found ?? reported(raw, key), null);

/** The counts an ACP `session/prompt` result's `usage` reports, each null when it is left out. */
interface ReportedUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly thoughtTokens: number | null;
}

/**
 * The counts of an ACP usage payload: the camelCase keys live ACP runners send first (claude-agent-acp 0.113, agy
 * 1.5.25), then the snake_case shapes some tools send instead.
 */
export function acpUsage(raw: unknown): ReportedUsage {
  return {
    inputTokens: firstReported(raw, 'inputTokens', 'input_tokens'),
    outputTokens: firstReported(raw, 'outputTokens', 'output_tokens'),
    cacheReadTokens: firstReported(raw, 'cachedReadTokens', 'cache_read_input_tokens', 'cached_input_tokens'),
    cacheWriteTokens: firstReported(raw, 'cachedWriteTokens', 'cache_creation_input_tokens'),
    thoughtTokens: firstReported(raw, 'thoughtTokens', 'reasoningOutputTokens'),
  };
}

/** The ACP value `configId = value`, or nothing when the choice leaves it to the runner's default. */
export function option(configId: string, value: string | undefined): AcpConfigValue[] {
  return value === undefined ? [] : [{ configId, value }];
}
