// The one place a runner kind meets its dialect: adding a runner adds a dialect file and a line here.
import type { BuiltInRunner, RunnerDialect, RunnerKind } from '@relay-v3/contract';
import { agy } from './agy';
import { claude } from './claude';
import { codex } from './codex';

// every built-in runner has a dialect; any other runner has none yet
const DIALECTS: Readonly<Partial<Record<RunnerKind, RunnerDialect>>> = { claude, agy, codex } satisfies Record<BuiltInRunner, RunnerDialect>;

/** The dialect the engine speaks to `runner` with; throws for a runner Relay has no dialect for yet. */
export function dialectFor(runner: RunnerKind): RunnerDialect {
  const dialect = Object.hasOwn(DIALECTS, runner) ? DIALECTS[runner] : undefined;
  if (!dialect) throw new Error(`Relay has no dialect for the AI tool ${runner}`);
  return dialect;
}
