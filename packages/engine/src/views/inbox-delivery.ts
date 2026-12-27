// The Inbox sources for delivered work: one card for each finished milestone or quick task (never one a slice), saying
// whether it is ready to release, waiting to merge or just done, and one for each shipped release. A unit in an open
// release has none, for the release's own card stands for it.
import { NO_OPEN_RELEASE, readySlice, workFinished } from '../release/store';
import {
  capabilities, LOW_WINDOW_DAYS, openAction, plain, sourceOf, statementsOf, within, type Candidate, type MilestoneRef, type SliceRef, type Source, releaseTitle,
} from './inbox-source';

/**
 * Whether slice `s` or any other slice of its milestone meets `condition`, a condition on alias `o`. The index is named:
 * left to itself SQLite may seek by state, visiting every finished slice for each one counted.
 */
const member = (condition: (alias: string) => string): string => `(EXISTS (
    SELECT 1 FROM slices AS o INDEXED BY slices_milestone WHERE o.milestone_id = s.milestone_id AND ${condition('o')}) OR (${condition('s')}))`;

/** Finished work stands for its unit through its newest finished slice. */
const NEWEST_OF_UNIT = `(s.milestone_id IS NULL OR NOT EXISTS (SELECT 1 FROM slices AS n WHERE n.milestone_id = s.milestone_id
    AND n.state IN ('completed', 'released') AND (n.completed_at > s.completed_at OR (n.completed_at = s.completed_at AND n.id > s.id))))`;
/** Whether an open release already covers the unit: it pins one of its slices, or was made for its milestone. */
const IN_OPEN_RELEASE = `(EXISTS (SELECT 1 FROM slices AS p CROSS JOIN releases AS q ON q.id = p.release_id
      WHERE p.milestone_id = s.milestone_id AND q.released_at IS NULL)
    OR EXISTS (SELECT 1 FROM releases AS q WHERE q.milestone_id = s.milestone_id AND q.released_at IS NULL))`;

/** A pull request or branch still to merge comes before a release; a closed one never ships, so its unit is only done. */
const PHASE = `CASE
    WHEN m.pr_state = 'open' OR ${member((o) => `${o}.pr_state = 'open'`)} THEN 'merging'
    WHEN ${member((o) => `${o}.state = 'completed' AND NOT (${readySlice(o)})`)}
      THEN CASE WHEN ${member((o) => `${o}.pr_state = 'closed'`)} THEN 'done' ELSE 'merging' END
    WHEN ${NO_OPEN_RELEASE} THEN 'ready' ELSE 'done' END`;

/**
 * A unit is new when another of its slices finishes, and when it becomes ready to release: putting away "Awaiting merge" must
 * not hide that it can now ship, nor must putting away "Milestone done" while another release is open. So a "Ready to cut"
 * put away may come back as Low when another release opens, which is the lesser harm. A quick task keeps the plain time, as
 * in state kept before milestones had cards.
 */
const UNIT_OCCURRENCE = `CASE WHEN s.milestone_id IS NULL THEN '' ELSE s.id || ':' END || s.completed_at || CASE WHEN (${PHASE}) = 'ready' THEN ':ready' ELSE '' END`;

const UNIT_KIND = "CASE WHEN s.milestone_id IS NULL THEN 'completion' ELSE 'milestone' END";
const UNITS = statementsOf({
  columns: `s.id AS sliceId, s.title, s.milestone_id AS milestoneId, m.title AS milestone, ${PHASE} AS phase,
    (SELECT count(*) FROM slices AS o WHERE o.milestone_id = s.milestone_id) AS parts`,
  table: 'slices AS s', index: 'slices_completed_recent', joins: 'LEFT JOIN milestones AS m ON m.id = s.milestone_id',
  where: "s.state IN ('completed', 'released')", at: 's.completed_at', id: 's.id', kind: UNIT_KIND, entityId: 'coalesce(s.milestone_id, s.id)',
  occurrence: UNIT_OCCURRENCE, window: true,
  // A unit that is only done is Low history, so it leaves sooner than one still to ship or merge.
  eligible: `s.state = 'completed' AND s.release_id IS NULL AND ${workFinished('s')} AND ${NEWEST_OF_UNIT} AND NOT ${IN_OPEN_RELEASE}
    AND ((${PHASE}) <> 'done' OR ${within('s.completed_at', LOW_WINDOW_DAYS)})`,
  normal: `(${PHASE}) <> 'done'`, low: `(${PHASE}) = 'done'`,
  // Ids are of slices (quick tasks) or milestones; each is found through its own key.
  match: `s.id IN (WITH w(v) AS (SELECT value FROM json_each(?))
    SELECT id FROM slices WHERE id IN w UNION ALL SELECT id FROM slices WHERE milestone_id IN w)`,
});

interface UnitRow {
  sliceId: SliceRef; occurrence: string; title: string; at: number; milestoneId: MilestoneRef | null; milestone: string | null;
  phase: 'ready' | 'merging' | 'done'; parts: number;
}

function unitShows({ phase, milestoneId }: UnitRow): ReturnType<typeof capabilities> {
  if (phase === 'ready') return capabilities('ready_to_cut', [{ verb: 'start_release', label: 'Start release' }]);
  if (phase === 'merging') return capabilities('ready_to_cut', openAction('Open work'), 'Awaiting merge');
  return capabilities(milestoneId === null ? 'quick_task' : 'milestone_done', openAction('Open work'));
}

const QUICK = { ready: 'Quick task · Ready to release', merging: 'Quick task · Waiting to merge', done: 'Quick task' } as const;
const milestoneLine = ({ phase, parts }: UnitRow): string => {
  if (phase === 'ready') return 'Finished and ready to release';
  if (phase === 'merging') return 'Finished, waiting to be merged';
  return parts === 1 ? 'Its one part is done' : `All ${parts} parts are done`;
};

function unitItem(row: UnitRow): Candidate {
  const quick = row.milestoneId === null;
  return {
    kind: quick ? 'completion' : 'milestone', entityId: row.milestoneId ?? row.sliceId, occurrence: row.occurrence,
    title: plain(quick ? row.title : row.milestone, quick ? 'Quick task' : 'Milestone'),
    subtitle: quick ? QUICK[row.phase] : milestoneLine(row), occurredAt: row.at, sliceId: row.sliceId,
    attachment: { kind: 'code', label: 'View code', ...(row.milestoneId === null ? { sliceId: row.sliceId } : { milestoneId: row.milestoneId }) },
    ...unitShows(row),
  };
}

const SHIPPED = statementsOf({
  columns: "r.id AS releaseId, coalesce(m.title, r.title) AS title, nullif(r.version, '') AS version",
  table: 'releases AS r', index: 'releases_recent', joins: 'LEFT JOIN milestones AS m ON m.id = r.milestone_id',
  where: 'r.released_at IS NOT NULL', at: 'r.released_at', id: 'r.id', kind: "'release'", entityId: 'r.id',
  occurrence: "'shipped:' || r.released_at", window: true, windowDays: LOW_WINDOW_DAYS, low: '1',
});

const shippedItem = (row: { releaseId: string; occurrence: string; title: string; version: string | null; at: number }): Candidate => ({
  kind: 'release', entityId: row.releaseId, occurrence: row.occurrence,
  // the badge already says it shipped
  title: plain(releaseTitle(row.title, row.version), 'Release'), subtitle: '', occurredAt: row.at,
  releaseId: row.releaseId, ...capabilities('shipped', openAction('Open release')),
});

export const DELIVERY_SOURCES = {
  completion: sourceOf('completion', UNITS, unitItem, { kinds: ['completion', 'milestone'], tables: ['slices', 'milestones', 'releases', 'project_settings'] }),
  shipped: sourceOf('shipped', SHIPPED, shippedItem, { kinds: ['release'], tables: ['releases', 'milestones'] }),
} satisfies Record<string, Source>;
