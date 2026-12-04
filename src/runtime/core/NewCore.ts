import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Baseline, BaselineStep, BaselineStepRow, CoreView, Recipe } from '../../shared/contracts/core';
import { BASELINE_STEPS, recipeSchema } from '../../shared/contracts/core';
import type { Changes } from '../changes/Changes';
import { couldNotStart } from '../checks/Checks';
import { resolveProjectCheck } from '../checks/projectCheck';
import type { CommandRunner } from '../commands/CommandRunner';
import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { ProjectState } from '../store/ProjectState';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { SQLInputValue } from 'node:sqlite';
import { removeTree } from './clone';
import { checkDiskSpace, MIN_BUILD_FREE_BYTES } from './diskGuard';
import { composeDown, composeNameOf, hasCompose } from './compose';
import { NO_HOOKS, pruneKept, unstageRelay } from './folder';
import { InstallCache } from './installCache';
import { forgetMerge, mergeCopyPath, mergeSlice, tidyFolder, type MergeInput, type MergeNote, type MergeResult } from './merge';
import { furnish, hooksOf, portsFor, recipeAsk, recipeFoundIn, recipeFromManifests, recipeInputs } from './recipe';
import { watchFolder, type FolderWatch } from './seal';
import type { TestSlots } from './testSlots';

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
  /** The app-wide test slots (`TestSlots`): a baseline's run of the tests takes one, as a slice's does. */
  testSlots?: TestSlots;
  /**
   * A quiet start (RELAY_NO_PROBE=1, a throwaway copy for a screenshot): a project's flag is kept, but nothing is run or
   * copied for it by itself (no baseline, no spare copy) until the quiet start is lifted, when `start` looks again. And
   * a store of another Relay home's, for the whole run (`Runtime.startsNothing`).
   */
  quiet?(): boolean;
}

/** What is kept of the flag for one project (`project_state`, key `newCore:<its folder>`). */
interface Flag {
  on: boolean;
  /** The branch the project folder is kept on, decided once. */
  main?: string;
}

/**
 * Whether a project Relay already has is switched to the new core by itself at engine start, once, when it is proven
 * safe to (`switchExisting` in src/plan/switchOver.ts: its baseline passes with the flag still off, and its plan
 * moves into the store reading exactly as its files do). False: nothing is switched, and nothing is said. True since
 * 2026-11-30: the switch was run on copies of tiktok and wan-editor as they really are, with their work in flight
 * (docs/plans/relay-core.md, "Proved on the joined branch, switched over by itself").
 */
export const SWITCH_EXISTING = true;
/** Whether it is done in this engine: the constant, or `RELAY_SWITCH_EXISTING=1` in its environment (the real-run script's way to prove the switch on a copy). */
export const switchExistingOn = (): boolean => SWITCH_EXISTING || process.env.RELAY_SWITCH_EXISTING === '1';
/** Projects never switched by themselves, whatever any setting says: matched on the folder's own name (the owner, 2026-11-29). */
export const NEVER_SWITCH = ['argus'];
/** Whether a project is one of those: its folder's name holds one of the names, in any case. */
export const neverSwitched = (project: string): boolean => NEVER_SWITCH.some((name) => path.basename(path.resolve(project)).toLowerCase().includes(name.toLowerCase()));

const FLAG = 'newCore:';
/** Slices allowed to build while the baseline fails: the ones made to fix it. */
const EXEMPT = 'newCore.exempt:';
/** A project being added (src/plan/adding.ts): its baseline waits until the owner has said "Add" (add-project.html, step 3). */
const ADDING = 'newCore.adding:';
/** The steps of the last baseline this Relay ran, with their times and latest lines. */
const STEPS = 'newCore.steps:';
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
  /** The projects Relay is moving to the new core by itself, now (`switchExisting`): from the moment it looks to what it decides. */
  private readonly moving = new Set<string>();
  /** A copy's own ports, by its folder, worked out once. */
  private readonly ports = new Map<string, Promise<Record<string, string>>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  /** Installed packages, kept by the key they were installed for: a copy with a key that is kept runs no install. */
  readonly cache: InstallCache;
  /** How each copy was last made ready: how long, step by step. */
  private readonly readied = new Map<string, Readiness>();
  /** The spare copy of each project being made now, and when a project's spare was last made or taken. */
  private readonly sparing = new Map<string, Promise<void>>();
  private readonly spareUsed = new Map<string, number>();
  /** Copies that were the spare a moment ago. */
  private readonly taken = new Set<string>();

  constructor(private readonly deps: NewCoreDeps) {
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

  /** Turns it on or off for a project. On: its main branch is decided and its baseline is run. Off: it is built and merged as before. */
  async set(project: string, on: boolean): Promise<void> {
    const key = real(project);
    const flag: Flag = { ...(this.flags.get(key) ?? {}), on };
    this.flags.set(key, flag);
    this.deps.state.set(FLAG + key, flag);
    this.deps.log.info('core.flag', { project: key, on });
    // (its store may be a copy of the owner's: a copy of their project is not made, nor their tests run, by itself)
    if (this.deps.quiet?.()) {
      return;
    }
    if (on && this.deps.home) {
      await this.mainOf(key);
      // (a project being added is checked once the owner has said "Add": `addingDone`)
      if (this.adding(key)) {
        return;
      }
      // (a project switched over by itself was proved buildable a moment ago, with the flag still off: that check
      // stands, and only its spare copy is still to be made. Run again here it held every build for as long again)
      if (this.passing(key) && !this.due(key)) {
        this.spare(key);
      } else {
        void this.runBaseline(key).catch(() => undefined);
      }
    } else if (this.deps.home) {
      await this.removeSpare(key);
    }
  }

  /**
   * Said once for a project that has no answer yet: on for one added to Relay from now on (`fresh`: its store was
   * made at this start), off for one Relay already had. An answer given, either way, is never changed here.
   */
  async decideDefault(project: string, fresh: boolean, adding = false): Promise<void> {
    if (!this.flags.has(real(project))) {
      // (one the owner is adding through the window: its baseline waits for their "Add")
      if (fresh && adding) {
        this.deps.state.set(ADDING + real(project), true);
      }
      await this.set(project, fresh);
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
    const running = row.running_since !== null && this.running.has(real(project));
    const step = running ? this.doing.get(real(project)) : undefined;
    const steps = this.stepRows.get(real(project)) ?? this.deps.state.get<BaselineStepRow[]>(STEPS + real(project));
    return { state: row.state, running, ...(step && row.running_since !== null ? { doing: { step, since: row.running_since } } : {}), ...(steps ? { steps: steps.map((one) => ({ ...one })) } : {}), recipe, at: row.at, tookMs: row.took_ms, commit: row.commit_sha, tail: row.tail, missing: list(row.missing_json), hooks: list(row.hooks_json) };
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
   * Whether Relay is moving this project to the new core by itself, now. While it is, no new build is started in it
   * (`plan.buildOne`): one started on the old path would have to finish there before the switch, so a project with
   * slices waiting in its queue would never be switched; the ones waiting start on the new core once it is.
   */
  switching(project: string): boolean {
    return this.moving.has(real(project));
  }

  /** Said by `switchExisting` only: when it begins to look at a project, and when it has decided. */
  setSwitching(project: string, on: boolean): void {
    if (on) {
      this.moving.add(real(project));
    } else {
      this.moving.delete(real(project));
    }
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

  /** Whether the baseline should be run again: never run, what its recipe is worked out from changed, or a day has passed. */
  due(project: string): boolean {
    if (!this.on(project) || this.running.has(real(project)) || this.adding(project)) {
      return false;
    }
    const row = this.deps.core.get<{ state: string; inputs: string | null; at: number | null; cut: number | null }>('SELECT state, inputs, at, running_since AS cut FROM baselines WHERE project = ?', real(project));
    // (`cut`: a run that Relay's quitting cut short, which saved nothing)
    return !row || row.state === 'none' || row.cut !== null || row.inputs !== recipeInputs(real(project)) || this.deps.core.clock.now() - (row.at ?? 0) > DAY_MS;
  }

  async baselineIfDue(project: string): Promise<Baseline | undefined> {
    return this.due(project) || (await this.mainMoved(project)) ? this.runBaseline(project) : undefined;
  }

  /**
   * A baseline that does not pass is run again once main's head is not the commit it failed on: the fix merged, or
   * main was put right outside Relay. Its cause is the commit, and it is checked again when that changes.
   */
  private async mainMoved(project: string): Promise<boolean> {
    const key = real(project);
    if (!this.on(project) || this.running.has(key) || this.adding(project)) {
      return false;
    }
    const row = this.deps.core.get<{ state: string; sha: string | null }>('SELECT state, commit_sha AS sha FROM baselines WHERE project = ?', key);
    if (!row || row.state === 'passed' || row.state === 'no_tests' || row.state === 'none') {
      return false;
    }
    const main = await this.mainOf(key);
    const head = main ? (await this.deps.git.run(key, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`]).catch(() => ({ stdout: '' }))).stdout.trim() : '';
    return !!head && head.slice(0, 7) !== (row.sha ?? '').slice(0, 7);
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
    // (Relay starts nothing by itself (`quiet`): a quiet start until the owner writes, a store of another Relay home's
    // for the whole run. A baseline makes a copy in the project's own git: whoever asks, it is not run then)
    if (this.deps.quiet?.()) {
      return Promise.resolve(this.baselineOf(key) ?? { state: 'none', running: false, recipe: null, at: null, tookMs: null, commit: null, tail: null, missing: [], hooks: [] });
    }
    const run = this.baselineNow(key).finally(() => {
      this.running.delete(key);
      this.changed(key);
    });
    this.running.set(key, run);
    return run;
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
    const run = this.baselineNow(key, ruled(key, { ...recipe, source: 'set' })).finally(() => {
      this.running.delete(key);
      this.changed(key);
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

  /** What each baseline under way is doing now (this run of Relay only): said to the owner as how far along it is (`checkingSaid`). */
  private readonly doing = new Map<string, BaselineStep>();
  /** The steps of each baseline under way, with their own times and latest lines (`provingSteps` says them). */
  private readonly stepRows = new Map<string, BaselineStepRow[]>();
  /** Who is told the output of a command run in a copy, by the copy: the baseline's, which says its latest line. */
  private readonly outputOf = new Map<string, (text: string) => void>();
  private readonly lineSaid = new Map<string, number>();

  /** A baseline under way moves to its next step: the one before is done, with its time, and everything that says how far along it is is told. */
  private at(project: string, step: BaselineStep): void {
    this.doing.set(project, step);
    const now = Date.now();
    const rows = this.stepRows.get(project) ?? BASELINE_STEPS.map((one): BaselineStepRow => ({ step: one, state: 'ahead', since: null, ms: null, line: null }));
    // (a second recipe tried starts the steps again from its fresh copy)
    const fresh = step === 'copy' ? BASELINE_STEPS.map((one): BaselineStepRow => ({ step: one, state: 'ahead', since: null, ms: null, line: null })) : rows;
    for (const row of fresh) {
      if (row.state === 'now') {
        row.state = 'done';
        row.ms = now - (row.since ?? now);
      }
    }
    const next = fresh.find((row) => row.step === step) as BaselineStepRow;
    next.state = 'now';
    next.since = now;
    next.ms = null;
    this.stepRows.set(project, fresh);
    this.deps.core.emit({ table: 'baselines', op: 'update', id: project });
  }

  /** The step under way ends: done, or bad (what failed), with its time. Kept with the project's state, so its steps are said after this Relay restarts. */
  private stepEnded(project: string, how: 'done' | 'bad', line?: string | null): void {
    const rows = this.stepRows.get(project);
    const row = rows?.find((one) => one.state === 'now');
    if (row) {
      row.state = how;
      row.ms = Date.now() - (row.since ?? Date.now());
      if (line !== undefined) {
        row.line = line;
      }
    }
    if (rows) {
      this.deps.state.set(STEPS + project, rows.map((one) => ({ ...one })));
    }
  }

  /** The latest line of what the step under way printed: said at most twice a second. */
  private stepLine(project: string, text: string): void {
    const row = this.stepRows.get(project)?.find((one) => one.state === 'now');
    const line = text.split(/\r?\n|\r/).map((one) => one.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean).at(-1);
    if (!row || !line) {
      return;
    }
    row.line = line.slice(0, 240);
    if (Date.now() - (this.lineSaid.get(project) ?? 0) > 500) {
      this.lineSaid.set(project, Date.now());
      this.deps.core.emit({ table: 'baselines', op: 'update', id: project });
    }
  }

  private async baselineNow(project: string, only?: Recipe): Promise<Baseline> {
    // (said again each minute while it runs, so "2 min so far" is never a minute old)
    const tick = setInterval(() => this.deps.core.emit({ table: 'baselines', op: 'update', id: project }), 60_000);
    tick.unref?.();
    try {
      return await this.baselineRun(project, only);
    } finally {
      clearInterval(tick);
      this.doing.delete(project);
      this.stepRows.delete(project);
    }
  }

  /** With `only`: that recipe alone is tried, and no agent is asked (`saveRecipe`). */
  private async baselineRun(project: string, only?: Recipe): Promise<Baseline> {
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
      this.stepEnded(project, 'bad');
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
      // (a recipe an agent worked out before is tried first, with what a copy is given brought up to date: the project's
      // own files did not pass then; one the agent in charge set is tried first as it was set)
      const kept = before?.recipe?.source === 'agent' ? { ...before.recipe, copy: manifests.copy, ports: manifests.ports, data: manifests.data } : before?.recipe?.source === 'set' ? ruled(project, before.recipe) : undefined;
      let failed: Tried & { ok: false } | undefined;
      let last: Recipe = only ?? manifests;
      for (const recipe of only ? [only] : [...(kept ? [kept] : []), manifests]) {
        const tried = await this.tryRecipe(project, head, copy, recipe);
        if (tried.ok) {
          return this.passed(project, recipe, tried.state, inputs, head, began, hooks);
        }
        failed = tried;
        last = recipe;
        // (an explicitly saved recipe whose install passed and whose tests ran and failed reports main's test failure at once, without falling back to manifests or asking Lead)
        if (recipe.source === 'set' && tried.testsFailed) {
          return fail([tried.missing], recipe, tried.output.slice(-4000), hooks);
        }
      }
      // An agent works it out in the copy (left as the failed try left it), and Relay runs what it reports
      const reply = this.stopped || only ? undefined : await this.deps.ask?.(copy, recipeAsk(manifests, failed ? { command: failed.command, output: failed.output } : undefined)).catch(() => undefined);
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
    this.stepEnded(project, 'done');
    this.save(project,{ state, recipe, inputs, commit: head.slice(0, 7), tookMs: Date.now() - began, tail: null, missing: [], hooks });
    this.deps.log.info('baseline.finished', { project, state, source: recipe.source, install: recipe.install.length });
    // (proven buildable: a spare copy is made ready, so the first build takes it at once)
    this.spare(project);
    return this.baselineOf(project) as Baseline;
  }

  private async removeCopy(project: string, copy: string): Promise<void> {
    await this.containersDown(copy);
    await this.deps.git.run(project, ['worktree', 'remove', '--force', copy]);
    await removeTree(copy).catch(() => undefined);
    await this.deps.git.run(project, ['worktree', 'prune']);
    this.ports.delete(copy);
    this.deps.changes.forget(copy);
  }

  /** One recipe, run in a fresh copy of the project's main commit: installed, then tested. */
  private async tryRecipe(project: string, head: string, copy: string, recipe: Recipe): Promise<Tried> {
    const { git } = this.deps;
    const disk = checkDiskSpace(copy, MIN_BUILD_FREE_BYTES, 'build');
    if (!disk.ok) {
      this.deps.log.warn('baseline.low_disk', { project, freeBytes: disk.freeBytes, minBytes: disk.minBytes });
      return { ok: false, command: 'disk', output: disk.message, missing: disk.message };
    }
    this.at(project, 'copy');
    await this.removeCopy(project, copy);
    await fs.promises.mkdir(path.dirname(copy), { recursive: true });
    const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, head], { timeoutMs: 10 * 60_000 });
    if (added.code !== 0) {
      throw new Error('the baseline copy could not be made');
    }
    this.at(project, 'give');
    this.outputOf.set(copy, (text) => this.stepLine(project, text));
    const failed = await this.prepare(project, copy, recipe, undefined, (step) => this.at(project, step)).finally(() => this.outputOf.delete(copy));
    if (failed) {
      return failed;
    }
    if (!recipe.test) {
      return { ok: true, state: 'no_tests' };
    }
    this.at(project, 'test');
    const env = await this.envFor(copy, project, recipe);
    const command = recipe.test;
    // (in a test slot, as every run of the tests Relay makes: while it waits, its step's line says for what)
    const release = await this.deps.testSlots?.take(`the baseline of ${path.basename(project)}`, (behind) => this.stepLine(project, `waiting for ${behind} to finish`));
    const tested = await this.deps.commands.run({ cwd: copy, command, env, timeoutMs: 30 * 60_000, onOutput: (text) => this.stepLine(project, text) }).finally(() => release?.());
    if (tested.code === 0) {
      return { ok: true, state: 'passed' };
    }
    const notStarted = couldNotStart(tested.code, tested.tail);
    const why = notStarted ? 'could not start on this computer' : tested.timedOut ? 'did not finish in 30 minutes' : `ended with exit code ${tested.code ?? 'none'} on the project as it is, before any slice`;
    return { ok: false, command: recipe.test, output: tested.tail, missing: `Its tests do not pass in a fresh copy: \`${recipe.test}\` ${why}.`, testsFailed: !notStarted && !tested.timedOut && tested.code !== null };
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

  /** Where a project's one spare copy is kept. */
  private sparePath(project: string): string {
    return path.join(path.dirname(mergeCopyPath(this.deps.home as string, real(project))), 'spare');
  }

  /**
   * Keeps ONE spare build copy of the project ready, at main's current commit, with its packages (rule 4: pressing
   * Build takes it at once, `takeSpare`, and the next is made behind it). Made after each baseline that passes and
   * each merge; a spare behind main is brought up to it, or made again. Made only when it can be made fast: its
   * packages are kept (or the project installs nothing), and the disk has 5 GB free. Never more than one.
   */
  spare(project: string): void {
    const key = real(project);
    // (nor a spare copy, while Relay starts nothing by itself)
    if (this.stopped || !this.deps.home || !this.on(key) || !this.passing(key) || this.deps.quiet?.()) {
      return;
    }
    const under = this.sparing.get(key);
    const making: Promise<void> = (under ?? Promise.resolve())
      .then(() => this.makeSpare(key))
      .catch((error: unknown) => this.deps.log.warn('spare.failed', { project: key, message: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        if (this.sparing.get(key) === making) {
          this.sparing.delete(key);
        }
      });
    this.sparing.set(key, making);
  }

  private async makeSpare(project: string): Promise<void> {
    const { git } = this.deps;
    const recipe = this.recipeOf(project);
    const main = await this.mainOf(project);
    const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
    if (this.stopped || !recipe || !head) {
      return;
    }
    const free = await fs.promises.statfs(this.deps.home as string).then((stat) => stat.bavail * stat.bsize, () => Infinity);
    if (free < 5 * 1024 ** 3) {
      this.deps.log.info('spare.skipped', { project, why: 'disk' });
      return;
    }
    const spare = this.sparePath(project);
    const began = Date.now();
    let at = fs.existsSync(path.join(spare, '.git')) ? (await git.run(spare, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim() : '';
    if (at && at !== head) {
      // Behind main: brought up to it where it stands (its files moved on, what it was given kept)
      const moved = await git.run(spare, [...NO_HOOKS, 'checkout', '-q', '--detach', head], { timeoutMs: 10 * 60_000 });
      at = moved.code === 0 ? head : '';
    }
    if (!at) {
      await this.removeCopy(project, spare);
      await fs.promises.mkdir(path.dirname(spare), { recursive: true });
      const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', spare, head], { timeoutMs: 10 * 60_000 });
      if (added.code !== 0) {
        return;
      }
    }
    // (only by clone: a spare is never what makes a project install)
    if (recipe.install.length && this.cache.installedIn(spare) !== this.cache.keyOf(spare, recipe) && !this.cache.has(project, this.cache.keyOf(spare, recipe))) {
      await this.removeCopy(project, spare);
      this.deps.log.info('spare.skipped', { project, why: 'packages_not_kept' });
      return;
    }
    const failed = await this.prepare(project, spare, undefined, Date.now() - began);
    if (failed || this.stopped) {
      await this.removeCopy(project, spare).catch(() => undefined);
      return;
    }
    this.spareUsed.set(project, Date.now());
    this.deps.log.info('spare.ready', { project, commit: head.slice(0, 7), ms: Date.now() - began });
  }

  /**
   * A new build copy asks for the spare: when one is ready, it becomes the copy at `target`, on the copy's own
   * `branch` from `start` (brought up to that commit when main has moved since), and the next spare is made behind
   * it. What the spare was given under its own ports is taken out, to be given again for the copy's. False when
   * there is no spare to take: the copy is then made as usual.
   */
  async takeSpare(project: string, target: string, branch: string, start: string): Promise<boolean> {
    const key = real(project);
    const spare = this.deps.home ? this.sparePath(key) : '';
    const recipe = this.recipeOf(key);
    // (one being made or already being taken is not waited for: a build never waits on a spare)
    if (!spare || !recipe || this.sparing.has(key) || !fs.existsSync(path.join(spare, '.git')) || fs.existsSync(target)) {
      return false;
    }
    const { git } = this.deps;
    let release!: () => void;
    const taking = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sparing.set(key, taking);
    try {
      const moved = await git.run(key, ['worktree', 'move', spare, target]);
      if (moved.code !== 0) {
        return false;
      }
    } finally {
      if (this.sparing.get(key) === taking) {
        this.sparing.delete(key);
      }
      release();
    }
    const out = await git.run(target, [...NO_HOOKS, 'checkout', '-q', '-b', branch, start], { timeoutMs: 10 * 60_000 });
    if (out.code !== 0) {
      await this.removeCopy(key, target);
      return false;
    }
    for (const file of recipe.copy) {
      await fs.promises.rm(path.join(target, file), { force: true }).catch(() => undefined);
    }
    this.ports.delete(spare);
    this.readied.delete(spare);
    this.spareUsed.set(key, Date.now());
    this.taken.add(target);
    this.deps.log.info('spare.taken', { project: key });
    this.spare(key);
    return true;
  }

  /** The project's spare copy is removed (it was idle for a day, or the new core was turned off for it). */
  async removeSpare(project: string): Promise<void> {
    const key = real(project);
    await this.sparing.get(key)?.catch(() => undefined);
    const spare = this.sparePath(key);
    if (fs.existsSync(spare)) {
      await this.removeCopy(key, spare).catch(() => undefined);
      this.deps.log.info('spare.removed', { project: key });
    }
    this.spareUsed.delete(key);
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
      // (being moved to it by Relay itself: said, with how far along its first check is. `on` stays false: nothing of the new core is in force yet)
      return this.moving.has(key) ? { on: false, switching: true, main: null, baseline: this.baselineOf(key) ?? null, need: null, outside: [] } : undefined;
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

/** How a copy was made ready: how long in all, and each step. */
export interface Readiness {
  ms: number;
  /** It was the project's spare copy, kept ready. */
  spare?: boolean;
  steps: { name: string; ms: number; how?: string }[];
}

/** How one go at a recipe went. */
type Tried = { ok: true; state: 'passed' | 'no_tests' } | { ok: false; command: string; output: string; missing: string; testsFailed?: boolean };

/** A recipe with the test command the owner named in the project's rules (`check-command:`, or `none`), when they named one: theirs wins. */
function ruled(project: string, recipe: Recipe): Recipe {
  const rules = resolveProjectCheck(project);
  return rules.source === 'rules' ? { ...recipe, test: rules.command ?? null } : recipe;
}
