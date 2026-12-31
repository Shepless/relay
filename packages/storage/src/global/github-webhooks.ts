import type { SqlConnection } from '../migrations/runner';

/** Healthy deliveries rewrite `last_delivery_at` at most this often, so a busy repository does not churn the database. */
const DELIVERY_WRITE_INTERVAL_MS = 5_000;
const CONNECTED_PAGE_DEFAULT = 50;
const CONNECTED_PAGE_MAX = 200;
/** Same case folding as `github_pulls`: GitHub repository names are case-insensitive. */
const repoKey = (repo: string): string => repo.toLowerCase();

type WebhookState = 'pending' | 'registered' | 'verified' | 'blocked' | 'removed';

/** One repository's webhook, as stored. The sealed secret never leaves the host. */
interface WebhookRow {
  readonly repo: string;
  readonly state: WebhookState;
  readonly problem: string | null;
  readonly problemDetail: string | null;
  readonly hookId: number | null;
  readonly hookUrl: string | null;
  readonly secretBlob: Uint8Array | null;
  readonly secretKeyVersion: number | null;
  readonly lastResponseCode: number | null;
  readonly lastDeliveryAt: number | null;
  readonly lastSyncAt: number | null;
  readonly nextSyncAt: number;
  readonly failures: number;
}

/** A repository that needs the owner's attention, with how many projects share it. */
interface WebhookAttention {
  readonly repo: string;
  readonly state: WebhookState;
  readonly problem: string | null;
  readonly problemDetail: string | null;
  readonly lastResponseCode: number | null;
  readonly lastDeliveryAt: number | null;
  readonly projectCount: number;
}

interface WebhookSummary {
  /** Every repository with a webhook that is not removed. */
  readonly totalCount: number;
  readonly verifiedCount: number;
  readonly attentionCount: number;
  /** All of them, uncapped: the owner must see every repository that is not working. */
  readonly attention: readonly WebhookAttention[];
}

interface ConnectedRepo {
  readonly repo: string;
  readonly lastDeliveryAt: number | null;
  readonly projectCount: number;
}

interface SyncedHook {
  readonly hookId: number;
  readonly hookUrl: string;
  readonly secretBlob: Uint8Array;
  readonly secretKeyVersion: number;
  /** GitHub's last delivery response code as read back with the hook; null when it has none. */
  readonly lastResponseCode?: number | null;
  readonly nextSyncAt: number;
}

interface HookProblem {
  readonly problem: string;
  readonly detail: string | null;
  readonly responseCode: number | null;
  readonly nextSyncAt: number;
  /** The repository cannot have a webhook at all (no admin access); otherwise a verified hook only drops back to registered. */
  readonly blocked: boolean;
}

const COLUMNS = `repo, state, problem, problem_detail AS problemDetail, hook_id AS hookId, hook_url AS hookUrl, secret_blob AS secretBlob,
  secret_key_version AS secretKeyVersion, last_response_code AS lastResponseCode, last_delivery_at AS lastDeliveryAt,
  last_sync_at AS lastSyncAt, next_sync_at AS nextSyncAt, failures`;
/** What an announcement is about: a change in any of these is news, a retry's bookkeeping is not. */
const visibleState = (row: WebhookRow | undefined): string => JSON.stringify([row?.state, row?.problem, row?.problemDetail, row?.hookId]);
function problemState(current: WebhookState | undefined, blocked: boolean): WebhookState {
  if (blocked) return 'blocked';
  if (current === 'verified') return 'registered';
  return current === undefined || current === 'removed' ? 'pending' : current;
}
/** What a repository without a row keeps when its first sync fails. */
const NO_HOOK = { hookId: null, hookUrl: null, secretBlob: null, secretKeyVersion: null, lastDeliveryAt: null, failures: 0 } as const;
const sameBytes = (a: Uint8Array | null, b: Uint8Array): boolean => a !== null && a.length === b.length && a.every((byte, i) => byte === b[i]);
const PROJECTS_OF = '(SELECT COUNT(*) FROM github_project_repos w WHERE w.repo = g.repo)';

/**
 * The `github_webhooks` table: one repository webhook per row with its own sealed signing secret. Server-owned. Only a change
 * of state or problem is announced as `github_webhooks`; a healthy delivery's timestamp is written quietly and rarely.
 */
export class GithubWebhooksStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** The distinct repositories the watched projects want a webhook on, lower-case. */
  wanted(): string[] {
    return (this.conn.prepare('SELECT DISTINCT repo FROM github_project_repos ORDER BY repo').all() as { repo: string }[]).map((r) => r.repo);
  }

  get(repo: string): WebhookRow | undefined {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM github_webhooks WHERE repo = ?`).get(repoKey(repo)) as WebhookRow | undefined;
  }

  /** Looks a hook up by GitHub's id, which survives a repository rename. */
  getByHookId(hookId: number): WebhookRow | undefined {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM github_webhooks WHERE hook_id = ?`).get(hookId) as WebhookRow | undefined;
  }

  /** Rows whose next sync is due, oldest first. */
  listDue(now: number, limit: number): WebhookRow[] {
    return this.conn
      .prepare(`SELECT ${COLUMNS} FROM github_webhooks WHERE state <> 'removed' AND next_sync_at <= ? ORDER BY next_sync_at, repo LIMIT ?`)
      .all(now, limit) as unknown as WebhookRow[];
  }

  verifiedRepos(): string[] {
    return (this.conn.prepare(`SELECT repo FROM github_webhooks WHERE state = 'verified' ORDER BY repo`).all() as { repo: string }[]).map((r) => r.repo);
  }

  /** How many projects watch this repository: removing its hook affects all of them. */
  sharedProjectCount(repo: string): number {
    return (this.conn.prepare('SELECT COUNT(*) AS n FROM github_project_repos WHERE repo = ?').get(repoKey(repo)) as { n: number }).n;
  }

  /** Makes sure a row exists and is waiting to be registered; a removed row starts over, any other is left alone. */
  upsertPending(repo: string): void {
    const key = repoKey(repo);
    const now = this.now();
    this.conn.transaction(() => {
      const changed = Number(
        this.conn
          .prepare(
            `INSERT INTO github_webhooks (repo, updated_at) VALUES (?, ?)
             ON CONFLICT (repo) DO UPDATE SET state = 'pending', problem = NULL, problem_detail = NULL, hook_id = NULL, hook_url = NULL,
               secret_blob = NULL, secret_key_version = NULL, last_response_code = NULL, last_delivery_at = NULL, next_sync_at = 0, failures = 0, updated_at = excluded.updated_at
             WHERE state = 'removed'`,
          )
          .run(key, now).changes,
      );
      if (changed > 0) this.conn.changed('github_webhooks', key);
    });
  }

  /**
   * Saves a hook GitHub now has. Only the very same verified hook (id, URL and secret unchanged) stays verified; a new URL or a
   * renewed secret keeps GitHub's hook id, so it must prove itself again with a signed delivery.
   */
  saveSynced(repo: string, hook: SyncedHook): void {
    this.change(repo, (before) => {
      const keepVerified =
        before?.state === 'verified' &&
        before.hookId === hook.hookId &&
        before.hookUrl === hook.hookUrl &&
        before.secretKeyVersion === hook.secretKeyVersion &&
        sameBytes(before.secretBlob, hook.secretBlob);
      this.write(repo, {
        state: keepVerified ? 'verified' : 'registered',
        problem: null,
        problemDetail: null,
        hookId: hook.hookId,
        hookUrl: hook.hookUrl,
        secretBlob: hook.secretBlob,
        secretKeyVersion: hook.secretKeyVersion,
        lastResponseCode: hook.lastResponseCode ?? null,
        lastDeliveryAt: keepVerified ? before.lastDeliveryAt : null,
        lastSyncAt: this.now(),
        nextSyncAt: hook.nextSyncAt,
        failures: 0,
      });
    });
  }

  /** Records why a repository's webhook is not working, keeping its hook and secret so the next sync can mend it. */
  saveProblem(repo: string, problem: HookProblem): void {
    this.change(repo, (before) => {
      const kept = before ?? NO_HOOK;
      this.write(repo, {
        state: problemState(before?.state, problem.blocked),
        problem: problem.problem,
        problemDetail: problem.detail,
        hookId: kept.hookId,
        hookUrl: kept.hookUrl,
        secretBlob: kept.secretBlob,
        secretKeyVersion: kept.secretKeyVersion,
        lastResponseCode: problem.responseCode,
        lastDeliveryAt: kept.lastDeliveryAt,
        lastSyncAt: this.now(),
        nextSyncAt: problem.nextSyncAt,
        failures: kept.failures + 1,
      });
    });
  }

  /**
   * A signed delivery arrived on this hook. The first one verifies it (announced); later ones only refresh the timestamp, and
   * at most once every five seconds. False when no row has this hook id.
   */
  markDelivered(hookId: number, now: number): boolean {
    return this.conn.transaction(() => {
      const row = this.getByHookId(hookId);
      if (row === undefined || row.state === 'removed') return false;
      if (row.state === 'verified') {
        if (row.lastDeliveryAt === null || now - row.lastDeliveryAt >= DELIVERY_WRITE_INTERVAL_MS) {
          this.conn.prepare('UPDATE github_webhooks SET last_delivery_at = ? WHERE repo = ?').run(now, row.repo);
        }
        return true;
      }
      this.conn
        .prepare(`UPDATE github_webhooks SET state = 'verified', problem = NULL, problem_detail = NULL, last_response_code = NULL, last_delivery_at = ?, failures = 0, updated_at = ? WHERE repo = ?`)
        .run(now, now, row.repo);
      this.conn.changed('github_webhooks', row.repo);
      return true;
    });
  }

  /** Makes hooks due for a read-back now: those not yet working, or the working ones. Returns how many. */
  markDueForRecheck(filter: 'unverified' | 'verified'): number {
    const where = filter === 'verified' ? `state = 'verified'` : `state NOT IN ('verified', 'removed')`;
    return Number(this.conn.prepare(`UPDATE github_webhooks SET next_sync_at = 0 WHERE ${where} AND next_sync_at > 0`).run().changes);
  }

  /** The repository no longer wants a webhook: keeps the row as `removed` and drops its hook and secret. */
  setRemoved(repo: string): void {
    const key = repoKey(repo);
    const now = this.now();
    this.conn.transaction(() => {
      const changed = Number(
        this.conn
          .prepare(
            `UPDATE github_webhooks SET state = 'removed', problem = NULL, problem_detail = NULL, hook_id = NULL, hook_url = NULL,
               secret_blob = NULL, secret_key_version = NULL, last_response_code = NULL, last_delivery_at = NULL, next_sync_at = 0, failures = 0,
               updated_at = ? WHERE repo = ? AND state <> 'removed'`,
          )
          .run(now, key).changes,
      );
      if (changed > 0) this.conn.changed('github_webhooks', key);
    });
  }

  remove(repo: string): void {
    const key = repoKey(repo);
    this.conn.transaction(() => {
      if (Number(this.conn.prepare('DELETE FROM github_webhooks WHERE repo = ?').run(key).changes) > 0) this.conn.changed('github_webhooks', key);
    });
  }

  /** Exact counts plus every repository that needs attention; the connected ones are paged by {@link listConnected}. */
  summary(): WebhookSummary {
    const counts = this.conn
      .prepare(`SELECT COALESCE(SUM(state <> 'removed'), 0) AS total, COALESCE(SUM(state = 'verified'), 0) AS verified FROM github_webhooks`)
      .get() as { total: number; verified: number };
    const attention = this.conn
      .prepare(
        `SELECT g.repo, g.state, g.problem, g.problem_detail AS problemDetail, g.last_response_code AS lastResponseCode, g.last_delivery_at AS lastDeliveryAt, ${PROJECTS_OF} AS projectCount
         FROM github_webhooks g WHERE g.state NOT IN ('verified', 'removed') ORDER BY g.repo`,
      )
      .all() as unknown as WebhookAttention[];
    return { totalCount: counts.total, verifiedCount: counts.verified, attentionCount: attention.length, attention };
  }

  /** Verified repositories, optionally narrowed to names containing `query` (any letter case), one page at a time. */
  listConnected(page: { query?: string; offset?: number; limit?: number } = {}): { total: number; rows: ConnectedRepo[] } {
    const { offset = 0, limit = CONNECTED_PAGE_DEFAULT } = page;
    const needle = repoKey((page.query ?? '').trim());
    const size = Math.min(Math.max(Math.trunc(limit), 1), CONNECTED_PAGE_MAX);
    const total = (this.conn.prepare(`SELECT COUNT(*) AS n FROM github_webhooks WHERE state = 'verified' AND instr(repo, ?) > 0`).get(needle) as { n: number }).n;
    const rows = this.conn
      .prepare(
        `SELECT g.repo, g.last_delivery_at AS lastDeliveryAt, ${PROJECTS_OF} AS projectCount FROM github_webhooks g
         WHERE g.state = 'verified' AND instr(g.repo, ?) > 0 ORDER BY g.repo LIMIT ? OFFSET ?`,
      )
      .all(needle, size, Math.max(Math.trunc(offset), 0)) as unknown as ConnectedRepo[];
    return { total, rows };
  }

  /** Runs `work` in one transaction and announces the repository when its state, problem or hook changed. */
  private change(repo: string, work: (before: WebhookRow | undefined) => void): void {
    const key = repoKey(repo);
    this.conn.transaction(() => {
      const before = this.get(key);
      work(before);
      const after = this.get(key);
      if (visibleState(before) !== visibleState(after)) this.conn.changed('github_webhooks', key);
    });
  }

  private write(repo: string, v: Omit<WebhookRow, 'repo'>): void {
    this.conn
      .prepare(
        `INSERT INTO github_webhooks (repo, state, problem, problem_detail, hook_id, hook_url, secret_blob, secret_key_version, last_response_code,
           last_delivery_at, last_sync_at, next_sync_at, failures, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET state = excluded.state, problem = excluded.problem, problem_detail = excluded.problem_detail,
           hook_id = excluded.hook_id, hook_url = excluded.hook_url, secret_blob = excluded.secret_blob, secret_key_version = excluded.secret_key_version,
           last_response_code = excluded.last_response_code, last_delivery_at = excluded.last_delivery_at, last_sync_at = excluded.last_sync_at, next_sync_at = excluded.next_sync_at,
           failures = excluded.failures, updated_at = excluded.updated_at`,
      )
      .run(repoKey(repo), v.state, v.problem, v.problemDetail, v.hookId, v.hookUrl, v.secretBlob, v.secretKeyVersion, v.lastResponseCode, v.lastDeliveryAt, v.lastSyncAt, v.nextSyncAt, v.failures, this.now());
  }
}
