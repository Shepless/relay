import { z } from 'zod';

/**
 * Adding an existing project to Relay (the owner, 2026-11-30, docs/design/mockups/add-project.html): what Relay found
 * in its folder by looking (read only), what the owner changed of it, and how far adding it has got. Kept in the
 * project's state (`adding`), never in its folder. How each thing found is said, and whether it is Found, Guessed or
 * Needs you, is decided in one place: `foundOf` in src/shared/adding.ts.
 */

/** The parts of the look, each a row that reports as soon as it has finished. */
export const LOOK_ROWS = ['run', 'test', 'git', 'ci', 'docs', 'tools'] as const;
export type LookRowId = (typeof LOOK_ROWS)[number];

export const lookRowSchema = z.object({
  id: z.enum(LOOK_ROWS),
  state: z.enum(['ahead', 'now', 'done']),
  /** When it began, and how long it took once done. */
  since: z.number().nullable(),
  ms: z.number().nullable(),
  /** What it is reading this moment (a file), while it is under way. */
  reading: z.string().nullable(),
});
export type LookRow = z.infer<typeof lookRowSchema>;

const composeSchema = z.object({
  file: z.string(),
  /** Its own `name:` (the Compose project it starts), when it has one. */
  name: z.string().nullable(),
  services: z.array(z.string()),
  /** Each port it publishes on this computer: the service, the port, and the setting it is read from (`${DEV_PORT:-5175}`). */
  ports: z.array(z.object({ service: z.string(), port: z.number(), variable: z.string().nullable() })),
  /** The files its secrets are read from, by name. */
  secrets: z.array(z.string()),
  /** A service that keeps the project's data (a database image), by name. */
  data: z.string().nullable(),
});

const planFileSchema = z.object({
  file: z.string(),
  /** The plan's milestones: each heading of its phases, with its goal (its first line of prose) and how many tasks it lists. */
  milestones: z.array(z.object({ title: z.string(), goal: z.string().nullable(), tasks: z.number(), done: z.boolean() })),
  tasks: z.number(),
  /** Parts of the file left out, by their heading (an earlier plan it says was superseded). */
  left: z.array(z.string()),
});
export type PlanFile = z.infer<typeof planFileSchema>;

/** What the look found, part by part; a part is there once its row is done. Names of files only: never what an env file holds. */
export const lookSchema = z.object({
  compose: z.array(composeSchema),
  /** The Makefile's targets, with the help text it gives each (`target: ## help`), in its order. */
  make: z.array(z.object({ name: z.string(), help: z.string().nullable() })),
  /** Lines of the Makefile that say an order to do things in ("configure .secrets first, then make migrate"). */
  makeNotes: z.array(z.string()),
  /** The package scripts of each part (`frontend/package.json`'s `dev`). */
  scripts: z.array(z.object({ part: z.string(), name: z.string(), command: z.string() })),
  /** Env files a build copy is given (git ignores them), by name. */
  env: z.array(z.string()),
  test: z.object({ command: z.string().nullable(), from: z.enum(['rules', 'manifests', 'makefile', 'none']), compose: z.string().nullable(), config: z.array(z.string()) }),
  copies: z.object({ copy: z.array(z.string()), link: z.array(z.string()), install: z.array(z.string()) }),
  git: z.object({ repo: z.boolean(), branch: z.string().nullable(), changed: z.number(), remote: z.string().nullable(), remoteUrl: z.string().nullable(), ahead: z.number().nullable(), behind: z.number().nullable() }),
  ci: z.array(z.object({ file: z.string(), name: z.string().nullable(), runs: z.array(z.string()) })),
  docs: z.object({ files: z.array(z.string()), plan: planFileSchema.nullable(), topics: z.array(z.object({ name: z.string(), title: z.string(), files: z.array(z.string()) })) }),
  /** The AI tools set up on this computer (Subscriptions), and the team that works on the project. */
  tools: z.array(z.string()),
  team: z.array(z.object({ name: z.string(), runner: z.string(), model: z.string().nullable() })),
});
export type Look = z.infer<typeof lookSchema>;

/** How the product is started, stopped and opened, as Relay worked it out or the owner set it. */
export const runDraftSchema = z.object({
  state: z.enum(['found', 'guessed', 'needs']),
  start: z.string(),
  stop: z.string(),
  url: z.string(),
  /** Why it is a guess, in a sentence, when it is one. */
  why: z.string().nullable(),
  /** Who said it: the project's files, an agent asked because they did not settle it, or the owner. */
  by: z.enum(['files', 'agent', 'owner']),
  /** The owner changed what Relay found (`by: 'owner'` after "Change"), or only said it looks right. */
  changed: z.boolean(),
});
export type RunDraft = z.infer<typeof runDraftSchema>;

export const ADDING_STAGES = ['looking', 'found', 'proving', 'done', 'failed', 'ended'] as const;

export const addingViewSchema = z.object({
  /** `looking`: the look is under way. `found`: what it found waits for the owner. `proving`: added, its baseline runs. `done`: it can be built, and Relay's note says what it did. `failed`: its baseline failed, and the owner is shown what Lead found. `ended`: nothing more of adding is shown. */
  stage: z.enum(ADDING_STAGES),
  name: z.string(),
  root: z.string(),
  startedAt: z.number(),
  addedAt: z.number().nullable(),
  rows: z.array(lookRowSchema),
  look: lookSchema.partial(),
  run: runDraftSchema.nullable(),
  /** Whether its plan file is brought in as the roadmap's milestones. */
  plan: z.enum(['in', 'out']),
  /** How many milestones were brought in, once they were. */
  brought: z.number().nullable(),
  /** The first build of its knowledge: the topics, and how many are built. */
  knowledge: z.object({ topics: z.array(z.string()), done: z.number() }),
  /** What Lead found in the failing output, in one plain sentence (read only, before the owner is asked). */
  lead: z.string().nullable(),
  /** Added without tests ("Add it anyway, without tests"). */
  withoutTests: z.boolean(),
});
export type AddingView = z.infer<typeof addingViewSchema>;

export const ADDING_ACTIONS = ['run-ok', 'run-save', 'test-save', 'plan-in', 'plan-out', 'add', 'cancel', 'retry', 'fix-slice', 'no-tests', 'output'] as const;
export type AddingAction = (typeof ADDING_ACTIONS)[number];
