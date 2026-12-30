// Thin links from a slice or milestone to an external item (GitHub, Jira, Confluence) and the project's Work Source settings.
import type { SqlConnection } from '../migrations/runner';

export type WorkSource = 'local' | 'github' | 'jira';

export interface ExternalLink {
  readonly id: string;
  readonly provider: 'github' | 'jira' | 'confluence';
  readonly scopeId: string;
  readonly kind: 'issue' | 'pr_fix' | 'ticket' | 'page';
  readonly remoteId: string;
  readonly externalKey: string;
  readonly url: string;
  readonly titleCache: string;
  readonly statusCache: string | null;
  readonly recordPath: string | null;
  readonly sliceId: string | null;
  readonly milestoneId: string | null;
  readonly prNumber: number | null;
  readonly prBranch: string | null;
  readonly prHeadSha: string | null;
  readonly metaJson: string;
  readonly updatedAt: number;
}

export interface GithubSettings {
  readonly prAlerts: boolean;
  readonly issueFilterJson: string;
}

const COLUMNS = `id, provider, scope_id AS scopeId, kind, remote_id AS remoteId, external_key AS externalKey, url, title_cache AS titleCache,
  status_cache AS statusCache, record_path AS recordPath, slice_id AS sliceId, milestone_id AS milestoneId, pr_number AS prNumber,
  pr_branch AS prBranch, pr_head_sha AS prHeadSha, meta_json AS metaJson, updated_at AS updatedAt`;

/** What a caller supplies; optional fields are stored as NULL (`metaJson` as `{}`). */
export type NewExternalLink = Omit<ExternalLink, 'statusCache' | 'recordPath' | 'sliceId' | 'milestoneId' | 'prNumber' | 'prBranch' | 'prHeadSha' | 'metaJson' | 'updatedAt'> & Partial<Pick<ExternalLink, 'statusCache' | 'recordPath' | 'sliceId' | 'milestoneId' | 'prNumber' | 'prBranch' | 'prHeadSha' | 'metaJson'>>;

export class ExternalLinksStore {
  constructor(private readonly conn: SqlConnection, private readonly now: () => number) {}

  insert(link: NewExternalLink): void {
    this.conn.transaction(() => this.insertInTx(link));
  }

  /** `insert` for a caller already inside a transaction (transactions do not nest): the link stands or falls with that caller's other writes. */
  insertInTx(link: NewExternalLink): void {
    this.conn.prepare(
      `INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, status_cache, record_path, slice_id, milestone_id, pr_number, pr_branch, pr_head_sha, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      link.id, link.provider, link.scopeId, link.kind, link.remoteId, link.externalKey, link.url, link.titleCache, link.statusCache ?? null, link.recordPath ?? null,
      link.sliceId ?? null, link.milestoneId ?? null, link.prNumber ?? null, link.prBranch ?? null, link.prHeadSha ?? null, link.metaJson ?? '{}', this.now(),
    );
    this.conn.changed('external_links', link.id);
  }

  get(id: string): ExternalLink | undefined {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE id = ?`).get(id) as ExternalLink | undefined;
  }

  bySlice(sliceId: string): ExternalLink[] {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE slice_id = ? ORDER BY updated_at, id`).all(sliceId) as unknown as ExternalLink[];
  }

  byMilestone(milestoneId: string): ExternalLink[] {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE milestone_id = ? ORDER BY updated_at, id`).all(milestoneId) as unknown as ExternalLink[];
  }

  byRemote(provider: ExternalLink['provider'], scopeId: string, kind: ExternalLink['kind'], remoteId: string): ExternalLink[] {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE provider = ? AND scope_id = ? AND kind = ? AND remote_id = ? ORDER BY updated_at, id`)
      .all(provider, scopeId, kind, remoteId) as unknown as ExternalLink[];
  }

  /** Every link of one kind in one provider's scope (a GitHub repository), newest first: the offline list. */
  byScope(provider: ExternalLink['provider'], scopeId: string, kind: ExternalLink['kind']): ExternalLink[] {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE provider = ? AND scope_id = ? AND kind = ? ORDER BY updated_at DESC, id`)
      .all(provider, scopeId, kind) as unknown as ExternalLink[];
  }

  byProvider(provider: ExternalLink['provider']): ExternalLink[] {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE provider = ? ORDER BY updated_at DESC, id`).all(provider) as unknown as ExternalLink[];
  }

  byRecordPath(recordPath: string): ExternalLink | undefined {
    return this.conn.prepare(`SELECT ${COLUMNS} FROM external_links WHERE record_path = ?`).get(recordPath) as ExternalLink | undefined;
  }

  /** Every snapshot file a link names: what clean-up must never delete. */
  linkedRecordPaths(): string[] {
    return (this.conn.prepare('SELECT record_path AS p FROM external_links WHERE record_path IS NOT NULL').all() as { p: string }[]).map((row) => row.p);
  }

  /** Refreshes what the link shows of the remote item; false when the link is gone. */
  updateCache(id: string, cache: { readonly titleCache: string; readonly statusCache: string | null; readonly prHeadSha?: string | null }): boolean {
    return this.conn.transaction(() => {
      const result = this.conn.prepare('UPDATE external_links SET title_cache = ?, status_cache = ?, pr_head_sha = coalesce(?, pr_head_sha), updated_at = ? WHERE id = ?')
        .run(cache.titleCache, cache.statusCache, cache.prHeadSha ?? null, this.now(), id);
      if (result.changes > 0) this.conn.changed('external_links', id);
      return result.changes > 0;
    });
  }

  /**
   * Inside a pairing hand-off's transaction: the link a pairing chat carried follows its work onto the slice, and a pull-request
   * fix on a milestone's own pull request names that milestone too, so delivery pushes onto that pull request's branch.
   * Returns the moved link, or undefined when there is none.
   */
  moveToSliceInTx(id: string, sliceId: string): ExternalLink | undefined {
    const moved = this.conn.prepare(
      `UPDATE external_links SET slice_id = ?, updated_at = ?,
         milestone_id = CASE WHEN kind = 'pr_fix' THEN (SELECT m.id FROM milestones AS m WHERE m.pr_number = external_links.pr_number) ELSE milestone_id END
       WHERE id = ? RETURNING id`,
    ).get(sliceId, this.now(), id) as { id: string } | undefined;
    if (!moved) return undefined;
    this.conn.changed('external_links', id);
    return this.get(id);
  }

  remove(id: string): boolean {
    return this.conn.transaction(() => {
      const result = this.conn.prepare('DELETE FROM external_links WHERE id = ?').run(id);
      if (result.changes > 0) this.conn.changed('external_links', id);
      return result.changes > 0;
    });
  }

  readWorkSource(): WorkSource {
    return (this.conn.prepare('SELECT work_source AS w FROM project_settings WHERE id = 1').get() as { w: WorkSource }).w;
  }

  writeWorkSource(source: WorkSource): void {
    this.conn.transaction(() => this.writeWorkSourceInTx(source));
  }

  /** `writeWorkSource` for a caller already inside a transaction. */
  writeWorkSourceInTx(source: WorkSource): void {
    this.conn.prepare('UPDATE project_settings SET work_source = ? WHERE id = 1').run(source);
    this.conn.changed('project_settings', 1);
  }

  readGithub(): GithubSettings {
    const row = this.conn.prepare('SELECT github_pr_alerts AS a, github_issue_filter_json AS f FROM project_settings WHERE id = 1').get() as { a: number; f: string };
    return { prAlerts: row.a === 1, issueFilterJson: row.f };
  }

  writeGithub(settings: GithubSettings): void {
    this.conn.transaction(() => this.writeGithubInTx(settings));
  }

  /** `writeGithub` for a caller already inside a transaction. */
  writeGithubInTx(settings: GithubSettings): void {
    this.conn.prepare('UPDATE project_settings SET github_pr_alerts = ?, github_issue_filter_json = ? WHERE id = 1').run(settings.prAlerts ? 1 : 0, settings.issueFilterJson);
    this.conn.changed('project_settings', 1);
  }
}
