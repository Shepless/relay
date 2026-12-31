// Any ACP tool Relay has no built-in dialect for: its model and thinking level are found by ACP category, so it needs
// no option of its own. It reports ACP usage (camelCase), or the snake_case shapes some tools send instead; a count it
// leaves out stays unreported. Resuming is assumed to save nothing, since nothing says it keeps a prompt cache.
import type { RunnerDialect, RunnerKind } from '@relay-v3/contract';
import { acpUsage } from './usage';

export function genericAcpDialect(providerKey: RunnerKind): RunnerDialect {
  return {
    providerKey,
    isolatedNoTools: false,
    telemetryQuality: 'partial',
    preservesCache: false,
    normalizeUsage: (raw) => {
      const usage = acpUsage(raw);
      return { ...usage, inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, quality: 'partial' };
    },
  };
}
