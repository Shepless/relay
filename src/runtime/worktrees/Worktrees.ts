import type { FileChange } from '../../shared/contracts/changes';
import type { Worktree, WorktreeSettings } from '../../shared/contracts/worktrees';
import type { GitActivity } from '../git/GitActivity';
import type { GitJob, SliceChanges } from '../../shared/contracts/git';
import type { Outcome } from '../store/StoreCore';
import { WORKTREE_TRANSITIONS } from '../store/transitions';
import { NO_HOOKS } from '../core/folder';
import { inside } from '../browser/agentBrowser';
import { COLUMNS, type WorktreeDeps, type WorktreesCore } from './worktreesTypes';
import { keepRelay, messageFor, relayFrom } from './relayFolder';
import { addLinks, create, runSetup, settingsOf } from './worktreeCreate';
import { ignored, merge, preview } from './worktreeMerge';
import { commit, diff, hasUnmergedWork, settled, sync, unmerged } from './worktreeSync';
import { changes, describe, handOver, letGo, remove } from './worktreeRemove';

export type { WorktreeDeps } from './worktreesTypes';

/**
 * A git worktree per run (brief, section 10.1). Two runs never share a checkout unless the user
 * asks, so "what did this run change" is simply the diff of its worktree against where it started,
 * untracked files included. Nothing is snapshotted or attributed across runs.
 */
export class Worktrees {
  /** `git worktree add` on one repository runs one at a time: concurrent adds can hit git's own locks. */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** Where every git action is recorded for the user to see (set by the runtime once both exist). */
  activity: GitActivity | undefined;
  /** Told before a copy's folder goes, so what still runs from it (the product, on a trial run) is stopped first. */
  leaving: ((folder: string) => Promise<void>) | undefined;

  /**
   * Asked when the project's own rule for commit messages refuses Relay's: an agent's message that follows the
   * rule, told what the rule said; undefined when none could be had (set by the runtime).
   */
  reword: ((input: { folder: string; message: string; refusal: string }) => Promise<string | undefined>) | undefined;

  /**
   * The new core, for a project it is on for (set by the runtime; docs/plans/relay-core.md, rules 1 and 4): a copy is
   * cut from the project's main branch, made self-contained from the project's recipe (`prepare`: what it is linked
   * and given, its own install), and none of the project's hooks run for anything Relay commits or merges in it.
   */
  core: WorktreesCore | undefined;

  /** Messages already reworded for a project's rule, so the same one is not asked for twice. */
  readonly reworded = new Map<string, string>();
  /** The commit SHA `sync(..., { keep: true })` merged into each worktree, so `settled()` checks that commit rather than a moving live HEAD. */
  readonly syncHeads = new Map<string, string>();

  constructor(readonly deps: WorktreeDeps) {}

  /** The message Relay commits or merges with in a folder, held to the project's own rule for messages (see `messageFor` in relayFolder.ts). */
  messageFor(folder: string, message: string): Promise<Outcome<string>> {
    return messageFor(this, folder, message);
  }

  /** `.relay/` has one live copy, kept committed by itself (see `keepRelay` in relayFolder.ts). True when a commit was made. */
  keepRelay(repoRoot: string): Promise<boolean> {
    return keepRelay(this, repoRoot);
  }

  /** What was changed in Relay's folder in a copy at rest, moved to the project's own now (see `relayFrom` in relayFolder.ts). */
  relayFrom(id: string): Promise<{ carried: string[]; left: string[] }> {
    return relayFrom(this, id);
  }



  /** What every git command of Relay's that could run a hook starts with, in a project on the new core: none of its hooks run. */
  hookless(repoRoot: string): string[] {
    return this.core?.on(repoRoot) ? NO_HOOKS : [];
  }

  /** Records one git action on a copy or on the checkout it came from. */
  note(worktree: Worktree, place: 'checkout' | 'copy', kind: string, text: string, more: { outcome?: 'done' | 'failed' | 'note'; detail?: string | null; ref?: string | null } = {}): void {
    this.activity?.record({ repoRoot: worktree.repoRoot, place, kind, text, runId: worktree.runId, worktreeId: worktree.id, ...more });
  }

  /**
   * The checkout a worktree's work is merged into, and is kept up to date with: its milestone's own
   * worktree for a slice, else the user's own checkout.
   */
  into(worktree: Worktree): string {
    const target = worktree.targetId ? this.get(worktree.targetId) : undefined;
    return target?.state === 'ready' ? target.path : worktree.repoRoot;
  }

  /** The commit a folder has checked out, short. */
  async headOf(folder: string): Promise<string> {
    return (await this.deps.git.run(folder, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
  }

  get(id: string): Worktree | undefined {
    return this.deps.core.get<Worktree>(`SELECT ${COLUMNS} FROM worktrees WHERE id = ?`, id);
  }

  list(): Worktree[] {
    return this.deps.core.all<Worktree>(`SELECT ${COLUMNS} FROM worktrees ORDER BY created_at, rowid`);
  }

  /**
   * Whether a copy is this Relay home's: made in its own folder for copies (`home`). A store copied from another home
   * records that home's copies, which this Relay never removes (2026-12-01).
   */
  ours(worktree: Worktree): boolean {
    return inside(worktree.path, this.deps.home);
  }

  /** The top of the git work tree a folder is in; undefined when it is not in one. */
  async repoRootOf(folder: string): Promise<string | undefined> {
    const top = await this.deps.git.run(folder, ['rev-parse', '--show-toplevel']);
    return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : undefined;
  }

  /** Adds folders to what the project's copies have linked from its main folder (see `addLinks` in worktreeCreate.ts). */
  addLinks(repoRoot: string, add: string[]): Promise<string[]> {
    return addLinks(this, repoRoot, add);
  }

  /** The project's `.relay/worktrees.json`, or the defaults (see `settingsOf` in worktreeCreate.ts). */
  settingsOf(repoRoot: string): WorktreeSettings {
    return settingsOf(this, repoRoot);
  }

  /** Makes a worktree on a new branch, and makes it usable (see `create` in worktreeCreate.ts). */
  create(input: { folder: string; label: string; runId?: string | null; kind?: 'job' | 'milestone'; branch?: string; targetId?: string }): Promise<Outcome<Worktree>> {
    return create(this, input);
  }

  /** Runs the project's setup command in a worktree. The caller has the user's consent (see `runSetup` in worktreeCreate.ts). */
  runSetup(id: string): Promise<Outcome<Worktree>> {
    return runSetup(this, id);
  }

  /** What the run changed: the worktree as it is now against where it started, untracked files included (see `diff` in worktreeSync.ts). */
  diff(id: string): Promise<Outcome<FileChange[]>> {
    return diff(this, id);
  }

  /** True when the worktree holds work that is not in the checkout it came from (see `hasUnmergedWork` in worktreeSync.ts). */
  hasUnmergedWork(id: string): Promise<boolean> {
    return hasUnmergedWork(this, id);
  }

  /** What a copy holds that is not in the checkout it came from (see `unmerged` in worktreeSync.ts). */
  unmerged(id: string): Promise<{ files: string[]; commits: number; /** Commits made on its branch since it began, merged or not. */ made: number } | undefined> {
    return unmerged(this, id);
  }

  /** Commits what a job has changed, on the job's own branch (see `commit` in worktreeSync.ts). */
  commit(id: string, message: string): Promise<Outcome<{ committed: boolean }>> {
    return commit(this, id, message);
  }

  /** Brings a job's branch up to date with the checkout it came from, in the job's own copy (see `sync` in worktreeSync.ts). */
  sync(id: string, options: { /** On a clash, leave the merge under way in the worktree, with git's markers in the files, for an agent to settle (see `settled`). */ keep?: boolean } = {}): Promise<Outcome<{ updated: boolean; clash: string[] }>> {
    return sync(this, id, options);
  }

  /** Whether a clash left by `sync(…, { keep })` has been settled (see `settled` in worktreeSync.ts). */
  settled(id: string, expectedHead?: string): Promise<boolean> {
    return settled(this, id, expectedHead);
  }

  /**
   * Adds the job's branch to the project. Changes of the user's own to files the job also changed are
   * carried over when they combine cleanly with the job's (they are put back on top, as uncommitted
   * changes). Ones that overlap the job's stop it, named, unless `setAside` is given: then they are
   * kept in git's stash under a plain name, and that stash is returned so they can be brought back.
   */
  async merge(id: string, message: string, options: { setAside?: boolean; /** Never make way for the user's uncommitted changes (not carried over, not set aside): refused, named, with nothing touched. A milestone is merged this way. */ strict?: boolean } = {}): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
    return merge(this, id, message, options);
  }

  /**
   * What adding a copy's work would do to the user's own uncommitted edits, worked out without touching
   * anything: each file both have changed, and whether the user's edit combines cleanly with the job's
   * (it would be put back on top), overlaps it (the same lines), or is already the same. Undefined when the
   * copy is not ready.
   */
  preview(id: string): Promise<{ jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] } | undefined> {
    return preview(this, id);
  }

  /** One copy's git, for its job's side panel (see `describe` in worktreeRemove.ts). */
  describe(id: string): Promise<Omit<GitJob, 'tested' | 'actions'> | undefined> {
    return describe(this, id);
  }

  /** A copy is handed to another job (see `handOver` in worktreeRemove.ts). */
  handOver(id: string, runId: string): void {
    handOver(this, id, runId);
  }

  /** A copy's changes, line by line (see `changes` in worktreeRemove.ts). */
  changes(id: string): Promise<SliceChanges | undefined> {
    return changes(this, id);
  }

  /** Removes a worktree and its branch (see `remove` in worktreeRemove.ts). */
  remove(id: string, options: { discard?: boolean; byItself?: boolean; /** An earlier build of a slice, replaced by a newer one that is merged. */ superseded?: boolean } = {}): Promise<Outcome<Worktree>> {
    return remove(this, id, options);
  }

  /** A copy let go when its project is removed from Relay (see `letGo` in worktreeRemove.ts). */
  letGo(id: string, kept = false): Promise<void> {
    return letGo(this, id, kept);
  }

  /** Whether git ignores a file in a folder (see `ignored` in worktreeMerge.ts). */
  ignored(repoRoot: string, file: string): Promise<boolean> {
    return ignored(this, repoRoot, file);
  }

  /** Runs one piece of git work on a folder when everything asked of it before has finished: git's own locks never collide. */
  exclusive<T>(folder: string, work: () => Promise<T>): Promise<T> {
    return this.queued(folder, work);
  }

  queued<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(repoRoot) ?? Promise.resolve()).then(work, work);
    this.queues.set(repoRoot, next.catch(() => undefined));
    return next;
  }

  step(id: string, step: string): void {
    this.deps.core.transaction(() => {
      this.deps.core.run('UPDATE worktrees SET step = ? WHERE id = ?', step, id);
      this.deps.core.emit({ table: 'worktrees', op: 'update', id, runId: this.get(id)?.runId ?? undefined });
    });
  }

  move(id: string, to: Worktree['state']): void {
    this.deps.core.move({ table: 'worktrees', id, to, map: WORKTREE_TRANSITIONS, read: (key) => this.get(key), event: (worktree) => ({ id: worktree.id, runId: worktree.runId ?? undefined }) });
  }
}
