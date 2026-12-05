import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProductBackup, type ProductRefresh, type ProductService, MAIN_TARGET, type ProductRun, type ProductStart, type ProductView, type RunRecipe, type RunTarget } from '../../shared/contracts/product';
import { composeCommand, composeConfig } from './startSteps';
import { relativeInside } from '../../shared/contracts/changes';
import { checkDiskSpace, MIN_BACKUP_FREE_BYTES } from '../core/diskGuard';

import { BACKUP_TRIES, BACKUPS_KEPT, COMPOSE, REFRESH_CUT_SHORT, RUN_MS, type ProductRunsDeps, type Row } from './productTypes';
import { checkRecipe as checkRecipeOf, guessed as guessedOf, markGuessed as markGuessedOf, putBackRecipe as putBackRecipeOf, recipe as recipeOf, saveRecipe as saveRecipeOf, startNew as startNewOf } from './productRecipe';
import { markFailureBefore as markFailureBeforeOf, portHolder, readServices, start as startOf } from './productStart';
import { backupSeq, composeServices, insideForReal, lastLine, serviceDown, sizeOf } from './productCompose';

export { BACKUP_TRIES, GUESS_FAILED, NO_HAND_WORK, REFRESH_CUT_SHORT, type ProductRunsDeps } from './productTypes';
export { httpAnswers, recipeProblem, runRecipeProblem } from './productRecipeRules';
export { composeOf, composeServices, insideForReal, namedFiles, serviceDown } from './productCompose';


/**
 * Runs the product for the owner to test, from the recipe kept with the project. One thing runs at a
 * time per project: the project as it is (main), or a milestone's work so far, from the milestone's
 * own worktree (so each slice shows up in the running product as it is merged, where the product
 * reloads itself). A milestone's trial run works on a copy of the owner's content, taken when it is
 * started, so unfinished work cannot damage the real content. A slice that waits for the owner's review can
 * be run too, from its own copy, the same way: it is how they look at it before it is merged anywhere.
 */
export class ProductRuns {
  /** One start or stop at a time per project. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** The projects whose product is being started or stopped right now, by this Relay. */
  private readonly working = new Set<string>();
  /** The projects whose product was last seen up though Relay did not start it (`standing`). */
  private readonly outside = new Map<string, number>();
  /** The services of a start under way, as last read (every 2 s): what `services` answers while it starts. */
  readonly live = new Map<string, ProductService[]>();
  /** Each project's Docker Compose config (its services and what each waits on), read once for its start command. */
  readonly configs = new Map<string, { start: string; config: ReturnType<typeof composeConfig> }>();
  /** Stop was asked while a start waits for its address: it stops waiting. */
  readonly cancelled = new Set<string>();
  /** Lead's readings of failed starts under way: for tests and shutdown. */
  readonly reading = new Set<Promise<unknown>>();
  /** The projects whose data is being backed up or restored right now: nothing is refreshed meanwhile. */
  private readonly guarding = new Map<string, number>();
  /** The last refresh after a merge, without `deps.state`. */
  private readonly refreshes = new Map<string, ProductRefresh>();

  constructor(readonly deps: ProductRunsDeps) {}

  recipe(project: string): { recipe: RunRecipe | null; problem: string | null } {
    return recipeOf(this, project);
  }

  checkRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh'; recipe?: RunRecipe }> {
    return checkRecipeOf(this, project, given);
  }

  saveRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
    return saveRecipeOf(this, project, given);
  }

  putBackRecipe(project: string): boolean {
    return putBackRecipeOf(this, project);
  }

  startNew(project: string): Promise<ProductView> {
    return startNewOf(this, project);
  }

  /**
   * At the engine's start, nothing half-done is kept as if it were going on: a refresh after a merge left under way
   * is cut short (for each of `projects`), and a failure being read ("Reading what it printed…") is no longer waited on (its reader is gone).
   */
  recover(projects: string[]): void {
    const { core } = this.deps;
    const now = core.clock.now();
    for (const project of projects) {
      const refresh = this.lastRefresh(project);
      if (refresh?.state === 'refreshing') {
        this.keepRefresh(project, { ...refresh, state: 'failed', at: now, line: REFRESH_CUT_SHORT, failure: { what: REFRESH_CUT_SHORT, lines: '', found: null, looking: false } });
      } else if (refresh?.failure?.looking) {
        this.keepRefresh(project, { ...refresh, failure: { ...refresh.failure, looking: false } });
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
  lastRefresh(project: string): ProductRefresh | undefined {
    return this.deps.state ? this.deps.state.get<ProductRefresh>(`refreshed:${project}`) : this.refreshes.get(project);
  }

  /** Keeps how the refresh after a merge stands, for the Run page; told to the screens. */
  keepRefresh(project: string, refresh: ProductRefresh): void {
    if (this.deps.state) {
      this.deps.state.set(`refreshed:${project}`, refresh);
    } else {
      this.refreshes.set(project, refresh);
    }
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
  }

  /** Whether Relay is busy with the product now: starting or stopping it, or backing up or restoring its data. */
  busyNow(project: string): boolean {
    return this.working.has(project) || (this.guarding.get(project) ?? 0) > 0;
  }

  /** Runs work on the project's data (a backup, a restore), said to be under way meanwhile (`busyNow`). */
  private async guarded<T>(project: string, work: () => Promise<T>): Promise<T> {
    this.guarding.set(project, (this.guarding.get(project) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this.guarding.get(project) ?? 1) - 1;
      if (left > 0) {
        this.guarding.set(project, left);
      } else {
        this.guarding.delete(project);
      }
    }
  }

  /** Restarts some of the product's Docker Compose services, from the folder it runs from. What it printed, and its exit code. */
  async restartServices(project: string, names: string[]): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
    const { recipe } = this.recipe(project);
    const compose = recipe ? composeCommand(recipe.start) : undefined;
    if (!compose || names.some((name) => !/^[\w.-]+$/.test(name))) {
      return { code: 1, tail: 'The product is not run with Docker Compose, so its services cannot be restarted one by one.', timedOut: false };
    }
    return this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `${compose} restart ${names.join(' ')}`, timeoutMs: RUN_MS, tailChars: 20_000 });
  }

  markGuessed(project: string, on: boolean): void {
    return markGuessedOf(this, project, on);
  }

  guessed(project: string): boolean {
    return guessedOf(this, project);
  }

  /**
   * What can be run: the project itself, with the owner's real data (stage 2, B.3a: a milestone has no branch to run
   * from). A slice is looked at once it is merged: nothing waits for the owner in a copy of its own (decision 1).
   */
  targets(_project: string): RunTarget[] {
    return [{ key: MAIN_TARGET, title: 'main (what is merged)', kind: 'main' as const }];
  }

  /** Relay's own record of its last start or stop of the product: what it did, not whether the product is up. */
  private own(project: string): ProductRun | null {
    let row = this.row(project);
    // Left as starting or stopping by a Relay that was closed in the middle of it: nothing is doing that now, so it is not said to be
    if (row && (row.state === 'starting' || row.state === 'stopping') && !this.working.has(project)) {
      row = { ...row, state: row.state === 'starting' ? 'failed' : 'stopped', reason: row.state === 'starting' ? 'Relay was closed while it was starting' : null };
    }
    return row ? { target: row.target, state: row.state, url: row.url, reason: row.reason, copied: row.copied, startedAt: row.startedAt, ...(row.start ? { start: row.start } : {}), ...(row.goneAt ? { goneAt: row.goneAt } : {}) } : null;
  }

  /** Resolves when no failed start is being read by Lead. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.reading.size) {
      await Promise.all([...this.reading]);
    }
  }

  /**
   * The product as every screen and tool is shown it: Relay's own run of it; or, when Relay is not running it and it
   * was last seen up all the same (`standing`), running, started outside Relay. Read without looking again: `seen`
   * looks first.
   */
  view(project: string): ProductView {
    const { recipe, problem } = this.recipe(project);
    const own = this.own(project);
    const busy = own?.state === 'running' || own?.state === 'starting' || own?.state === 'stopping';
    const run: ProductRun | null = recipe && !busy && this.outside.has(project) ? { target: MAIN_TARGET, state: 'running', url: recipe.url ?? null, reason: null, copied: false, startedAt: 0, outside: true } : own;
    // (the last refresh after a merge, while the run it was made on lasts: a start since makes it old news, and an outside run with startedAt: 0 never inherits refreshes from before it was observed running)
    const refresh = this.lastRefresh(project);
    const since = run?.outside ? (this.outside.get(project) ?? Infinity) : (run?.startedAt ?? Infinity);
    const current = refresh && run?.state === 'running' && (refresh.at === null || (refresh.at >= since && (!run.outside || refresh.beganAt >= since))) ? refresh : undefined;
    return { recipe, problem, targets: this.targets(project), run, backups: this.backups(project), ...(current ? { refresh: current } : {}) };
  }

  /** The product as it is shown, looked at now (`standing`): what the Run page, the Project page's pill and the agents' tool read. */
  async seen(project: string): Promise<ProductView> {
    await this.standing(project);
    return this.view(project);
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
  async standing(project: string): Promise<{ up: boolean; outside: boolean }> {
    const { recipe } = this.recipe(project);
    const row = this.row(project);
    const state = this.own(project)?.state;
    let found = { up: false, outside: false };
    // (the same look for Relay's own run and one started outside it: something answers at its address, or one of its services runs)
    const look = async (): Promise<{ answers: boolean; serving: boolean }> => {
      const answers = !!recipe && !!(await portHolder(this, recipe.url));
      const serving = !!recipe && !answers && COMPOSE.test(recipe.start) && (await this.composeServices(project))?.some((service) => service.state === 'running' || service.state === 'starting') === true;
      return { answers, serving };
    };
    if (state === 'starting' || (state === 'running' && this.working.has(project))) {
      // (a start of this engine's own, under way: trusted; one left over from a quit is already failed, `own`)
      found = { up: true, outside: false };
    } else if (state === 'running' && row) {
      // Relay's own run, looked at again: its record survives a quit, and the product may have been stopped by hand,
      // crashed, or the computer restarted since. Nothing of it up: it is stopped, with when it was last seen up
      const seen = recipe ? await look() : { answers: false, serving: false };
      if (seen.answers || seen.serving) {
        found = { up: true, outside: false };
        this.deps.core.run('UPDATE product_runs SET seen_up_at = ? WHERE project = ?', this.deps.core.clock.now(), project);
      } else if (!this.working.has(project) && this.row(project)?.state === 'running') {
        this.save(project, { target: row.target, folder: row.folder, state: 'stopped', url: row.url, reason: null, log: row.log, copied: row.copied }, { goneAt: row.seenUpAt ?? row.startedAt });
        this.deps.log.info('product.gone', {});
      }
    } else if (recipe) {
      const { answers, serving } = await look();
      found = { up: answers || serving, outside: state !== 'stopping' && (answers || (serving && state !== 'failed')) };
    }
    // (kept, so what is shown without looking again says the same; told when it changes, so the screens read it again)
    if (found.outside !== this.outside.has(project)) {
      if (found.outside) {
        this.outside.set(project, this.deps.core.clock.now());
      } else {
        this.outside.delete(project);
      }
      this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
      this.deps.log.info('product.outside', { up: found.outside });
    }
    return found;
  }

  /** Every project with a run record or a run recipe, looked at again (`standing`): at the engine's start. */
  async lookAgainAll(projects: readonly string[] = []): Promise<void> {
    const seen = new Set<string>(this.deps.core.all<{ project: string }>('SELECT project FROM product_runs').map((row) => row.project));
    for (const project of projects) {
      if (this.recipe(project).recipe) {
        seen.add(project);
      }
    }
    for (const project of seen) {
      await this.standing(project).catch(() => undefined);
    }
  }

  /** The output of the last start or stop, to read when it failed. */
  logOf(project: string): string {
    return this.row(project)?.log ?? '';
  }

  /**
   * Starts the product from a target, step by step (`productStart.ts`).
   */
  start(project: string, target: string): Promise<ProductView> {
    return startOf(this, project, target);
  }

  /** A failed start shown is said to be from before a merge (`productStart.ts`). */
  markFailureBefore(project: string, before: { after: string; at: number }): void {
    markFailureBeforeOf(this, project, before);
  }

  /** The backups of the project's data, newest first. */
  backups(project: string): ProductBackup[] {
    const dir = this.deps.backupsOf?.(project);
    if (!dir || !fs.existsSync(dir)) {
      return [];
    }
    return fs
      .readdirSync(dir)
      .map((id) => {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dir, id, 'backup.json'), 'utf8')) as { at: number; why: string; bytes: number };
          return { id, at: meta.at, why: meta.why, bytes: meta.bytes };
        } catch {
          return undefined;
        }
      })
      .filter((backup): backup is ProductBackup => !!backup)
      // (two in the same millisecond: the one made second has the higher "-n" on its folder)
      .sort((a, b) => b.at - a.at || backupSeq(b.id) - backupSeq(a.id));
  }

  /** Whether the project has data Relay can back up: files listed in its recipe, or a backup command. */
  backsUp(project: string): boolean {
    const { recipe } = this.recipe(project);
    return !!this.deps.backupsOf && !!recipe && (!!recipe.backup || !!recipe.content?.length);
  }

  /**
   * Backs up the project's data (B.3a): the files its recipe lists, and what its backup command writes, into a folder
   * of their own; the last 10 are kept. A problem in a line, or null (also when there is nothing to back up).
   */
  backup(project: string, why: string, /** Told the backup's id once it is made. */ made?: (id: string, at: number) => void, protectId?: string): Promise<string | null> {
    return this.guarded(project, () => this.backupNow(project, why, made, protectId));
  }

  private async backupNow(project: string, why: string, made?: (id: string, at: number) => void, protectId?: string): Promise<string | null> {
    const { recipe } = this.recipe(project);
    const home = this.deps.backupsOf?.(project);
    if (!recipe || !home || !this.backsUp(project)) {
      return null;
    }
    const disk = checkDiskSpace(home, MIN_BACKUP_FREE_BYTES, 'backup');
    if (!disk.ok) {
      this.deps.log.warn('product.backup_low_disk', { freeBytes: disk.freeBytes, minBytes: disk.minBytes });
      return disk.message;
    }
    const at = Date.now();
    // (a folder of its own, always: two backups in the same millisecond, the one taken just before a restore and the
    // one being restored, shared a folder, and the restore brought back what it was meant to undo)
    const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
    fs.mkdirSync(home, { recursive: true });
    let id = stamp;
    for (let n = 2; ; n++) {
      try {
        fs.mkdirSync(path.join(home, id));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        id = `${stamp}-${n}`;
      }
    }
    const dir = path.join(home, id);
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    try {
      for (const entry of recipe.content ?? []) {
        const inside = relativeInside(project, entry);
        const from = inside && path.join(project, inside);
        if (inside && from && fs.existsSync(from)) {
          fs.mkdirSync(path.dirname(path.join(dir, 'files', inside)), { recursive: true });
          fs.cpSync(from, path.join(dir, 'files', inside), { recursive: true });
        }
      }
      if (recipe.backup) {
        const made = await this.deps.commands.run({ cwd: project, command: recipe.backup, timeoutMs: RUN_MS, env: { RELAY_BACKUP_DIR: dir } });
        if (made.code !== 0) {
          throw new Error(lastLine(made.tail) || `its backup command ended with exit code ${made.code ?? 'none'}`);
        }
      }
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.deps.log.warn('product.backup_failed', { message: error instanceof Error ? error.message : String(error) });
      return `Your data could not be backed up: ${error instanceof Error ? error.message : String(error)}`;
    }
    fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({ at, why, bytes: sizeOf(dir) }, null, 2));
    for (const old of this.backups(project).slice(BACKUPS_KEPT)) {
      if (old.id === protectId) {
        continue;
      }
      fs.rmSync(path.join(home, old.id), { recursive: true, force: true });
    }
    this.deps.log.info('product.backed_up', { id });
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    made?.(id, at);
    return null;
  }

  /** Whether the product is up, whoever started it: the one rule's answer (`standing`). */
  async isRunning(project: string): Promise<boolean> {
    return (await this.standing(project)).up;
  }

  /**
   * The owner's data backed up before a merge reaches the product, and the one place that says what a backup that
   * could not be taken means for the merge (the owner, 2026-11-30: a merge never waits for ever on a backup):
   *
   * - taken, or nothing to back up: null, and the merge goes on;
   * - not taken, and the product is not running: there is no live data to protect in that state. The merge goes on,
   *   with `note` for the slice's list;
   * - not taken with the product running: `hold`, and the merge is tried again; at the `BACKUP_TRIES`th go in a row
   *   (`tries` so far, counted by whoever merges) the merge goes on with a loud `note`. The owner is never asked.
   */
  async backupBeforeMerge(project: string, title: string, tries = 0): Promise<{ hold: string } | { note: string } | { id: string; at: number } | null> {
    if (!this.backsUp(project)) {
      return null;
    }
    let made: { id: string; at: number } | undefined;
    const unsafe = await this.backup(project, `before "${title}" reaches the product`, (id, at) => (made = { id, at }));
    if (!unsafe) {
      // (the backup's id, for the slice's event list: what Revert offers back)
      return made ?? null;
    }
    if (!(await this.isRunning(project))) {
      this.deps.log.info('product.backup_skipped', { why: 'not_running' });
      return { note: 'no backup of your data was taken: the product was not running' };
    }
    // The service that holds the data is not running (the product counts as running while other services are up):
    // there is no live data to protect either, so it is merged at once, as for a product that is not running
    const down = serviceDown(unsafe, this.recipe(project).recipe?.backup);
    if (down) {
      this.deps.log.info('product.backup_skipped', { why: 'service_down' });
      return { note: `no backup of your data was taken: its database (${down}) was not running` };
    }
    if (tries + 1 >= BACKUP_TRIES) {
      this.deps.log.warn('product.backup_given_up', { tries: tries + 1 });
      return { note: `NO BACKUP OF YOUR DATA WAS TAKEN BEFORE THIS MERGE. Relay tried ${tries + 1} times and each failed. ${unsafe}. Back it up from the Run page before you use what this slice changed` };
    }
    return { hold: `${unsafe}` };
  }

  /**
   * Puts the project's data back from a backup: a backup of the data as it is now is taken first (so this can be undone
   * too), the product is stopped, the files put back and the restore command run, and the product started again when
   * it was running. A problem in a line, or null.
   */
  restore(project: string, id: string): Promise<string | null> {
    return this.guarded(project, () => this.restoreNow(project, id));
  }

  private async restoreNow(project: string, id: string): Promise<string | null> {
    const { recipe } = this.recipe(project);
    const home = this.deps.backupsOf?.(project);
    const dir = home && /^[\w-]+$/.test(id) ? path.join(home, id) : undefined;
    if (!recipe || !dir || !fs.existsSync(path.join(dir, 'backup.json'))) {
      return 'That backup is not there any more.';
    }
    const before = await this.backup(project, 'Your data as it was before a restore', undefined, id);
    if (before) {
      return `${before} Nothing was restored.`;
    }
    const wasRunning = (await this.seen(project)).run?.state === 'running';
    await this.stop(project);
    for (const entry of recipe.content ?? []) {
      const inside = relativeInside(project, entry);
      const kept = inside && path.join(dir, 'files', inside);
      const to = inside && path.join(project, inside);
      if (!inside || !kept || !to || !fs.existsSync(kept) || !insideForReal(project, to)) {
        continue;
      }
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(kept, to, { recursive: true });
    }
    let problem: string | null = null;
    if (recipe.restore) {
      const put = await this.deps.commands.run({ cwd: project, command: recipe.restore, timeoutMs: RUN_MS, env: { RELAY_BACKUP_DIR: dir } });
      problem = put.code === 0 ? null : `Its restore command did not finish: ${lastLine(put.tail) || `exit code ${put.code ?? 'none'}`}`;
    }
    if (wasRunning) {
      const started = await this.start(project, MAIN_TARGET);
      problem ??= started.run?.state === 'failed' ? `The data is back, but the product did not start again: ${started.run.reason ?? 'no reason given'}` : null;
    }
    this.deps.log.info('product.restored', { id, ok: !problem });
    return problem;
  }

  /** Stops the product wherever it runs from this folder (a copy about to be removed), with its own stop command. */
  async stopIfFrom(folder: string): Promise<void> {
    const rows = this.deps.core.all<{ project: string; folder: string; state: string }>('SELECT project, folder, state FROM product_runs');
    for (const row of rows.filter((one) => path.resolve(one.folder) === path.resolve(folder) && (one.state === 'running' || one.state === 'starting'))) {
      await this.stop(row.project);
    }
  }

  /**
   * The product's services, each with its state and port. With Docker Compose (its start command says so), read from
   * `docker compose ps`; otherwise the product itself is the one service, "app", standing as its run does.
   */
  async services(project: string): Promise<ProductService[]> {
    const { recipe } = this.recipe(project);
    const run = this.view(project).run;
    // (while a start of Relay's own is under way: what it read last, every 2 s; after one failed, read again with
    // the services it never started said as waiting)
    const live = this.live.get(project);
    if (live && run?.state === 'starting') {
      return live;
    }
    const listed = recipe && COMPOSE.test(recipe.start) ? await readServices(this, project, this.row(project)?.folder ?? project, recipe, run?.state === 'starting' || run?.state === 'failed') : undefined;
    if (listed) {
      return listed;
    }
    if (!recipe) {
      return [];
    }
    const port = run?.url ? Number(/:(\d+)/.exec(run.url.replace(/^\w+:\/\//, ''))?.[1] ?? '') || null : null;
    const state = run?.state === 'running' ? 'running' : run?.state === 'starting' ? 'starting' : run?.state === 'failed' ? 'exited' : 'stopped';
    return [{ name: 'app', state, port, exitCode: null }];
  }

  /** Docker Compose's own list of the product's services; undefined when it cannot be read (Docker is not running). */
  private async composeServices(project: string): Promise<ProductService[] | undefined> {
    const { recipe } = this.recipe(project);
    const compose = (recipe && composeCommand(recipe.start)) ?? 'docker compose';
    const listed = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `${compose} ps --all --format json`, timeoutMs: 20_000, tailChars: 200_000 });
    return listed.code === 0 ? composeServices(listed.tail) : undefined;
  }

  /** A service's log, newest last: Docker Compose's last 300 lines of it, or what the product's start printed. */
  async serviceLog(project: string, name: string): Promise<string> {
    const { recipe } = this.recipe(project);
    if (recipe && COMPOSE.test(recipe.start) && name !== 'app' && /^[\w.-]+$/.test(name)) {
      const read = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `${composeCommand(recipe.start) ?? 'docker compose'} logs --no-color --no-log-prefix --tail 300 ${name}`, timeoutMs: 20_000, tailChars: 200_000 });
      return read.tail;
    }
    return this.logOf(project);
  }

  /** Restarts one service (Docker Compose's own restart), or the whole product for "app". A problem in a line, or null. */
  async restartService(project: string, name: string): Promise<string | null> {
    const { recipe } = this.recipe(project);
    if (!recipe) {
      return 'Relay does not know how to run this project yet.';
    }
    if (COMPOSE.test(recipe.start) && name !== 'app' && /^[\w.-]+$/.test(name)) {
      const done = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `${composeCommand(recipe.start) ?? 'docker compose'} restart ${name}`, timeoutMs: RUN_MS });
      return done.code === 0 ? null : lastLine(done.tail) || `it ended with exit code ${done.code ?? 'none'}`;
    }
    const run = await this.start(project, this.row(project)?.target ?? MAIN_TARGET);
    return run.run?.state === 'failed' ? (run.run.reason ?? 'it did not start') : null;
  }

  /**
   * Stops what is running for the project: Relay's own run of it, or one started outside Relay, with the same stop
   * command from the project's folder. Whether that stopped one Relay did not start is looked at again before the
   * answer: still up, the answer says so (`run.outside`).
   */
  stop(project: string): Promise<ProductView> {
    // (a start that waits for its address stops waiting: Stop is not held behind it)
    this.cancelled.add(project);
    return this.inTurn(project, async () => {
      this.cancelled.delete(project);
      const { recipe } = this.recipe(project);
      if (recipe) {
        const state = this.row(project)?.state;
        const own = state === 'running' || state === 'starting' || state === 'failed';
        if (!own && (await this.standing(project)).outside) {
          this.save(project, { target: MAIN_TARGET, folder: project, state: 'stopping', url: recipe.url ?? null, reason: null, log: null, copied: false });
          const result = await this.deps.commands.run({ cwd: project, command: recipe.stop, timeoutMs: RUN_MS });
          this.save(project, { target: MAIN_TARGET, folder: project, state: 'stopped', url: recipe.url ?? null, reason: null, log: result.tail, copied: false });
          this.deps.log.info('product.stopped', { code: result.code, outside: true });
        } else {
          await this.stopNow(project, recipe);
        }
      }
      return this.seen(project);
    });
  }

  /** Stops what is running when it is this target: a slice that was approved or sent back is no longer what is shown. */
  stopIf(project: string, target: string): Promise<ProductView> {
    const row = this.row(project);
    return row?.target === target && (row.state === 'running' || row.state === 'starting') ? this.stop(project) : Promise.resolve(this.view(project));
  }

  /** The ready copy a job's work is in, when it has one. */
  private copyOf(runId: string | null): string | undefined {
    return runId ? this.deps.worktrees()?.list().find((worktree) => worktree.runId === runId && worktree.state === 'ready')?.path : undefined;
  }

  async stopNow(project: string, recipe: RunRecipe): Promise<void> {
    const row = this.row(project);
    if (!row || (row.state !== 'running' && row.state !== 'starting' && row.state !== 'failed')) {
      return;
    }
    // (said while its stop command runs: stopping can take a while, and a Start that waits on it would look like nothing happened)
    if (row.state !== 'failed') {
      this.save(project, { target: row.target, folder: row.folder, state: 'stopping', url: row.url, reason: null, log: row.log, copied: row.copied });
    }
    // (a failed start may have left part of it up: stopped all the same; its folder may be gone with its milestone)
    const result = fs.existsSync(row.folder) ? await this.deps.commands.run({ cwd: row.folder, command: recipe.stop, timeoutMs: RUN_MS }) : { code: 0, tail: '', timedOut: false };
    this.save(project, { target: row.target, folder: row.folder, state: 'stopped', url: row.url, reason: null, log: result.tail || row.log, copied: row.copied });
    this.deps.log.info('product.stopped', { code: result.code });
  }

  /** The folder a target runs from: the project itself, a milestone's own worktree, or the copy a slice was built in. */
  folderOf(project: string, target: string): string | undefined {
    if (target === MAIN_TARGET) {
      return project;
    }
    return undefined;
  }

  /** Copies the owner's content into the trial run's folder. True when there was content to copy and it was. */
  copyContent(project: string, folder: string, content: string[]): boolean {
    let copied = false;
    for (const entry of content) {
      const inside = relativeInside(project, entry);
      const from = inside && path.join(project, inside);
      if (!inside || !from || !fs.existsSync(from)) {
        continue;
      }
      const to = path.join(folder, inside);
      // (never through a link: a folder of the copy linked to the project would make this the owner's own file,
      // and the line below would delete it. Where it really is must be inside the copy)
      if (!insideForReal(folder, to)) {
        this.deps.log.warn('product.copy_linked', { entry: inside });
        continue;
      }
      try {
        fs.rmSync(to, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
        copied = true;
      } catch {
        this.deps.log.warn('product.copy_failed', {});
      }
    }
    return copied;
  }

  row(project: string): Row | undefined {
    const row = this.deps.core.get<Omit<Row, 'copied' | 'start' | 'goneAt'> & { copied: number; startJson: string | null; goneAt: number | null }>('SELECT project, target, folder, state, url, reason, log, copied, started_at AS startedAt, good_ms AS goodMs, start_json AS startJson, seen_up_at AS seenUpAt, gone_at AS goneAt FROM product_runs WHERE project = ?', project);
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
  save(project: string, run: Omit<Row, 'project' | 'startedAt' | 'goodMs' | 'seenUpAt' | 'start' | 'goneAt'>, more: { start?: ProductStart | null; goneAt?: number } = {}): void {
    const { core } = this.deps;
    const before = this.row(project);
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

  inTurn<T>(project: string, work: () => Promise<T>): Promise<T> {
    const run = async () => {
      this.working.add(project);
      try {
        return await work();
      } finally {
        this.working.delete(project);
      }
    };
    const next = (this.busy.get(project) ?? Promise.resolve()).then(run, run);
    this.busy.set(
      project,
      next.catch(() => undefined),
    );
    return next;
  }
}
