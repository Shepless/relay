// The `plan` view (what `roadmap.get` answers): every milestone in order with its slices and where each stands. A
// commit that touched slices re-reads only those slices; one that touched a milestone's row or index re-reads only that
// milestone. Untouched milestones and slices keep their objects, so an update copies nothing it did not change.
import type { HoldKind, LifecycleState, MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { Changes, ViewSource } from './hub';

type Plan = RpcOutput<'roadmap.get'>;
type MilestoneView = Plan['milestones'][number];
type SliceView = MilestoneView['slices'][number];

/** One milestone with one of its slices (all slice columns null for a milestone with none), in plan order. */
interface PlanRow {
  readonly milestoneId: string;
  readonly milestoneTitle: string;
  readonly position: number;
  readonly sliceId: string | null;
  readonly title: string | null;
  readonly state: LifecycleState | null;
  readonly holdKind: HoldKind | null;
}

interface SliceRow {
  readonly sliceId: string;
  readonly milestoneId: string;
  readonly title: string;
  readonly state: LifecycleState;
  readonly holdKind: HoldKind | null;
}

const PLAN_COLUMNS = `SELECT m.id AS milestoneId, m.title AS milestoneTitle, m.position, s.id AS sliceId, s.title, s.state,
    s.hold_kind AS holdKind
  FROM milestones AS m LEFT JOIN slices AS s ON s.milestone_id = m.id`;
const PLAN_ORDER = 'ORDER BY m.position, m.id, s.position, s.id';

/** The whole plan in one statement: milestones in order through their index, each one's slices through theirs. */
const LOAD = `${PLAN_COLUMNS} ${PLAN_ORDER}`;
const MILESTONES = `${PLAN_COLUMNS} WHERE m.id IN (SELECT value FROM json_each(?)) ${PLAN_ORDER}`;
const SLICES = `SELECT id AS sliceId, milestone_id AS milestoneId, title, state, hold_kind AS holdKind FROM slices
  WHERE id IN (SELECT value FROM json_each(?))`;

const sliceView = (row: Pick<SliceRow, 'sliceId' | 'title' | 'state' | 'holdKind'>): SliceView =>
  ({ sliceId: row.sliceId as SliceId, title: row.title, state: row.state, holdKind: row.holdKind });

const sameSlice = (a: SliceView, b: SliceView): boolean =>
  a.title === b.title && a.state === b.state && a.holdKind === b.holdKind;

/** `next`, or `old` when it shows the same, so an unchanged part keeps its identity. */
function keepSlice(old: SliceView | undefined, next: SliceView): SliceView {
  return old && sameSlice(old, next) ? old : next;
}

function keepMilestone(old: MilestoneView | undefined, next: MilestoneView): MilestoneView {
  const same = old !== undefined && old.title === next.title && old.slices.length === next.slices.length
    && old.slices.every((slice, i) => slice === next.slices[i]);
  return same ? old : next;
}

/** Where slice `id` sits in `milestone`, or null when it is not there. */
function locate(id: string, milestone: MilestoneView | undefined): { milestone: MilestoneView; at: number } | null {
  const at = milestone?.slices.findIndex((slice) => slice.sliceId === id) ?? -1;
  return milestone && at !== -1 ? { milestone, at } : null;
}

export function planSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<Plan> {
  return new PlanSource(conn);
}

class PlanSource implements ViewSource<Plan> {
  readonly tables: ReadonlySet<string> = new Set(['milestones', 'slices']);
  /** Each slice's milestone, so a changed slice is replaced where it is. */
  private readonly home = new Map<string, string>();
  /** Each milestone's position, so a re-read milestone is put back in order. */
  private readonly positions = new Map<string, number>();

  constructor(private readonly conn: Pick<SqlConnection, 'prepare'>) {}

  load(): Plan {
    this.home.clear();
    this.positions.clear();
    return { milestones: [...this.build(this.conn.prepare(LOAD).all() as unknown as PlanRow[], new Map()).values()] };
  }

  update(current: Plan, changes: Changes): Plan {
    const byId = new Map(current.milestones.map((milestone) => [milestone.milestoneId as string, milestone]));
    const reread = new Set([...(changes.get('milestones') ?? [])].map(String));
    const replaced = this.updateSlices(byId, [...(changes.get('slices') ?? [])].map(String), reread);
    if (reread.size > 0) {
      for (const id of reread) for (const slice of byId.get(id)?.slices ?? []) this.home.delete(slice.sliceId);
      const rows = this.conn.prepare(MILESTONES).all(JSON.stringify([...reread])) as unknown as PlanRow[];
      const rebuilt = this.build(rows, byId);
      for (const id of reread) {
        const milestone = rebuilt.get(id);
        if (milestone) replaced.set(id, milestone);
        else this.positions.delete(id);
      }
    }
    const next = this.merge(current, byId, replaced, reread);
    const unchanged = next.length === current.milestones.length && next.every((milestone, i) => milestone === current.milestones[i]);
    return unchanged ? current : { milestones: next };
  }

  /**
   * Replaces each changed slice inside its milestone. A slice that is gone, new or moved to another milestone instead
   * adds the milestones it left and joined to `reread`.
   */
  private updateSlices(byId: ReadonlyMap<string, MilestoneView>, ids: readonly string[], reread: Set<string>): Map<string, MilestoneView> {
    const replaced = new Map<string, MilestoneView>();
    if (ids.length === 0) return replaced;
    const rows = this.conn.prepare(SLICES).all(JSON.stringify(ids)) as unknown as SliceRow[];
    const found = new Map(rows.map((row) => [row.sliceId, row]));
    for (const id of ids) {
      const row = found.get(id);
      const home = this.home.get(id);
      const place = row && row.milestoneId === home ? locate(id, replaced.get(home) ?? byId.get(home)) : null;
      if (!row || !place) {
        if (home !== undefined) reread.add(home);
        if (row) reread.add(row.milestoneId);
        continue;
      }
      const { milestone, at } = place;
      const slice = keepSlice(milestone.slices[at], sliceView(row));
      if (slice === milestone.slices[at]) continue;
      const slices = [...milestone.slices]; // a new list of the same slice objects, one replaced
      slices[at] = slice;
      replaced.set(milestone.milestoneId, { ...milestone, slices });
    }
    return replaced;
  }

  /** The milestones `rows` hold, in their order, reusing each slice and milestone of `old` that shows the same. */
  private build(rows: readonly PlanRow[], old: ReadonlyMap<string, MilestoneView>): Map<string, MilestoneView> {
    const groups = new Map<string, { title: string; slices: SliceView[]; before: Map<string, SliceView> }>();
    for (const row of rows) {
      let group = groups.get(row.milestoneId);
      if (!group) {
        const before = new Map((old.get(row.milestoneId)?.slices ?? []).map((slice) => [slice.sliceId as string, slice]));
        group = { title: row.milestoneTitle, slices: [], before };
        groups.set(row.milestoneId, group);
        this.positions.set(row.milestoneId, row.position);
      }
      if (row.sliceId === null || row.title === null || row.state === null) continue;
      const next = sliceView({ sliceId: row.sliceId, title: row.title, state: row.state, holdKind: row.holdKind });
      group.slices.push(keepSlice(group.before.get(row.sliceId), next));
      this.home.set(row.sliceId, row.milestoneId);
    }
    const built = new Map<string, MilestoneView>();
    for (const [id, { title, slices }] of groups) {
      built.set(id, keepMilestone(old.get(id), { milestoneId: id as MilestoneId, title, slices }));
    }
    return built;
  }

  /** The milestone list with `replaced` swapped in and gone ones dropped, re-sorted only when a milestone was re-read. */
  private merge(current: Plan, byId: ReadonlyMap<string, MilestoneView>, replaced: ReadonlyMap<string, MilestoneView>, reread: ReadonlySet<string>): MilestoneView[] {
    const kept = current.milestones
      .filter((milestone) => !reread.has(milestone.milestoneId) || replaced.has(milestone.milestoneId))
      .map((milestone) => replaced.get(milestone.milestoneId) ?? milestone);
    const added = [...replaced.values()].filter((milestone) => !byId.has(milestone.milestoneId));
    const list = [...kept, ...added];
    if (reread.size === 0) return list;
    const position = (milestone: MilestoneView): number => this.positions.get(milestone.milestoneId) ?? 0;
    // Ties break by id in code-point order, as SQLite's BINARY collation orders `PLAN_ORDER`.
    const codePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    return list.sort((a, b) => position(a) - position(b) || codePoints(a.milestoneId, b.milestoneId));
  }
}
