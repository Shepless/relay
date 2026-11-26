import type { Failure, OutcomeReview } from '../../shared/contracts/slices';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { CheckOutcome } from '../checks/Checks';
import type { GitActivity } from '../git/GitActivity';
import type { GitRunner } from '../git/Git';
import { ok, refuse, type Outcome, type RuntimeLog, type StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { SliceRecords } from './SliceRecords';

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

/** The engine's one record of a milestone: its branch, where it is merged when its slices are done, and how that went. */
export interface MilestoneRecord {
  id: string;
  project: string;
  key: string;
  title: string;
  branch: string;
  /** The user's branch it was cut from, and is merged into. */
  baseBranch: string | null;
  worktreeId: string | null;
  state: MilestoneState;
  reason: string | null;
  mergeCommit: string | null;
  mergedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const COLUMNS = `id, project, key, title, branch, base_branch AS baseBranch, worktree_id AS worktreeId, state, reason, merge_commit AS mergeCommit,
  merged_at AS mergedAt, created_at AS createdAt, updated_at AS updatedAt, detail_json AS detailJson`;

const norm = (specPath: string) => specPath.replace(/\\/g, '/');

export interface MilestonesDeps {
  core: StoreCore;
  git: GitRunner;
  log: RuntimeLog;
  worktrees: () => Worktrees | undefined;
  slices: () => SliceRecords;
  activity: () => GitActivity;
  /** The project's roadmap, as its files say it now. Undefined: the project has none Relay can read. */
  roadmap(project: string): RoadmapMilestone[] | undefined;
  /** Runs the project's tests in a folder, on behalf of a job (see Checks.run). */
  check(input: { runId: string; cwd: string; project: string }): Promise<CheckOutcome>;
  /**
   * The one line everything that goes into the owner's project waits in (a slice's or a chat's work, a milestone): a
   * milestone is brought up to date, tested and merged in its turn, so nothing goes in on a combination never tested.
   */
  inLine?<T>(work: () => Promise<T>): Promise<T>;
  /** A finished milestone is merged by itself (the default). */
  autoMerge(): boolean;
  /** When the owner reviews an outcome before it is merged (never, unless they asked to be asked). */
  outcomeReview?(project: string): OutcomeReview;
  /** The milestone is merged and its worktree is about to go: anything still using that folder (the product running from it) is stopped first. */
  retiring?(project: string, key: string): Promise<void>;
  /** Just before a milestone goes into the project: the owner's data is backed up. A problem in a line, or null. */
  beforeMerge?(project: string, title: string): Promise<string | null>;
  /** Has an agent settle a clash left under way in the milestone's worktree (see Runtime.settleClash). True when it is settled. */
  settle(input: { title: string; worktreeId: string; runId: string; files: string[] }): Promise<boolean>;
  /**
   * Has an agent find out why the tests fail on the whole milestone, in its worktree, and fix it (see Runtime.repair).
   * What the agent reported, or null when no agent could be asked.
   */
  repair?(input: { title: string; worktreeId: string; runId: string; command: string; output: string }): Promise<{ agent: string; said: string } | null>;
}

/** How many times an agent is asked to fix failing tests on a whole milestone before the owner is. */
const FIX_TRIES = 2;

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
  private readonly tried = new Set<string>();
  private soon: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopListening: (() => void) | undefined;
  private stopped = true;

  constructor(private readonly deps: MilestonesDeps) {}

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
    for (const record of this.deps.core.all<MilestoneRecord>(`SELECT ${COLUMNS} FROM milestones WHERE state IN ('open', 'awaiting', 'merging') AND worktree_id IS NOT NULL`)) {
      if (this.merging.has(record.id) || this.tried.has(record.id) || !this.deps.autoMerge()) {
        continue;
      }
      if (!this.finished(record)) {
        // (a slice was added to it while it waited for the owner: it is open again until that one is done)
        if (record.state === 'awaiting') {
          this.set(record, 'open', null);
        }
        continue;
      }
      // The owner asked to review each milestone before it is merged (with or without each slice as well): it waits for them, once
      const asked = (this.deps.outcomeReview?.(record.project) ?? 'never') !== 'never' && !this.approvedAt(record);
      if (asked) {
        if (record.state !== 'awaiting') {
          this.set(record, 'awaiting', null);
        }
        continue;
      }
      if (record.state === 'awaiting') {
        this.set(record, 'open', null);
      }
      this.merging.add(record.id);
      this.tried.add(record.id);
      try {
        await this.merge(record);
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
    this.deps.core.run('UPDATE milestones SET approved_at = ? WHERE id = ?', this.deps.core.clock.now(), record.id);
    this.set(record, 'open', null);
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
        this.deps.activity().record({ repoRoot, place: 'checkout', kind: 'committed', text: 'Committed your uncommitted changes, as you asked, so the milestone could be merged', ref: commit });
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

  private merge(record: MilestoneRecord, again = false): Promise<void> {
    return this.deps.inLine ? this.deps.inLine(() => this.mergeNow(record, again)) : this.mergeNow(record, again);
  }

  private async mergeNow(record: MilestoneRecord, again = false): Promise<void> {
    const { git, log } = this.deps;
    const worktrees = this.deps.worktrees();
    const worktree = record.worktreeId ? worktrees?.get(record.worktreeId) : undefined;
    if (!worktrees || !worktree || worktree.state !== 'ready') {
      return this.set(record, 'failed', 'its worktree was removed before it was merged');
    }
    this.set(record, 'merging', null);
    log.info('milestone.merging', { key: record.key });
    // Into the branch it was cut from, and only that one
    const checkedOut = (await git.run(worktree.repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
    if (record.baseBranch && checkedOut !== record.baseBranch) {
      return this.set(record, 'failed', `your project has ${checkedOut || 'no branch'} checked out; this milestone is merged into ${record.baseBranch}: switch back to it`);
    }
    // Brought up to date with that branch first, in the milestone's own worktree: a clash stops it there
    const synced = await worktrees.sync(worktree.id);
    if (!synced.ok) {
      return this.set(record, 'failed', synced.detail);
    }
    const slices = this.deps.roadmap(record.project)?.find((milestone) => milestone.key === record.key)?.slices ?? [];
    const runId = slices.map((specPath) => this.deps.slices().get(record.project, specPath)?.runId).filter((id): id is string => !!id).at(-1);
    // A clash with that branch is settled by an agent, in the milestone's worktree; one that cannot be stops it, named
    if (synced.value.clash.length && !(runId && (await this.deps.settle({ title: record.title, worktreeId: worktree.id, runId, files: synced.value.clash })))) {
      return this.set(record, 'failed', `it clashes with ${record.baseBranch ?? 'your branch'} in ${synced.value.clash.slice(0, 3).join(', ')}${synced.value.clash.length > 3 ? ` and ${synced.value.clash.length - 3} more` : ''}`);
    }
    // Tested as it will go in (the tests are run for the job of one of its slices, which the user has already allowed)
    if (runId) {
      // The tests fail: an agent finds out why and fixes it here, in the milestone's own folder, and they are run
      // again. The owner is asked only when that did not work, and is then told what was found and tried
      const tried: { agent: string; said: string }[] = [];
      let checked = await this.deps.check({ runId, cwd: worktree.path, project: worktree.repoRoot });
      for (let n = 0; checked.kind === 'ran' && checked.check.state !== 'passed' && n < FIX_TRIES && this.deps.repair; n++) {
        log.info('milestone.repairing', { key: record.key, try: n + 1 });
        const fixed = await this.deps.repair({ title: record.title, worktreeId: worktree.id, runId, command: checked.check.command, output: checked.tail }).catch(() => null);
        if (!fixed) {
          break;
        }
        tried.push(fixed);
        await worktrees.commit(worktree.id, `Fix the tests on the whole milestone: ${record.title}`);
        checked = await this.deps.check({ runId, cwd: worktree.path, project: worktree.repoRoot });
      }
      // (Relay is quitting: a question cancelled or a run cut off by the quit is no verdict. It stays merging, and is
      // merged when Relay next starts)
      if (this.stopped) {
        return;
      }
      if (checked.kind === 'refused') {
        return this.set(record, 'failed', 'the tests were not allowed to run on the whole milestone');
      }
      if (checked.kind === 'ran' && checked.check.state !== 'passed') {
        return this.set(record, 'failed', `the tests fail on the whole milestone (${checked.check.command})`, { output: checked.tail.slice(-4000), tried });
      }
    }
    const blocking = (detail: string) => /^in the way: (.+?)\. /.exec(detail);
    const unsafe = await this.deps.beforeMerge?.(record.project, record.title);
    if (unsafe) {
      return this.set(record, 'failed', `${unsafe.replace(/\.$/, '')}, so it was not merged`);
    }
    const merged = await worktrees.merge(worktree.id, `Milestone: ${record.title}`, { strict: true });
    // Only Relay's own folder in the way (left uncommitted in the project a moment ago): it is kept committed, as it
    // is, and the merge is gone through again from the top. The owner is not asked about Relay's files
    const own = merged.ok ? [] : (blocking(merged.detail)?.[1].split(', ') ?? []);
    if (!again && own.length && own.every((file) => file.replace(/\\/g, '/').startsWith('.relay/')) && (await worktrees.keepRelay(worktree.repoRoot).catch(() => false))) {
      // (again in the turn it already has in the line: through the line it would wait behind itself for ever)
      return this.mergeNow(record, true);
    }
    // The project moved on between bringing it into the milestone and merging (a commit made meanwhile): once more from the top
    if (!merged.ok && !again && !blocking(merged.detail) && /did not apply cleanly/.test(merged.detail)) {
      // (again in the turn it already has in the line: through the line it would wait behind itself for ever)
      return this.mergeNow(record, true);
    }
    if (!merged.ok) {
      const inWay = blocking(merged.detail);
      return this.set(record, 'failed', inWay ? `commit first: your uncommitted changes to ${inWay[1]} are in the way` : merged.detail.replace(/\.$/, ''));
    }
    this.deps.core.run('UPDATE milestones SET merge_commit = ?, merged_at = ?, worktree_id = NULL WHERE id = ?', merged.value.commit ?? null, this.deps.core.clock.now(), record.id);
    // (its own worktree and branch go first, so "done" also means nothing of it is left behind. Its work is merged:
    // what else is in the folder is a trial run's copy of the owner's content, which goes with it)
    await this.deps.retiring?.(record.project, record.key).catch(() => undefined);
    await worktrees.remove(worktree.id, { byItself: true, discard: true }).catch(() => undefined);
    this.set(record, 'done', null);
    // (given more slices later, it is opened again and merged again when they are done)
    this.tried.delete(record.id);
    log.info('milestone.merged', { key: record.key, merged: merged.value.merged });
  }

  /**
   * What a milestone's failure carries for the owner: who can settle it, the output of what failed, what an agent
   * tried, and what trying again runs. Null when it has not failed.
   */
  failureOf(record: MilestoneRecord): Failure | null {
    if (record.state !== 'failed') {
      return null;
    }
    const reason = record.reason ?? '';
    let detail: { output?: string; tried?: Failure['tried'] } = {};
    try {
      detail = JSON.parse((record as MilestoneRecord & { detailJson?: string | null }).detailJson ?? '{}') as typeof detail;
    } catch {
      detail = {};
    }
    const into = record.baseBranch ?? 'your branch';
    const owner = /checked out; this milestone is merged into/.test(reason) ? ('switch' as const) : /^commit first\b/.test(reason) ? ('commit' as const) : /^the tests were not allowed/.test(reason) ? ('allow' as const) : null;
    return {
      owner,
      branch: owner === 'switch' ? record.baseBranch : null,
      again: `Trying again brings the milestone up to date with ${into}, runs the tests on all of it, and merges it. Nothing is built again.`,
      output: detail.output ?? null,
      tried: detail.tried ?? [],
    };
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

  private set(record: MilestoneRecord, state: MilestoneState, reason: string | null, /** What its failure leaves to read: the output, and what an agent tried. */ detail?: { output: string; tried: Failure['tried'] }): void {
    const { core } = this.deps;
    core.run('UPDATE milestones SET state = ?, reason = ?, detail_json = ?, updated_at = ? WHERE id = ?', state, reason, detail ? JSON.stringify(detail) : null, core.clock.now(), record.id);
    core.emit({ table: 'milestones', op: 'update', id: record.id });
    this.deps.log.info('milestone.state', { key: record.key, to: state, ...(reason ? { reason } : {}) });
  }
}
