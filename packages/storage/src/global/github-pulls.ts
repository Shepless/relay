import { GITHUB_CHECKS, GITHUB_DECISIONS, type EngineToServer, type InboxItem } from '@relay-v3/contract';
import { hash } from 'node:crypto';
import type { SqlConnection } from '../migrations/runner';
import { PendingHandoffs } from './pending-handoffs';
import { writeOne } from './write';

const DAY_MS = 86_400_000;
/** The change bus's name for one pull request, as the Inbox names its alerts. */
const pullKey = (projectId: string, prNumber: number) => `${projectId}#${prNumber}`;
/** How long a resolved pull request is kept (so a reopened one keeps its dismissals) before it is pruned. */
const RESOLVED_RETENTION_MS = 14 * DAY_MS;

const LINKED_LIMIT = 100; // One sync.summary page.
const OWNERS_LIMIT = 100;
/**
 * GitHub treats repository names as case-insensitive, so every write and lookup goes through this one function: a report
 * that differs only in letter case must neither miss its row nor rewrite it.
 */
const repoKey = (repo: string): string => repo.toLowerCase();

const ALERT_KINDS = ['ci', 'review', 'conflict'] as const;
type PullAlertKind = typeof ALERT_KINDS[number];

/** A pull request the owner opened by hand or chose to take over, before it has a Relay slice. */
interface ClaimedPull {
  readonly repo: string;
  readonly prNumber: number;
  readonly title: string;
  readonly url: string;
  readonly branch: string;
}

interface WatchedRepo {
  readonly projectId: string;
  readonly repo: string;
  readonly watchedSince: number;
}

interface PullOwner {
  readonly projectId: string;
  readonly prNumber: number;
  /** Reported by the project's engine as its own slice or milestone pull request. */
  readonly linked: boolean;
  /** The owner pressed Own. */
  readonly adopted: boolean;
}

/** What the project's engine reports for each open Relay pull request. */
interface OpenPull {
  readonly repo: string;
  readonly prNumber: number;
  readonly prKind: 'slice' | 'milestone';
  readonly localId: string;
  readonly title: string;
  readonly url: string;
  readonly branch: string;
}

/** What one GitHub check of a pull request found. A null fingerprint means nothing to alert about. */
interface PullObservation {
  readonly headSha: string | null;
  readonly ci: string | null;
  readonly review: string | null;
  readonly conflict: string | null;
  readonly summary: Record<string, unknown>;
  readonly nextAt: number;
}

function observationAction(prior: Record<string, unknown>, state: unknown): 'resolve' | 'record' | 'sync' {
  const terminal = state === 'MERGED' || state === 'CLOSED';
  if (prior.pr_kind === null) return terminal || state === 'GONE' ? 'resolve' : 'record';
  // A terminal observation from before the migration has no generation yet.
  return terminal && (prior.state !== state || prior.sync_generation === 0) ? 'sync' : 'record';
}

function summarizeAlerts(prior: Record<string, unknown>, o: PullObservation, now: number) {
  const times: Partial<Record<PullAlertKind, number>> = {};
  let changed = prior.failures !== 0 || prior.head_sha !== o.headSha || Boolean(prior.evidenceChanged);
  for (const kind of ALERT_KINDS) {
    const same = prior[kind] === o[kind];
    if (!same) changed = true;
    if (o[kind] !== null) times[kind] = same ? Number(prior[`${kind}At`]) : now;
  }
  const summary = { ...o.summary, alertTimes: Object.keys(times).length ? times : undefined };
  return { summary, changed };
}

// Captured before GitHub I/O and compared inside the write transaction, including links without a readable remote.
const watchIdentity = `json_array(g.repo, g.pr_kind, g.local_id, g.adopted_at, w.repo, w.watched_since)`;
const openWatchedPulls = `FROM github_pulls g LEFT JOIN github_project_repos w ON w.project_id = g.project_id
  WHERE g.resolved_at IS NULL AND (w.repo IS NULL OR w.repo = g.repo)`;

interface DuePull {
  readonly identity: string;
  readonly projectId: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly failures: number;
  /** What the last check found, so the next one can tell what changed. */
  readonly ci: string | null;
  readonly review: string | null;
  readonly conflict: string | null;
  readonly summaryJson: string;
  readonly linked: boolean;
  readonly adopted: boolean;
  /** Never checked yet, so what it finds is the first look. */
  readonly firstCheck: boolean;
  /** Due because a webhook nudged it (`next_at = 0`) rather than because its schedule came round. */
  readonly nudged: boolean;
  /** When the project began watching its repository; null if it does not. */
  readonly watchedSince: number | null;
}

interface PullAlert {
  readonly projectId: string;
  readonly prNumber: number;
  readonly kind: PullAlertKind;
  readonly fingerprint: string;
  readonly title: string;
  readonly url: string;
  /** What the check that raised it kept for the alert text (`PullObservation.summary`), as stored. */
  readonly summaryJson: string;
  readonly occurredAt: number;
}

// Column names come only from the fixed list above. A stale action must not announce a change.
function dismissalSql(kind: PullAlertKind, undo: boolean): string {
  if (!ALERT_KINDS.includes(kind)) throw new RangeError('Invalid pull alert kind');
  const expected = undo ? `${kind}_dismissed = ${kind}_fingerprint` : active(kind);
  return `UPDATE github_pulls SET ${kind}_dismissed = ${undo ? 'NULL' : `${kind}_fingerprint`}
    WHERE project_id = ? AND pr_number = ? AND resolved_at IS NULL
      AND ${kind}_fingerprint = ? AND ${expected}`;
}

// Older summaries have only the last poll time. Preserve that value on their first unchanged refresh.
const alertTime = (kind: PullAlertKind) => `coalesce(summary_json->>'$.alertTimes.${kind}', last_checked_at, 0)`;
const alertTimes = ALERT_KINDS.map(kind => `${alertTime(kind)} AS ${kind}At`).join(', ');
const evidenceJson = (source: 'summary_json' | '?') => `json_remove(${source}, '$.alertTimes', '$.finalAt')`;
const currentPull = `ON g.project_id = w.project_id AND g.repo = w.repo
  WHERE w.project_id = ? AND g.resolved_at IS NULL`;
const pullEvidence = `g.repo, g.pr_number AS prNumber, g.head_sha AS headSha,
  g.ci_fingerprint AS ci, g.review_fingerprint AS review, g.conflict_fingerprint AS conflict,
  g.failures > 0 AS stale, ${evidenceJson('summary_json')} AS summaryJson`;

type EvidenceRow = Pick<DuePull, 'repo' | 'prNumber' | 'ci' | 'review' | 'conflict' | 'summaryJson'> & {
  headSha: string | null;
  stale: number;
};

function threadCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function compactEvidence({ summaryJson, ci, review, conflict, stale, ...link }: EvidenceRow & Pick<OpenPull, 'prKind' | 'localId'>) {
  const summary: Record<string, unknown> = JSON.parse(summaryJson) ?? {};
  const state = summary.state;
  return {
    ...link, stale: Boolean(stale),
    state: state === 'OPEN' || state === 'CLOSED' || state === 'MERGED' || state === 'GONE' ? state : null,
    checks: GITHUB_CHECKS.find(value => value === summary.checks) ?? null,
    review: GITHUB_DECISIONS.find(value => value === summary.review) ?? null,
    checksPartial: summary.checksPartial === true, activityPartial: summary.activityPartial === true,
    openThreads: threadCount(summary.openThreads),
    threadsPartial: summary.threadsPartial === true,
    conflicting: summary.conflictCertain === true && typeof summary.conflicting === 'boolean' ? summary.conflicting : null,
    ciFailed: ci !== null, reviewActivity: review !== null,
    evidenceRevision: hash('sha256', JSON.stringify([link.repo, link.headSha, ci, review, conflict, stale, summaryJson])),
  };
}

const alertSummary = "json_remove(summary_json, '$.alertTimes') AS summaryJson";

const active = (kind: PullAlertKind) => `${kind}_fingerprint IS NOT NULL AND ${kind}_fingerprint IS NOT ${kind}_dismissed`;
const activePulls = `resolved_at IS NULL AND (${ALERT_KINDS.map(kind => `(${active(kind)})`).join(' OR ')})`;
const countAlerts = `SELECT coalesce(sum(${ALERT_KINDS.map(kind => `(${active(kind)})`).join(' + ')}), 0) AS total
  FROM github_pulls WHERE project_id = ? AND ${activePulls}`;

type AlertPosition = Pick<InboxItem, 'occurredAt' | 'kind' | 'entityId' | 'occurrence'>;

/**
 * The `github_pulls` table: pull requests Relay watches across every project (its own, the owner's by hand, and ones taken over) with their latest check, review and conflict
 * fingerprints. Server-owned and read without waking an engine. A write that can change what the Inbox lists (an added,
 * renamed, reopened or resolved pull request, a new fingerprint, a dismissal or its undo) is announced as `github_pulls`;
 * a check that found nothing new is not, so polling never churns the Inbox.
 */
export class GithubPullsStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  private pagesReady = false;

  private preparePullPages(): void {
    if (this.pagesReady) return;
    this.conn.db.exec(`CREATE TEMP TABLE IF NOT EXISTS incoming_pulls (
      project_id TEXT NOT NULL, generation INTEGER NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
      pr_kind TEXT NOT NULL, local_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, branch TEXT NOT NULL,
      PRIMARY KEY (project_id, generation, pr_number)
    ) STRICT, WITHOUT ROWID`);
    this.pagesReady = true;
  }

  /** A repository-only report supersedes any incomplete link snapshot. */
  setProjectRepo(projectId: string, repo: string | null): void {
    this.conn.transaction(() => {
      this.discardPullPages(projectId);
      if (this.applyRepo(projectId, repo, this.watchedRepo(projectId))) this.conn.changed('github_pulls', projectId);
    });
  }

  private watchedRepo(projectId: string): string | undefined {
    return this.conn.prepare('SELECT repo FROM github_project_repos WHERE project_id = ?').get(projectId)?.repo as string | undefined;
  }

  private applyRepo(projectId: string, repo: string | null, current: string | undefined): boolean {
    const key = repo === null ? null : repoKey(repo);
    // Even resolved rows can be revived with dismissals. A different repository must start from defaults.
    const removed = this.conn.prepare('DELETE FROM github_pulls WHERE project_id = ? AND repo IS NOT ?').run(projectId, key);
    // Older reports could restore stale links after the watch had already changed.
    if (key === current) return Boolean(removed.changes);
    if (key !== null) {
      this.conn.prepare('INSERT OR REPLACE INTO github_project_repos (project_id, repo, watched_since) VALUES (?, ?, ?)').run(projectId, key, this.now());
    } else if (current !== undefined) {
      this.conn.prepare('DELETE FROM github_project_repos WHERE project_id = ?').run(projectId);
    }
    if (key !== null || current !== undefined) this.conn.changed('github_project_repos', projectId);
    return Boolean(removed.changes);
  }

  /** Every project that watches a repository, in the order a shared repository's pull requests are claimed. */
  watchedRepos(): WatchedRepo[] {
    return this.conn
      .prepare('SELECT project_id AS projectId, repo, watched_since AS watchedSince FROM github_project_repos ORDER BY watched_since, project_id')
      .all() as unknown as WatchedRepo[];
  }

  /** Temporary rows are never watched. A lost connection discards its unfinished snapshot. */
  discardPullPages(projectId: string): void {
    if (!this.pagesReady) return;
    this.conn.prepare('DELETE FROM incoming_pulls WHERE project_id = ?').run(projectId);
  }

  /** The channel checks ordering. Only a complete set of distinct identities may replace the live links. */
  syncProjectPulls(
    projectId: string, pulls: readonly OpenPull[],
    page?: Extract<EngineToServer, { type: 'sync.summary' }>['pullPage'], githubRepo?: string | null,
  ): void {
    this.preparePullPages();
    const { generation, offset, total } = page ?? { generation: 0, offset: 0, total: pulls.length };
    this.conn.transaction(() => {
      if (offset === 0) this.discardPullPages(projectId);
      this.conn.prepare(`INSERT OR IGNORE INTO incoming_pulls
        SELECT ?, ?, value->>'repo', value->>'prNumber', value->>'prKind', value->>'localId',
          value->>'title', value->>'url', value->>'branch' FROM json_each(?)`)
        .run(projectId, generation, JSON.stringify(pulls.map(p => ({ ...p, repo: repoKey(p.repo) }))));
      if (offset + pulls.length !== total) return;
      const seen = this.conn.prepare('SELECT count(*) AS n FROM incoming_pulls WHERE project_id = ? AND generation = ?').get(projectId, generation);
      if (seen?.n !== total) {
        this.discardPullPages(projectId);
        return;
      }

      const current = this.watchedRepo(projectId);
      const watched = githubRepo === undefined ? current : githubRepo;
      let changed = Number(watched !== undefined && this.applyRepo(projectId, watched, current));
      // Validate after counting the complete snapshot so stale links cannot prevent a disconnect.
      this.conn.prepare(`DELETE FROM incoming_pulls WHERE project_id = ? AND generation = ? AND (
        (? AND repo IS NOT ?) OR ((? OR instr(url, '://') > 0) AND
          lower(url) <> 'https://github.com/' || repo || '/pull/' || pr_number))`)
        .run(projectId, generation, Number(watched !== undefined), watched ? repoKey(watched) : null, Number(page !== undefined || watched !== undefined));
      // A link may arrive before the first readable remote, including a replacement at the same number.
      changed += Number(this.conn.prepare(`DELETE FROM github_pulls WHERE rowid IN (
        SELECT g.rowid FROM incoming_pulls i JOIN github_pulls g USING (project_id, pr_number)
        WHERE i.project_id = ? AND i.generation = ? AND i.repo <> g.repo)`).run(projectId, generation).changes);
      // A hand-opened or taken-over claim elsewhere gives way to the project that opened it through Relay.
      const displaced = this.conn.prepare(`DELETE FROM github_pulls WHERE project_id <> ? AND resolved_at IS NULL AND pr_kind IS NULL
        AND (repo, pr_number) IN (SELECT repo, pr_number FROM incoming_pulls WHERE project_id = ? AND generation = ?)
        RETURNING project_id`).all(projectId, projectId, generation);
      for (const id of new Set(displaced.map(row => String(row.project_id)))) this.conn.changed('github_pulls', id);
      changed += Number(this.conn.prepare(`INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch)
        SELECT project_id, repo, pr_number, pr_kind, local_id, title, url, branch FROM incoming_pulls WHERE project_id = ? AND generation = ?
        ON CONFLICT (project_id, pr_number) DO UPDATE SET pr_kind = excluded.pr_kind, local_id = excluded.local_id,
          title = excluded.title, url = excluded.url, branch = excluded.branch, resolved_at = NULL
        WHERE resolved_at IS NOT NULL OR pr_kind IS NOT excluded.pr_kind OR local_id IS NOT excluded.local_id
          OR title IS NOT excluded.title OR url IS NOT excluded.url OR branch IS NOT excluded.branch`).run(projectId, generation).changes);
      // A missing link may still be the owner's own PR, so check it again instead of resolving it.
      changed += Number(this.conn.prepare(`UPDATE github_pulls SET pr_kind = NULL, local_id = NULL, next_at = 0
        WHERE project_id = ? AND resolved_at IS NULL AND pr_kind IS NOT NULL AND pr_number NOT IN
          (SELECT pr_number FROM incoming_pulls WHERE project_id = ? AND generation = ?)`).run(projectId, projectId, generation).changes);
      this.discardPullPages(projectId);
      if (changed > 0) this.conn.changed('github_pulls', projectId);
      this.conn.prepare('DELETE FROM github_pulls WHERE resolved_at IS NOT NULL AND sync_due_at IS NULL AND resolved_at < ?').run(this.now() - RESOLVED_RETENTION_MS);
    });
  }

  /**
   * Claims the signed-in user's own open pull requests for the earliest project watching their repository. A pull request
   * some project already holds is left alone; a recently resolved one is revived with its dismissals.
   */
  claimAuthored(pulls: readonly ClaimedPull[]): void {
    this.conn.transaction(() => {
      const held = this.conn.prepare('SELECT 1 FROM github_pulls WHERE repo = ? AND pr_number = ? AND resolved_at IS NULL LIMIT 1');
      const watcher = this.conn.prepare('SELECT project_id AS projectId FROM github_project_repos WHERE repo = ? ORDER BY watched_since, project_id LIMIT 1');
      const revive = this.conn.prepare(`UPDATE github_pulls SET resolved_at = NULL, pr_kind = NULL, local_id = NULL, title = ?, url = ?, branch = ?, next_at = 0
        WHERE project_id = ? AND pr_number = ? AND repo = ? AND resolved_at IS NOT NULL`);
      const insert = this.conn.prepare('INSERT OR REPLACE INTO github_pulls (project_id, repo, pr_number, title, url, branch, next_at) VALUES (?, ?, ?, ?, ?, ?, 0)');
      const touched = new Set<string>();
      for (const p of pulls) {
        const repo = repoKey(p.repo);
        if (held.get(repo, p.prNumber) !== undefined) continue;
        const owner = watcher.get(repo) as { projectId: string } | undefined;
        if (owner === undefined) continue;
        if (!revive.run(p.title, p.url, p.branch, owner.projectId, p.prNumber, repo).changes) {
          insert.run(owner.projectId, repo, p.prNumber, p.title, p.url, p.branch);
        }
        touched.add(owner.projectId);
      }
      for (const id of touched) this.conn.changed('github_pulls', id);
    });
  }

  /**
   * Takes a pull request over for `projectId` (an explicit owner decision, and never undone): a resolved row is revived with
   * its dismissals. Refused, naming the project, while another project holds it. Owning what the project already holds is a no-op.
   */
  adopt(projectId: string, pull: ClaimedPull): { ok: true } | { ok: false; elsewhere: string } {
    const now = this.now();
    const repo = repoKey(pull.repo);
    return this.conn.transaction(() => {
      const watched = this.watchedRepo(projectId);
      if (watched !== undefined && watched !== repo) throw new RangeError('Pull request belongs to a different repository');
      const rows = this.conn
        .prepare('SELECT project_id AS projectId, resolved_at AS resolvedAt FROM github_pulls WHERE repo = ? AND pr_number = ? AND (resolved_at IS NULL OR project_id = ?)')
        .all(repo, pull.prNumber, projectId) as unknown as { projectId: string; resolvedAt: number | null }[];
      const other = rows.find((r) => r.resolvedAt === null && r.projectId !== projectId);
      if (other !== undefined) return { ok: false as const, elsewhere: other.projectId };
      if (rows.some((r) => r.resolvedAt === null)) return { ok: true as const };
      const revived = this.conn
        .prepare(`UPDATE github_pulls SET resolved_at = NULL, pr_kind = NULL, local_id = NULL, adopted_at = ?, title = ?, url = ?, branch = ?, next_at = 0
          WHERE project_id = ? AND pr_number = ? AND repo = ?`)
        .run(now, pull.title, pull.url, pull.branch, projectId, pull.prNumber, repo).changes;
      if (Number(revived) === 0) {
        this.conn
          .prepare('INSERT OR REPLACE INTO github_pulls (project_id, repo, pr_number, adopted_at, title, url, branch, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
          .run(projectId, repo, pull.prNumber, now, pull.title, pull.url, pull.branch);
      }
      this.conn.changed('github_pulls', projectId);
      return { ok: true as const };
    });
  }

  /** Keep the limit on linked rows even when other projects share the repository. */
  linkedSummary(projectId: string) {
    const rows = this.conn.prepare(`SELECT ${pullEvidence}, g.pr_kind AS prKind, g.local_id AS localId
      FROM github_project_repos w JOIN github_pulls g INDEXED BY github_pulls_linked ${currentPull}
      AND g.pr_kind IS NOT NULL ORDER BY g.pr_number LIMIT ?`)
      .all(projectId, LINKED_LIMIT + 1) as unknown as (EvidenceRow & Pick<OpenPull, 'prKind' | 'localId'>)[];
    return { pulls: rows.slice(0, LINKED_LIMIT).map(compactEvidence), partial: rows.length > LINKED_LIMIT };
  }

  /** Selected evidence can be outside the linked window, including a hand-owned pull request. */
  pullStatus(projectId: string, repo: string, prNumber: number) {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) return undefined;
    const row = this.conn.prepare(`SELECT ${pullEvidence}, g.title, g.url, g.branch
      FROM github_project_repos w JOIN github_pulls g ${currentPull}
      AND w.repo = ? AND g.pr_number = ?`).get(projectId, repoKey(repo), prNumber) as (EvidenceRow & ClaimedPull) | undefined;
    return row && { ...row, stale: Boolean(row.stale) };
  }

  /** Who holds each of up to 100 pull requests of `repo`, in one indexed query. */
  ownersOf(repo: string, prNumbers: readonly number[]): PullOwner[] {
    if (prNumbers.length > OWNERS_LIMIT) throw new RangeError(`ownersOf takes at most ${OWNERS_LIMIT} pull requests`);
    const rows = this.conn
      .prepare(`SELECT project_id AS projectId, pr_number AS prNumber, pr_kind IS NOT NULL AS linked, adopted_at IS NOT NULL AS adopted FROM github_pulls
        WHERE repo = ? AND resolved_at IS NULL AND pr_number IN (SELECT value FROM json_each(?)) ORDER BY pr_number, project_id`)
      .all(repoKey(repo), JSON.stringify(prNumbers)) as unknown as { projectId: string; prNumber: number; linked: number; adopted: number }[];
    return rows.map((r) => ({ projectId: r.projectId, prNumber: r.prNumber, linked: r.linked === 1, adopted: r.adopted === 1 }));
  }

  /** Stops watching one pull request (GitHub says it closed, merged or is gone). */
  resolve(projectId: string, prNumber: number): void {
    this.conn.transaction(() => this.resolvePull(projectId, prNumber));
  }

  private resolvePull(projectId: string, prNumber: number): void {
    const result = this.conn.prepare('UPDATE github_pulls SET resolved_at = ? WHERE project_id = ? AND pr_number = ? AND resolved_at IS NULL')
      .run(this.now(), projectId, prNumber);
    if (result.changes) this.conn.changed('github_pulls', projectId);
  }

  /** Open pull requests whose next check is due at `now`, soonest first, at most `limit`. */
  listDue(now: number, limit: number): DuePull[] {
    const rows = this.conn
      .prepare(`SELECT ${watchIdentity} AS identity, g.project_id AS projectId, g.repo, g.pr_number AS prNumber, g.failures, g.ci_fingerprint AS ci, g.review_fingerprint AS review,
          g.conflict_fingerprint AS conflict, g.summary_json AS summaryJson, g.pr_kind IS NOT NULL AS linked, g.adopted_at IS NOT NULL AS adopted,
          g.last_checked_at IS NULL AS firstCheck, g.next_at = 0 AS nudged, w.watched_since AS watchedSince
        ${openWatchedPulls} AND g.next_at <= ? ORDER BY g.next_at, g.project_id, g.pr_number LIMIT ?`)
      .all(now, limit) as unknown as (Omit<DuePull, 'linked' | 'adopted' | 'firstCheck' | 'nudged'> & { linked: number; adopted: number; firstCheck: number; nudged: number })[];
    return rows.map((r) => ({ ...r, linked: r.linked === 1, adopted: r.adopted === 1, firstCheck: r.firstCheck === 1, nudged: r.nudged === 1 }));
  }

  /**
   * Stores what a check found, clears the failure streak and schedules the next check. `baselineReview` also marks the
   * review found as already seen, so activity from before Relay watched the project stays quiet. Returns true after a new sync commits.
   */
  recordObservation(projectId: string, prNumber: number, o: PullObservation, opts: { baselineReview?: boolean; repo?: string; identity?: string } = {}): boolean {
    return this.conn.transaction(() => {
      const evidence = JSON.stringify(o.summary);
      const prior = this.conn
        .prepare(`SELECT ${watchIdentity} AS identity, g.repo, pr_kind, sync_generation, failures, summary_json->>'state' AS state, ${alertTimes},
          head_sha, review_dismissed,
          ${evidenceJson('summary_json')} <> ${evidenceJson('?')} AS evidenceChanged,
          ci_fingerprint AS ci, review_fingerprint AS review, conflict_fingerprint AS conflict
          ${openWatchedPulls} AND g.project_id = ? AND g.pr_number = ?`)
        .get(evidence, projectId, prNumber);
      // The engine can change the repository or unlink a pull while GitHub is answering.
      if (!prior || (opts.repo !== undefined && prior.repo !== repoKey(opts.repo)) || (opts.identity !== undefined && prior.identity !== opts.identity)) return false;
      const action = observationAction(prior, o.summary['state']);
      if (action === 'resolve') {
        this.resolvePull(projectId, prNumber);
        return false;
      }
      const now = this.now();
      const { summary, changed } = summarizeAlerts(prior, o, now);
      const baseline = opts.baselineReview === true && o.review !== null && prior.review_dismissed !== o.review;
      this.conn
        .prepare(`UPDATE github_pulls SET head_sha = ?, ci_fingerprint = ?, review_fingerprint = ?, conflict_fingerprint = ?,
          review_dismissed = CASE WHEN ? THEN ? ELSE review_dismissed END,
          summary_json = ?, last_checked_at = ?, next_at = ?, failures = 0 WHERE project_id = ? AND pr_number = ?`)
        .run(o.headSha, o.ci, o.review, o.conflict, Number(baseline), o.review, JSON.stringify(summary), now, o.nextAt, projectId, prNumber);
      if (changed || baseline) {
        this.conn.changed('github_pulls', pullKey(projectId, prNumber));
      }
      if (action !== 'sync') return false;
      new PendingHandoffs(this.conn, this.now).enqueuePull(projectId, prior.repo as string, prNumber);
      return true;
    });
  }

  /**
   * Makes open pull requests of `repo` due now: the named numbers, those whose head is `headSha`, or all of them. Rows in
   * failure backoff (`failures > 0`) and rows already due (`next_at = 0`) are left alone, so a webhook flood cannot defeat
   * the backoff. Announces nothing: the check that follows announces what it finds. Returns how many rows it moved.
   */
  nudge(repo: string, target: { prNumbers?: readonly number[]; headSha?: string; wholeRepo?: boolean }): number {
    const { prNumbers = [], headSha = null, wholeRepo = false } = target;
    return Number(
      this.conn
        .prepare(`UPDATE github_pulls SET next_at = 0 WHERE repo = ? AND resolved_at IS NULL AND failures = 0 AND next_at > 0
          AND (? = 1 OR head_sha = ? OR pr_number IN (SELECT value FROM json_each(?)))`)
        .run(repoKey(repo), wholeRepo ? 1 : 0, headSha, JSON.stringify(prNumbers)).changes,
    );
  }

  /** Counts one failed check and defers the next to `nextAt`; the caller owns the backoff. */
  recordFailure({ projectId, prNumber, identity }: DuePull, nextAt: number): void {
    this.conn.transaction(() => {
      const row = this.conn.prepare(`UPDATE github_pulls SET failures = failures + 1, next_at = ? WHERE rowid = (
        SELECT g.rowid ${openWatchedPulls}
        AND g.project_id = ? AND g.pr_number = ? AND ${watchIdentity} = ?)
        RETURNING failures`).get(nextAt, projectId, prNumber, identity);
      if (row?.failures === 1) this.conn.changed('github_pulls', pullKey(projectId, prNumber));
    });
  }

  dismissAlert(projectId: string, prNumber: number, kind: PullAlertKind, fingerprint: string): boolean {
    return writeOne(this.conn, 'github_pulls', pullKey(projectId, prNumber), dismissalSql(kind, false), projectId, prNumber, fingerprint);
  }

  undismissAlert(projectId: string, prNumber: number, kind: PullAlertKind, fingerprint: string): boolean {
    return writeOne(this.conn, 'github_pulls', pullKey(projectId, prNumber), dismissalSql(kind, true), projectId, prNumber, fingerprint);
  }

  /** All host alerts are High. Seek in compareInboxItems order, even when the previous item was removed. */
  alertPage(projectId: string, limit: number, after?: AlertPosition) {
    const total = Number(this.conn.prepare(countAlerts).get(projectId)!.total);
    const branches = ALERT_KINDS.map(kind => `SELECT project_id AS projectId, pr_number AS prNumber,
      title, url, ${alertSummary}, ${alertTime(kind)} AS occurredAt,
      '${kind}' AS kind, ${kind}_fingerprint AS fingerprint
      FROM github_pulls WHERE project_id = $project AND ${activePulls} AND ${active(kind)}
      ${after ? `AND (-occurredAt, 'github_${kind}', project_id || '#' || pr_number, ${kind}_fingerprint)
        > ($time, $kind, $entity, $occurrence)` : ''}`);
    const alerts = this.conn.prepare(`SELECT * FROM (${branches.join(' UNION ALL ')})
      ORDER BY occurredAt DESC, kind, projectId || '#' || prNumber, fingerprint LIMIT $limit`).all({
        $project: projectId, $limit: limit,
        ...(after ? { $time: -after.occurredAt, $kind: after.kind, $entity: after.entityId, $occurrence: after.occurrence } : {}),
      }) as unknown as PullAlert[];
    return { total, alerts };
  }

  /** The global sweep needs each pull's summary only once, even with multiple active alerts. */
  listActiveAlerts(projectId?: string): PullAlert[] {
    type Row = Omit<PullAlert, 'kind' | 'fingerprint' | 'occurredAt'> & Record<PullAlertKind, string | null> & Record<`${PullAlertKind}At`, number>;
    const columns = ALERT_KINDS.map(kind => `CASE WHEN ${active(kind)} THEN ${kind}_fingerprint END AS ${kind}`);
    const rows = this.conn.prepare(`SELECT project_id AS projectId, pr_number AS prNumber, title, url,
      ${alertSummary}, ${alertTimes}, ${columns.join(', ')}
      FROM github_pulls WHERE ${activePulls} ${projectId === undefined ? '' : 'AND project_id = ?'}
      ORDER BY project_id, pr_number`).all(...(projectId === undefined ? [] : [projectId])) as unknown as Row[];
    const alerts: PullAlert[] = [];
    for (const row of rows) {
      for (const kind of ALERT_KINDS) {
        const fingerprint = row[kind];
        if (fingerprint === null) continue;
        const { projectId: id, prNumber, title, url, summaryJson } = row;
        alerts.push({ projectId: id, prNumber, kind, fingerprint, title, url, summaryJson, occurredAt: row[`${kind}At`] });
      }
    }
    return alerts;
  }
}
