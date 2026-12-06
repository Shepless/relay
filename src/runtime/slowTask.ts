import type { Clock, LogFacts } from './store/StoreCore';

/** Work that holds the engine longer than this is named in its log. */
export const SLOW_TASK_MS = 250;

/** What `slowTask` reads: the clock, the log, and how many statements the store has run so far. */
export interface SlowTaskDeps {
  clock: Clock;
  log: { info(event: string, facts?: LogFacts): void };
  statements(): number;
}

/**
 * The deps for work against this store: its clock and log, and its statements run so far (every `get`, `all` and
 * `run` takes a statement, made or kept: `prepares` counts each, so no second counter is kept).
 */
export function storeTaskDeps(core: { clock: Clock; log: SlowTaskDeps['log']; prepares: { made: number; reused: number } }): SlowTaskDeps {
  return { clock: core.clock, log: core.log, statements: () => core.prepares.made + core.prepares.reused };
}

/**
 * Runs `work` and, when it took longer than `SLOW_TASK_MS`, logs one `engine.slow_task` line: its name, how long it
 * took (`ms`) and how many statements were run meanwhile. For work that gives a promise, `ms` and `statements` run
 * until it settles (other work's statements may fall in that span) and `syncMs` is the first unbroken synchronous
 * stretch, the part known to hold the thread; later stretches inside the promise are not told apart. Its result or
 * error passes through unchanged.
 */
export function slowTask<T>(name: string, work: () => T, deps: SlowTaskDeps): T {
  const started = deps.clock.now();
  const before = deps.statements();
  const done = (syncMs?: number) => {
    const ms = deps.clock.now() - started;
    if (ms > SLOW_TASK_MS) {
      deps.log.info('engine.slow_task', { name, ms, statements: deps.statements() - before, ...(syncMs === undefined ? {} : { syncMs }) });
    }
  };
  let result: T;
  try {
    result = work();
  } catch (error) {
    done();
    throw error;
  }
  if (result instanceof Promise) {
    const syncMs = deps.clock.now() - started;
    return result.finally(() => done(syncMs)) as T;
  }
  done();
  return result;
}
