import * as path from 'node:path';
import type { Baseline, BaselineStep, BaselineStepRow, CoreView, Recipe } from '../../shared/contracts/core';
import { couldNotStart } from '../checks/Checks';
import type { SQLInputValue } from 'node:sqlite';
import { composeDown, composeNameOf, hasCompose } from './compose';
import { pruneKept, unstageRelay } from './folder';
import { InstallCache } from './installCache';
import { forgetMerge, mergeCopyPath, mergeSlice, tidyFolder, type MergeInput, type MergeNote, type MergeResult } from './merge';
import { furnish, portsFor, recipeFromManifests, recipeInputs } from './recipe';
import { watchFolder, type FolderWatch } from './seal';
import { baselineIfDue, baselineNow, baselineOf, changed, due, removeCopy, runBaseline } from './coreBaseline';
import { removeSpare, spare, takeSpare } from './coreSpare';
import { ADDING, DAY_MS, EXEMPT, FLAG, real, ruled, type Flag, type NewCoreDeps, type Readiness, type Tried } from './newCoreTypes';

export type { NewCoreDeps, Readiness } from './newCoreTypes';

/**
 * Relay's new core, switched on one project at a time (docs/plans/relay-core.md, "How it is built"). This is the one
 * place that says whether it is on for a project, and what follows from that:
 *
 * - **Rule 1.** Nothing but the merge writes to the project folder: a chat in it only looks (`looksOnly`, `watch`),
 *   and a slice's work goes in through `merge`, which commits what was changed there outside Relay first.
 * - **Rule 4.** A project is proven buildable before anything builds: its baseline (`runBaseline`), the recipe it
 *   saves (`recipeOf`), and why nothing starts without one (`holds`).
 *
 * With the flag off a project is built and merged exactly as before; none of this is asked.
 */
export class NewCore {
  /** The projects it is on for, by their real path. */
  private readonly flags = new Map<string, Flag>();
  /** One baseline run per project at a time: whoever asks while one runs gets that one. */
  readonly running = new Map<string, Promise<Baseline>>();
  /** A copy's own ports, by its folder, worked out once. */
  readonly ports = new Map<string, Promise<Record<string, string>>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  stopped = false;
  /** Installed packages, kept by the key they were installed for: a copy with a key that is kept runs no install. */
  readonly cache: InstallCache;
  /** How each copy was last made ready: how long, step by step. */
  readonly readied = new Map<string, Readiness>();
  /** The spare copy of each project being made now, and when a project's spare was last made or taken. */
  readonly sparing = new Map<string, Promise<void>>();
  readonly spareUsed = new Map<string, number>();
  /** Copies that were the spare a moment ago. */
  readonly taken = new Set<string>();

  constructor(readonly deps: NewCoreDeps) {
    this.cache = new InstallCache(deps.home, deps.log);
    for (const [key, value] of Object.entries(deps.state.all())) {
      if (key.startsWith(FLAG) && value && typeof value === 'object') {
        this.flags.set(key.slice(FLAG.length), value as Flag);
      }
    }
  }

  // ---- The flag ----------------------------------------------------------------------------------

  /** The project a folder is, or is inside, when the new core is on for it. */
  projectOf(folder: string | null | undefined): string | undefined {
    if (!folder || !this.deps.home || !this.flags.size) {
      return undefined;
    }
    const at = real(folder);
    for (const [project, flag] of this.flags) {
      if (flag.on && (at === project || at.startsWith(project + path.sep))) {
        return project;
      }
    }
    return undefined;
  }

  /** Whether the new core is on for the project this folder is, or is inside. THE rule: everything else asks this. */
  on(folder: string | null | undefined): boolean {
    return this.projectOf(folder) !== undefined;
  }

  /** Turns it on for a project: its main branch is decided and its baseline is run. */
  async set(project: string, on: true): Promise<void> {
    const key = real(project);
    const flag: Flag = { ...(this.flags.get(key) ?? {}), on };
    this.flags.set(key, flag);
    this.deps.state.set(FLAG + key, flag);
    this.deps.log.info('core.flag', { project: key, on });
    // (its store may be a copy of the owner's: a copy of their project is not made, nor their tests run, by itself)
    if (this.deps.quiet?.()) {
      return;
    }
    if (this.deps.home) {
      await this.mainOf(key);
      // (a project being added is checked once the owner has said "Add": `addingDone`)
      if (this.adding(key)) {
        return;
      }
      // (a baseline that passed recently stands, and only its spare copy is still to be made: run again here it would
      // hold every build for as long again)
      if (this.passing(key) && !this.due(key)) {
        this.spare(key);
      } else {
        void this.runBaseline(key).catch(() => undefined);
      }
    }
  }

  /**
   * Adopts the project at every engine start: the new core is turned on for it when it is not on yet, and its
   * baseline is started. One already on is left as it is.
   */
  async decideDefault(project: string, adding = false): Promise<void> {
    if (!this.on(project)) {
      // (one the owner is adding through the window: its baseline waits for their "Add")
      if (adding) {
        this.deps.state.set(ADDING + real(project), true);
      }
      await this.set(project, true);
    }
  }

  /** Whether the project is being added, and its baseline waits for the owner's "Add" (`addingDone`). */
  adding(project: string): boolean {
    return this.deps.state.get<boolean>(ADDING + real(project)) === true;
  }

  /** The owner said "Add" (or took the project off the list): nothing waits any more, and its baseline is run when it is on. */
  addingDone(project: string, run = true): Promise<Baseline> | undefined {
    this.deps.state.set(ADDING + real(project), false);
    return run && this.on(project) ? this.runBaseline(project) : undefined;
  }

  /**
   * The project's main branch: the one its folder is kept on, and every slice is merged into. Decided once, when
   * the new core is first used on the project, and kept: the branch checked out then (where everything merged so
   * far went); with no branch checked out, the one the remote calls its head, else `main`, else `master`.
   */
  async mainOf(project: string): Promise<string | undefined> {
    const key = real(project);
    const flag = this.flags.get(key);
    if (flag?.main) {
      return flag.main;
    }
    const { git } = this.deps;
    const said = async (args: string[]) => ((result) => (result.code === 0 ? result.stdout.trim() : ''))(await git.run(key, args));
    const has = async (name: string) => !!name && !!(await said(['rev-parse', '-q', '--verify', `refs/heads/${name}`]));
    let main = await said(['symbolic-ref', '-q', '--short', 'HEAD']);
    if (!main) {
      const remote = (await said(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '');
      main = (await has(remote)) ? remote : (await has('main')) ? 'main' : (await has('master')) ? 'master' : '';
    }
    if (!main) {
      return undefined;
    }
    const next: Flag = { ...(flag ?? { on: false }), main };
    this.flags.set(key, next);
    this.deps.state.set(FLAG + key, next);
    return main;
  }

  // ---- Rule 1: only the merge writes to the project folder ---------------------------------------

  /** A chat whose folder is the project folder only looks there: every one that is not in a copy of its own. */
  looksOnly(session: { cwd?: string | null; worktreeId?: string | null }): boolean {
    return !session.worktreeId && this.on(session.cwd);
  }

  /** Before a reply of such a chat: what puts back, after it, the files its own steps changed in the folder (`seal.ts`). */
  async watch(session: { cwd?: string | null; worktreeId?: string | null }, folder: string): Promise<FolderWatch | undefined> {
    return this.looksOnly(session) ? watchFolder(this.deps.git, this.deps.changes, folder) : undefined;
  }

  private note(project: string, note: MergeNote, runId?: string | null): void {
    this.deps.activity()?.record({ repoRoot: project, place: 'checkout', kind: note.kind, outcome: 'note', text: note.text, detail: note.detail, ref: note.ref, runId: runId ?? null });
    this.deps.log.info(`core.${note.kind}`, { project, ref: note.ref ?? '' });
  }

  /** The folder as a merge needs it (see `tidyFolder`): also asked for by itself, before a clash is settled against it. */
  async tidy(project: string, runId?: string | null): Promise<{ problem?: string }> {
    const main = await this.mainOf(project);
    return main ? tidyFolder({ git: this.deps.git, project: real(project), main, note: (note) => this.note(real(project), note, runId) }) : { problem: 'the project has no main branch Relay can find' };
  }

  /** The merged results of a project whose tests passed in this run of Relay (`MergeInput.passed`): the last few are enough. */
  private readonly testedTrees = new Map<string, Set<string>>();
  private passedFor(project: string): { has(tree: string): boolean; add(tree: string): void } {
    const trees = this.testedTrees.get(project) ?? new Set<string>();
    this.testedTrees.set(project, trees);
    return {
      has: (tree) => trees.has(tree),
      add: (tree) => {
        if (trees.size >= 20) {
          trees.clear();
        }
        trees.add(tree);
      },
    };
  }

  /** Merges a slice's branch into the project (see `mergeSlice`): the merge copy is given what the recipe says a copy needs. */
  async merge(input: { project: string; branch: string; message: string; runId?: string | null } & Pick<MergeInput, 'test' | 'beforeMove' | 'at' | 'preTested'>): Promise<MergeResult> {
    const project = real(input.project);
    const main = await this.mainOf(project);
    if (!main || !this.deps.home) {
      return { state: 'blocked', text: 'The project has no main branch Relay can find.' };
    }
    const result = await mergeSlice({
      git: this.deps.git,
      project,
      main,
      branch: input.branch,
      message: input.message,
      home: this.deps.home,
      keepCopy: true,
      furnish: async (copy) => {
        const failed = await this.prepare(project, copy);
        if (failed) {
          // (the recipe no longer works in a fresh copy: the baseline is run again, and says so)
          void this.runBaseline(project).catch(() => undefined);
          return `Relay could not get its merge copy ready to run the tests. ${failed.missing} The slice's work is kept; it is merged once the project installs again.`;
        }
        return undefined;
      },
      test: input.test,
      passed: this.passedFor(project),
      preTested: input.preTested,
      beforeMove: input.beforeMove,
      at: input.at,
      note: (note) => this.note(project, note, input.runId),
    });
    this.deps.log.info('core.merge', { project, state: result.state, runId: input.runId ?? '' });
    // (the merge copy is kept from one merge to the next: what the tests on the merged result left running in its
    // own containers is not. tiktok, 2026-11-30: its test database stayed up after every merge)
    await this.containersDown(mergeCopyPath(this.deps.home, project), project).catch(() => undefined);
    if (result.state === 'merged') {
      // What it merged may have changed what the recipe is worked out from (a lockfile, a manifest). When the recipe's
      // commands are the same, the tests that just passed on the merged result, installed for the new key, are the
      // proof for main as it now is: the baseline's record is moved on, and nothing is run again. Otherwise it is run
      if (!input.test || !(await this.adoptMerge(project, result.commit))) {
        void this.baselineIfDue(project).catch(() => undefined);
      }
      // (main moved: the spare copy is brought up to it, ready for the next build)
      this.spare(project);
    }
    return result;
  }

  /** Its job's record says it is merged: nothing more is kept of the merge in the project's git. */
  forget(project: string, branch: string): Promise<void> {
    return forgetMerge(this.deps.git, real(project), branch);
  }

  /** Relay's own leftovers in a project's index (see `unstageRelay`), looked for at every start and taken out. */
  async unstageLeftovers(project: string): Promise<number> {
    const gone = await unstageRelay(this.deps.git, project).catch(() => 0);
    if (gone) {
      this.note(real(project), { kind: 'leftovers_unstaged', text: `Took ${gone} leftover ${gone === 1 ? 'entry' : 'entries'} of Relay's own (.relay/) out of the project's index`, detail: null, ref: null });
    }
    return gone;
  }

  /**
   * Files another tool wrote in the project's `.relay/` that Relay's records did not hold were moved into the records
   * (`removeLeftoverRecords`) and the folder removed: said afterwards, as what Relay did in the folder.
   */
  keptFromProject(project: string, files: string[]): void {
    if (files.length) {
      this.note(real(project), { kind: 'relay_folder_kept', text: `${files.length}`, detail: files.join('\n'), ref: null });
    }
  }

  // ---- Rule 4: the baseline ----------------------------------------------------------------------

  /** The project's one baseline record; undefined when none was ever started (`coreBaseline.ts`). */
  baselineOf(project: string): Baseline | undefined {
    return baselineOf(this, project);
  }

  /** The recipe copies of the project are made with: the last one a baseline ran, when the new core is on. */
  recipeOf(project: string): Recipe | undefined {
    return this.on(project) ? (this.baselineOf(project)?.recipe ?? undefined) : undefined;
  }

  /**
   * The test command Relay runs for the project: the recipe's, when the new core is on and a baseline has run
   * (`none` when it has no tests). Undefined otherwise: the command is then found as before.
   */
  testCommand(project: string): string | undefined {
    const baseline = this.on(project) ? this.baselineOf(project) : undefined;
    return baseline?.recipe && baseline.state !== 'none' ? (baseline.recipe.test ?? 'none') : undefined;
  }

  /**
   * Why a slice of the project does not start, in plain words, or undefined when it may: no baseline, no builds.
   * Asked wherever a build is started. A slice made to fix the baseline is let through (`exempt`).
   */
  holds(project: string, specPath?: string): string | undefined {
    if (!this.on(project)) {
      return undefined;
    }
    const baseline = this.baselineOf(project);
    if (baseline?.state === 'passed' || baseline?.state === 'no_tests') {
      // (the test command the owner names in the rules is used at once: one edited since the baseline ran is proved
      // again before anything is built with it, not up to an hour later, when the next look finds the baseline due)
      return baseline.recipe && (ruled(real(project), baseline.recipe).test ?? null) !== (baseline.recipe.test ?? null) ? this.checkAgain(project) : undefined;
    }
    if (specPath && (this.deps.state.get<string[]>(EXEMPT + real(project)) ?? []).includes(specPath.replace(/\\/g, '/'))) {
      return undefined;
    }
    if ((!baseline || baseline.state === 'none') && this.adding(project)) {
      return 'Relay is still adding this project: it is checked once you have said "Add". Slices start once that has passed.';
    }
    if (!baseline || baseline.state === 'none') {
      // (asked before it was ever run: it is started now)
      void this.runBaseline(project).catch(() => undefined);
      return 'Relay is still checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.';
    }
    return `Nothing is built in this project until it can be installed and tested in a fresh copy of it. ${baseline.missing.join(' ')}`.trim();
  }

  /** Starts the baseline again (once: one under way is waited for) and says why nothing is built meanwhile. */
  private checkAgain(project: string): string {
    void this.runBaseline(project).catch(() => undefined);
    return 'Relay is checking this project again with the test command now named in its rules. Slices start once that has passed.';
  }

  /** Whether the project's last baseline passed (its tests pass, or it installs and has none). */
  passing(project: string): boolean {
    const state = this.baselineOf(project)?.state;
    return state === 'passed' || state === 'no_tests';
  }

  /** Whether this slice is one let build while the baseline fails (`exempt`): its own failures are its own, never the baseline's. */
  isExempt(project: string, specPath: string): boolean {
    return (this.deps.state.get<string[]>(EXEMPT + real(project)) ?? []).includes(specPath.replace(/\\/g, '/'));
  }

  /** Lets one slice build while the baseline fails: the slice that is to put it right. */
  exempt(project: string, specPath: string): void {
    const key = EXEMPT + real(project);
    this.deps.state.set(key, [...new Set([...(this.deps.state.get<string[]>(key) ?? []), specPath.replace(/\\/g, '/')])]);
  }

  /** Whether the baseline should be run again (`coreBaseline.ts`). */
  due(project: string): boolean {
    return due(this, project);
  }

  async baselineIfDue(project: string): Promise<Baseline | undefined> {
    return baselineIfDue(this, project);
  }

  /** Looks at every project it is on for, at start and every hour after: a baseline that is due is run. */
  start(everyMs = 60 * 60_000): void {
    const look = () => {
      for (const [project, flag] of this.flags) {
        if (flag.on && !this.stopped) {
          void this.baselineIfDue(project).catch(() => undefined);
          // (a spare nobody took for a day is a copy kept for nothing: it goes, and is made again when the project is next built in)
          if (Date.now() - (this.spareUsed.get(project) ?? Date.now()) > DAY_MS) {
            void this.removeSpare(project);
          }
        }
      }
    };
    // What Relay kept of a folder before it undid something there is kept for two weeks
    for (const [project, flag] of this.flags) {
      if (flag.on) {
        void pruneKept(this.deps.git, project).catch(() => undefined);
      }
    }
    look();
    this.timer = setInterval(look, everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** Resolves when no baseline is running (tests wait on this). */
  async settled(): Promise<void> {
    while (this.running.size || this.sparing.size) {
      await Promise.allSettled([...this.running.values(), ...this.sparing.values()]);
    }
  }

  /** Runs the project's baseline in a fresh copy of its main commit (`coreBaseline.ts`). */
  runBaseline(project: string): Promise<Baseline> {
    return runBaseline(this, project);
  }

  /**
   * A recipe the agent in charge gives (`build_recipe_save`): the baseline is run at once with it alone (after one
   * under way). Passed: it is the project's recipe from now on (`source: 'set'`, tried first by every later baseline,
   * as it is). Not: the baseline's record is put back as it was before, and `problem` says what failed. A
   * `check-command:` the owner set in the rules still names the test command (`ruled`), as it does for every recipe.
   */
  async saveRecipe(project: string, recipe: Omit<Recipe, 'source'>): Promise<{ problem: string | null; baseline: Baseline | undefined }> {
    const key = real(project);
    if (!this.on(key) || !this.deps.home) {
      return { problem: 'Relay\'s new core is not on for this project, so it has no recipe for building and testing it to change.', baseline: undefined };
    }
    if (this.deps.quiet?.()) {
      return { problem: 'Relay is starting nothing by itself in this project now (a quiet start, or a store another Relay made), so the recipe could not be tried.', baseline: undefined };
    }
    while (this.running.has(key)) {
      await this.running.get(key)?.catch(() => undefined);
    }
    const before = this.deps.core.get<Record<string, unknown>>('SELECT * FROM baselines WHERE project = ?', key);
    const run = baselineNow(this, key, ruled(key, { ...recipe, source: 'set' })).finally(() => {
      this.running.delete(key);
      changed(this, key);
    });
    this.running.set(key, run);
    const done = await run;
    if (done.state === 'passed' || done.state === 'no_tests') {
      return { problem: null, baseline: done };
    }
    // (the record as it was: what builds go on being made with, and what the screens say of it)
    this.deps.core.transaction(() => {
      this.deps.core.run('DELETE FROM baselines WHERE project = ?', key);
      if (before) {
        const columns = Object.keys(before);
        this.deps.core.run(`INSERT INTO baselines (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...columns.map((column) => (column === 'running_since' ? null : before[column]) as SQLInputValue));
      }
      this.deps.core.emit({ table: 'baselines', op: 'update', id: key });
    });
    this.deps.log.info('baseline.recipe_put_back', { project: key });
    return { problem: done.missing.join(' ') || 'It could not be installed and tested in a fresh copy.', baseline: done };
  }

  /** What each baseline under way is doing now (this run of Relay only): said to the owner as how far along it is (`checkingSaid`). */
  readonly doing = new Map<string, BaselineStep>();
  /** The steps of each baseline under way, with their own times and latest lines (`provingSteps` says them). */
  readonly stepRows = new Map<string, BaselineStepRow[]>();
  /** Who is told the output of a command run in a copy, by the copy: the baseline's, which says its latest line. */
  readonly outputOf = new Map<string, (text: string) => void>();
  readonly lineSaid = new Map<string, number>();

  async removeCopy(project: string, copy: string): Promise<void> {
    return removeCopy(this, project, copy);
  }

  /**
   * Makes a copy self-contained, from the recipe (the project's own, unless one is being tried): its own ports, what
   * it borrows and is given and its data (`furnish`, cloned where the volume can), then its packages (`install`).
   * Returns the install that failed, when one did. Used for every copy of a project the new core is on for: a
   * build's, the merge's, the baseline's, the spare. Safe to run again on a copy: what is there is left.
   *
   * Each step is timed, and the times are kept for whoever made the copy (`readiness`): a copy whose packages are
   * kept is to be ready in under 2 seconds for a small project and 5 for a large one. Over 5 seconds, the slow step
   * is logged.
   */
  async prepare(project: string, copy: string, trying?: Recipe, checkoutMs?: number, /** Told when its packages begin (the baseline's step rows). */ onStep?: (step: 'install') => void): Promise<(Tried & { ok: false }) | undefined> {
    const recipe = trying ?? this.baselineOf(project)?.recipe;
    if (!recipe) {
      return undefined;
    }
    const steps: Readiness['steps'] = checkoutMs !== undefined ? [{ name: 'checkout', ms: checkoutMs }] : [];
    const timed = async <T>(name: string, work: () => Promise<T>, how?: (value: T) => string | undefined): Promise<T> => {
      const began = Date.now();
      const value = await work();
      steps.push({ name, ms: Date.now() - began, ...(how?.(value) ? { how: how(value) } : {}) });
      return value;
    };
    const env = await timed('ports', () => this.envFor(copy, project, recipe));
    await timed('data', () => furnish(this.deps.git, real(project), copy, recipe, env));
    onStep?.('install');
    const packages = await timed('packages', () => this.install(project, copy, recipe, env), (done) => ('how' in done ? done.how : undefined));
    if ('how' in packages && packages.how && packages.how !== 'installed') {
      this.outputOf.get(copy)?.(packages.how);
    }
    const ms = steps.reduce((sum, step) => sum + step.ms, 0);
    const how: Readiness = { ms, steps, ...(this.taken.delete(copy) ? { spare: true } : {}) };
    this.readied.set(copy, how);
    this.cache.readied(copy, how);
    if (ms > 5000) {
      const slowest = [...steps].sort((a, b) => b.ms - a.ms)[0];
      this.deps.log.warn('copy.slow', { project, ms, step: slowest.name, stepMs: slowest.ms, how: slowest.how ?? '' });
    } else {
      this.deps.log.info('copy.ready', { project, ms });
    }
    return 'failed' in packages ? packages.failed : undefined;
  }

  /** How a copy was last made ready: how long, step by step ("checkout 0.9, packages 0.3 (from cache), data 0.2"). */
  readiness(copy: string): Readiness | undefined {
    // (asked after a restart, it is read from the copy itself: a slice whose build was cut off still says how its copy was made)
    const kept = this.readied.get(copy) ?? (this.cache.readiedOf(copy) as Readiness | undefined);
    return kept && typeof kept.ms === 'number' && Array.isArray(kept.steps) ? kept : undefined;
  }

  /**
   * A copy's packages, as its own files ask for them now (its dependency key, `InstallCache.keyOf`): already
   * installed for that key, nothing is done; kept for that key, they are cloned in and no install runs; else the
   * recipe's install commands are run, and what they leave is kept under the key for every later copy.
   */
  private async install(project: string, copy: string, recipe: Recipe, env: Record<string, string>): Promise<{ how: string } | { failed: Tried & { ok: false } }> {
    if (!recipe.install.length) {
      return { how: '' };
    }
    const key = this.cache.keyOf(copy, recipe);
    if (this.cache.installedIn(copy) === key) {
      return { how: 'already there' };
    }
    const cloned = await this.cache.restore(real(project), key, copy);
    if (cloned) {
      this.cache.installed(copy, key);
      return { how: cloned === 'clone' ? 'from cache' : cloned === 'links' ? 'from cache, as links' : 'from cache, copied' };
    }
    for (const command of recipe.install) {
      const installed = await this.deps.commands.run({ cwd: copy, command, env, timeoutMs: 20 * 60_000, ...(this.outputOf.has(copy) ? { onOutput: this.outputOf.get(copy) } : {}) });
      if (installed.code !== 0) {
        const why = couldNotStart(installed.code, installed.tail) ? 'could not start on this computer' : installed.timedOut ? 'did not finish in 20 minutes' : `ended with exit code ${installed.code ?? 'none'}`;
        return { failed: { ok: false, command, output: installed.tail, missing: `It could not be installed in a fresh copy: \`${command}\` ${why}.` } };
      }
    }
    this.cache.installed(copy, key);
    await this.cache.save(real(project), key, copy);
    return { how: 'installed' };
  }

  /**
   * Before anything is run in a copy whose files may have changed since it was made ready (the tests of a slice that
   * added a dependency, a copy brought up to date on main): its packages are made to fit its files, by Relay. The
   * tests never depend on whether an agent remembered to install. Says whether anything was done, how, and how long
   * it took; or the install that failed.
   */
  async ensureInstalled(project: string, copy: string): Promise<{ changed: boolean; how?: string; ms: number; failed?: { command: string; output: string } }> {
    const recipe = this.recipeOf(project);
    if (!recipe?.install.length || this.cache.installedIn(copy) === this.cache.keyOf(copy, recipe)) {
      return { changed: false, ms: 0 };
    }
    const began = Date.now();
    const done = await this.install(project, copy, recipe, await this.envFor(copy, project, recipe));
    const ms = Date.now() - began;
    this.deps.log.info('copy.packages', { project, ms, how: 'how' in done ? done.how : 'failed' });
    return 'failed' in done ? { changed: true, ms, failed: { command: done.failed.command, output: done.failed.output } } : { changed: true, how: done.how, ms };
  }

  /**
   * A merge changed what the recipe is worked out from, and its own tests passed on the merged result, installed for
   * the new key. When the project's files still give the same commands, that run is the proof for main as it is now:
   * the baseline's record is moved on to this commit, and nothing is installed or tested a second time (no slice
   * waits on a baseline whose answer is already known). False when the commands changed: the baseline is then run.
   */
  private async adoptMerge(project: string, commit: string): Promise<boolean> {
    const baseline = this.baselineOf(project);
    // (whatever the state before: a merge whose own tests passed is the passing baseline, the fix of a failed one too)
    if (!baseline?.recipe || this.running.has(project)) {
      return false;
    }
    const now = await recipeFromManifests(this.deps.git, project).catch(() => undefined);
    const same = (a: Recipe, b: Recipe) => a.test === b.test && a.install.join('\n') === b.install.join('\n');
    if (!now || (baseline.recipe.source === 'manifests' && !same(now, baseline.recipe))) {
      return false;
    }
    const { core } = this.deps;
    core.transaction(() => {
      core.run(
        `UPDATE baselines SET state = 'passed', missing_json = CASE WHEN state = 'passed' THEN missing_json ELSE '[]' END, tail = CASE WHEN state = 'passed' THEN tail ELSE NULL END, inputs = ?, commit_sha = ?, at = ? WHERE project = ?`,
        recipeInputs(project),
        commit.slice(0, 7),
        core.clock.now(),
        project,
      );
      core.emit({ table: 'baselines', op: 'update', id: project });
    });
    this.deps.log.info('baseline.adopted', { project, commit: commit.slice(0, 7) });
    return true;
  }

  // ---- The spare copy ----------------------------------------------------------------------------

  /** Keeps ONE spare build copy of the project ready (`coreSpare.ts`). */
  spare(project: string): void {
    spare(this, project);
  }

  /** A new build copy asks for the spare (`coreSpare.ts`). */
  async takeSpare(project: string, target: string, branch: string, start: string): Promise<boolean> {
    return takeSpare(this, project, target, branch, start);
  }

  /** The project's spare copy is removed (`coreSpare.ts`). */
  async removeSpare(project: string): Promise<void> {
    return removeSpare(this, project);
  }

  /**
   * What everything Relay runs in a copy of the project is given: the project folder as `RELAY_PROJECT`, the copy's
   * own ports under the names the recipe has for them (`portsFor`), and a Docker Compose project name that is the
   * copy's alone (`composeNameOf`), so nothing run in a copy reaches the owner's containers or another copy's. Empty
   * when the new core is off for it.
   */
  async envFor(copy: string, project: string, trying?: Recipe): Promise<Record<string, string>> {
    const recipe = trying ?? this.recipeOf(project);
    if (!recipe) {
      return {};
    }
    // (the project folder itself runs on the ports, and under the Compose name, its own settings name)
    if (real(copy) === real(project)) {
      return { RELAY_PROJECT: real(project) };
    }
    const own = this.ports.get(copy) ?? portsFor(copy, recipe);
    this.ports.set(copy, own);
    return { RELAY_PROJECT: real(project), COMPOSE_PROJECT_NAME: composeNameOf(copy), ...(await own) };
  }

  /** Whether a folder is one of Relay's copies of a project (in Relay's own folder for them): never a project folder. */
  isCopy(folder: string | null | undefined): folder is string {
    const home = this.deps.home && path.resolve(this.deps.home);
    return !!home && !!folder && path.resolve(folder).startsWith(home + path.sep);
  }

  /** What an agent started in a copy is given besides: the copy's own Compose name, as the commands Relay runs there have. */
  agentEnv(folder: string | null | undefined): Record<string, string> {
    return this.isCopy(folder) ? { COMPOSE_PROJECT_NAME: composeNameOf(folder) } : {};
  }

  /**
   * The containers a copy's own Compose projects left running are taken down, with their volumes: when what ran in
   * it was ended by Relay (an agent that had gone silent, a slice the owner stopped) and when the copy is removed.
   * Its own are the one of Relay's name for it and every one Docker says was started from inside the copy's folder
   * (`composeDownCommand`). Only for a copy, only when it has a compose file, only when Docker is there; never the
   * project's own containers.
   */
  async containersDown(copy: string, project?: string): Promise<void> {
    // (`project`: for a copy whose folder may be gone already, the project it is a copy of says whether there is anything to ask Docker)
    if (!this.isCopy(copy) || !(hasCompose(copy) || (!!project && hasCompose(project)))) {
      return;
    }
    await composeDown(this.deps.commands, composeNameOf(copy), copy);
    this.deps.log.info('copy.containers_down', { copy: path.basename(copy) });
  }

  // ---- What the screens are told -----------------------------------------------------------------

  /** The new core as a screen is told of it (the plan's `core`); undefined when it is off for the project. */
  view(project: string): CoreView | undefined {
    const key = real(project);
    if (!this.on(key)) {
      return undefined;
    }
    const baseline = this.baselineOf(key) ?? null;
    const working = this.running.has(key);
    const outside = (this.deps.activity()?.list(key, 500) ?? [])
      .filter((action) => action.kind === 'outside_changes')
      .slice(0, 5)
      .map((action) => ({ at: action.at, text: action.text, files: (action.detail ?? '').split('\n').filter(Boolean), commit: action.ref }));
    const need: CoreView['need'] =
      !baseline || baseline.state === 'none'
        ? { kind: 'set-up', text: 'Relay is checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.', missing: [], output: null, working }
        : baseline.state === 'failed'
          ? { kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing: baseline.missing, output: baseline.tail, working }
          : null;
    return { on: true, main: this.flags.get(key)?.main ?? null, baseline, need, outside };
  }
}
