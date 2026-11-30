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
  /**
   * For data kept in a database service (Postgres in a Docker container) rather than in files: a command that writes a
   * backup of it into the folder $RELAY_BACKUP_DIR (`docker compose exec -T db pg_dump -Fc app > "$RELAY_BACKUP_DIR/db.dump"`),
   * and the one that puts it back from there.
   */
  backup: z.string().optional(),
  restore: z.string().optional(),
  /**
   * The name of each part of `start` between its top-level `&&`, in order, as Lead writes them once ("Update the
   * database"): the steps the Run page shows while it starts. A part with no name here is named from its command
   * (`stepsOf` in src/runtime/product/startSteps.ts).
   */
  steps: z.array(z.string()).optional(),
  /** How long its address may take to answer once `start` has ended, in seconds (3 minutes when not said). */
  waitS: z.number().positive().optional(),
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

/**
 * One step of a start, as the Run page lists it (`ProductRuns.start`): a part of the start command, the check that
 * its address is free, the address answering. `ahead` is still to come; `skipped` was never reached (after a failure).
 */
export const productStepSchema = z.object({
  name: z.string(),
  /** The command it runs, shown beside its name when it is short (`alembic upgrade head`). */
  shown: z.string().nullable(),
  state: z.enum(['ahead', 'now', 'done', 'failed', 'skipped']),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  /** The latest line it printed. */
  line: z.string().nullable(),
  /** The product's services are shown under it: the step that starts them (Docker Compose's `up`). */
  services: z.boolean(),
  /** The step that waits for the product's address to answer. */
  address: z.boolean().optional(),
});
export type ProductStep = z.infer<typeof productStepSchema>;

/** Why a start failed, as the Run page's failure box says it (`ProductRuns.start`). */
export const startFailureSchema = z.object({
  kind: z.enum(['step', 'service', 'port', 'address', 'timeout']),
  /** What failed, in a sentence (`failureWhat` in src/shared/runStart.ts): the failure box's heading. */
  what: z.string(),
  /** When it failed. */
  at: z.number(),
  /** The step it failed at (an index into the start's steps). */
  step: z.number().nullable(),
  /** The service that failed it (one that never became healthy, or stopped). */
  service: z.string().nullable(),
  /** The services that were still waiting on it, so never started. */
  waiting: z.array(z.string()),
  /** The last lines of what failed: the service's own, else the start command's. */
  lines: z.string(),
  /** What Lead found when it read them, in a plain sentence or two; null while it reads (`looking`) or with no agent. */
  found: z.string().nullable(),
  looking: z.boolean(),
  /** The port, and the program that holds it (a `port` failure). */
  holder: z.object({ port: z.number(), pid: z.string(), command: z.string() }).nullable(),
});
export type StartFailure = z.infer<typeof startFailureSchema>;

/** A start of Relay's own, as it goes: when it began, its steps, its services, and how it ended. */
export const productStartSchema = z.object({
  beganAt: z.number(),
  steps: z.array(productStepSchema),
  /** How long the last good start took, in ms (before this one); null when none is known. */
  lastGoodMs: z.number().nullable(),
  /** How long this start took, once it is running. */
  tookMs: z.number().nullable(),
  failure: startFailureSchema.nullable(),
  /** What Relay did by itself on the way, said once: "Relay stopped tiktok's own containers left from an earlier start: they held port 5175." */
  note: z.string().nullable(),
});
export type ProductStart = z.infer<typeof productStartSchema>;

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
  /**
   * It is up though Relay did not start it (`ProductRuns.standing`): its services run, or something answers at its
   * address. Said as "Running · started outside Relay"; when it started is not known (`startedAt` is 0).
   */
  outside: z.boolean().optional(),
  /** Relay's own start, step by step (the last one, kept after it ended). */
  start: productStartSchema.optional(),
  /**
   * Relay's own run said running, and when it was looked at again nothing of it was up (stopped by hand, crashed, the
   * computer restarted): when it was last seen up. The row is then stopped.
   */
  goneAt: z.number().optional(),
});
export type ProductRun = z.infer<typeof productRunSchema>;

/** Home's "Run the product": the recipe (null until it is worked out), what can be run, and what is running. */
/** One backup of the owner's data (Product › Your data), taken before work reached the running product, or when asked. */
export const productBackupSchema = z.object({
  id: z.string(),
  at: z.number(),
  /** Why it was taken, in a line: 'before "…" reaches the product', 'Backed up when you asked'. */
  why: z.string(),
  bytes: z.number(),
});
export type ProductBackup = z.infer<typeof productBackupSchema>;

export const productViewSchema = z.object({
  recipe: runRecipeSchema.nullable(),
  /** The recipe file is there but cannot be read as one. */
  problem: z.string().nullable(),
  targets: z.array(runTargetSchema),
  run: productRunSchema.nullable(),
  /** The backups of the owner's data, newest first (the last 10 are kept). */
  backups: z.array(productBackupSchema).optional(),
});
export type ProductView = z.infer<typeof productViewSchema>;

/** The target that means "the project as it is": what is merged. */
export const MAIN_TARGET = 'main';

/**
 * One service of the running product (Product › Services): from `docker compose ps` when the product runs with Docker
 * Compose, otherwise the product itself as one service, "app".
 */
export const productServiceSchema = z.object({
  name: z.string(),
  /** `waiting`: not started yet (no container, or created and waiting on another service). */
  state: z.enum(['running', 'stopped', 'exited', 'starting', 'waiting', 'unknown']),
  /** The port it is reached on, on this computer. */
  port: z.number().nullable(),
  /** How it ended, when it stopped by itself. */
  exitCode: z.number().nullable(),
  /** Its health check's word, when it has one. */
  health: z.enum(['healthy', 'unhealthy', 'starting']).nullable().optional(),
  /** The latest line it printed, and when. */
  line: z.string().nullable().optional(),
  lineAt: z.number().nullable().optional(),
  /** Waiting: the service it waits on, and whether for that one to be healthy (Docker Compose's `depends_on`). */
  waits: z.object({ on: z.string(), healthy: z.boolean() }).nullable().optional(),
});
export type ProductService = z.infer<typeof productServiceSchema>;
