import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Baseline, CoreView, Recipe } from '../../shared/contracts/core';
import { recipeSchema } from '../../shared/contracts/core';
import type { Changes } from '../changes/Changes';
import { couldNotStart } from '../checks/Checks';
import type { CommandRunner } from '../commands/CommandRunner';
import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { ProjectState } from '../store/ProjectState';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import { NO_HOOKS, unstageRelay } from './folder';
import { forgetMerge, mergeCopyPath, mergeSlice, tidyFolder, type MergeInput, type MergeNote, type MergeResult } from './merge';
import { furnish, hooksOf, portsFor, recipeAsk, recipeFoundIn, recipeFromManifests, recipeInputs } from './recipe';
import { watchFolder, type FolderWatch } from './seal';

export interface NewCoreDeps {
  core: StoreCore;
  state: ProjectState;
  git: GitRunner;
  changes: Changes;
  commands: CommandRunner;
  log: RuntimeLog;
  /** Relay's own folder for copies of projects; without it there are no copies, and the new core is off everywhere. */
  home: string | undefined;
  activity(): GitActivity | undefined;
  /** Asks an agent in a chat of Relay's own that only looks, in a folder: its reply, or undefined when none could answer. */
  ask?(folder: string, text: string): Promise<string | undefined>;
}

/** What is kept of the flag for one project (`project_state`, key `newCore:<its folder>`). */
interface Flag {
  on: boolean;
  /** The branch the project folder is kept on, decided once. */
  main?: string;
}

const FLAG = 'newCore:';
/** Slices allowed to build while the baseline fails: the ones made to fix it. */
const EXEMPT = 'newCore.exempt:';
/** A baseline is run again at most this often when nothing it is worked out from has changed. */
const DAY_MS = 24 * 60 * 60_000;

const real = (folder: string): string => {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
};

interface BaselineRow {
  state: Baseline['state'];
  recipe_json: string | null;
  inputs: string | null;
  commit_sha: string | null;
  at: number | null;
  took_ms: number | null;
  tail: string | null;
  missing_json: string;
  hooks_json: string;
  running_since: number | null;
}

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
  private readonly running = new Map<string, Promise<Baseline>>();
  /** A copy's own ports, by its folder, worked out once. */
  private readonly ports = new Map<string, Promise<Record<string, string>>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly deps: NewCoreDeps) {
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

  /** Turns it on or off for a project. On: its main branch is decided and its baseline is run. Off: it is built and merged as before. */
  async set(project: string, on: boolean): Promise<void> {
    const key = real(project);
    const flag: Flag = { ...(this.flags.get(key) ?? {}), on };
    this.flags.set(key, flag);
    this.deps.state.set(FLAG + key, flag);
    this.deps.log.info('core.flag', { project: key, on });
    if (on && this.deps.home) {
      await this.mainOf(key);
      void this.runBaseline(key).catch(() => undefined);
    }
  }

  /**
   * Said once for a project that has no answer yet: on for one added to Relay from now on (`fresh`: its store was
   * made at this start), off for one Relay already had. An answer given, either way, is never changed here.
   */
  async decideDefault(project: string, fresh: boolean): Promise<void> {
    if (!this.flags.has(real(project))) {
      await this.set(project, fresh);
    }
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

  /** Merges a slice's branch into the project (see `mergeSlice`): the merge copy is given what the recipe says a copy needs. */
  async merge(input: { project: string; branch: string; message: string; runId?: string | null } & Pick<MergeInput, 'test' | 'beforeMove' | 'at'>): Promise<MergeResult> {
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
      beforeMove: input.beforeMove,
      at: input.at,
      note: (note) => this.note(project, note, input.runId),
    });
    this.deps.log.info('core.merge', { project, state: result.state, runId: input.runId ?? '' });
    if (result.state === 'merged') {
      // (what it merged may have changed what the recipe is worked out from: a lockfile, a manifest)
      void this.baselineIfDue(project).catch(() => undefined);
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

  // ---- Rule 4: the baseline ----------------------------------------------------------------------

  /** The project's one baseline record; undefined when none was ever started. */
  baselineOf(project: string): Baseline | undefined {
    const row = this.deps.core.get<BaselineRow>('SELECT state, recipe_json, inputs, commit_sha, at, took_ms, tail, missing_json, hooks_json, running_since FROM baselines WHERE project = ?', real(project));
    if (!row) {
      return undefined;
    }
    const list = (text: string): string[] => {
      try {
        const parsed = JSON.parse(text) as unknown;
        return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
      } catch {
        return [];
      }
    };
    let recipe: Recipe | null = null;
    try {
      const parsed = row.recipe_json ? recipeSchema.safeParse(JSON.parse(row.recipe_json)) : undefined;
      recipe = parsed?.success ? parsed.data : null;
    } catch {
      recipe = null;
    }
    return { state: row.state, running: row.running_since !== null && this.running.has(real(project)), recipe, at: row.at, tookMs: row.took_ms, commit: row.commit_sha, tail: row.tail, missing: list(row.missing_json), hooks: list(row.hooks_json) };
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
      return undefined;
    }
    if (specPath && (this.deps.state.get<string[]>(EXEMPT + real(project)) ?? []).includes(specPath.replace(/\\/g, '/'))) {
      return undefined;
    }
    if (!baseline || baseline.state === 'none') {
      // (asked before it was ever run: it is started now)
      void this.runBaseline(project).catch(() => undefined);
      return 'Relay is still checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.';
    }
    return `Nothing is built in this project until it can be installed and tested in a fresh copy of it. ${baseline.missing.join(' ')}`.trim();
  }

  /** Whether the project's last baseline passed (its tests pass, or it installs and has none). */
  passing(project: string): boolean {
    const state = this.baselineOf(project)?.state;
    return state === 'passed' || state === 'no_tests';
  }

  /** Lets one slice build while the baseline fails: the slice that is to put it right. */
  exempt(project: string, specPath: string): void {
    const key = EXEMPT + real(project);
    this.deps.state.set(key, [...new Set([...(this.deps.state.get<string[]>(key) ?? []), specPath.replace(/\\/g, '/')])]);
  }

  /** Whether the baseline should be run again: never run, what its recipe is worked out from changed, or a day has passed. */
  due(project: string): boolean {
    if (!this.on(project) || this.running.has(real(project))) {
      return false;
    }
    const row = this.deps.core.get<{ state: string; inputs: string | null; at: number | null; cut: number | null }>('SELECT state, inputs, at, running_since AS cut FROM baselines WHERE project = ?', real(project));
    // (`cut`: a run that Relay's quitting cut short, which saved nothing)
    return !row || row.state === 'none' || row.cut !== null || row.inputs !== recipeInputs(real(project)) || this.deps.core.clock.now() - (row.at ?? 0) > DAY_MS;
  }

  baselineIfDue(project: string): Promise<Baseline | undefined> {
    return this.due(project) ? this.runBaseline(project) : Promise.resolve(undefined);
  }

  /** Looks at every project it is on for, at start and every hour after: a baseline that is due is run. */
  start(everyMs = 60 * 60_000): void {
    const look = () => {
      for (const [project, flag] of this.flags) {
        if (flag.on && !this.stopped) {
          void this.baselineIfDue(project).catch(() => undefined);
        }
      }
    };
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
    while (this.running.size) {
      await Promise.allSettled([...this.running.values()]);
    }
  }

  /**
   * Runs the project's baseline: a fresh copy of its main commit is made, what it needs is installed, and its tests
   * are run once. The recipe is worked out from the project's own files first; when that does not pass, an agent is
   * asked to work one out in the copy and report the commands, and Relay runs those itself, in another fresh copy,
   * to confirm (an agent's word is never the proof). The result is saved over the project's one record.
   *
   * A run that fails stops new builds (`holds`) and says so (`view`); it fails nothing that is already being built.
   */
  runBaseline(project: string): Promise<Baseline> {
    const key = real(project);
    const under = this.running.get(key);
    if (under) {
      return under;
    }
    const run = this.baselineNow(key).finally(() => {
      this.running.delete(key);
      this.changed(key);
    });
    this.running.set(key, run);
    return run;
  }

  private changed(project: string): void {
    this.deps.core.transaction(() => this.deps.core.emit({ table: 'baselines', op: 'update', id: project }));
  }

  private save(project: string, result: { state: Baseline['state']; recipe: Recipe | null; inputs: string | null; commit: string | null; tookMs: number; tail: string | null; missing: string[]; hooks: string[] }): void {
    const { core } = this.deps;
    // (Relay is quitting: its commands were cut short, which says nothing of the project. The record stays as it was,
    // still marked as running, and the baseline is run again at the next start)
    if (this.stopped) {
      return;
    }
    core.transaction(() => {
      core.run(
        `INSERT INTO baselines (project, state, recipe_json, inputs, commit_sha, at, took_ms, tail, missing_json, hooks_json, running_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(project) DO UPDATE SET state = excluded.state, recipe_json = excluded.recipe_json, inputs = excluded.inputs, commit_sha = excluded.commit_sha, at = excluded.at, took_ms = excluded.took_ms, tail = excluded.tail, missing_json = excluded.missing_json, hooks_json = excluded.hooks_json, running_since = NULL`,
        project,
        result.state,
        result.recipe ? JSON.stringify(result.recipe) : null,
        result.inputs,
        result.commit,
        core.clock.now(),
        result.tookMs,
        result.tail,
        JSON.stringify(result.missing),
        JSON.stringify(result.hooks),
      );
      core.emit({ table: 'baselines', op: 'update', id: project });
    });
  }

  private async baselineNow(project: string): Promise<Baseline> {
    const { core, git, log } = this.deps;
    const began = Date.now();
    core.transaction(() => {
      core.run(`INSERT INTO baselines (project, state, running_since) VALUES (?, 'none', ?) ON CONFLICT(project) DO UPDATE SET running_since = excluded.running_since`, project, core.clock.now());
      core.emit({ table: 'baselines', op: 'update', id: project });
    });
    log.info('baseline.started', { project });
    const before = this.baselineOf(project);
    const inputs = recipeInputs(project);
    const main = await this.mainOf(project);
    const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
    const fail = (missing: string[], recipe: Recipe | null = null, tail: string | null = null, hooks: string[] = []): Baseline => {
      this.save(project, { state: 'failed', recipe, inputs, commit: head ? head.slice(0, 7) : null, tookMs: Date.now() - began, tail, missing, hooks });
      log.info('baseline.finished', { project, state: this.stopped ? 'cut_short' : 'failed' });
      return this.baselineOf(project) as Baseline;
    };
    if (!head || !this.deps.home) {
      return fail([!main ? 'The folder is not in git with a branch checked out: Relay builds each slice in a copy made with git.' : 'The project has no commit yet: commit its files once, so copies can be made of them.']);
    }
    const hooks = await hooksOf(git, project);
    const copy = path.join(path.dirname(mergeCopyPath(this.deps.home, project)), 'baseline');
    try {
      const manifests = await recipeFromManifests(git, project);
      // (a recipe an agent worked out before is tried first, with what a copy is given brought up to date: the project's own files did not pass then)
      const kept = before?.recipe?.source === 'agent' ? { ...before.recipe, copy: manifests.copy, ports: manifests.ports, data: manifests.data } : undefined;
      let failed: Tried & { ok: false } | undefined;
      let last: Recipe = manifests;
      for (const recipe of [...(kept ? [kept] : []), manifests]) {
        const tried = await this.tryRecipe(project, head, copy, recipe);
        if (tried.ok) {
          return this.passed(project, recipe, tried.state, inputs, head, began, hooks);
        }
        failed = tried;
        last = recipe;
      }
      // An agent works it out in the copy (left as the failed try left it), and Relay runs what it reports
      const reply = this.stopped ? undefined : await this.deps.ask?.(copy, recipeAsk(manifests, failed ? { command: failed.command, output: failed.output } : undefined)).catch(() => undefined);
      const said = reply ? recipeFoundIn(reply, manifests) : undefined;
      // (a project whose own files name a test command is not made a project with no tests on an agent's word)
      const found = said && !(manifests.test && !said.test) ? said : undefined;
      if (found) {
        const tried = await this.tryRecipe(project, head, copy, found);
        if (tried.ok) {
          return this.passed(project, found, tried.state, inputs, head, began, hooks);
        }
        failed = tried;
        last = found;
      }
      return fail(failed ? [failed.missing] : ['Relay could not install and test it.'], last, failed?.output.slice(-4000) ?? null, hooks);
    } catch (error) {
      log.warn('baseline.error', { project, message: error instanceof Error ? error.message : String(error) });
      return fail(['Relay could not make a copy of the project to install and test it in.'], null, null, hooks);
    } finally {
      await this.removeCopy(project, copy);
    }
  }

  private passed(project: string, recipe: Recipe, state: 'passed' | 'no_tests', inputs: string, head: string, began: number, hooks: string[]): Baseline {
    this.save(project, { state, recipe, inputs, commit: head.slice(0, 7), tookMs: Date.now() - began, tail: null, missing: [], hooks });
    this.deps.log.info('baseline.finished', { project, state, source: recipe.source, install: recipe.install.length });
    return this.baselineOf(project) as Baseline;
  }

  private async removeCopy(project: string, copy: string): Promise<void> {
    await this.deps.git.run(project, ['worktree', 'remove', '--force', copy]);
    await fs.promises.rm(copy, { recursive: true, force: true }).catch(() => undefined);
    await this.deps.git.run(project, ['worktree', 'prune']);
    this.ports.delete(copy);
  }

  /** One recipe, run in a fresh copy of the project's main commit: installed, then tested. */
  private async tryRecipe(project: string, head: string, copy: string, recipe: Recipe): Promise<Tried> {
    const { git } = this.deps;
    await this.removeCopy(project, copy);
    await fs.promises.mkdir(path.dirname(copy), { recursive: true });
    const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, head], { timeoutMs: 10 * 60_000 });
    if (added.code !== 0) {
      throw new Error('the baseline copy could not be made');
    }
    const failed = await this.prepare(project, copy, recipe);
    if (failed) {
      return failed;
    }
    if (!recipe.test) {
      return { ok: true, state: 'no_tests' };
    }
    const tested = await this.deps.commands.run({ cwd: copy, command: recipe.test, env: await this.envFor(copy, project, recipe), timeoutMs: 30 * 60_000 });
    if (tested.code === 0) {
      return { ok: true, state: 'passed' };
    }
    const why = couldNotStart(tested.code, tested.tail) ? 'could not start on this computer' : tested.timedOut ? 'did not finish in 30 minutes' : `ended with exit code ${tested.code ?? 'none'} on the project as it is, before any slice`;
    return { ok: false, command: recipe.test, output: tested.tail, missing: `Its tests do not pass in a fresh copy: \`${recipe.test}\` ${why}.` };
  }

  /**
   * Makes a fresh copy self-contained, from the recipe (the project's own, unless one is being tried): what it
   * borrows and is given (`furnish`), its own ports, then each install command in turn. Returns the install that
   * failed, when one did. Used for every copy of a project the new core is on for: a build's, the merge's, the baseline's.
   */
  async prepare(project: string, copy: string, trying?: Recipe): Promise<(Tried & { ok: false }) | undefined> {
    const recipe = trying ?? this.baselineOf(project)?.recipe;
    if (!recipe) {
      return undefined;
    }
    const env = await this.envFor(copy, project, recipe);
    await furnish(this.deps.git, real(project), copy, recipe, env);
    for (const command of recipe.install) {
      const installed = await this.deps.commands.run({ cwd: copy, command, env, timeoutMs: 20 * 60_000 });
      if (installed.code !== 0) {
        const why = couldNotStart(installed.code, installed.tail) ? 'could not start on this computer' : installed.timedOut ? 'did not finish in 20 minutes' : `ended with exit code ${installed.code ?? 'none'}`;
        return { ok: false, command, output: installed.tail, missing: `It could not be installed in a fresh copy: \`${command}\` ${why}.` };
      }
    }
    return undefined;
  }

  /**
   * What everything Relay runs in a copy of the project is given: the project folder as `RELAY_PROJECT`, and the
   * copy's own ports under the names the recipe has for them (`portsFor`). Empty when the new core is off for it.
   */
  async envFor(copy: string, project: string, trying?: Recipe): Promise<Record<string, string>> {
    const recipe = trying ?? this.recipeOf(project);
    if (!recipe) {
      return {};
    }
    // (the project folder itself runs on the ports its own settings name)
    const own = real(copy) === real(project) ? Promise.resolve({}) : (this.ports.get(copy) ?? portsFor(copy, recipe));
    this.ports.set(copy, own);
    return { RELAY_PROJECT: real(project), ...(await own) };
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
        ? { kind: 'set-up', text: 'Relay is checking that this project can be installed and tested in a fresh copy of it. Slices start once that has passed.', missing: [], output: null, working: true }
        : baseline.state === 'failed'
          ? { kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing: baseline.missing, output: baseline.tail, working }
          : null;
    return { on: true, main: this.flags.get(key)?.main ?? null, baseline, need, outside };
  }
}

/** How one go at a recipe went. */
type Tried = { ok: true; state: 'passed' | 'no_tests' } | { ok: false; command: string; output: string; missing: string };
