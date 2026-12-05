import type { ProductBackup, ProductRefresh, ProductRun, ProductService, ProductStart, ProductView, RunRecipe, RunTarget } from '../../shared/contracts/product';
import type { composeConfig } from './startSteps';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Milestones } from '../slices/Milestones';
import type { SliceRecords } from '../slices/SliceRecords';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';

/** Why a refresh after a merge, left under way when Relay closed, is cut short. */
export const REFRESH_CUT_SHORT = 'Relay was closed while it was refreshing the running product.';

/** How long starting or stopping the product may take. */
export const RUN_MS = 10 * 60_000;

export interface Row extends ProductRun {
  project: string;
  folder: string;
  log: string | null;
  /** How long the last good start took (kept across starts). */
  goodMs: number | null;
  seenUpAt: number | null;
}

/** How long its address may take to answer once its start command has ended, when its recipe does not say. */
export const ANSWER_S = 180;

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

/** How many backups of a project's data are kept. */
export const BACKUPS_KEPT = 10;

/** Said to Lead whenever it reads a failure for the owner: the owner does not code, so nothing is theirs to do by hand. */
export const NO_HAND_WORK = 'The user does not code: never tell them to run a command, edit a file or add files by hand, and never say "a developer can". Say what Relay or Lead will change instead (a slice that fixes it, a recipe Lead corrects).';

/** The start of the reason a guessed start that failed is given, on the Run page: the guess is said to be one. */
export const GUESS_FAILED = 'Relay guessed how it starts, and that did not work:';
/** A start command that runs the product with Docker Compose. */
export const COMPOSE = /\bdocker[ -]compose\b/;
/** Goes at a backup before a merge, in a row, before the merge goes on without one (said loudly). */
export const BACKUP_TRIES = 3;

/** What the methods that leave `ProductRuns` reach: later slices add the members they need. */
export interface ProductRunsHost {
  readonly deps: ProductRunsDeps;
  /** Each project's Docker Compose config, read for its start command: forgotten when the recipe changes. */
  readonly configs: Map<string, { start: string; config: ReturnType<typeof composeConfig> }>;
  /** Stop was asked while a start waits for its address: it stops waiting. */
  readonly cancelled: Set<string>;
  /** The services of a start under way, as last read: what `services` answers while it starts. */
  readonly live: Map<string, ProductService[]>;
  /** Lead's readings of failed starts under way. */
  readonly reading: Set<Promise<unknown>>;
  /** One start or stop at a time per project. */
  readonly busy: Map<string, Promise<unknown>>;
  /** The projects whose product is being started or stopped right now, by this Relay. */
  readonly working: Set<string>;
  /** The projects whose product was last seen up though Relay did not start it (`standing`). */
  readonly outside: Map<string, number>;
  /** The projects whose data is being backed up or restored right now: nothing is refreshed meanwhile. */
  readonly guarding: Map<string, number>;
  /** The last refresh after a merge, without `deps.state`. */
  readonly refreshes: Map<string, ProductRefresh>;
  lastRefresh(project: string): ProductRefresh | undefined;
  keepRefresh(project: string, refresh: ProductRefresh): void;
  targets(project: string): RunTarget[];
  backups(project: string): ProductBackup[];
  recipe(project: string): { recipe: RunRecipe | null; problem: string | null };
  checkRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh'; recipe?: RunRecipe }>;
  putBackRecipe(project: string): boolean;
  start(project: string, target: string): Promise<ProductView>;
  view(project: string): ProductView;
  logOf(project: string): string;
  guessed(project: string): boolean;
  markGuessed(project: string, on: boolean): void;
  stopNow(project: string, recipe: RunRecipe): Promise<void>;
  folderOf(project: string, target: string): string | undefined;
  copyContent(project: string, folder: string, content: string[]): boolean;
  inTurn<T>(project: string, work: () => Promise<T>): Promise<T>;
  row(project: string): Row | undefined;
  /** Runs work on the project's data (a backup, a restore), said to be under way meanwhile (`busyNow`). */
  guarded<T>(project: string, work: () => Promise<T>): Promise<T>;
  standing(project: string): Promise<{ up: boolean; outside: boolean }>;
  seen(project: string): Promise<ProductView>;
  stop(project: string): Promise<ProductView>;
  save(project: string, run: Omit<Row, 'project' | 'startedAt' | 'goodMs' | 'seenUpAt' | 'start' | 'goneAt'>, more?: { start?: ProductStart | null; goneAt?: number }): void;
}
