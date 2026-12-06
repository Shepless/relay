import type { Failure } from '../../shared/contracts/slices';
import type { Worktree } from '../../shared/contracts/worktrees';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { failureOf, merge } from './milestoneMerge';
import type { MilestoneRecord, MilestonesDeps } from './milestonesTypes';

export type { MilestoneRecord, MilestonesDeps, MilestonesHost } from './milestonesTypes';

/** A milestone of a project's roadmap, as the engine needs to know it: its name and the specs of its slices. */
export interface RoadmapMilestone {
  key: string;
  title: string;
  slices: string[];
  /** Each slice's title, by its spec's path. */
  titles?: Record<string, string>;
  /** The slices its roadmap has ticked off: done, for one finished before Relay kept a record of each slice. */
  ticked?: string[];
}

/** `awaiting`: every slice is done, and it waits for the owner's own review before it is merged (only when the owner asked to be asked). */
export type MilestoneState = 'open' | 'awaiting' | 'merging' | 'done' | 'failed';

const COLUMNS = `id, project, key, title, branch, base_branch AS baseBranch, worktree_id AS worktreeId, state, reason, merge_commit AS mergeCommit,
  merged_at AS mergedAt, created_at AS createdAt, updated_at AS updatedAt, detail_json AS detailJson`;

const norm = (specPath: string) => specPath.replace(/\\/g, '/');

/**
 * Milestones, as branches: `main → milestone/<name> → slice/<name>`. A milestone's branch and a worktree of
 * Relay's own for it are made when its first slice starts; its slices are cut from it and merged into it,
 * never into the user's checkout. When every slice of the milestone is done, the engine merges the
 * milestone into the branch it was cut from: brought up to date with it and tested first, and stopped,
 * with nothing touched, when uncommitted changes of the user's are in the way ("commit first").
 */
export class Milestones {
  /** One creation per milestone, however many of its slices start at once. */
  private readonly making = new Map<string, Promise<Outcome<{ record: MilestoneRecord; worktree: Worktree }>>>();
  private readonly merging = new Set<string>();
  /** Milestones whose merge was tried here: once by itself, again when asked or after a restart. */
  readonly tried = new Set<string>();
  private soon: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopListening: (() => void) | undefined;
  stopped = true;

  constructor(readonly deps: MilestonesDeps) {}

  start(): void {
    this.stopped = false;
    this.stopListening = this.deps.core.onChange((event) => {
      if (event.table === 'slices') {
        this.soon ??= setTimeout(() => ((this.soon = undefined), void this.sync()), 150);
        this.soon.unref?.();
      }
    });
    this.timer = setInterval(() => void this.sync(), 30_000);
    this.timer.unref?.();
    void this.sync();
  }

  stop(): void {
    this.stopped = true;
    this.stopListening?.();
    clearTimeout(this.soon);
    clearInterval(this.timer);
    this.soon = this.timer = this.stopListening = undefined;
  }

  /** Forgets a milestone the owner deleted: one made again later under the same name starts fresh, not "Merged". */
  forget(project: string, key: string): void {
    const record = this.get(project, key);
    if (record) {
      this.deps.core.run('DELETE FROM milestones WHERE id = ?', record.id);
      this.deps.core.emit({ table: 'milestones', op: 'update', id: record.id });
    }
  }

  get(project: string, key: string): MilestoneRecord | undefined {
    return this.deps.core.get<MilestoneRecord>(`SELECT ${COLUMNS} FROM milestones WHERE project = ? AND key = ?`, project, key);
  }

  list(project: string): MilestoneRecord[] {
    return this.deps.core.all<MilestoneRecord>(`SELECT ${COLUMNS} FROM milestones WHERE project = ? ORDER BY created_at, rowid`, project);
  }

  /** The milestone a slice's spec belongs to, by the project's roadmap. */
  forSpec(project: string, specPath: string): RoadmapMilestone | undefined {
    const spec = norm(specPath);
    return this.deps.roadmap(project)?.find((milestone) => milestone.slices.some((slice) => norm(slice) === spec));
  }

  /**
   * The milestone's record and its own worktree, made now if this is its first slice: a branch
   * `milestone/<name>` cut from what the project has checked out. A milestone that was merged and is
   * given more slices is opened again, on a fresh branch from where the project is now.
   */
  ensure(project: string, milestone: { key: string; title: string }): Promise<Outcome<{ record: MilestoneRecord; worktree: Worktree }>> {
    const id = `${project}\n${milestone.key}`;
    let pending = this.making.get(id);
    if (!pending) {
      pending = this.make(project, milestone).finally(() => this.making.delete(id));
      this.making.set(id, pending);
    }
    return pending;
  }

  private async make(project: string, milestone: { key: string; title: string }): Promise<Outcome<{ record: MilestoneRecord; worktree: Worktree }>> {
    const { core, git } = this.deps;
    const worktrees = this.deps.worktrees();
    if (!worktrees) {
      return refuse('conflict', 'this project has no worktrees');
    }
    const existing = this.get(project, milestone.key);
    const kept = existing?.worktreeId ? worktrees.get(existing.worktreeId) : undefined;
    if (existing && kept?.state === 'ready' && existing.state !== 'done') {
      return ok({ record: existing, worktree: kept });
    }
    const repoRoot = await worktrees.repoRootOf(project);
    if (!repoRoot) {
      return refuse('conflict', 'this project is not in git');
    }
    const baseBranch = (await git.run(repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim() || null;
    const branch = `milestone/${milestone.key.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'milestone'}`;
    const made = await worktrees.create({ folder: project, label: milestone.title, kind: 'milestone', branch });
    if (!made.ok) {
      return made;
    }
    const now = core.clock.now();
    if (existing) {
      core.run('UPDATE milestones SET title = ?, branch = ?, base_branch = ?, worktree_id = ?, state = ?, reason = NULL, merge_commit = NULL, merged_at = NULL, approved_at = NULL, updated_at = ? WHERE id = ?', milestone.title, made.value.branch, baseBranch, made.value.id, 'open', now, existing.id);
    } else {
      core.run('INSERT INTO milestones (id, project, key, title, branch, base_branch, worktree_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', core.ids.next(), project, milestone.key, milestone.title, made.value.branch, baseBranch, made.value.id, 'open', now, now);
    }
    if (existing) {
      this.tried.delete(existing.id);
    }
    this.deps.log.info('milestone.opened', { key: milestone.key, worktreeId: made.value.id });
    return ok({ record: this.get(project, milestone.key) as MilestoneRecord, worktree: made.value });
  }

  /**
   * Merges every milestone whose slices are all done into the branch it was cut from. Safe to call at
   * any time: one that is not finished, is being merged, or was tried and failed is left as it is.
   */
  async sync(): Promise<void> {
    if (this.stopped) {
      return;
    }
    // Stage 2 (B.2): a milestone is a group of slices, not a branch, and no new milestone branch is made. One left by an
    // earlier version, holding slices already merged into it, is brought into the project as it is, tested like any
    // merge, as soon as nothing is still being built into it; it does not wait for the rest of its slices, nor for a
    // review of the milestone (there is none now)
    for (const record of this.deps.core.all<MilestoneRecord>(`SELECT ${COLUMNS} FROM milestones WHERE state IN ('open', 'awaiting', 'merging') AND worktree_id IS NOT NULL`)) {
      if (this.merging.has(record.id) || this.tried.has(record.id) || !this.deps.autoMerge()) {
        continue;
      }
      const intoIt = this.deps.worktrees()?.list().some((worktree) => worktree.targetId === record.worktreeId && worktree.state === 'ready');
      if (intoIt) {
        continue;
      }
      if (record.state === 'awaiting') {
        this.set(record, 'open', null);
      }
      this.merging.add(record.id);
      this.tried.add(record.id);
      try {
        await merge(this, record);
      } catch {
        this.set(record, 'failed', 'Relay hit an error while merging it');
      } finally {
        this.merging.delete(record.id);
      }
    }
  }

  /** Every slice the roadmap gives the milestone is done (and it has at least one). */
  finished(record: MilestoneRecord): boolean {
    const milestone = this.deps.roadmap(record.project)?.find((candidate) => candidate.key === record.key);
    const slices = milestone?.slices ?? [];
    const records = this.deps.slices();
    // (a slice with a record is done when its record says so; one from before records were kept, when its roadmap has it ticked off)
    return slices.length > 0 && slices.every((specPath) => ((slice) => (slice ? slice.state === 'done' : !!milestone?.ticked?.includes(specPath)))(records.get(record.project, specPath)));
  }

  private approvedAt(record: MilestoneRecord): number | null {
    return this.deps.core.get<{ at: number | null }>('SELECT approved_at AS at FROM milestones WHERE id = ?', record.id)?.at ?? null;
  }

  /** The owner approves a finished milestone that waits for them: it is merged, by the engine, as any finished milestone is. */
  async approve(project: string, key: string): Promise<boolean> {
    const record = this.get(project, key);
    if (!record || record.state !== 'awaiting') {
      return false;
    }
    this.deps.core.transaction(() => {
      this.deps.core.run('UPDATE milestones SET approved_at = ? WHERE id = ?', this.deps.core.clock.now(), record.id);
      this.set(record, 'open', null);
    });
    await this.sync();
    return true;
  }

  /** Retry of a milestone that could not be merged (after "commit first", say). */
  async retry(project: string, key: string): Promise<boolean> {
    const record = this.get(project, key);
    if (!record || record.state !== 'failed') {
      return false;
    }
    this.set(record, 'open', null);
    this.tried.delete(record.id);
    await this.sync();
    return true;
  }

  /**
   * Commits everything uncommitted in the project's checkout, as the user asked with their message
   * ("commit first"), then tries again every milestone of the project that was waiting on it.
   */
  async commitFirst(project: string, message: string): Promise<string | null> {
    const { git } = this.deps;
    const repoRoot = await this.deps.worktrees()?.repoRootOf(project);
    if (!repoRoot) {
      return 'This project is not in git.';
    }
    const problem = await (this.deps.worktrees() as Worktrees).exclusive(repoRoot, async () => {
      // (held to the project's own rule for messages, as every commit Relay makes is)
      const said = await (this.deps.worktrees() as Worktrees).messageFor(repoRoot, message.trim() || 'Changes before merging a milestone');
      if (!said.ok) {
        return `git would not commit: ${said.detail}`;
      }
      await git.run(repoRoot, ['add', '-A']);
      const committed = await git.run(repoRoot, ['commit', '-m', said.value]);
      if (committed.code !== 0 && (await git.run(repoRoot, ['status', '--porcelain'])).stdout.trim()) {
        return `git would not commit: ${`${committed.stderr}\n${committed.stdout}`.trim().split('\n')[0] || 'no reason given'}`;
      }
      if (committed.code === 0) {
        const commit = (await git.run(repoRoot, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
        this.deps.activity().record({ repoRoot, place: 'checkout', kind: 'committed', text: 'Committed your uncommitted changes, as you asked, so the milestone could be merged', ref: commit, actor: 'owner' });
      }
      return null;
    });
    if (problem) {
      return problem;
    }
    for (const record of this.list(project).filter((candidate) => candidate.state === 'failed')) {
      await this.retry(project, record.key);
    }
    return null;
  }

  failureOf(record: MilestoneRecord): Failure | null {
    return failureOf(record);
  }

  /**
   * The owner settles what was theirs to settle, from the failure's own card, and the merge is tried again by
   * itself: the project is switched back to the branch the milestone is merged into. Says why it could not be, or null.
   */
  async switchBack(project: string, key: string): Promise<string | null> {
    const record = this.get(project, key);
    const repoRoot = await this.deps.worktrees()?.repoRootOf(project);
    if (!record || record.state !== 'failed' || !record.baseBranch || !repoRoot) {
      return 'This milestone is not waiting on a branch to be switched back.';
    }
    const switched = await this.deps.git.run(repoRoot, ['switch', record.baseBranch]);
    if (switched.code !== 0) {
      // (as git said it: uncommitted changes that the switch would overwrite, most often)
      return `Git would not switch to ${record.baseBranch}: ${(switched.stderr || switched.stdout).trim().split('\n').slice(0, 3).join(' ')}`;
    }
    await this.retry(project, key);
    return null;
  }

  set(record: MilestoneRecord, state: MilestoneState, reason: string | null, /** What its failure leaves to read: the output, and what an agent tried. */ detail?: { output: string; tried: Failure['tried'] }): void {
    const { core } = this.deps;
    core.run('UPDATE milestones SET state = ?, reason = ?, detail_json = ?, updated_at = ? WHERE id = ?', state, reason, detail ? JSON.stringify(detail) : null, core.clock.now(), record.id);
    core.emit({ table: 'milestones', op: 'update', id: record.id });
    this.deps.log.info('milestone.state', { key: record.key, to: state, ...(reason ? { reason } : {}) });
  }
}
