import * as path from 'node:path';
import type { Baseline, BaselineStep, BaselineStepRow, CoreView, Recipe } from '../../shared/contracts/core';
import { pruneKept } from './folder';
import { InstallCache } from './installCache';
import { tidyFolder, type MergeInput, type MergeNote, type MergeResult } from './merge';
import { watchFolder, type FolderWatch } from './seal';
import { baselineIfDue, baselineOf, due, removeCopy, runBaseline } from './coreBaseline';
import { removeSpare, spare, takeSpare } from './coreSpare';
import { forget, keptFromProject, merge, unstageLeftovers } from './coreMerge';
import { agentEnv, containersDown, ensureInstalled, envFor, isCopy, prepare, readiness, saveRecipe } from './coreInstall';
import { exempt, holds, isExempt, mainOf, passing, view } from './coreHolds';
import { ADDING, DAY_MS, FLAG, real, type Flag, type NewCoreDeps, type Readiness, type Tried } from './newCoreTypes';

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
  readonly flags = new Map<string, Flag>();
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

  /** The project's main branch, decided once and kept (`coreHolds.ts`). */
  async mainOf(project: string): Promise<string | undefined> {
    return mainOf(this, project);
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

  note(project: string, note: MergeNote, runId?: string | null): void {
    this.deps.activity()?.record({ repoRoot: project, place: 'checkout', kind: note.kind, outcome: 'note', text: note.text, detail: note.detail, ref: note.ref, runId: runId ?? null });
    this.deps.log.info(`core.${note.kind}`, { project, ref: note.ref ?? '' });
  }

  /** The folder as a merge needs it (see `tidyFolder`): also asked for by itself, before a clash is settled against it. */
  async tidy(project: string, runId?: string | null): Promise<{ problem?: string }> {
    const main = await this.mainOf(project);
    return main ? tidyFolder({ git: this.deps.git, project: real(project), main, note: (note) => this.note(real(project), note, runId) }) : { problem: 'the project has no main branch Relay can find' };
  }

  /** The merged results of a project whose tests passed in this run of Relay (`MergeInput.passed`): the last few are enough. */
  readonly testedTrees = new Map<string, Set<string>>();

  /** Merges a slice's branch into the project (`coreMerge.ts`). */
  async merge(input: { project: string; branch: string; message: string; runId?: string | null } & Pick<MergeInput, 'test' | 'beforeMove' | 'at' | 'preTested'>): Promise<MergeResult> {
    return merge(this, input);
  }

  /** Its job's record says it is merged: nothing more is kept of the merge in the project's git (`coreMerge.ts`). */
  forget(project: string, branch: string): Promise<void> {
    return forget(this, project, branch);
  }

  /** Relay's own leftovers in a project's index, looked for at every start and taken out (`coreMerge.ts`). */
  async unstageLeftovers(project: string): Promise<number> {
    return unstageLeftovers(this, project);
  }

  /** Files moved from the project's `.relay/` into the records, said afterwards (`coreMerge.ts`). */
  keptFromProject(project: string, files: string[]): void {
    keptFromProject(this, project, files);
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

  /** Why a slice of the project does not start, or undefined when it may (`coreHolds.ts`). */
  holds(project: string, specPath?: string): string | undefined {
    return holds(this, project, specPath);
  }

  /** Whether the project's last baseline passed (`coreHolds.ts`). */
  passing(project: string): boolean {
    return passing(this, project);
  }

  /** Whether this slice is one let build while the baseline fails (`coreHolds.ts`). */
  isExempt(project: string, specPath: string): boolean {
    return isExempt(this, project, specPath);
  }

  /** Lets one slice build while the baseline fails (`coreHolds.ts`). */
  exempt(project: string, specPath: string): void {
    exempt(this, project, specPath);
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

  /** A recipe the agent in charge gives (`build_recipe_save`), tried at once (`coreInstall.ts`). */
  async saveRecipe(project: string, recipe: Omit<Recipe, 'source'>): Promise<{ problem: string | null; baseline: Baseline | undefined }> {
    return saveRecipe(this, project, recipe);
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

  /** Makes a copy self-contained, from the recipe; returns the install that failed, when one did (`coreInstall.ts`). */
  async prepare(project: string, copy: string, trying?: Recipe, checkoutMs?: number, onStep?: (step: 'install') => void): Promise<(Tried & { ok: false }) | undefined> {
    return prepare(this, project, copy, trying, checkoutMs, onStep);
  }

  /** How a copy was last made ready: how long, step by step (`coreInstall.ts`). */
  readiness(copy: string): Readiness | undefined {
    return readiness(this, copy);
  }

  /** A copy's packages are made to fit its files before anything is run in it (`coreInstall.ts`). */
  async ensureInstalled(project: string, copy: string): Promise<{ changed: boolean; how?: string; ms: number; failed?: { command: string; output: string } }> {
    return ensureInstalled(this, project, copy);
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

  /** What everything Relay runs in a copy of the project is given (`coreInstall.ts`). */
  async envFor(copy: string, project: string, trying?: Recipe): Promise<Record<string, string>> {
    return envFor(this, copy, project, trying);
  }

  /** Whether a folder is one of Relay's copies of a project (`coreInstall.ts`). */
  isCopy(folder: string | null | undefined): folder is string {
    return isCopy(this, folder);
  }

  /** What an agent started in a copy is given besides (`coreInstall.ts`). */
  agentEnv(folder: string | null | undefined): Record<string, string> {
    return agentEnv(this, folder);
  }

  /** The containers a copy's own Compose projects left running are taken down (`coreInstall.ts`). */
  async containersDown(copy: string, project?: string): Promise<void> {
    return containersDown(this, copy, project);
  }

  // ---- What the screens are told -----------------------------------------------------------------

  /** The new core as a screen is told of it (the plan's `core`); undefined when it is off for the project (`coreHolds.ts`). */
  view(project: string): CoreView | undefined {
    return view(this, project);
  }
}
