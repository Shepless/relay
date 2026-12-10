// The one place a provider meets its dialect: a built-in provider's own, else the generic ACP dialect, so any ACP
// tool runs without a dialect written for it. A provider that needs more adds a dialect file and a line here.
import type { BuiltInRunner, RunnerDialect, RunnerKind } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';
import { agy } from './agy';
import { claude } from './claude';
import { codex } from './codex';

const DIALECTS: Readonly<Partial<Record<RunnerKind, RunnerDialect>>> = { claude, agy, codex } satisfies Record<BuiltInRunner, RunnerDialect>;

/** The dialect the engine speaks to a tool of `providerKey` with: its built-in one, else the generic ACP dialect. */
export function dialectFor(providerKey: RunnerKind): RunnerDialect {
  return (Object.hasOwn(DIALECTS, providerKey) ? DIALECTS[providerKey] : undefined) ?? genericAcpDialect(providerKey);
}
