// The `workRail` view: what Lead Chat's rail shows of the roadmap, bounded whatever its size. One statement of three
// indexed arms reads it (running and held slices, the first 50 queued, the 4 last finished), so a load costs at most
// the rows shown plus the held ones. A commit touching neither a shown slice nor its milestone costs one indexed probe
// of the changed slices, and editing an unheld planned slice, which the rail never shows, pushes nothing.
import type { LifecycleState, MilestoneId, SliceId, ViewPatch } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { Changes, ViewSource } from './hub';
import { HOLD_COLUMNS, holdOf, RUNTIME_JOIN, type HoldColumns } from './plan';

type WorkRail = Extract<ViewPatch['view'], { name: 'workRail' }>['value'];
type RailSlice = WorkRail['active'][number];

const QUEUED_SHOWN = 50;
const RECENT_SHOWN = 4;

const COLUMNS = `s.id AS sliceId, s.milestone_id AS milestoneId, m.code AS milestoneCode, m.title AS milestoneTitle, s.title, s.state,
    ${HOLD_COLUMNS}, s.current_step AS currentStep, coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug,
    s.queued_seq AS queuedSeq, s.updated_at AS updatedAt`;
const FROM = `FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id ${RUNTIME_JOIN}`;
/**
 * Pinned to `slices_done_recent`: left to choose, the planner seeks `slices_active` by state and sorts every finished
 * slice, a cost that grows with history.
 */
const FINISHED_FROM = `FROM slices AS s INDEXED BY slices_done_recent JOIN milestones AS m ON m.id = s.milestone_id ${RUNTIME_JOIN}`;
/** A slice the rail shows when it is among the queued or finished it has room for: anything but an unheld planned one. */
const ON_RAIL = "(s.state <> 'planned' OR s.hold_code IS NOT NULL)";
/**
 * Each arm seeks its own index: `slices_active` for running and held slices, `slices_queued_order`
 * for the queue, `slices_done_recent` for the finished. The arms' orders are applied in code, as a compound select
 * keeps no order across them.
 */
const LOAD = `SELECT * FROM (SELECT 0 AS arm, ${COLUMNS} ${FROM}
    WHERE s.state = 'active' OR (s.hold_code IS NOT NULL AND s.state IN ('planned', 'queued')))
  UNION ALL SELECT * FROM (SELECT 1 AS arm, ${COLUMNS} ${FROM}
    WHERE s.state = 'queued' AND s.hold_code IS NULL ORDER BY s.queued_seq, s.updated_at LIMIT ${QUEUED_SHOWN})
  UNION ALL SELECT * FROM (SELECT 2 AS arm, ${COLUMNS} ${FINISHED_FROM}
    WHERE s.state IN ('completed', 'released') ORDER BY s.updated_at DESC, s.id DESC LIMIT ${RECENT_SHOWN})`;
/** Whether any changed slice could be on the rail: one primary-key lookup per changed id. */
const PROBE = `SELECT 1 FROM slices AS s WHERE s.id IN (SELECT value FROM json_each(?)) AND ${ON_RAIL} LIMIT 1`;

interface RailRow extends HoldColumns {
  readonly arm: 0 | 1 | 2;
  readonly sliceId: SliceId;
  readonly milestoneId: MilestoneId;
  readonly milestoneCode: string | null;
  readonly milestoneTitle: string;
  readonly title: string;
  readonly state: LifecycleState;
  readonly currentStep: string | null;
  readonly workflowSlug: string;
  readonly queuedSeq: number | null;
  readonly updatedAt: number;
}

/**
 * A row's arm and the slice it shows: its stored columns pass through untouched, but for its hold columns, folded into
 * one hold.
 */
const railEntry = (row: RailRow): readonly [RailRow['arm'], RailSlice] => {
  const { arm, unifiedCode, holdMessage, holdSince, ...shown } = row;
  return [arm, { ...shown, hold: holdOf({ ...shown, unifiedCode, holdMessage, holdSince }) }];
};

/** Whether two field values show the same: equal, or flat objects (a hold) with equal fields. */
const sameValue = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null
    && Object.keys(a).length === Object.keys(b).length
    && Object.entries(a).every(([key, value]) => (b as Record<string, unknown>)[key] === value));

/** Whether two rail slices show the same field for field. */
const sameSlice = (a: RailSlice, b: RailSlice): boolean =>
  (Object.keys(a) as (keyof RailSlice)[]).every((key) => sameValue(a[key], b[key]));

// Ties break by id in code-point order, as SQLite's BINARY collation orders them.
const byId = (a: RailSlice, b: RailSlice): number => (a.sliceId < b.sliceId ? -1 : a.sliceId > b.sliceId ? 1 : 0);
type Order = (a: RailSlice, b: RailSlice) => number;
/** Each arm's order: running and held least recently changed first, queued in queue order, finished newest first. */
const ORDERS: readonly [Order, Order, Order] = [
  (a, b) => a.updatedAt - b.updatedAt || byId(a, b),
  (a, b) => (a.queuedSeq ?? 0) - (b.queuedSeq ?? 0) || a.updatedAt - b.updatedAt || byId(a, b),
  (a, b) => b.updatedAt - a.updatedAt || byId(b, a),
];

/** `next`, or `old` when it lists the same slices, so an unchanged list keeps its identity. */
const keepList = (old: readonly RailSlice[], next: RailSlice[]): readonly RailSlice[] =>
  old.length === next.length && old.every((slice, i) => slice === next[i]) ? old : next;

export function workRailSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<WorkRail> {
  return new WorkRailSource(conn);
}

class WorkRailSource implements ViewSource<WorkRail> {
  readonly tables: ReadonlySet<string> = new Set(['slices', 'milestones']);
  /** The slices and milestones the value shows: a change to one of them always re-reads it. */
  private readonly shownSlices = new Set<string>();
  private readonly shownMilestones = new Set<string>();

  constructor(private readonly conn: Pick<SqlConnection, 'prepare'>) {}

  load(): WorkRail {
    return this.read(null);
  }

  update(current: WorkRail, changes: Changes): WorkRail {
    const slices = [...(changes.get('slices') ?? [])].map(String);
    const touched = slices.some((id) => this.shownSlices.has(id))
      || [...(changes.get('milestones') ?? [])].some((id) => this.shownMilestones.has(String(id)))
      || (slices.length > 0 && this.conn.prepare(PROBE).get(JSON.stringify(slices)) !== undefined);
    if (!touched) return current;
    const next = this.read(current);
    return next.active === current.active && next.queued === current.queued && next.recent === current.recent ? current : next;
  }

  /** The rail as stored, reusing every slice and list of `old` that shows the same. */
  private read(old: WorkRail | null): WorkRail {
    const rows = this.conn.prepare(LOAD).all() as unknown as RailRow[];
    const was = old ?? { active: [], queued: [], recent: [] };
    const before = new Map([...was.active, ...was.queued, ...was.recent].map((slice) => [slice.sliceId, slice]));
    const arms: [RailSlice[], RailSlice[], RailSlice[]] = [[], [], []];
    this.shownSlices.clear();
    this.shownMilestones.clear();
    for (const row of rows) {
      const [arm, next] = railEntry(row);
      const kept = before.get(next.sliceId);
      arms[arm].push(kept && sameSlice(kept, next) ? kept : next);
      this.shownSlices.add(row.sliceId);
      this.shownMilestones.add(row.milestoneId);
    }
    const [active, queued, recent] = arms;
    return {
      active: keepList(was.active, active.sort(ORDERS[0])),
      queued: keepList(was.queued, queued.sort(ORDERS[1])),
      recent: keepList(was.recent, recent.sort(ORDERS[2])),
    };
  }
}
