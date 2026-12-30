import type { SqlConnection } from '../migrations/runner';
import { writeOne } from './write';

const DAY_MS = 86_400_000;
/** The change bus's name for one pull request, as the Inbox names its alerts. */
const pullKey = (projectId: string, prNumber: number) => `${projectId}#${prNumber}`;
/** How long a resolved pull request is kept (so a reopened one keeps its dismissals) before it is pruned. */
const RESOLVED_RETENTION_MS = 14 * DAY_MS;

type PullAlertKind = 'ci' | 'review' | 'conflict';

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
  readonly summary: unknown;
  readonly nextAt: number;
}

interface DuePull {
  readonly projectId: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly failures: number;
  /** What the last check found, so the next one can tell what changed. */
  readonly ci: string | null;
  readonly review: string | null;
  readonly conflict: string | null;
  readonly summaryJson: string;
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
  /** When GitHub was last asked about it, for the alert's time. */
  readonly lastCheckedAt: number | null;
}

interface AlertRow {
  readonly projectId: string;
  readonly prNumber: number;
  readonly title: string;
  readonly url: string;
  readonly summaryJson: string;
  readonly lastCheckedAt: number | null;
  readonly ci: string | null;
  readonly ciDismissed: string | null;
  readonly review: string | null;
  readonly reviewDismissed: string | null;
  readonly conflict: string | null;
  readonly conflictDismissed: string | null;
}

// Fixed column pairs per kind: the only SQL text that varies, never built from input.
const DISMISS_SQL: Record<PullAlertKind, string> = {
  ci: 'UPDATE github_pulls SET ci_dismissed = ? WHERE project_id = ? AND pr_number = ?',
  review: 'UPDATE github_pulls SET review_dismissed = ? WHERE project_id = ? AND pr_number = ?',
  conflict: 'UPDATE github_pulls SET conflict_dismissed = ? WHERE project_id = ? AND pr_number = ?',
};

/**
 * The `github_pulls` table: open Relay pull requests across every project with their latest check, review and conflict
 * fingerprints. Server-owned and read without waking an engine. A write that can change what the Inbox lists (an added,
 * renamed, reopened or resolved pull request, a new fingerprint, a dismissal or its undo) is announced as `github_pulls`;
 * a check that found nothing new is not, so polling never churns the Inbox.
 */
export class GithubPullsStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /**
   * Makes `pulls` the open set for `projectId`: new ones are added, known ones refreshed (a reopened one is open again),
   * the vanished ones marked resolved now, and anything resolved over fourteen days ago removed.
   */
  syncProjectPulls(projectId: string, pulls: readonly OpenPull[]): void {
    const now = this.now();
    this.conn.transaction(() => {
      const upsert = this.conn.prepare(`INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id, pr_number) DO UPDATE SET repo = excluded.repo, pr_kind = excluded.pr_kind, local_id = excluded.local_id,
          title = excluded.title, url = excluded.url, branch = excluded.branch, resolved_at = NULL
        WHERE resolved_at IS NOT NULL OR repo IS NOT excluded.repo OR pr_kind IS NOT excluded.pr_kind OR local_id IS NOT excluded.local_id
          OR title IS NOT excluded.title OR url IS NOT excluded.url OR branch IS NOT excluded.branch`);
      // an unchanged report writes nothing, so only a real change is announced
      let changed = 0;
      for (const p of pulls) changed += Number(upsert.run(projectId, p.repo, p.prNumber, p.prKind, p.localId, p.title, p.url, p.branch).changes);
      const open = this.conn.prepare('SELECT pr_number AS prNumber FROM github_pulls WHERE project_id = ? AND resolved_at IS NULL').all(projectId) as unknown as { prNumber: number }[];
      const keep = new Set(pulls.map((p) => p.prNumber));
      const resolve = this.conn.prepare('UPDATE github_pulls SET resolved_at = ? WHERE project_id = ? AND pr_number = ?');
      for (const { prNumber } of open) if (!keep.has(prNumber)) changed += Number(resolve.run(now, projectId, prNumber).changes);
      if (changed > 0) this.conn.changed('github_pulls', projectId);
      // resolved rows are never listed, so pruning them changes nothing shown
      this.conn.prepare('DELETE FROM github_pulls WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(now - RESOLVED_RETENTION_MS);
    });
  }

  /** Open pull requests whose next check is due at `now`, soonest first, at most `limit`. */
  listDue(now: number, limit: number): DuePull[] {
    return this.conn
      .prepare(`SELECT project_id AS projectId, repo, pr_number AS prNumber, failures, ci_fingerprint AS ci, review_fingerprint AS review,
          conflict_fingerprint AS conflict, summary_json AS summaryJson FROM github_pulls
        WHERE resolved_at IS NULL AND next_at <= ? ORDER BY next_at, project_id, pr_number LIMIT ?`)
      .all(now, limit) as unknown as DuePull[];
  }

  /** Stores what a check found, clears the failure streak and schedules the next check. */
  recordObservation(projectId: string, prNumber: number, o: PullObservation): void {
    this.conn.transaction(() => {
      const prior = this.conn
        .prepare('SELECT ci_fingerprint AS ci, review_fingerprint AS review, conflict_fingerprint AS conflict FROM github_pulls WHERE project_id = ? AND pr_number = ?')
        .get(projectId, prNumber) as { ci: string | null; review: string | null; conflict: string | null } | undefined;
      if (prior === undefined) return;
      this.conn
        .prepare(`UPDATE github_pulls SET head_sha = ?, ci_fingerprint = ?, review_fingerprint = ?, conflict_fingerprint = ?,
          summary_json = ?, last_checked_at = ?, next_at = ?, failures = 0 WHERE project_id = ? AND pr_number = ?`)
        .run(o.headSha, o.ci, o.review, o.conflict, JSON.stringify(o.summary), this.now(), o.nextAt, projectId, prNumber);
      if (prior.ci !== o.ci || prior.review !== o.review || prior.conflict !== o.conflict) this.conn.changed('github_pulls', pullKey(projectId, prNumber));
    });
  }

  /** Counts one failed check and defers the next to `nextAt`; the caller owns the backoff. */
  recordFailure(projectId: string, prNumber: number, nextAt: number): void {
    this.conn.prepare('UPDATE github_pulls SET failures = failures + 1, next_at = ? WHERE project_id = ? AND pr_number = ?').run(nextAt, projectId, prNumber);
  }

  /** Hides the alert while its fingerprint stays `fingerprint`; a changed fingerprint shows it again. */
  dismissAlert(projectId: string, prNumber: number, kind: PullAlertKind, fingerprint: string): void {
    writeOne(this.conn, 'github_pulls', pullKey(projectId, prNumber), DISMISS_SQL[kind], fingerprint, projectId, prNumber);
  }

  /** Shows the alert again without waiting for its fingerprint to change. */
  undismissAlert(projectId: string, prNumber: number, kind: PullAlertKind): void {
    writeOne(this.conn, 'github_pulls', pullKey(projectId, prNumber), DISMISS_SQL[kind], null, projectId, prNumber);
  }

  /** Undismissed alerts of open pull requests, for one project or all: a closed or merged one has nothing left to do. */
  listActiveAlerts(projectId?: string): PullAlert[] {
    const rows = this.conn
      .prepare(`SELECT project_id AS projectId, pr_number AS prNumber, title, url, summary_json AS summaryJson, last_checked_at AS lastCheckedAt,
          ci_fingerprint AS ci, ci_dismissed AS ciDismissed, review_fingerprint AS review, review_dismissed AS reviewDismissed,
          conflict_fingerprint AS conflict, conflict_dismissed AS conflictDismissed
        FROM github_pulls WHERE resolved_at IS NULL AND (? IS NULL OR project_id = ?)
        ORDER BY project_id, pr_number`)
      .all(projectId ?? null, projectId ?? null) as unknown as AlertRow[];
    const alerts: PullAlert[] = [];
    for (const row of rows) {
      const kinds: [PullAlertKind, string | null, string | null][] = [
        ['ci', row.ci, row.ciDismissed],
        ['review', row.review, row.reviewDismissed],
        ['conflict', row.conflict, row.conflictDismissed],
      ];
      for (const [kind, fingerprint, dismissed] of kinds) {
        if (fingerprint !== null && fingerprint !== dismissed) {
          const { projectId: id, prNumber, title, url, summaryJson, lastCheckedAt } = row;
          alerts.push({ projectId: id, prNumber, kind, fingerprint, title, url, summaryJson, lastCheckedAt });
        }
      }
    }
    return alerts;
  }
}
