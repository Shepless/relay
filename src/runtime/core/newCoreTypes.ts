import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Baseline, BaselineStep, BaselineStepRow, Recipe } from '../../shared/contracts/core';
import type { Changes } from '../changes/Changes';
import { resolveProjectCheck } from '../checks/projectCheck';
import type { CommandRunner } from '../commands/CommandRunner';
import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { ProjectState } from '../store/ProjectState';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { InstallCache } from './installCache';
import type { MergeNote } from './merge';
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
export interface Flag {
  on: boolean;
  /** The branch the project folder is kept on, decided once. */
  main?: string;
}

export const FLAG = 'newCore:';
/** Slices allowed to build while the baseline fails: the ones made to fix it. */
export const EXEMPT = 'newCore.exempt:';
/** A project being added (src/plan/adding.ts): its baseline waits until the owner has said "Add" (add-project.html, step 3). */
export const ADDING = 'newCore.adding:';
/** The steps of the last baseline this Relay ran, with their times and latest lines. */
export const STEPS = 'newCore.steps:';
/** A baseline is run again at most this often when nothing it is worked out from has changed. */
export const DAY_MS = 24 * 60 * 60_000;

export const real = (folder: string): string => {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
};

export interface BaselineRow {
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

/** How a copy was made ready: how long in all, and each step. */
export interface Readiness {
  ms: number;
  /** It was the project's spare copy, kept ready. */
  spare?: boolean;
  steps: { name: string; ms: number; how?: string }[];
}

/** How one go at a recipe went. */
export type Tried = { ok: true; state: 'passed' | 'no_tests' } | { ok: false; command: string; output: string; missing: string; testsFailed?: boolean };

/** A recipe with the test command the owner named in the project's rules (`check-command:`, or `none`), when they named one: theirs wins. */
export function ruled(project: string, recipe: Recipe): Recipe {
  const rules = resolveProjectCheck(project);
  return rules.source === 'rules' ? { ...recipe, test: rules.command ?? null } : recipe;
}

/**
 * The members of `NewCore` its spare-copy (`coreSpare.ts`), baseline (`coreBaseline.ts`), merge (`coreMerge.ts`),
 * install (`coreInstall.ts`) and holds (`coreHolds.ts`) functions reach.
 */
export interface NewCoreHost {
  readonly deps: NewCoreDeps;
  readonly flags: Map<string, Flag>;
  readonly testedTrees: Map<string, Set<string>>;
  note(project: string, note: MergeNote, runId?: string | null): void;
  baselineOf(project: string): Baseline | undefined;
  runBaseline(project: string): Promise<Baseline>;
  baselineIfDue(project: string): Promise<Baseline | undefined>;
  isCopy(folder: string | null | undefined): folder is string;
  readonly stopped: boolean;
  readonly cache: InstallCache;
  readonly ports: Map<string, Promise<Record<string, string>>>;
  readonly readied: Map<string, Readiness>;
  readonly sparing: Map<string, Promise<void>>;
  readonly spareUsed: Map<string, number>;
  readonly taken: Set<string>;
  readonly running: Map<string, Promise<Baseline>>;
  readonly doing: Map<string, BaselineStep>;
  readonly stepRows: Map<string, BaselineStepRow[]>;
  readonly outputOf: Map<string, (text: string) => void>;
  readonly lineSaid: Map<string, number>;
  adding(project: string): boolean;
  on(folder: string | null | undefined): boolean;
  passing(project: string): boolean;
  recipeOf(project: string): Recipe | undefined;
  mainOf(project: string): Promise<string | undefined>;
  removeCopy(project: string, copy: string): Promise<void>;
  prepare(project: string, copy: string, trying?: Recipe, checkoutMs?: number, onStep?: (step: 'install') => void): Promise<(Tried & { ok: false }) | undefined>;
  spare(project: string): void;
  envFor(copy: string, project: string, trying?: Recipe): Promise<Record<string, string>>;
  containersDown(copy: string, project?: string): Promise<void>;
}
