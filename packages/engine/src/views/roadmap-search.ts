// `roadmap.search`: the `@` picker's candidates, live milestones, their slices and standalone quick tasks matched by code
// prefix or title, in one bounded statement. Archived milestones (and their slices) are never read: live ones are walked through the partial
// `milestones_active_position` index, their slices by `slices_milestone` and quick tasks by `slices_standalone`. Plans (`spec_markdown`) are never read.
import type { MilestoneId, RpcInput, RpcOutput, SliceId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

type Search = RpcInput<'roadmap.search'>;

/** How many candidates a search answers at most, and when the caller names no `limit`. */
const SEARCH_LIMIT = 20;

/**
 * `?1`: a code prefix pattern, `?2`: a title substring pattern, `?3`: the row cap. A slice's code is its milestone's
 * code and its place in the milestone (`M36/07`), as the Work board numbers it; a blank code counts as none. Code hits come
 * first (an empty query has none, so it answers plain roadmap order), then roadmap order, each milestone ahead of its own slices,
 * then quick tasks (no milestone, no code), most recently updated first.
 */
const SEARCH = `WITH live AS (
    SELECT id, nullif(code, '') AS code, title, position FROM milestones INDEXED BY milestones_active_position WHERE archived_at IS NULL
  ),
  found AS (
    SELECT 'milestone' AS kind, NULL AS sliceId, id AS milestoneId, code, title, position AS milestonePlace, -1 AS slicePlace FROM live
    UNION ALL
    SELECT 'slice', s.id, m.id, m.code || '/' || printf('%02d', row_number() OVER (PARTITION BY m.id ORDER BY s.position, s.id)),
      s.title, m.position, s.position
    FROM live AS m JOIN slices AS s INDEXED BY slices_milestone ON s.milestone_id = m.id AND s.archived_at IS NULL
    UNION ALL
    SELECT 'slice', id, NULL, NULL, title, ${Number.MAX_SAFE_INTEGER}, -updated_at
    FROM slices INDEXED BY slices_active_quick WHERE archived_at IS NULL AND milestone_id IS NULL
  )
  SELECT kind, sliceId, milestoneId, code, title, CASE WHEN ?1 = '%' THEN 0 ELSE coalesce(code LIKE ?1 ESCAPE '\\', 0) END AS codeHit FROM found
  WHERE code LIKE ?1 ESCAPE '\\' OR title LIKE ?2 ESCAPE '\\'
  ORDER BY codeHit DESC, milestonePlace, milestoneId, slicePlace, sliceId
  LIMIT ?3`;

interface Row {
  readonly kind: 'milestone' | 'slice';
  readonly sliceId: SliceId | null;
  /** Null for a standalone quick task. */
  readonly milestoneId: MilestoneId | null;
  readonly code: string | null;
  readonly title: string;
}

/** `text` with LIKE's wildcards and escape taken literally. */
const literal = (text: string): string => text.replace(/[\\%_]/g, (char) => `\\${char}`);

/** Live milestones, slices and quick tasks matching `query` (every one, in roadmap order, for an empty one), at most `limit` capped at SEARCH_LIMIT. */
export function searchRoadmap(conn: Pick<SqlConnection, 'prepare'>, { query, limit = SEARCH_LIMIT }: Search): RpcOutput<'roadmap.search'> {
  const term = literal(query.trim());
  const rows = conn.prepare(SEARCH).all(`${term}%`, `%${term}%`, Math.min(limit, SEARCH_LIMIT)) as unknown as Row[];
  return {
    candidates: rows.map(({ kind, sliceId, milestoneId, code, title }) => (kind === 'slice' && sliceId !== null
      ? { kind, sliceId, milestoneId, code, title }
      : { kind: 'milestone', milestoneId: milestoneId as MilestoneId, code, title })),
  };
}
