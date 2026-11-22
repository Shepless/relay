import { z } from 'zod';

/**
 * How a project's product is run, worked out once (by Lead) and kept with the project in
 * `.relay/run.json`. From then on the engine runs it: no agent is involved in starting or stopping.
 */
export const runRecipeSchema = z.object({
  /** Starts the product and returns once it is up (for Docker: `docker compose up -d`). */
  start: z.string().min(1),
  /** Stops what `start` started. */
  stop: z.string().min(1),
  /** Where the running product is opened. */
  url: z.string().optional(),
  /** Where the product keeps its content (a database file, uploads), as paths inside the project: copied for a trial run, so unfinished work cannot damage the real content. */
  content: z.array(z.string()).optional(),
});
export type RunRecipe = z.infer<typeof runRecipeSchema>;

/**
 * What can be run: the project as it is (main), a milestone's work so far, or a slice that waits for the owner's
 * review, from its own copy (its milestone so far with this slice on top: what the milestone becomes once it is merged).
 */
export const runTargetSchema = z.object({ key: z.string(), title: z.string(), kind: z.enum(['main', 'milestone', 'slice']).optional(), /** For a slice: its plan. */ specPath: z.string().optional() });
/** The key of a slice as something to run. */
export const sliceTarget = (specPath: string): string => `slice:${specPath}`;
export type RunTarget = z.infer<typeof runTargetSchema>;

/** What is running for a project now, or how the last start went. */
export const productRunSchema = z.object({
  target: z.string(),
  /** `starting` and `stopping` are said while its start or stop command runs: either can take a while, and the owner is shown that it is under way. */
  state: z.enum(['starting', 'running', 'stopping', 'stopped', 'failed']),
  url: z.string().nullable(),
  /** Why it did not start, in a line. */
  reason: z.string().nullable(),
  /** It runs on a copy of the owner's content (a milestone's trial run, when the recipe says where the content is). */
  copied: z.boolean(),
  startedAt: z.number(),
});
export type ProductRun = z.infer<typeof productRunSchema>;

/** Home's "Run the product": the recipe (null until it is worked out), what can be run, and what is running. */
export const productViewSchema = z.object({
  recipe: runRecipeSchema.nullable(),
  /** The recipe file is there but cannot be read as one. */
  problem: z.string().nullable(),
  targets: z.array(runTargetSchema),
  run: productRunSchema.nullable(),
});
export type ProductView = z.infer<typeof productViewSchema>;

/** The target that means "the project as it is": what is merged. */
export const MAIN_TARGET = 'main';
