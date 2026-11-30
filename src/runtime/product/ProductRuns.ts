import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProductBackup, type ProductService, MAIN_TARGET, runRecipeSchema, type ProductRun, type ProductView, type RunRecipe, type RunTarget } from '../../shared/contracts/product';
import { relativeInside } from '../../shared/contracts/changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Milestones } from '../slices/Milestones';
import type { SliceRecords } from '../slices/SliceRecords';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { recordsRoot } from '../records';

/** How long starting or stopping the product may take. */
const RUN_MS = 10 * 60_000;

interface Row extends ProductRun {
  project: string;
  folder: string;
  log: string | null;
}

export interface ProductRunsDeps {
  core: StoreCore;
  commands: CommandRunner;
  log: RuntimeLog;
  worktrees: () => Worktrees | undefined;
  milestones: () => Milestones;
  slices: () => SliceRecords;
  /** Where a project's backups of its data are kept (`~/.relay/projects/<id>/backups`); none kept without it. */
  backupsOf?: (project: string) => string;
  /** What program already listens on a port of this computer (src/runtime/product/portOwner.ts); not looked at without it. */
  portOwner?: (port: number) => Promise<{ pid: string; command: string } | undefined>;
}

/** How many backups of a project's data are kept. */
const BACKUPS_KEPT = 10;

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
  private readonly outside = new Set<string>();

  constructor(private readonly deps: ProductRunsDeps) {}

  /** The project's run recipe, or why there is none to use. */
  recipe(project: string): { recipe: RunRecipe | null; problem: string | null } {
    const file = path.join(recordsRoot(project), 'run.json');
    if (!fs.existsSync(file)) {
      return { recipe: null, problem: null };
    }
    try {
      const parsed = runRecipeSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
      return parsed.success ? { recipe: parsed.data, problem: null } : { recipe: null, problem: '.relay/run.json does not say how to start and stop the product (it needs "start" and "stop").' };
    } catch {
      return { recipe: null, problem: '.relay/run.json cannot be read.' };
    }
  }

  /**
   * The one way the product's recipe is changed (Lead's `run_recipe_save`; the Run page's "How it runs"): checked
   * first, without running anything (`checkRecipe`), then saved over `run.json` in Relay's records, with the one it
   * replaces kept beside it (`run.previous.json`) so it can be put back (`putBackRecipe`). Refused: why, in one line,
   * and which field it is about; nothing is saved.
   */
  async saveRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' }> {
    const parsed = runRecipeSchema.safeParse(given);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return { problem: field === 'start' || field === 'stop' ? `It needs a ${field} command.` : 'That is not a recipe Relay can use.', ...(field === 'start' || field === 'stop' ? { field } : {}) };
    }
    const recipe = parsed.data;
    if (recipe.url && !/^https?:\/\/[^\s/]+/.test(recipe.url)) {
      return { problem: 'The address must be a web address, like http://localhost:3000.', field: 'url' };
    }
    const refused = await this.checkRecipe(project, recipe);
    if (refused) {
      this.deps.log.info('product.recipe_refused', {});
      return refused;
    }
    const before = this.recipe(project).recipe;
    if (before) {
      writeRecipe(path.join(recordsRoot(project), 'run.previous.json'), before);
    }
    writeRecipe(path.join(recordsRoot(project), 'run.json'), recipe);
    this.deps.log.info('product.recipe_saved', {});
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    return { problem: null };
  }

  /** Puts back the recipe a save replaced. False when there is none to put back. */
  putBackRecipe(project: string): boolean {
    const previous = path.join(recordsRoot(project), 'run.previous.json');
    if (!fs.existsSync(previous)) {
      return false;
    }
    fs.copyFileSync(previous, path.join(recordsRoot(project), 'run.json'));
    fs.rmSync(previous, { force: true });
    this.deps.log.info('product.recipe_put_back', {});
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    return true;
  }

  /**
   * Whether a recipe's commands can be used, without running the product: for a Docker Compose command, the compose
   * files it names are there and `docker compose <its own -f, -p, --env-file …> config -q` accepts them (read only: it
   * starts, stops and changes nothing); for any other command, the files it names (a script, `./x`) are in the project.
   */
  private async checkRecipe(project: string, recipe: RunRecipe): Promise<{ problem: string; field: 'start' | 'stop' | 'backup' | 'restore' } | null> {
    const asked = new Set<string>();
    for (const field of ['start', 'stop', 'backup', 'restore'] as const) {
      const command = recipe[field];
      if (!command) {
        continue;
      }
      const compose = composeOf(command);
      const files = compose ? compose.files : namedFiles(command);
      const missing = files.find((file) => !fs.existsSync(path.resolve(project, file)));
      if (missing) {
        return { problem: `\`${command}\` names ${missing}, which is not in the project.`, field };
      }
      const check = compose ? `docker compose${compose.args.length ? ` ${compose.args.join(' ')}` : ''} config -q` : undefined;
      if (check && !asked.has(check)) {
        asked.add(check);
        const checked = await this.deps.commands.run({ cwd: project, command: check, timeoutMs: 60_000 });
        if (checked.code !== 0) {
          return { problem: `Docker Compose does not accept \`${command}\`: ${lastLine(checked.tail) || `\`${check}\` ended with exit code ${checked.code ?? 'none'}`}.`, field };
        }
      }
    }
    return null;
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
    return row ? { target: row.target, state: row.state, url: row.url, reason: row.reason, copied: row.copied, startedAt: row.startedAt } : null;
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
    return { recipe, problem, targets: this.targets(project), run, backups: this.backups(project) };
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
    const state = this.own(project)?.state;
    let found = { up: false, outside: false };
    if (state === 'running' || state === 'starting') {
      found = { up: true, outside: false };
    } else if (recipe) {
      const answers = !!(await this.portHolder(recipe.url));
      const serving = !answers && COMPOSE.test(recipe.start) && (await this.composeServices(project))?.some((service) => service.state === 'running' || service.state === 'starting') === true;
      found = { up: answers || serving, outside: state !== 'stopping' && (answers || (serving && state !== 'failed')) };
    }
    // (kept, so what is shown without looking again says the same; told when it changes, so the screens read it again)
    if (found.outside !== this.outside.has(project)) {
      if (found.outside) {
        this.outside.add(project);
      } else {
        this.outside.delete(project);
      }
      this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
      this.deps.log.info('product.outside', { up: found.outside });
    }
    return found;
  }

  /** The output of the last start or stop, to read when it failed. */
  logOf(project: string): string {
    return this.row(project)?.log ?? '';
  }

  /** Starts the product from a target. Whatever was running for the project is stopped first. */
  start(project: string, target: string): Promise<ProductView> {
    return this.inTurn(project, async () => {
      const { recipe, problem } = this.recipe(project);
      if (!recipe) {
        this.save(project, { target, folder: project, state: 'failed', url: null, reason: problem ?? 'Relay does not know how to run this project yet.', log: null, copied: false });
        return this.view(project);
      }
      const folder = this.folderOf(project, target);
      if (!folder) {
        this.save(project, { target, folder: project, state: 'failed', url: recipe.url ?? null, reason: target.startsWith('slice:') ? 'That slice has no work to run: it is merged, or being built again.' : 'That milestone has no work to run: it is merged, or not started.', log: null, copied: false });
        return this.view(project);
      }
      await this.stopNow(project, recipe);
      // Its address taken by another program (one started by hand and forgotten): its start would fail unseen, and
      // the page shown would be that program's, so it is said instead
      const holder = await this.portHolder(recipe.url);
      if (holder) {
        this.save(project, { target, folder, state: 'failed', url: recipe.url ?? null, reason: `port ${holder.port} is already in use by another program (${holder.command}, process ${holder.pid}). Stop that program, then start this again`, log: null, copied: false });
        this.deps.log.info('product.port_taken', { port: holder.port });
        return this.view(project);
      }
      // A trial run (a milestone's, a slice's): on a copy of the owner's content, never the real thing
      const copied = folder !== project && this.copyContent(project, folder, recipe.content ?? []);
      this.save(project, { target, folder, state: 'starting', url: recipe.url ?? null, reason: null, log: null, copied });
      this.deps.log.info('product.starting', { target: target === MAIN_TARGET ? MAIN_TARGET : target.startsWith('slice:') ? 'slice' : 'milestone' });
      const result = await this.deps.commands.run({ cwd: folder, command: recipe.start, timeoutMs: RUN_MS });
      const failed = result.code !== 0;
      this.save(project, {
        target,
        folder,
        state: failed ? 'failed' : 'running',
        url: recipe.url ?? null,
        reason: failed ? (result.timedOut ? 'it did not start within ten minutes' : lastLine(result.tail) || `its start command ended with exit code ${result.code ?? 'none'}`) : null,
        log: result.tail,
        copied,
      });
      this.deps.log.info('product.started', { ok: !failed, code: result.code, timedOut: result.timedOut });
      return this.view(project);
    });
  }

  /** What already listens on the port of a product's address on this computer, if anything does. */
  private async portHolder(url: string | undefined): Promise<{ port: number; pid: string; command: string } | undefined> {
    const address = url ? /^\w+:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?/i.exec(url) : null;
    const port = address?.[2] ? Number(address[2]) : undefined;
    if (!port) {
      return undefined;
    }
    const owner = await this.deps.portOwner?.(port).catch(() => undefined);
    return owner ? { port, ...owner } : undefined;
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
      .sort((a, b) => b.at - a.at);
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
  async backup(project: string, why: string): Promise<string | null> {
    const { recipe } = this.recipe(project);
    const home = this.deps.backupsOf?.(project);
    if (!recipe || !home || !this.backsUp(project)) {
      return null;
    }
    const at = Date.now();
    const id = `${new Date(at).toISOString().replace(/[:.]/g, '-')}`;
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
      fs.rmSync(path.join(home, old.id), { recursive: true, force: true });
    }
    this.deps.log.info('product.backed_up', { id });
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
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
  async backupBeforeMerge(project: string, title: string, tries = 0): Promise<{ hold: string } | { note: string } | null> {
    if (!this.backsUp(project)) {
      return null;
    }
    const unsafe = await this.backup(project, `before "${title}" reaches the product`);
    if (!unsafe) {
      return null;
    }
    if (!(await this.isRunning(project))) {
      this.deps.log.info('product.backup_skipped', { why: 'not_running' });
      return { note: 'no backup of your data was taken: the product was not running' };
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
  async restore(project: string, id: string): Promise<string | null> {
    const { recipe } = this.recipe(project);
    const home = this.deps.backupsOf?.(project);
    const dir = home && /^[\w-]+$/.test(id) ? path.join(home, id) : undefined;
    if (!recipe || !dir || !fs.existsSync(path.join(dir, 'backup.json'))) {
      return 'That backup is not there any more.';
    }
    const before = await this.backup(project, 'Your data as it was before a restore');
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
    const listed = recipe && COMPOSE.test(recipe.start) ? await this.composeServices(project) : undefined;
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
    const listed = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: 'docker compose ps --all --format json', timeoutMs: 20_000, tailChars: 200_000 });
    return listed.code === 0 ? composeServices(listed.tail) : undefined;
  }

  /** A service's log, newest last: Docker Compose's last 300 lines of it, or what the product's start printed. */
  async serviceLog(project: string, name: string): Promise<string> {
    const { recipe } = this.recipe(project);
    if (recipe && COMPOSE.test(recipe.start) && name !== 'app' && /^[\w.-]+$/.test(name)) {
      const read = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `docker compose logs --no-color --no-log-prefix --tail 300 ${name}`, timeoutMs: 20_000, tailChars: 200_000 });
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
      const done = await this.deps.commands.run({ cwd: this.row(project)?.folder ?? project, command: `docker compose restart ${name}`, timeoutMs: RUN_MS });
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
    return this.inTurn(project, async () => {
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

  private async stopNow(project: string, recipe: RunRecipe): Promise<void> {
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
  private folderOf(project: string, target: string): string | undefined {
    if (target === MAIN_TARGET) {
      return project;
    }
    return undefined;
  }

  /** Copies the owner's content into the trial run's folder. True when there was content to copy and it was. */
  private copyContent(project: string, folder: string, content: string[]): boolean {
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

  private row(project: string): Row | undefined {
    const row = this.deps.core.get<Omit<Row, 'copied'> & { copied: number }>('SELECT project, target, folder, state, url, reason, log, copied, started_at AS startedAt FROM product_runs WHERE project = ?', project);
    return row && { ...row, copied: !!row.copied };
  }

  private save(project: string, run: Omit<Row, 'project' | 'startedAt'>): void {
    const { core } = this.deps;
    core.run(
      'INSERT INTO product_runs (project, target, folder, state, url, reason, log, copied, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET target = excluded.target, folder = excluded.folder, state = excluded.state, url = excluded.url, reason = excluded.reason, log = excluded.log, copied = excluded.copied, started_at = excluded.started_at',
      project,
      run.target,
      run.folder,
      run.state,
      run.url,
      run.reason,
      run.log,
      run.copied ? 1 : 0,
      core.clock.now(),
    );
    core.emit({ table: 'product_runs', op: 'update', id: project });
  }

  private inTurn<T>(project: string, work: () => Promise<T>): Promise<T> {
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

/** The last line a command printed that says something: why it failed, usually. */
function lastLine(tail: string): string {
  const line = tail
    .split('\n')
    .map((text) => text.trim())
    .filter(Boolean)
    .at(-1);
  return line ? line.slice(0, 200).replace(/\.$/, '') : '';
}

/** Whether `file` really is inside `folder` once links are followed: its nearest existing folder is resolved. */
export function insideForReal(folder: string, file: string): boolean {
  let at = path.dirname(file);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    at = path.dirname(at);
  }
  const real = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  // (the file itself may be a link too)
  const own = fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink() ? real(file) : path.join(real(at), path.relative(at, file));
  const root = real(folder);
  return own === root || own.startsWith(root + path.sep);
}

/** A start command that runs the product with Docker Compose. */
const COMPOSE = /\bdocker[ -]compose\b/;
/** Goes at a backup before a merge, in a row, before the merge goes on without one (said loudly). */
export const BACKUP_TRIES = 3;

/** `docker compose ps --format json`'s rows (a JSON array, or one object a line, by Docker's version) as services. */
export function composeServices(text: string): ProductService[] {
  const trimmed = text.trim();
  let rows: Record<string, unknown>[] = [];
  try {
    rows = trimmed.startsWith('[') ? (JSON.parse(trimmed) as Record<string, unknown>[]) : trimmed.split('\n').filter((line) => line.trim().startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
  return rows.map((row) => {
    const said = String(row.State ?? '').toLowerCase();
    const state = said === 'running' ? 'running' : said === 'exited' || said === 'dead' ? 'exited' : said === 'created' || said === 'restarting' ? 'starting' : said ? 'stopped' : 'unknown';
    const publishers = Array.isArray(row.Publishers) ? (row.Publishers as { PublishedPort?: number }[]) : [];
    const port = publishers.map((one) => Number(one.PublishedPort)).find((number) => number > 0) ?? null;
    return { name: String(row.Service ?? row.Name ?? 'service'), state, port, exitCode: typeof row.ExitCode === 'number' && state === 'exited' ? row.ExitCode : null };
  });
}

/** A recipe written as Relay keeps it. */
function writeRecipe(file: string, recipe: RunRecipe): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`);
}

/** A command's words, as a shell splits them (quotes kept together), with `&&`, `||`, `;` and `|` as words of their own. */
function words(command: string): string[] {
  return [...command.matchAll(/'([^']*)'|"((?:\\.|[^"\\])*)"|(&&|\|\||[;|])|([^\s'";|&]+)/g)].map((found) => found[1] ?? found[2] ?? found[3] ?? found[4]);
}

const quoted = (word: string) => (/^[\w./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/**
 * The first Docker Compose call of a command: the options it gives Compose itself (`-f`, `--file`, `-p`,
 * `--project-name`, `--env-file`, `--project-directory`, `--profile`), as they are to be given to `config`, and the
 * compose files among them. Undefined for a command that runs no Docker Compose.
 */
export function composeOf(command: string): { args: string[]; files: string[] } | undefined {
  const all = words(command);
  const at = all.findIndex((word, index) => word === 'docker-compose' || (word === 'docker' && all[index + 1] === 'compose'));
  if (at < 0) {
    return undefined;
  }
  const args: string[] = [];
  const files: string[] = [];
  const valued = new Map([['-f', true], ['--file', true], ['--env-file', true], ['-p', false], ['--project-name', false], ['--project-directory', false], ['--profile', false]]);
  for (let index = at + (all[at] === 'docker' ? 2 : 1); index < all.length; index++) {
    const word = all[index];
    const [flag, inline] = word.startsWith('--') && word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, undefined];
    if (!valued.has(flag)) {
      break;
    }
    const value = inline ?? all[++index];
    if (value === undefined) {
      break;
    }
    args.push(flag, quoted(value));
    if (valued.get(flag)) {
      files.push(value);
    }
  }
  return { args, files };
}

/** The files a command that is not Docker Compose names: a script or a path (`./run.sh`, `scripts/dev.py`), never a flag, a URL or a setting. */
export function namedFiles(command: string): string[] {
  return words(command).filter((word) => !/^(&&|\|\||;|\|)$/.test(word) && !word.startsWith('-') && !/[$=*?:]/.test(word) && (/^\.{1,2}\//.test(word) || /\.(sh|bash|py|js|mjs|cjs|ts|rb|ya?ml|toml|ini|json)$/i.test(word)));
}

/** A folder's size in bytes, everything in it. */
function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(at) : entry.isFile() ? fs.statSync(at).size : 0;
  }
  return total;
}
