// The one place a runner kind meets its dialect: adding a runner adds a dialect file and a line here.
import type { RunnerDialect, RunnerKind } from '@relay-v3/contract';
import { agy } from './agy';
import { claude } from './claude';
import { codex } from './codex';

const DIALECTS: Readonly<Record<RunnerKind, RunnerDialect>> = { claude, agy, codex };

/** The dialect the engine speaks to `runner` with. */
export function dialectFor(runner: RunnerKind): RunnerDialect {
  return DIALECTS[runner];
}
