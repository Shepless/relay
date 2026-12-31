import type { EngineToServer } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

type Summary = Extract<EngineToServer, { type: 'sync.summary' }>;
type Pull = NonNullable<Summary['openPulls']>[number];

const PULL_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/;
const PAGE_SIZE = 100;

// Keep the exact, filtered snapshot in SQLite. Its integer key is also the host's per-project identity.
// A milestone takes precedence over a slice pointing at the same PR, as in the previous upsert order.
const SNAPSHOT = `INSERT OR REPLACE INTO open_pull_snapshot
  SELECT pr_number, 'slice', id, github_pull_repo(pr_url), pr_url, title, delivery_branch, pr_pushed_sha
  FROM slices WHERE pr_state = 'open' AND pr_number IS NOT NULL AND delivery_branch <> ''
    AND github_pull_repo(pr_url) IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM external_links WHERE slice_id = slices.id AND kind = 'pr_fix')
  UNION ALL
  SELECT pr_number, 'milestone', id, github_pull_repo(pr_url), pr_url, title, branch_name, pr_pushed_sha
  FROM milestones WHERE pr_state = 'open' AND pr_number IS NOT NULL AND branch_name <> ''
    AND github_pull_repo(pr_url) IS NOT NULL`;

export function openPulls(conn: SqlConnection) {
  conn.db.function('github_pull_repo', { deterministic: true }, url => typeof url === 'string' ? PULL_URL.exec(url)?.[1] ?? null : null);
  conn.db.exec(`CREATE TEMP TABLE IF NOT EXISTS open_pull_snapshot (
    prNumber INTEGER PRIMARY KEY, prKind TEXT, localId TEXT, repo TEXT, url TEXT, title TEXT, branch TEXT, headSha TEXT
  ) STRICT`);
  let generation = 0;
  return function report(summary: Summary['summary'], githubRepo: Summary['githubRepo'], send: (frame: Summary) => void): void {
    const alerts = conn.prepare('SELECT github_pr_alerts AS enabled FROM project_settings WHERE id = 1').get()?.enabled === 1;
    const watched = alerts ? githubRepo : null;
    const base = { type: 'sync.summary', summary, ...(watched === undefined ? {} : { githubRepo: watched }) } as const;
    try {
      if (alerts) conn.prepare(SNAPSHOT).run();
      const total = Number(conn.prepare('SELECT count(*) AS n FROM open_pull_snapshot').get()!.n);
      // An empty set fits atomically in the summary, including when alerts are disabled.
      if (!total) return send({ ...base, openPulls: [] });
      generation++;
      const page = conn.prepare('SELECT * FROM open_pull_snapshot WHERE prNumber > ? ORDER BY prNumber LIMIT ?');
      let after = 0;
      for (let offset = 0; offset < total; offset += PAGE_SIZE) {
        const pulls = page.all(after, PAGE_SIZE) as unknown as Pull[];
        after = pulls.at(-1)!.prNumber;
        send({ ...base, openPulls: pulls, pullPage: { generation, offset, total } });
      }
    } finally {
      conn.prepare('DELETE FROM open_pull_snapshot').run();
    }
  };
}
