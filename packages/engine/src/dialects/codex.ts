// Codex over ACP: its model and reasoning effort are found by ACP category, and it has no speed option. codex-acp
// 0.16.0 sends no `usage` in its `session/prompt` answer (source-read, not run live), so its turns carry no token
// counts; should it send ACP usage it is read like any ACP tool's, never with a cache-write count, which OpenAI does not
// report. Resuming its thread keeps the cached prefix.
import type { RunnerDialect } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';

const generic = genericAcpDialect('codex');

export const codex: RunnerDialect = {
  ...generic,
  preservesCache: true,
  normalizeUsage: (raw) => ({ ...generic.normalizeUsage(raw), cacheWriteTokens: null }),
};
