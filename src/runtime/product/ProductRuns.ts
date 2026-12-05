import { type ProductBackup, type ProductRefresh, type ProductService, type ProductStart, type ProductView, type RunRecipe, type RunTarget } from '../../shared/contracts/product';
import { composeConfig } from './startSteps';

import { type ProductRunsDeps, type Row } from './productTypes';
import { checkRecipe as checkRecipeOf, guessed as guessedOf, markGuessed as markGuessedOf, putBackRecipe as putBackRecipeOf, recipe as recipeOf, saveRecipe as saveRecipeOf, startNew as startNewOf } from './productRecipe';
import { markFailureBefore as markFailureBeforeOf, start as startOf } from './productStart';
import { backupBeforeMerge as backupBeforeMergeOf, backup as backupOf, backups as backupsOf, backsUp as backsUpOf, copyContent as copyContentOf, isRunning as isRunningOf, restore as restoreOf } from './productBackups';
import { folderOf as folderOfFn, restartService as restartServiceOf, serviceLog as serviceLogOf, services as servicesOf, stop as stopOf, stopIf as stopIfOf, stopIfFrom as stopIfFromOf, stopNow as stopNowOf } from './productStop';
import * as state from './productState';
export { BACKUP_TRIES, GUESS_FAILED, NO_HAND_WORK, REFRESH_CUT_SHORT, type ProductRunsDeps } from './productTypes';
export { httpAnswers, recipeProblem, runRecipeProblem } from './productRecipeRules';
export { composeOf, composeServices, insideForReal, namedFiles, serviceDown } from './productCompose';


/**
 * Runs the product for the owner to test, from the recipe kept with the project. One thing runs at a
 * time per project: the project as it is (main), or a milestone's work so far, from the milestone's
 * own worktree (so each slice shows up in the running product as it is merged, where the product
 * reloads itself). A milestone's trial run works on a copy of the owner's content, taken when it is
 * started, so unfinished work cannot damage the real content. A slice that waits for the owner's review can
 * be run too, from its own copy, the same way: it is how they look at it before it is merged anywhere.
 */
export class ProductRuns {
  /** One start or stop at a time per project. */
  readonly busy = new Map<string, Promise<unknown>>();
  /** The projects whose product is being started or stopped right now, by this Relay. */
  readonly working = new Set<string>();
  /** The projects whose product was last seen up though Relay did not start it (`standing`). */
  readonly outside = new Map<string, number>();
  /** The services of a start under way, as last read (every 2 s): what `services` answers while it starts. */
  readonly live = new Map<string, ProductService[]>();
  /** Each project's Docker Compose config (its services and what each waits on), read once for its start command. */
  readonly configs = new Map<string, { start: string; config: ReturnType<typeof composeConfig> }>();
  /** Stop was asked while a start waits for its address: it stops waiting. */
  readonly cancelled = new Set<string>();
  /** Lead's readings of failed starts under way: for tests and shutdown. */
  readonly reading = new Set<Promise<unknown>>();
  /** The projects whose data is being backed up or restored right now: nothing is refreshed meanwhile. */
  readonly guarding = new Map<string, number>();
  /** The last refresh after a merge, without `deps.state`. */
  readonly refreshes = new Map<string, ProductRefresh>();

  constructor(readonly deps: ProductRunsDeps) {}

  recipe(project: string): { recipe: RunRecipe | null; problem: string | null } {
    return recipeOf(this, project);
  }

  checkRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh'; recipe?: RunRecipe }> {
    return checkRecipeOf(this, project, given);
  }

  saveRecipe(project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
    return saveRecipeOf(this, project, given);
  }

  putBackRecipe(project: string): boolean {
    return putBackRecipeOf(this, project);
  }

  startNew(project: string): Promise<ProductView> {
    return startNewOf(this, project);
  }

  recover(projects: string[]): void {
    state.recover(this, projects);
  }

  lastRefresh(project: string): ProductRefresh | undefined {
    return state.lastRefresh(this, project);
  }

  keepRefresh(project: string, refresh: ProductRefresh): void {
    state.keepRefresh(this, project, refresh);
  }

  busyNow(project: string): boolean {
    return state.busyNow(this, project);
  }

  guarded<T>(project: string, work: () => Promise<T>): Promise<T> {
    return state.guarded(this, project, work);
  }

  restartServices(project: string, names: string[]): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
    return state.restartServices(this, project, names);
  }

  markGuessed(project: string, on: boolean): void {
    return markGuessedOf(this, project, on);
  }

  guessed(project: string): boolean {
    return guessedOf(this, project);
  }

  targets(project: string): RunTarget[] {
    return state.targets(this, project);
  }

  quiet(): Promise<void> {
    return state.quiet(this);
  }

  view(project: string): ProductView {
    return state.view(this, project);
  }

  seen(project: string): Promise<ProductView> {
    return state.seen(this, project);
  }

  standing(project: string): Promise<{ up: boolean; outside: boolean }> {
    return state.standing(this, project);
  }

  lookAgainAll(projects: readonly string[] = []): Promise<void> {
    return state.lookAgainAll(this, projects);
  }

  logOf(project: string): string {
    return state.logOf(this, project);
  }

  /**
   * Starts the product from a target, step by step (`productStart.ts`).
   */
  start(project: string, target: string): Promise<ProductView> {
    return startOf(this, project, target);
  }

  /** A failed start shown is said to be from before a merge (`productStart.ts`). */
  markFailureBefore(project: string, before: { after: string; at: number }): void {
    markFailureBeforeOf(this, project, before);
  }

  /** The backups of the project's data, newest first. */
  backups(project: string): ProductBackup[] {
    return backupsOf(this, project);
  }

  /** Whether the project has data Relay can back up: files listed in its recipe, or a backup command. */
  backsUp(project: string): boolean {
    return backsUpOf(this, project);
  }

  /** Backs up the project's data (`productBackups.ts`). A problem in a line, or null. */
  backup(project: string, why: string, /** Told the backup's id once it is made. */ made?: (id: string, at: number) => void, protectId?: string): Promise<string | null> {
    return backupOf(this, project, why, made, protectId);
  }

  /** Whether the product is up, whoever started it: the one rule's answer (`standing`). */
  isRunning(project: string): Promise<boolean> {
    return isRunningOf(this, project);
  }

  /** The owner's data backed up before a merge reaches the product, and what a backup not taken means for it (`productBackups.ts`). */
  backupBeforeMerge(project: string, title: string, tries = 0): Promise<{ hold: string } | { note: string } | { id: string; at: number } | null> {
    return backupBeforeMergeOf(this, project, title, tries);
  }

  /** Puts the project's data back from a backup (`productBackups.ts`). A problem in a line, or null. */
  restore(project: string, id: string): Promise<string | null> {
    return restoreOf(this, project, id);
  }

  stopIfFrom(folder: string): Promise<void> {
    return stopIfFromOf(this, folder);
  }

  services(project: string): Promise<ProductService[]> {
    return servicesOf(this, project);
  }

  serviceLog(project: string, name: string): Promise<string> {
    return serviceLogOf(this, project, name);
  }

  restartService(project: string, name: string): Promise<string | null> {
    return restartServiceOf(this, project, name);
  }

  stop(project: string): Promise<ProductView> {
    return stopOf(this, project);
  }

  stopIf(project: string, target: string): Promise<ProductView> {
    return stopIfOf(this, project, target);
  }

  stopNow(project: string, recipe: RunRecipe): Promise<void> {
    return stopNowOf(this, project, recipe);
  }

  folderOf(project: string, target: string): string | undefined {
    return folderOfFn(this, project, target);
  }

  /** Copies the owner's content into the trial run's folder. True when there was content to copy and it was. */
  copyContent(project: string, folder: string, content: string[]): boolean {
    return copyContentOf(this, project, folder, content);
  }

  row(project: string): Row | undefined {
    return state.row(this, project);
  }

  save(project: string, run: Omit<Row, 'project' | 'startedAt' | 'goodMs' | 'seenUpAt' | 'start' | 'goneAt'>, more: { start?: ProductStart | null; goneAt?: number } = {}): void {
    state.save(this, project, run, more);
  }

  inTurn<T>(project: string, work: () => Promise<T>): Promise<T> {
    return state.inTurn(this, project, work);
  }
}
