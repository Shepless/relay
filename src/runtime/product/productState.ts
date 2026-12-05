import { type ProductRefresh, MAIN_TARGET, type ProductRun, type ProductStart, type ProductView, type RunTarget } from '../../shared/contracts/product';
import { composeCommand } from './startSteps';
import { COMPOSE, REFRESH_CUT_SHORT, RUN_MS, type ProductRunsHost, type Row } from './productTypes';
import { portHolder } from './productStart';
import { composeServices } from './productStop';

/**
 * At the engine's start, nothing half-done is kept as if it were going on: a refresh after a merge left under way
 * is cut short (for each of `projects`), and a failure being read ("Reading what it printed…") is no longer waited on (its reader is gone).
 */
export function recover(host: ProductRunsHost, projects: string[]): void {
  const { core } = host.deps;
  const now = core.clock.now();
  for (const project of projects) {
    const refresh = host.lastRefresh(project);
    if (refresh?.state === 'refreshing') {
      host.keepRefresh(project, { ...refresh, state: 'failed', at: now, line: REFRESH_CUT_SHORT, failure: { what: REFRESH_CUT_SHORT, lines: '', found: null, looking: false } });
    } else if (refresh?.failure?.looking) {
      host.keepRefresh(project, { ...refresh, failure: { ...refresh.failure, looking: false } });
    }
  }
  for (const row of core.all<{ project: string; startJson: string }>('SELECT project, start_json AS startJson FROM product_runs WHERE start_json IS NOT NULL')) {
    let start: ProductStart | undefined;
    try {
      start = JSON.parse(row.startJson) as ProductStart;
    } catch {
      continue;
    }
    if (start?.failure?.looking) {
      core.run('UPDATE product_runs SET start_json = ? WHERE project = ?', JSON.stringify({ ...start, failure: { ...start.failure, looking: false } }), row.project);
      core.emit({ table: 'product_runs', op: 'update', id: row.project });
    }
  }
}

/** The last refresh of the running product after a merge, as it was kept (`ProductRefresh`). */
export function lastRefresh(host: ProductRunsHost, project: string): ProductRefresh | undefined {
  return host.deps.state ? host.deps.state.get<ProductRefresh>(`refreshed:${project}`) : host.refreshes.get(project);
}

/** Keeps how the refresh after a merge stands, for the Run page; told to the screens. */
export function keepRefresh(host: ProductRunsHost, project: string, refresh: ProductRefresh): void {
  if (host.deps.state) {
    host.deps.state.set(`refreshed:${project}`, refresh);
  } else {
    host.refreshes.set(project, refresh);
  }
  host.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
}

/** Whether Relay is busy with the product now: starting or stopping it, or backing up or restoring its data. */
export function busyNow(host: ProductRunsHost, project: string): boolean {
  return host.working.has(project) || (host.guarding.get(project) ?? 0) > 0;
}

/** Runs work on the project's data (a backup, a restore), said to be under way meanwhile (`busyNow`). */
export async function guarded<T>(host: ProductRunsHost, project: string, work: () => Promise<T>): Promise<T> {
  host.guarding.set(project, (host.guarding.get(project) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = (host.guarding.get(project) ?? 1) - 1;
    if (left > 0) {
      host.guarding.set(project, left);
    } else {
      host.guarding.delete(project);
    }
  }
}

/** Restarts some of the product's Docker Compose services, from the folder it runs from. What it printed, and its exit code. */
export async function restartServices(host: ProductRunsHost, project: string, names: string[]): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
  const { recipe } = host.recipe(project);
  const compose = recipe ? composeCommand(recipe.start) : undefined;
  if (!compose || names.some((name) => !/^[\w.-]+$/.test(name))) {
    return { code: 1, tail: 'The product is not run with Docker Compose, so its services cannot be restarted one by one.', timedOut: false };
  }
  return host.deps.commands.run({ cwd: host.row(project)?.folder ?? project, command: `${compose} restart ${names.join(' ')}`, timeoutMs: RUN_MS, tailChars: 20_000 });
}

/**
 * What can be run: the project itself, with the owner's real data (stage 2, B.3a: a milestone has no branch to run
 * from). A slice is looked at once it is merged: nothing waits for the owner in a copy of its own (decision 1).
 */
export function targets(_host: ProductRunsHost, _project: string): RunTarget[] {
  return [{ key: MAIN_TARGET, title: 'main (what is merged)', kind: 'main' as const }];
}

/** Relay's own record of its last start or stop of the product: what it did, not whether the product is up. */
export function own(host: ProductRunsHost, project: string): ProductRun | null {
  let row = host.row(project);
  // Left as starting or stopping by a Relay that was closed in the middle of it: nothing is doing that now, so it is not said to be
  if (row && (row.state === 'starting' || row.state === 'stopping') && !host.working.has(project)) {
    row = { ...row, state: row.state === 'starting' ? 'failed' : 'stopped', reason: row.state === 'starting' ? 'Relay was closed while it was starting' : null };
  }
  return row ? { target: row.target, state: row.state, url: row.url, reason: row.reason, copied: row.copied, startedAt: row.startedAt, ...(row.start ? { start: row.start } : {}), ...(row.goneAt ? { goneAt: row.goneAt } : {}) } : null;
}

/** Resolves when no failed start is being read by Lead. For tests and shutdown. */
export async function quiet(host: ProductRunsHost): Promise<void> {
  while (host.reading.size) {
    await Promise.all([...host.reading]);
  }
}

/**
 * The product as every screen and tool is shown it: Relay's own run of it; or, when Relay is not running it and it
 * was last seen up all the same (`standing`), running, started outside Relay. Read without looking again: `seen`
 * looks first.
 */
export function view(host: ProductRunsHost, project: string): ProductView {
  const { recipe, problem } = host.recipe(project);
  const ownRun = own(host, project);
  const busy = ownRun?.state === 'running' || ownRun?.state === 'starting' || ownRun?.state === 'stopping';
  const run: ProductRun | null = recipe && !busy && host.outside.has(project) ? { target: MAIN_TARGET, state: 'running', url: recipe.url ?? null, reason: null, copied: false, startedAt: 0, outside: true } : ownRun;
  // (the last refresh after a merge, while the run it was made on lasts: a start since makes it old news, and an outside run with startedAt: 0 never inherits refreshes from before it was observed running)
  const refresh = host.lastRefresh(project);
  const since = run?.outside ? (host.outside.get(project) ?? Infinity) : (run?.startedAt ?? Infinity);
  const current = refresh && run?.state === 'running' && (refresh.at === null || (refresh.at >= since && (!run.outside || refresh.beganAt >= since))) ? refresh : undefined;
  return { recipe, problem, targets: host.targets(project), run, backups: host.backups(project), ...(current ? { refresh: current } : {}) };
}

/** The product as it is shown, looked at now (`standing`): what the Run page, the Project page's pill and the agents' tool read. */
export async function seen(host: ProductRunsHost, project: string): Promise<ProductView> {
  await host.standing(project);
  return host.view(project);
}

/**
 * Whether the product is up, and whether it was started outside Relay: THE one rule, for the Run page (which then
 * says "Running · started outside Relay" and offers Open, Restart and Stop, never Start) and for the backup taken
 * before a merge (`isRunning`).
 *
 * - Relay's own run of it is running or starting: up, and Relay's.
 * - Else it is up when something listens at its address, or (Docker Compose) one of its services runs.
 * - It is said to be started outside Relay when it is up and Relay is not stopping it; after a start of Relay's own
 *   that failed, only when its address answers (a failed start can leave some services up: that is not the product
 *   running).
 */
export async function standing(host: ProductRunsHost, project: string): Promise<{ up: boolean; outside: boolean }> {
  const { recipe } = host.recipe(project);
  const row = host.row(project);
  const state = own(host, project)?.state;
  let found = { up: false, outside: false };
  // (the same look for Relay's own run and one started outside it: something answers at its address, or one of its services runs)
  const look = async (): Promise<{ answers: boolean; serving: boolean }> => {
    const answers = !!recipe && !!(await portHolder(host, recipe.url));
    const serving = !!recipe && !answers && COMPOSE.test(recipe.start) && (await composeServices(host, project))?.some((service) => service.state === 'running' || service.state === 'starting') === true;
    return { answers, serving };
  };
  if (state === 'starting' || (state === 'running' && host.working.has(project))) {
    // (a start of this engine's own, under way: trusted; one left over from a quit is already failed, `own`)
    found = { up: true, outside: false };
  } else if (state === 'running' && row) {
    // Relay's own run, looked at again: its record survives a quit, and the product may have been stopped by hand,
    // crashed, or the computer restarted since. Nothing of it up: it is stopped, with when it was last seen up
    const seen = recipe ? await look() : { answers: false, serving: false };
    if (seen.answers || seen.serving) {
      found = { up: true, outside: false };
      host.deps.core.run('UPDATE product_runs SET seen_up_at = ? WHERE project = ?', host.deps.core.clock.now(), project);
    } else if (!host.working.has(project) && host.row(project)?.state === 'running') {
      host.save(project, { target: row.target, folder: row.folder, state: 'stopped', url: row.url, reason: null, log: row.log, copied: row.copied }, { goneAt: row.seenUpAt ?? row.startedAt });
      host.deps.log.info('product.gone', {});
    }
  } else if (recipe) {
    const { answers, serving } = await look();
    found = { up: answers || serving, outside: state !== 'stopping' && (answers || (serving && state !== 'failed')) };
  }
  // (kept, so what is shown without looking again says the same; told when it changes, so the screens read it again)
  if (found.outside !== host.outside.has(project)) {
    if (found.outside) {
      host.outside.set(project, host.deps.core.clock.now());
    } else {
      host.outside.delete(project);
    }
    host.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    host.deps.log.info('product.outside', { up: found.outside });
  }
  return found;
}

/** Every project with a run record or a run recipe, looked at again (`standing`): at the engine's start. */
export async function lookAgainAll(host: ProductRunsHost, projects: readonly string[] = []): Promise<void> {
  const seen = new Set<string>(host.deps.core.all<{ project: string }>('SELECT project FROM product_runs').map((row) => row.project));
  for (const project of projects) {
    if (host.recipe(project).recipe) {
      seen.add(project);
    }
  }
  for (const project of seen) {
    await host.standing(project).catch(() => undefined);
  }
}

/** The output of the last start or stop, to read when it failed. */
export function logOf(host: ProductRunsHost, project: string): string {
  return host.row(project)?.log ?? '';
}

export function row(host: ProductRunsHost, project: string): Row | undefined {
  const row = host.deps.core.get<Omit<Row, 'copied' | 'start' | 'goneAt'> & { copied: number; startJson: string | null; goneAt: number | null }>('SELECT project, target, folder, state, url, reason, log, copied, started_at AS startedAt, good_ms AS goodMs, start_json AS startJson, seen_up_at AS seenUpAt, gone_at AS goneAt FROM product_runs WHERE project = ?', project);
  if (!row) {
    return undefined;
  }
  const { startJson, goneAt, ...rest } = row;
  let start: ProductStart | undefined;
  try {
    start = startJson ? (JSON.parse(startJson) as ProductStart) : undefined;
  } catch {
    start = undefined;
  }
  return { ...rest, copied: !!row.copied, ...(start ? { start } : {}), ...(goneAt ? { goneAt } : {}) };
}

/**
 * Keeps the project's run. When it began running is kept from the moment it did (`started_at`, no longer overwritten
 * by every change); its start, step by step, is kept until another start (`more.start`, null to clear it); `goneAt`
 * only on the save that found it stopped outside Relay.
 */
export function save(host: ProductRunsHost, project: string, run: Omit<Row, 'project' | 'startedAt' | 'goodMs' | 'seenUpAt' | 'start' | 'goneAt'>, more: { start?: ProductStart | null; goneAt?: number } = {}): void {
  const { core } = host.deps;
  const before = host.row(project);
  const now = core.clock.now();
  const startedAt = run.state === 'running' ? (before?.state === 'running' && before.startedAt ? before.startedAt : now) : (before?.startedAt ?? now);
  const start = more.start === undefined ? (before?.start ?? null) : more.start;
  core.run(
    'INSERT INTO product_runs (project, target, folder, state, url, reason, log, copied, started_at, began_at, start_json, seen_up_at, gone_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET target = excluded.target, folder = excluded.folder, state = excluded.state, url = excluded.url, reason = excluded.reason, log = excluded.log, copied = excluded.copied, started_at = excluded.started_at, began_at = excluded.began_at, start_json = excluded.start_json, seen_up_at = excluded.seen_up_at, gone_at = excluded.gone_at',
    project,
    run.target,
    run.folder,
    run.state,
    run.url,
    run.reason,
    run.log,
    run.copied ? 1 : 0,
    startedAt,
    start?.beganAt ?? null,
    start ? JSON.stringify(start) : null,
    run.state === 'running' ? now : (before?.seenUpAt ?? null),
    more.goneAt ?? null,
  );
  core.emit({ table: 'product_runs', op: 'update', id: project });
}

export function inTurn<T>(host: ProductRunsHost, project: string, work: () => Promise<T>): Promise<T> {
  const run = async () => {
    host.working.add(project);
    try {
      return await work();
    } finally {
      host.working.delete(project);
    }
  };
  const next = (host.busy.get(project) ?? Promise.resolve()).then(run, run);
  host.busy.set(
    project,
    next.catch(() => undefined),
  );
  return next;
}
