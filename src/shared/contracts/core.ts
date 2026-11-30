import { z } from 'zod';

/**
 * The new core, per project (docs/plans/relay-core.md): what a screen is told of it. Whether it is on, the
 * project's baseline (rule 4), why nothing builds when nothing can, and what was changed outside Relay (rule 1).
 */

/** How a project is installed and tested in a copy of it: everything that was spread over the rules, worktrees.json and run.json, in one place. */
export const recipeSchema = z.object({
  /** Commands run once in a fresh copy, in order, to install what the project needs. */
  install: z.array(z.string()),
  /** The command that runs the project's tests; null when it has none. */
  test: z.string().nullable(),
  /** Git-ignored folders of the project a copy borrows by a link (installed packages). */
  link: z.array(z.string()),
  /** Git-ignored files a copy is given (settings git does not keep). */
  copy: z.array(z.string()),
  /** The ports the project names, each by the setting that holds it: a copy gets its own in their place. */
  ports: z.array(z.object({ name: z.string(), port: z.number() })),
  /** Where the project keeps its data, as paths inside it: a copy gets a copy. */
  data: z.array(z.string()),
  /**
   * Where it came from: the project's own files; an agent that worked it out when they did not pass (and Relay then
   * ran it to confirm); or `set`, saved by the agent in charge with `build_recipe_save`, kept only once it passed.
   */
  source: z.enum(['manifests', 'agent', 'set']),
});
export type Recipe = z.infer<typeof recipeSchema>;

/** The steps of a baseline, in order: a fresh copy of main is made, given what it needs (its env files, its links), installed, then tested. */
export const BASELINE_STEPS = ['copy', 'give', 'install', 'test'] as const;
export type BaselineStep = (typeof BASELINE_STEPS)[number];

export const baselineStepSchema = z.object({
  step: z.enum(BASELINE_STEPS),
  state: z.enum(['ahead', 'now', 'done', 'bad']),
  since: z.number().nullable(),
  ms: z.number().nullable(),
  /** The latest line of what it printed (an install, the tests), or how it was done ("from cache"). */
  line: z.string().nullable(),
});
export type BaselineStepRow = z.infer<typeof baselineStepSchema>;

/** The one baseline record of a project: its recipe, and how installing and testing it in a fresh copy last went. */
export const baselineSchema = z.object({
  /** `passed`: installs and its tests pass. `no_tests`: installs and has no tests. `failed`: it could not be installed or tested, or its tests fail. `none`: never run yet. */
  state: z.enum(['none', 'passed', 'no_tests', 'failed']),
  /** A run is under way now (the first, or a re-run: the state above is the last finished one's). */
  running: z.boolean(),
  /** What the run under way is doing, and when the run began: said as how far along it is (`checkingSaid`). */
  doing: z.object({ step: z.enum(BASELINE_STEPS), since: z.number() }).nullable().optional(),
  /**
   * Its steps, each with its own time and the latest line of its output (the owner, 2026-11-30, add-project.html,
   * step 4): of the run under way, else of the last one this Relay saw. Said by `provingSteps` in src/shared/adding.ts.
   */
  steps: z.array(baselineStepSchema).optional(),
  recipe: recipeSchema.nullable(),
  /** When the last run finished, and how long it took. */
  at: z.number().nullable(),
  tookMs: z.number().nullable(),
  /** The commit of main it ran on, short. */
  commit: z.string().nullable(),
  /** The end of the output of what failed. */
  tail: z.string().nullable(),
  /** What is missing, each in a plain sentence; empty when it passed. */
  missing: z.array(z.string()),
  /** The project's git hooks that are switched on. Relay's commits skip them: what they check belongs in the test command. */
  hooks: z.array(z.string()),
});
export type Baseline = z.infer<typeof baselineSchema>;

/** Why nothing builds in a project, as a note from Relay: said once, in plain words, with what is missing. */
export const setUpNeedSchema = z.object({
  kind: z.literal('set-up'),
  text: z.string(),
  missing: z.array(z.string()),
  output: z.string().nullable(),
  /** Relay is working on it now (the baseline is running): nothing for the owner to do yet. */
  working: z.boolean(),
});
export type SetUpNeed = z.infer<typeof setUpNeedSchema>;

/** Files changed in the project folder outside Relay, committed by Relay at a merge and said afterwards. */
export const outsideChangeSchema = z.object({
  at: z.number(),
  /** "2 files were changed outside Relay; they were committed as b194f10" */
  text: z.string(),
  files: z.array(z.string()),
  commit: z.string().nullable(),
});
export type OutsideChange = z.infer<typeof outsideChangeSchema>;

export const coreViewSchema = z.object({
  on: z.boolean(),
  /** Relay is moving the project to the new core by itself, now (`on` is still false): its first check is under way or about to be (`movingSaid`). */
  switching: z.boolean().optional(),
  /** The branch the project folder is kept on. */
  main: z.string().nullable(),
  baseline: baselineSchema.nullable(),
  need: setUpNeedSchema.nullable(),
  /** The last few, newest first. */
  outside: z.array(outsideChangeSchema),
});
export type CoreView = z.infer<typeof coreViewSchema>;
