import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { type ProductBackup, type ProductRefresh, type ProductService, MAIN_TARGET, runRecipeSchema, type ProductRun, type ProductStart, type ProductStep, type ProductView, type RefreshRule, type RunRecipe, type RunTarget, type StartFailure } from '../../shared/contracts/product';
import { failureWhat, hostOf, leftoversNote, recipeBackNote, stepNames } from '../../shared/runStart';
import { COMPOSE_VALUED, composeCommand, composeConfig, composeOptions, lastLines, markedCommand, plainLine, psRows, quoteWord, rowsOf, SERVICES_BEGIN, servicesOf, splitTop, STEP_MARK, stepsOf, withoutMarks } from './startSteps';
import { relativeInside } from '../../shared/contracts/changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Milestones } from '../slices/Milestones';
import type { SliceRecords } from '../slices/SliceRecords';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { recordsRoot } from '../records';
import { checkDiskSpace, MIN_BACKUP_FREE_BYTES } from '../core/diskGuard';

/** Why a refresh after a merge, left under way when Relay closed, is cut short. */
export const REFRESH_CUT_SHORT = 'Relay was closed while it was refreshing the running product.';

/** How long starting or stopping the product may take. */
const RUN_MS = 10 * 60_000;

interface Row extends ProductRun {
  project: string;
  folder: string;
  log: string | null;
  /** How long the last good start took (kept across starts). */
  goodMs: number | null;
  seenUpAt: number | null;
}

/** How long its address may take to answer once its start command has ended, when its recipe does not say. */
const ANSWER_S = 180;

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
  /** Whether the product's address answers: any answer to a request for it. A real request when not given. */
  answers?: (url: string) => Promise<boolean>;
  /** Lead reads a start that failed, in a chat of Relay's own that only looks: its reply. No reading without it. */
  ask?: (project: string, text: string) => Promise<string | undefined>;
  /** How often a start looks at its services (2 s) and at its address (1 s): shortened in tests. */
  timing?: { servicesMs?: number; answerMs?: number };
  /** Where small things are kept between runs (the last refresh after a merge); kept in memory without it. */
  state?: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
}

/** Whether something answers at an address: any HTTP or HTTPS answer at all, within 2 s. */
export function httpAnswers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const client = parsed.protocol === 'https:' ? https : http;
      const options = parsed.protocol === 'https:' ? { timeout: 2000, rejectUnauthorized: false } : { timeout: 2000 };
      const request = client.get(parsed, options, (response) => {
        response.resume();
        resolve(true);
      });
      request.on('timeout', () => (request.destroy(), resolve(false)));
      request.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/** How many backups of a project's data are kept. */
const BACKUPS_KEPT = 10;

/** Said to Lead whenever it reads a failure for the owner: the owner does not code, so nothing is theirs to do by hand. */
export const NO_HAND_WORK = 'The user does not code: never tell them to run a command, edit a file or add files by hand, and never say "a developer can". Say what Relay or Lead will change instead (a slice that fixes it, a recipe Lead corrects).';

/** The start of the reason a guessed start that failed is given, on the Run page: the guess is said to be one. */
export const GUESS_FAILED = 'Relay guessed how it starts, and that did not work:';

/**
 * Why a run recipe as typed cannot be saved, in a sentence, and which field it is about; null when it can: a start and
 * a stop, each one line; an address, when there is one, on http or https. THE check for what is typed (adding a
 * project's "Change", `runRecipeProblem`; and `saveRecipe`, the Run page's How it runs and Lead's `run_recipe_save`).
 */
export function recipeProblem(input: { start?: string; stop?: string; url?: string }): { problem: string; field: 'start' | 'stop' | 'url' } | null {
  const start = input.start?.trim() ?? '';
  const stop = input.stop?.trim() ?? '';
  const url = input.url?.trim() ?? '';
  if (!start) {
    return { problem: 'Say how it is started.', field: 'start' };
  }
  if (!stop) {
    return { problem: 'Say how it is stopped.', field: 'stop' };
  }
  for (const field of ['start', 'stop'] as const) {
    const command = field === 'start' ? start : stop;
    if (/[\r\n]/.test(command)) {
      return { problem: 'A start or a stop is one line: join commands with &&.', field };
    }
    if (command.length > 500) {
      return { problem: 'A start or a stop is at most 500 characters.', field };
    }
  }
  if (url && !/^https?:\/\/[^\s/:]+(:\d{2,5})?(\/\S*)?$/.test(url)) {
    return { problem: 'The address must be a web address, like http://localhost:3000.', field: 'url' };
  }
  return null;
}

/** `recipeProblem`'s sentence alone. */
export const runRecipeProblem = (input: { start?: string; stop?: string; url?: string }): string | null => recipeProblem(input)?.problem ?? null;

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
  private readonly live = new Map<string, ProductService[]>();
  /** Each project's Docker Compose config (its services and what each waits on), read once for its start command. */
  private readonly configs = new Map<string, { start: string; config: ReturnType<typeof composeConfig> }>();
  /** Stop was asked while a start waits for its address: it stops waiting. */
  private readonly cancelled = new Set<string>();
  /** Lead's readings of failed starts under way: for tests and shutdown. */
  private readonly reading = new Set<Promise<unknown>>();
  /** The projects whose data is being backed up or restored right now: nothing is refreshed meanwhile. */
  private readonly guarding = new Map<string, number>();
  /** The last refresh after a merge, without `deps.state`. */
  private readonly refreshes = new Map<string, ProductRefresh>();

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
   * Validates a run recipe without writing it: THE single source of truth used by `saveRecipe` and project-adding
   * discovery (`src/plan/adding.ts`). Each command is checked without running it (`docker compose config -q` for
   * Compose commands; file existence for other commands).
   */
  async checkRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh'; recipe?: RunRecipe }> {
    const parsed = runRecipeSchema.safeParse(given);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return { problem: field === 'start' || field === 'stop' ? `It needs a ${field} command.` : 'That is not a recipe Relay can use.', ...(field === 'start' || field === 'stop' ? { field } : {}) };
    }
    const recipe = parsed.data;
    const typed = recipeProblem(recipe);
    if (typed) {
      return typed;
    }
    const asked = new Set<string>();
    for (const field of ['start', 'stop', 'backup', 'restore'] as const) {
      const command = recipe[field];
      if (!command) {
        continue;
      }
      const problem = await this.commandProblem(project, command, asked);
      if (problem) {
        return { problem, field };
      }
    }
    const refresh = recipe.refresh ? await this.refreshProblem(project, recipe, recipe.refresh, asked) : null;
    if (refresh) {
      return { problem: refresh, field: 'refresh' };
    }
    return { problem: null, recipe };
  }

  /**
   * Saves how the project's product runs, after checking it: THE one way a recipe is changed, by the owner on Run ›
   * How it runs, and by Lead (`run_recipe_save`). Each command is checked without running it (`checkRecipe`).
   * The recipe it replaces is kept (`run.previous.json`), so it can be put back (`putBackRecipe`). Refused: why, in
   * one line, and which field it is about.
   */
  async saveRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
    const checked = await this.checkRecipe(project, given);
    if (checked.problem || !checked.recipe) {
      return { problem: checked.problem ?? 'That is not a recipe Relay can use.', ...(checked.field ? { field: checked.field } : {}) };
    }
    const recipe = checked.recipe;
    const before = this.recipe(project).recipe;
    // (the names of the old start's steps belong to its parts: kept only while the start command is the same)
    const saved: RunRecipe = before && before.start !== recipe.start && recipe.steps === before.steps ? { ...recipe, steps: undefined } : recipe;
    if (before) {
      writeRecipe(path.join(recordsRoot(project), 'run.previous.json'), before);
    }
    writeRecipe(path.join(recordsRoot(project), 'run.json'), saved);
    this.configs.delete(project);
    this.deps.log.info('product.recipe_saved', { compose: COMPOSE.test(saved.start) });
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    return { problem: null };
  }

  /** Puts back the recipe a save replaced. False when there is none to put back. */
  putBackRecipe(project: string): boolean {
    const dir = recordsRoot(project);
    const previous = path.join(dir, 'run.previous.json');
    if (!fs.existsSync(previous)) {
      return false;
    }
    fs.copyFileSync(previous, path.join(dir, 'run.json'));
    fs.rmSync(previous, { force: true });
    this.configs.delete(project);
    this.deps.log.info('product.recipe_put_back', {});
    this.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
    return true;
  }

  /**
   * "Restart it with the new command", after a save: started again from the project; when that start fails, the recipe
   * it replaced is put back, and the failure box says so (`start.note`).
   */
  async startNew(project: string): Promise<ProductView> {
    const view = await this.start(project, MAIN_TARGET);
    if (view.run?.state === 'failed' && this.putBackRecipe(project)) {
      const row = this.row(project);
      if (row?.start) {
        this.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: { ...row.start, note: recipeBackNote } });
      }
      return this.view(project);
    }
    return view;
  }

  /**
   * Why a command of a recipe cannot be used, checked without running it; null when it can. Each part of it (`a && b`):
   * the files it names must be in the project (a Docker Compose call's `-f`, `--file` and `--env-file`; any other
   * command's script or path, `namedFiles`); then a Docker Compose call must be accepted by `docker compose config -q`,
   * under its own `-f` and `-p` (read only: it starts, stops and changes nothing), each asked once.
   */
  private async commandProblem(project: string, command: string, asked = new Set<string>()): Promise<string | null> {
    for (const part of splitTop(command)) {
      const compose = composeOf(part);
      const missing = (compose ? compose.files : namedFiles(part)).find((file) => !fs.existsSync(path.resolve(project, file)));
      if (missing) {
        return `It names ${missing}, which is not in the project.`;
      }
      const check = compose ? `${composeCommand(part)} config -q` : undefined;
      if (check && !asked.has(check)) {
        asked.add(check);
        const checked = await this.deps.commands.run({ cwd: project, command: check, timeoutMs: 30_000, tailChars: 4000 });
        if (checked.code !== 0) {
          return `Docker Compose cannot read it: ${lastLine(checked.tail) || `exit code ${checked.code ?? 'none'}`}.`;
        }
      }
    }
    return null;
  }

  /**
   * Why the rules of what is done after a merge (`refresh`) cannot be used; null when they can. Each rule says when, by
   * at least one path, and does one thing: a command (checked as any command of a recipe is, `commandProblem`: the
   * files it names are in the project), or a restart of services, each named by the product's Docker Compose config
   * (read only, `config --format json`), or of the whole product.
   */
  private async refreshProblem(project: string, recipe: RunRecipe, rules: RefreshRule[], asked: Set<string>): Promise<string | null> {
    let services: string[] | undefined;
    for (const [index, rule] of rules.entries()) {
      const which = rules.length > 1 ? `Rule ${index + 1} of "After a merge"` : 'The rule of "After a merge"';
      const when = Array.isArray(rule.when) ? rule.when : [rule.when];
      if (!when.some((glob) => glob.trim())) {
        return `${which} does not say which changed files it is for.`;
      }
      if (!!rule.run === !!rule.restart) {
        return `${which} must do one thing: run a command, or restart services, or restart all.`;
      }
      if (rule.run) {
        if (/[\r\n]/.test(rule.run)) {
          return `${which} runs one line: join commands with &&.`;
        }
        const problem = await this.commandProblem(project, rule.run, asked);
        if (problem) {
          return `${which}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`;
        }
        continue;
      }
      if (rule.restart === 'all') {
        continue;
      }
      const compose = composeCommand(recipe.start);
      if (!compose) {
        return `${which} restarts services, but the product is not run with Docker Compose: restart all instead.`;
      }
      if (!services) {
        const read = await this.deps.commands.run({ cwd: project, command: `${compose} config --format json`, timeoutMs: 30_000, tailChars: 500_000 });
        services = read.code === 0 ? (composeConfig(read.tail) ?? []).map((service) => service.name) : [];
        if (read.code !== 0) {
          return `Docker Compose cannot read the product's services: ${lastLine(read.tail) || `exit code ${read.code ?? 'none'}`}.`;
        }
      }
      const unknown = (rule.restart ?? []).find((name) => !(services as string[]).includes(name));
      if (unknown) {
        return `${which} restarts ${unknown}, which is not a service of the product (it has ${(services.length ? services : ['none']).join(', ')}).`;
      }
    }
    return null;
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

  /**
   * Marks the recipe as one Relay guessed (adding a project, add-project.html), or no longer: its first Run proves it,
   * and one that fails says so on the Run page and has Lead correct it. Kept beside it in `run.json` as `guessed`.
   */
  markGuessed(project: string, on: boolean): void {
    const file = path.join(recordsRoot(project), 'run.json');
    try {
      const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (on) {
        kept.guessed = true;
      } else {
        delete kept.guessed;
      }
      fs.writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
    } catch {
      // (no recipe: nothing to mark)
    }
  }

  /** Whether the recipe is one Relay guessed and no Run has proved yet. */
  guessed(project: string): boolean {
    try {
      return (JSON.parse(fs.readFileSync(path.join(recordsRoot(project), 'run.json'), 'utf8')) as { guessed?: unknown }).guessed === true;
    } catch {
      return false;
    }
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
      const answers = !!recipe && !!(await this.portHolder(recipe.url));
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
   * Starts the product from a target, step by step (docs/design/mockups/run-starting.html). Whatever was running for
   * the project is stopped first. Its port is looked at before anything runs: held by the project's own containers left
   * from an earlier start, they are stopped and that is said; held by another program, nothing is started and the
   * program is named. Its start command runs with its output read as it comes, each part between its top-level `&&` a
   * step; with Docker Compose its services are read every 2 s. It is running only once its address answers. A start
   * that fails is read by Lead, in the background, before the owner is asked anything.
   */
  start(project: string, target: string): Promise<ProductView> {
    this.cancelled.delete(project);
    return this.inTurn(project, async () => {
      const { recipe, problem } = this.recipe(project);
      if (!recipe) {
        this.save(project, { target, folder: project, state: 'failed', url: null, reason: problem ?? 'Relay does not know how to run this project yet.', log: null, copied: false }, { start: null });
        return this.view(project);
      }
      const folder = this.folderOf(project, target);
      if (!folder) {
        this.save(project, { target, folder: project, state: 'failed', url: recipe.url ?? null, reason: target.startsWith('slice:') ? 'That slice has no work to run: it is merged, or being built again.' : 'That milestone has no work to run: it is merged, or not started.', log: null, copied: false }, { start: null });
        return this.view(project);
      }
      await this.stopNow(project, recipe);
      const { core, log } = this.deps;
      const now = () => core.clock.now();
      const host = hostOf(recipe.url);
      const parts = stepsOf(recipe);
      const compose = composeCommand(recipe.start);
      const start: ProductStart = { beganAt: now(), steps: rowsOf(parts), lastGoodMs: this.row(project)?.goodMs ?? null, tookMs: null, failure: null, note: null };
      if (recipe.url) {
        start.steps.push({ name: stepNames.answer(host), shown: null, state: 'ahead', startedAt: null, endedAt: null, line: null, services: false, address: true });
      }
      const base = { target, folder, url: recipe.url ?? null, copied: false };
      // Its address taken before anything runs: by its own containers left from an earlier start (stopped, and said),
      // or by another program (one started by hand and forgotten): its start would fail unseen, and the page shown
      // would be that program's, so it is named and the owner decides
      let holder = await this.portHolder(recipe.url);
      if (holder && compose) {
        const listed = await this.deps.commands.run({ cwd: folder, command: `${compose} ps --format json`, timeoutMs: 20_000, tailChars: 200_000 });
        const port = holder.port;
        const own = listed.code === 0 && psRows(listed.tail).some((row) => String(row.State ?? '').toLowerCase() === 'running' && (row.Publishers ?? []).some((one) => Number(one.PublishedPort) === port));
        if (own) {
          const step: ProductStep = { name: stepNames.leftovers, shown: null, state: 'now', startedAt: now(), endedAt: null, line: `they held port ${port}`, services: false };
          start.steps.unshift(step);
          this.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
          const stopped = await this.deps.commands.run({ cwd: folder, command: recipe.stop, timeoutMs: RUN_MS });
          Object.assign(step, { state: 'done', endedAt: now() });
          holder = await this.portHolder(recipe.url);
          start.note = holder ? null : leftoversNote(path.basename(project), port);
          log.info('product.leftovers_stopped', { port, code: stopped.code, freed: !holder });
        }
      }
      if (holder) {
        const at = now();
        start.steps = [{ name: stepNames.free(host), shown: null, state: 'failed', startedAt: null, endedAt: at, line: null, services: false }, ...start.steps.filter((step) => step.name !== stepNames.leftovers).map((step) => ({ ...step, state: 'skipped' as const }))];
        const what = failureWhat({ kind: 'port', step: undefined, waiting: [], holder, host });
        start.failure = { kind: 'port', what, at, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder };
        this.save(project, { ...base, state: 'failed', reason: what.replace(/\.$/, ''), log: null }, { start });
        log.info('product.port_taken', { port: holder.port });
        return this.view(project);
      }
      // A trial run (a milestone's, a slice's): on a copy of the owner's content, never the real thing
      const copied = folder !== project && this.copyContent(project, folder, recipe.content ?? []);
      Object.assign(base, { copied });
      const guessed = this.guessed(project);
      log.info('product.starting', { target: target === MAIN_TARGET ? MAIN_TARGET : target.startsWith('slice:') ? 'slice' : 'milestone', steps: parts.length });

      // The steps as the output says them: a marker before each part (one part needs none), and Docker Compose's own
      // lines for when its images are built and its services start
      const rows = parts.flatMap((part, index) => part.rows.map((row) => ({ part: index, phase: row.phase })));
      const offset = start.steps.length - rows.length - (recipe.url ? 1 : 0);
      const stepAt = (index: number) => start.steps[offset + index];
      let current = -1;
      const begin = (index: number) => {
        for (let earlier = 0; earlier < index; earlier++) {
          const step = stepAt(earlier);
          if (step.state === 'now' || step.state === 'ahead') {
            Object.assign(step, { state: 'done', startedAt: step.startedAt ?? now(), endedAt: now() });
          }
        }
        current = index;
        Object.assign(stepAt(index), { state: 'now', startedAt: now() });
      };
      let saved = 0;
      let soon: NodeJS.Timeout | undefined;
      const flush = () => {
        soon = undefined;
        saved = now();
        if (this.row(project)?.state === 'starting') {
          this.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
        }
      };
      const later = () => {
        if (!soon) {
          soon = setTimeout(flush, Math.max(0, 250 - (now() - saved)));
        }
      };
      let pending = '';
      const heard = (chunk: string) => {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop() ?? '';
        for (const raw of lines) {
          const line = plainLine(raw);
          const mark = line.startsWith(STEP_MARK) ? Number(line.slice(STEP_MARK.length).trim()) : NaN;
          if (!Number.isNaN(mark)) {
            const first = rows.findIndex((row) => row.part === mark);
            if (first >= 0) {
              begin(first);
            }
            continue;
          }
          if (!line.trim() || current < 0) {
            continue;
          }
          if (rows[current]?.phase === 'build' && SERVICES_BEGIN.test(line)) {
            begin(current + 1);
          }
          stepAt(current).line = line.trim().slice(0, 400);
        }
        later();
      };
      begin(0);
      this.live.delete(project);
      this.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
      // (its services, read every 2 s while it starts: each one's state, health and latest line)
      let reading = false;
      const read = async () => {
        if (!compose || reading) {
          return;
        }
        reading = true;
        try {
          const services = await this.readServices(project, folder, recipe, true);
          if (services && JSON.stringify(services) !== JSON.stringify(this.live.get(project))) {
            this.live.set(project, services);
            core.emit({ table: 'product_runs', op: 'update', id: project });
          }
        } finally {
          reading = false;
        }
      };
      const servicesTimer = setInterval(() => void read().catch(() => undefined), this.deps.timing?.servicesMs ?? 2000);
      try {
        const result = await this.deps.commands.run({ cwd: folder, command: parts.length > 1 ? markedCommand(parts) : recipe.start, timeoutMs: RUN_MS, onOutput: heard });
        if (pending) {
          heard('\n');
        }
        clearTimeout(soon);
        const tail = withoutMarks(result.tail);
        const failed = result.code !== 0;
        if (!failed) {
          for (let index = 0; index < rows.length; index++) {
            const step = stepAt(index);
            if (step.state !== 'done') {
              Object.assign(step, { state: 'done', startedAt: step.startedAt ?? now(), endedAt: now() });
            }
          }
          // Running only once its address answers: asked every second, for as long as its recipe allows
          const answer = start.steps.find((step) => step.address);
          let answered = !answer;
          if (answer && recipe.url) {
            Object.assign(answer, { state: 'now', startedAt: now() });
            this.save(project, { ...base, state: 'starting', reason: null, log: tail }, { start });
            const until = now() + (recipe.waitS ?? ANSWER_S) * 1000;
            const answers = this.deps.answers ?? httpAnswers;
            while (!answered && !this.cancelled.has(project) && now() < until && now() - start.beganAt < RUN_MS) {
              answered = await answers(recipe.url).catch(() => false);
              if (!answered) {
                await new Promise((resolve) => setTimeout(resolve, this.deps.timing?.answerMs ?? 1000));
              }
            }
            if (answered) {
              Object.assign(answer, { state: 'done', endedAt: now() });
            }
          }
          if (answered) {
            // (a start Relay guessed is proved by its first Run that answers: a guess no longer)
            if (guessed) {
              this.markGuessed(project, false);
            }
            start.tookMs = now() - start.beganAt;
            this.save(project, { ...base, state: 'running', reason: null, log: tail }, { start });
            core.run('UPDATE product_runs SET good_ms = ? WHERE project = ?', start.tookMs, project);
            log.info('product.started', { ok: true, ms: start.tookMs });
            return this.view(project);
          }
          if (this.cancelled.has(project)) {
            // (Stop was pressed while it waited for its address: what it started is stopped next, by Stop)
            this.save(project, { ...base, state: 'running', reason: null, log: tail }, { start });
            return this.view(project);
          }
        }
        // It failed: where, and what Docker Compose says of its services, before anything is said
        clearInterval(servicesTimer);
        const services = compose ? await this.readServices(project, folder, recipe, true) : undefined;
        if (services) {
          this.live.set(project, services);
        }
        const bad = services?.find((service) => service.health === 'unhealthy' || (service.state === 'exited' && service.exitCode !== 0));
        const kind: StartFailure['kind'] = result.timedOut ? 'timeout' : !failed ? 'address' : bad ? 'service' : 'step';
        const at = start.steps.findIndex((step) => step.state === 'now');
        const where = at >= 0 ? at : start.steps.findIndex((step) => step.state === 'ahead');
        start.steps.forEach((step, index) => {
          if (index === where) {
            Object.assign(step, { state: 'failed', startedAt: step.startedAt ?? now(), endedAt: now() });
          } else if (step.state === 'now' || step.state === 'ahead') {
            Object.assign(step, { state: 'skipped' });
          }
        });
        const waiting = kind === 'service' ? (services ?? []).filter((service) => service.state === 'waiting').map((service) => service.name) : [];
        const lines = bad ? (await this.lastLinesOf(folder, compose, bad.name)) || lastLinesOfText(tail) : lastLinesOfText(tail);
        const what = failureWhat({ kind, step: start.steps[where], service: bad, waiting, host, lastLine: lastLine(tail), waitS: recipe.waitS ?? ANSWER_S });
        start.failure = { kind, what, at: now(), step: where >= 0 ? where : null, service: bad?.name ?? null, waiting, lines, found: null, looking: !!this.deps.ask && !guessed, holder: null };
        // (one Relay guessed says so, and Lead is asked to correct it, adding.ts, instead of reading it for the owner)
        this.save(project, { ...base, state: 'failed', reason: guessed ? `${GUESS_FAILED} ${what.replace(/\.$/, '')}. Lead is asked to correct it` : what.replace(/\.$/, ''), log: tail }, { start });
        log.info('product.started', { ok: false, kind, code: result.code, timedOut: result.timedOut, guessed });
        if (!guessed) {
          this.diagnose(project, recipe, start);
        }
        return this.view(project);
      } finally {
        clearInterval(servicesTimer);
        clearTimeout(soon);
        if (this.row(project)?.state !== 'failed') {
          this.live.delete(project);
        }
      }
    });
  }

  /**
   * A failed start is read by Lead before the owner is asked (the owner's rule: never a bare Retry): what it printed,
   * and the failing service's last lines, with its normal tools to look, and nothing changed. Its few plain words are
   * the failure box's "What Lead found". Done in the background: the start has already said it failed.
   */
  private diagnose(project: string, recipe: RunRecipe, start: ProductStart): void {
    const ask = this.deps.ask;
    const failure = start.failure;
    if (!ask || !failure) {
      return;
    }
    const step = failure.step !== null ? start.steps[failure.step] : undefined;
    const text = [
      `Starting this project's product failed. ${failure.what}`,
      `Its start command: ${recipe.start}`,
      step ? `It failed at the step "${step.name}".` : '',
      failure.service ? `The last lines ${failure.service} printed:\n\n${failure.lines}` : `The end of what it printed:\n\n${failure.lines}`,
      `The end of the start's whole output:\n\n${this.logOf(project).slice(-3000)}`,
      'Do not change anything, and do not start or stop anything. Look at what you need (its compose files, its scripts, its logs). Then say, in one or two plain sentences a person who does not code can follow, what went wrong and what would put it right. Nothing else.',
      NO_HAND_WORK,
    ]
      .filter(Boolean)
      .join('\n\n');
    const work = ask(project, text)
      .catch(() => undefined)
      .then((said) => {
        const row = this.row(project);
        if (!row?.start?.failure || row.start.beganAt !== start.beganAt) {
          return;
        }
        const words = (said ?? '').replace(/\s+/g, ' ').trim().slice(0, 700);
        const read = { ...row.start, failure: { ...row.start.failure, found: words || null, looking: false } };
        this.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: read });
        this.deps.log.info('product.diagnosed', { found: !!words });
      });
    const tracked: Promise<unknown> = work.finally(() => this.reading.delete(tracked));
    this.reading.add(tracked);
  }

  /**
   * A merge landed after the failed start shown, and changed nothing it involved (`ProductRefresh`): the box stays, and
   * says it is from before that merge.
   */
  markFailureBefore(project: string, before: { after: string; at: number }): void {
    const row = this.row(project);
    if (row?.state !== 'failed' || !row.start?.failure) {
      return;
    }
    this.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: { ...row.start, failure: { ...row.start.failure, before } } });
  }

  /** A service's last 20 lines, from Docker Compose. */
  private async lastLinesOf(folder: string, compose: string | undefined, name: string): Promise<string> {
    if (!compose || !/^[\w.-]+$/.test(name)) {
      return '';
    }
    const read = await this.deps.commands.run({ cwd: folder, command: `${compose} logs --no-color --no-log-prefix --tail 20 ${name}`, timeoutMs: 20_000, tailChars: 20_000 });
    return read.code === 0 ? read.tail.trimEnd() : '';
  }

  /**
   * The product's services as Docker Compose has them, with health and each one's latest line (one `ps` and one
   * `logs --tail 1` for them all); `starting`, with the services not started yet said as waiting, and on what.
   */
  private async readServices(project: string, folder: string, recipe: RunRecipe, starting: boolean): Promise<ProductService[] | undefined> {
    const compose = composeCommand(recipe.start);
    if (!compose) {
      return undefined;
    }
    const [listed, logs] = await Promise.all([
      this.deps.commands.run({ cwd: folder, command: `${compose} ps --all --format json`, timeoutMs: 20_000, tailChars: 200_000 }),
      this.deps.commands.run({ cwd: folder, command: `${compose} logs --no-color --timestamps --tail 1`, timeoutMs: 20_000, tailChars: 200_000 }),
    ]);
    if (listed.code !== 0) {
      return undefined;
    }
    let known = this.configs.get(project);
    if (!known || known.start !== recipe.start) {
      const read = await this.deps.commands.run({ cwd: folder, command: `${compose} config --format json`, timeoutMs: 20_000, tailChars: 500_000 });
      known = { start: recipe.start, config: read.code === 0 ? composeConfig(read.tail) : undefined };
      this.configs.set(project, known);
    }
    return servicesOf(psRows(listed.tail), lastLines(logs.code === 0 ? logs.tail : ''), known.config, starting);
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
    const listed = recipe && COMPOSE.test(recipe.start) ? await this.readServices(project, this.row(project)?.folder ?? project, recipe, run?.state === 'starting' || run?.state === 'failed') : undefined;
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
  private save(project: string, run: Omit<Row, 'project' | 'startedAt' | 'goodMs' | 'seenUpAt' | 'start' | 'goneAt'>, more: { start?: ProductStart | null; goneAt?: number } = {}): void {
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

/** The last 20 lines of what a command printed. */
function lastLinesOfText(tail: string): string {
  return tail.trimEnd().split('\n').slice(-20).join('\n');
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

/**
 * The first Docker Compose call of a command: the options it gives Compose itself (`-f`, `--file`, `-p`,
 * `--project-name`, `--env-file`, `--project-directory`, `--profile` …), as they are to be given to `config`, and the
 * compose files among them. Undefined for a command that runs no Docker Compose. (Read by the one parser, `composeOptions`.)
 */
export function composeOf(command: string): { args: string[]; files: string[] } | undefined {
  const options = composeOptions(command);
  if (!options) {
    return undefined;
  }
  const args: string[] = [];
  const files: string[] = [];
  for (let index = 0; index < options.length; index++) {
    const word = options[index];
    const [flag, inline] = word.startsWith('--') && word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, undefined];
    const value = inline ?? (COMPOSE_VALUED.has(flag) ? options[++index] : undefined);
    if (value === undefined) {
      args.push(quoteWord(word));
      continue;
    }
    args.push(flag, quoteWord(value));
    if (flag === '-f' || flag === '--file' || flag === '--env-file') {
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

/** Which of a millisecond's backups a folder is: 1 for the first, n for "<stamp>-n". */
function backupSeq(id: string): number {
  const match = /Z-(\d+)$/.exec(id);
  return match ? Number(match[1]) : 1;
}

/**
 * The service a backup needs that is not running, as Docker Compose says it ("service \"db\" is not running", "no such
 * service: db", "container … is not running"), named by Compose or by the backup command's `exec`/`run <service>`.
 * Undefined when the backup failed for another reason.
 */
export function serviceDown(said: string, command: string | undefined): string | undefined {
  const named = /service "?([\w.-]+)"? is not running/i.exec(said)?.[1] ?? /no such service:? "?([\w.-]+)/i.exec(said)?.[1];
  if (named) {
    return named;
  }
  if (!/\bis not running\b/i.test(said)) {
    return undefined;
  }
  // ("docker compose exec -T db pg_dump …": the first word after exec or run and its flags)
  const words = (command ?? '').split(/\s+/);
  const at = words.findIndex((word, index) => (word === 'exec' || word === 'run') && words.slice(0, index).some((one) => /compose$/.test(one)));
  // (flags that take a value: -u, -e, -w and their long forms)
  const service = at >= 0 ? words.slice(at + 1).find((word, index, rest) => !word.startsWith('-') && !/^(-u|--user|-e|--env|-w|--workdir)$/.test(rest[index - 1] ?? '')) : undefined;
  return service ?? 'its service';
}
