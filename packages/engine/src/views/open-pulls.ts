import type { EngineToServer } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

type OpenPulls = NonNullable<Extract<EngineToServer, { type: 'sync.summary' }>['openPulls']>;

/** Matches the pull-request address GitHub gives: https://github.com/owner/name/pull/12. Anything else is not watchable. */
const PULL_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/;

/** Same cap the contract puts on the report, so a huge backlog is cut here instead of failing the whole summary. */
const MAX = 100;

const SLICE_PULLS = `SELECT 'slice' AS prKind, id AS localId, pr_number AS prNumber, pr_url AS url, title,
  coalesce(delivery_branch, '') AS branch, pr_pushed_sha AS headSha FROM slices WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE external_links.slice_id = slices.id AND external_links.kind = 'pr_fix')
  AND pr_state = 'open' AND pr_number IS NOT NULL AND pr_url IS NOT NULL`;
const MILESTONE_PULLS = `SELECT 'milestone' AS prKind, id AS localId, pr_number AS prNumber, pr_url AS url, title,
  coalesce(branch_name, '') AS branch, pr_pushed_sha AS headSha FROM milestones WHERE pr_state = 'open' AND pr_number IS NOT NULL AND pr_url IS NOT NULL`;

type Row = { prKind: 'slice' | 'milestone'; localId: string; prNumber: number; url: string; title: string; branch: string; headSha: string | null };

/**
 * The project's open Relay-managed pull requests for the host's watcher: none when the owner switched pull-request
 * alerts off, so the host stops watching them. Pull requests without a github.com address are left out.
 */
export function openPulls(conn: Pick<SqlConnection, 'prepare'>): OpenPulls {
  const alerts = conn.prepare('SELECT github_pr_alerts AS on_ FROM project_settings WHERE id = 1').get() as { on_: number } | undefined;
  if (alerts?.on_ !== 1) return [];
  const rows = [...conn.prepare(SLICE_PULLS).all(), ...conn.prepare(MILESTONE_PULLS).all()] as unknown as Row[];
  const pulls: OpenPulls[number][] = [];
  for (const row of rows) {
    const repo = PULL_URL.exec(row.url)?.[1];
    if (repo && row.branch !== '') pulls.push({ ...row, repo });
  }
  return pulls.slice(0, MAX);
}
