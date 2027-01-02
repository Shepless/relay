// The `plan` view (what `roadmap.get` answers): every live (unarchived) milestone in order with its slices and where each stands. A
// commit that touched slices re-reads only those slices; one that touched a milestone's row or index re-reads only that
// milestone. Untouched milestones and slices keep their objects, so an update copies nothing it did not change. A
// milestone's status is derived from its slices, never stored.
import {
  readPlan, type HoldCode as UnifiedCode, type LifecycleState, type MilestoneId, type RunId, type RpcInput, type RpcOutput, type SliceHold, type SliceId, type ViewPatch,
} from '@relay-v3/contract';
import { kindOfStored, linkedKeyColumn, linkedKeyOf, type SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import type { HoldDetail } from '../pipeline/fsm';
import { isDeepStrictEqual } from 'node:util';
import { isChecksSignOff } from '../pipeline/acceptance-gate';
import type { Changes, ViewSource } from './hub';

type Plan = RpcOutput<'roadmap.get'>;
type MilestoneView = Plan['milestones'][number];
type LandingResult = NonNullable<MilestoneView['landingResult']>;
type SliceView = MilestoneView['slices'][number];
type ArchivedSliceView = NonNullable<Plan['archivedSlices']>[number];
type Attachment = NonNullable<MilestoneView['attachments']>[number];
type PrState = NonNullable<SliceView['prState']>;
type Archived = NonNullable<RpcInput<'roadmap.get'>['archived']>;

/** A slice's unified hold and due retry as stored: its hold columns and its `pipeline_runtime` row's `next_retry_at`. */
export interface HoldColumns {
  readonly unifiedCode: UnifiedCode | null;
  readonly holdMessage: string | null;
  readonly holdSince: number | null;
  readonly nextRetryAt: number | null;
}

/** The columns `HoldColumns` names, read from slice `s` and its runtime row `pr` (joined by `RUNTIME_JOIN`). */
export const HOLD_COLUMNS = `s.hold_code AS unifiedCode, s.hold_message AS holdMessage, s.hold_since AS holdSince,
    pr.next_retry_at AS nextRetryAt`;
/** A slice's runtime row, through its primary key; a slice never started has none. */
export const RUNTIME_JOIN = 'LEFT JOIN pipeline_runtime AS pr ON pr.slice_id = s.id';

/** The slice's hold (its four hold columns are set together or not at all), or null when it is not held. */
export const holdOf = (row: HoldColumns): SliceHold | null =>
  row.unifiedCode === null ? null : { code: row.unifiedCode, reason: row.holdMessage ?? '', since: row.holdSince ?? 0 };

export interface ProjectedHoldColumns extends HoldColumns {
  readonly holdDetailJson: string | null;
  readonly holdRunId: RunId | null;
  readonly revision: number;
  readonly checkedTip: string | null;
}

// The merge queue records a checked rebase on the merge dispatch, or a passing command on the original tip.
// An intervening edit invalidates that proof. List views omit unrelated diagnostic payloads.
export const DECISION_COLUMNS = `${HOLD_COLUMNS}, pr.run_id AS holdRunId, s.revision,
    CASE WHEN s.hold_code = 'owner_requested' AND s.hold_detail_json IS NOT NULL THEN (
      SELECT CASE WHEN step_type = 'command' AND outcome = 'succeeded' OR json_extract(config_json, '$.checked') = 1 THEN head_commit END
      FROM step_dispatches WHERE run_id = pr.run_id
        AND (step_type IN ('agent', 'repair', 'command') OR json_extract(config_json, '$.checked') = 1)
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    ) END AS checkedTip`;
export const LIST_HOLD_COLUMNS = `${DECISION_COLUMNS},
    CASE WHEN s.hold_code = 'owner_requested' THEN s.hold_detail_json END AS holdDetailJson`;

/** Only the current hold owns its stored evidence. Older sign-offs have just a message. */
function currentDetail(hold: SliceHold | null, json: string | null) {
  if (!hold || json === null) return null;
  const saved = JSON.parse(json) as HoldDetail | null;
  return saved?.code === hold.code ? saved : null;
}

export function projectHold(row: ProjectedHoldColumns) {
  const hold = holdOf(row);
  const detail = currentDetail(hold, row.holdDetailJson);
  if (hold && detail?.code === 'owner_requested' && detail.kind === 'checks_sign_off' && row.holdRunId) {
    const expectedHold = {
      runId: row.holdRunId, code: detail.code, since: hold.since, revision: row.revision,
      checkedTip: row.checkedTip, destination: detail.destination,
      evidenceHash: createHash('sha256').update(JSON.stringify(detail.checks)).digest('hex'),
    };
    return { hold, holdDetail: { ...detail, expectedHold }, awaitingSignOff: true };
  }
  return {
    hold, holdDetail: detail?.code === 'owner_requested' ? null : detail,
    awaitingSignOff: hold?.code === 'owner_requested' && isChecksSignOff(hold.reason),
  };
}

export function listHold(row: ProjectedHoldColumns) {
  const { hold, holdDetail, awaitingSignOff } = projectHold(row);
  const fields = { hold, ...(holdDetail?.code === 'owner_requested' ? { holdDetail } : {}) };
  return { fields, awaitingSignOff };
}

export interface PullColumns {
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly prState: PrState | null;
}

export const SLICE_PULL_COLUMNS = `s.pr_number AS prNumber, s.pr_url AS prUrl, s.pr_state AS prState,
    (SELECT pr_number FROM external_links INDEXED BY external_links_slice
      WHERE slice_id = s.id AND kind = 'pr_fix' AND pr_number IS NOT NULL
      ORDER BY updated_at DESC, id LIMIT 1) AS relatedPrNumber`;

export const CHANGED_FIXES = `SELECT slice_id FROM external_links WHERE id IN (SELECT value FROM json_each(?1))
    AND kind = 'pr_fix' AND slice_id IS NOT NULL`;

/** A slice as stored: its view's columns, with its dependencies still as the JSON array SQLite built. */
interface SliceRow extends ProjectedHoldColumns, PullColumns {
  readonly sliceId: string;
  /** Null for a standalone quick task, which no milestone's plan shows. */
  readonly milestoneId: string | null;
  readonly title: string;
  readonly state: LifecycleState;
  readonly currentStep: string | null;
  readonly workflowSlug: string;
  readonly depsJson: string;
  readonly plan: string;
  readonly updatedAt: number;
  readonly queuedSeq: number | null;
  readonly releaseId: string | null;
  readonly checksMet: number;
  readonly checksTotal: number;
  readonly tasksDone: number;
  readonly tasksTotal: number;
  readonly deliveryBranch: string | null;
  readonly relatedPrNumber: number | null;
  readonly landedBranch: string | null;
  readonly sliceArchivedAt: number | null;
}

/** One milestone with one of its slices (all slice columns null for a milestone with none), in plan order. */
type PlanRow = { readonly [K in Exclude<keyof SliceRow, 'milestoneId'>]: SliceRow[K] | null } & {
  readonly milestoneId: string;
  readonly code: string | null;
  readonly milestoneTitle: string;
  readonly purpose: string;
  readonly position: number;
  readonly archivedAt: number | null;
  /** The milestone's attached records as the JSON array SQLite built, in path order. */
  readonly attachmentsJson: string;
  readonly landingStatus: LandingResult['status'] | null;
  readonly landingMessage: string | null;
  readonly landingFinishedAt: number | null;
  readonly branchName: string | null;
  readonly milestonePrNumber: number | null;
  readonly milestonePrUrl: string | null;
  readonly milestonePrState: PrState | null;
  /** The backlog item the plan was started from, as the JSON key `linkedKeyColumn` built; null when none. */
  readonly ticketJson: string | null;
};

/**
 * A slice's own columns (not its milestone's id, which the plan reads from `m`): its dependencies, acceptance checks and
 * tasks each counted through their `slice_id` index, inside the same statement.
 */
const SLICE_COLUMNS = `s.id AS sliceId, s.title, s.state, ${LIST_HOLD_COLUMNS}, s.current_step AS currentStep,
    coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug,
    (SELECT json_group_array(depends_on_id ORDER BY depends_on_id) FROM slice_dependencies WHERE slice_id = s.id) AS depsJson,
    s.spec_markdown AS plan, s.updated_at AS updatedAt, s.queued_seq AS queuedSeq, s.release_id AS releaseId,
    (SELECT count(*) FROM acceptance_checks WHERE slice_id = s.id AND met = 1) AS checksMet,
    (SELECT count(*) FROM acceptance_checks WHERE slice_id = s.id) AS checksTotal,
    (SELECT count(*) FROM slice_checklist WHERE slice_id = s.id AND done = 1) AS tasksDone,
    (SELECT count(*) FROM slice_checklist WHERE slice_id = s.id) AS tasksTotal,
    s.delivery_branch AS deliveryBranch, ${SLICE_PULL_COLUMNS}, s.landed_branch AS landedBranch,
    s.archived_at AS sliceArchivedAt`;
const PLAN_COLUMNS = `SELECT m.id AS milestoneId, m.code, m.title AS milestoneTitle, m.goal AS purpose, m.position, m.archived_at AS archivedAt,
    (SELECT json_group_array(json_object('path', path, 'note', note) ORDER BY path) FROM record_attachments WHERE milestone_id = m.id) AS attachmentsJson,
    m.landing_status AS landingStatus, m.landing_message AS landingMessage, m.landing_finished_at AS landingFinishedAt,
    m.branch_name AS branchName, m.pr_number AS milestonePrNumber, m.pr_url AS milestonePrUrl, m.pr_state AS milestonePrState,
    ${linkedKeyColumn('milestone_id', 'm.id')} AS ticketJson,
    ${SLICE_COLUMNS}
  FROM milestones AS m LEFT JOIN slices AS s ON s.milestone_id = m.id AND (s.archived_at IS NULL OR m.archived_at IS NOT NULL) ${RUNTIME_JOIN}`;
/** An archived slice drops out of its live milestone; an archived milestone keeps all its slices as history. */
const PLAN_ORDER = 'ORDER BY m.position, m.id, s.position, s.id';

/**
 * The whole plan in one statement: live milestones in order through `milestones_active_position` (which holds only
 * unarchived rows, so archived history costs the plan nothing), each one's slices through theirs.
 */
const LIVE = 'm.archived_at IS NULL';
const LOAD = `${PLAN_COLUMNS} WHERE ${LIVE} ${PLAN_ORDER}`;
/** Re-reads milestones by id; one archived since the view loaded reads back empty and so drops out of the plan. */
const MILESTONES = `${PLAN_COLUMNS} WHERE m.id IN (SELECT value FROM json_each(?)) AND ${LIVE} ${PLAN_ORDER}`;
/** Archived milestones, newest archived first through `milestones_archived` (which holds only archived rows), each one's slices through theirs. */
const ARCHIVED = `${PLAN_COLUMNS} WHERE m.archived_at IS NOT NULL ORDER BY m.archived_at DESC, m.id DESC, s.position, s.id`;
/**
 * Archived slices of live milestones and archived standalone quick tasks, newest archived first through `slices_archived`;
 * an archived milestone's slices are shown under it instead.
 */
const ARCHIVED_SLICES = `SELECT s.milestone_id AS milestoneId, ${SLICE_COLUMNS} FROM slices AS s INDEXED BY slices_archived ${RUNTIME_JOIN}
  LEFT JOIN milestones AS m ON m.id = s.milestone_id WHERE s.archived_at IS NOT NULL AND m.archived_at IS NULL ORDER BY s.archived_at DESC, s.id DESC`;
/** One milestone by id, whether live or archived, with its slices in plan order. */
const ONE_MILESTONE = `${PLAN_COLUMNS} WHERE m.id = ? ORDER BY s.position, s.id`;
/** The milestones that changed links now belong to, so a promotion or start re-reads only the plan it touched. */
const LINKED_MILESTONES = 'SELECT milestone_id AS id FROM work_links WHERE id IN (SELECT value FROM json_each(?)) AND milestone_id IS NOT NULL';
const SLICES = `SELECT s.milestone_id AS milestoneId, ${SLICE_COLUMNS} FROM slices AS s ${RUNTIME_JOIN} WHERE s.id IN (SELECT value FROM json_each(?)) AND s.archived_at IS NULL`;

/** The fields of `values` that are set: a slice or milestone never delivered by branch or pull request carries none of them. */
function present<T extends Record<string, string | number | null>>(values: T): { [K in keyof T]?: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as { [K in keyof T]?: Exclude<T[K], null> };
}

export function pullFields({ prNumber, prUrl, prState, relatedPrNumber = null }: PullColumns & { readonly relatedPrNumber?: number | null }) {
  return present({ prNumber, prUrl, prState, relatedPrNumber });
}

/** A slice's checks and tasks as stored; a slice with none stored counts its plan's, none of them yet met or done. */
function sliceView(row: SliceRow): SliceView {
  const plan = readPlan(row.plan);
  return {
    sliceId: row.sliceId as SliceId,
    title: row.title,
    state: row.state,
    ...listHold(row).fields,
    nextRetryAt: row.nextRetryAt,
    currentStep: row.currentStep,
    workflowSlug: row.workflowSlug,
    releaseId: row.releaseId,
    deps: JSON.parse(row.depsJson) as SliceId[],
    outcome: plan.outcomeLine,
    checks: row.checksTotal > 0 ? { met: row.checksMet, total: row.checksTotal } : { met: 0, total: plan.checks.size },
    tasks: row.tasksTotal > 0 ? { done: row.tasksDone, total: row.tasksTotal } : { done: 0, total: plan.tasks.length },
    updatedAt: row.updatedAt,
    ...(row.sliceArchivedAt === null ? {} : { archivedAt: row.sliceArchivedAt }),
    queuedSeq: row.queuedSeq,
    ...pullFields(row),
    ...present({ deliveryBranch: row.deliveryBranch, landedBranch: row.landedBranch }),
  };
}

/** The row's slice, or null for the empty slice side of a milestone with no slices. */
const plannedSlice = (row: PlanRow): SliceRow | null =>
  row.sliceId === null ? null : (row as SliceRow); // a slice's columns are all set whenever its id is

type Counts = Readonly<Record<string, number>> | undefined;
const sameCounts = (a: Counts, b: Counts): boolean =>
  a === b || (a !== undefined && b !== undefined && Object.keys(a).every((key) => a[key] === b[key]));

const sameSummary = (a: SliceView, b: SliceView): boolean =>
  a.outcome === b.outcome && a.updatedAt === b.updatedAt && a.queuedSeq === b.queuedSeq && a.releaseId === b.releaseId
  && a.deliveryBranch === b.deliveryBranch && a.prNumber === b.prNumber && a.prUrl === b.prUrl && a.prState === b.prState && a.relatedPrNumber === b.relatedPrNumber
  && a.landedBranch === b.landedBranch && sameCounts(a.checks, b.checks) && sameCounts(a.tasks, b.tasks);

const sameHold = (a: SliceView['hold'], b: SliceView['hold']): boolean =>
  a === b || (a !== null && b !== null && a.code === b.code && a.reason === b.reason && a.since === b.since);

const sameSlice = (a: SliceView, b: SliceView): boolean =>
  a.title === b.title && a.state === b.state
  && sameHold(a.hold, b.hold) && isDeepStrictEqual(a.holdDetail, b.holdDetail) && a.nextRetryAt === b.nextRetryAt
  && a.currentStep === b.currentStep && a.workflowSlug === b.workflowSlug
  && a.deps.length === b.deps.length && a.deps.every((dep, i) => dep === b.deps[i]) && sameSummary(a, b);

/** None started is `scoped`, every one released is `shipped`, anything between is `active`. */
function milestoneStatus(slices: readonly SliceView[]): MilestoneView['status'] {
  if (slices.length > 0 && slices.every((slice) => slice.state === 'released')) return 'shipped';
  return slices.every((slice) => slice.state === 'planned') ? 'scoped' : 'active';
}

/** `next`, or `old` when it shows the same, so an unchanged part keeps its identity. */
function keepSlice(old: SliceView | undefined, next: SliceView): SliceView {
  return old && sameSlice(old, next) ? old : next;
}

/** The milestone's attachments from the stored JSON: kinds come from each path's folder, and a milestone with none has no list. */
function attachmentsOf(json: string): { attachments: Attachment[] } | Record<string, never> {
  const stored = JSON.parse(json) as { path: string; note: string }[];
  return stored.length === 0 ? {} : { attachments: stored.map(({ path, note }) => ({ path, kind: kindOfStored(path), note })) };
}

const sameAttachments = (a: readonly Attachment[] = [], b: readonly Attachment[] = []): boolean =>
  a.length === b.length && a.every((item, i) => item.path === b[i]?.path && item.note === b[i].note);

const sameLandingResult = (a: MilestoneView['landingResult'], b: MilestoneView['landingResult']): boolean =>
  a === b || (a !== undefined && b !== undefined && a.status === b.status && a.message === b.message && a.finishedAt === b.finishedAt);

const sameMilestoneDelivery = (a: MilestoneView, b: MilestoneView): boolean =>
  sameLandingResult(a.landingResult, b.landingResult) &&
  a.branchName === b.branchName && a.prNumber === b.prNumber && a.prUrl === b.prUrl && a.prState === b.prState;

const sameTicket = (a: MilestoneView['ticket'], b: MilestoneView['ticket']): boolean =>
  a === b || (a !== undefined && b !== undefined && a.source === b.source && a.namespace === b.namespace && a.remoteId === b.remoteId);

function keepMilestone(old: MilestoneView | undefined, next: MilestoneView): MilestoneView {
  const same = old !== undefined && old.code === next.code && old.title === next.title && old.purpose === next.purpose
    && old.status === next.status && sameMilestoneDelivery(old, next) && sameTicket(old.ticket, next.ticket) && sameAttachments(old.attachments, next.attachments) && old.slices.length === next.slices.length
    && old.slices.every((slice, i) => slice === next.slices[i]);
  return same ? old : next;
}

/** Where slice `id` sits in `milestone`, or null when it is not there. */
function locate(id: string, milestone: MilestoneView | undefined): { milestone: MilestoneView; at: number } | null {
  const at = milestone?.slices.findIndex((slice) => slice.sliceId === id) ?? -1;
  return milestone && at !== -1 ? { milestone, at } : null;
}

/**
 * What `roadmap.get` answers for `archived`: the `live` plan (as the caller already holds it), the archived milestones
 * (each with its `archivedAt`, read only when asked for), or the live ones followed by the archived. An archived read
 * also lists, apart from the milestones, the archived slices of live milestones and the archived quick tasks.
 */
export function roadmapPlan(conn: Pick<SqlConnection, 'prepare'>, archived: Archived, live: () => Plan): Plan {
  if (archived === 'active') return live();
  const source = new PlanSource(conn);
  const old = source.archived();
  const { slices, quick } = source.archivedSlices();
  const lists = { ...(slices.length === 0 ? {} : { archivedSlices: slices }), ...(quick.length === 0 ? {} : { archivedQuickTasks: quick }) };
  return { milestones: archived === 'only' ? old : [...live().milestones, ...old], ...lists };
}

/** One milestone as the plan shows it, live or archived; undefined when no milestone has `id`. */
export function roadmapMilestone(conn: Pick<SqlConnection, 'prepare'>, id: string): MilestoneView | undefined {
  return new PlanSource(conn).milestone(id);
}

export function planSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<Plan> {
  return new PlanSource(conn);
}

function changedSlices(conn: Pick<SqlConnection, 'prepare'>, changes: Changes): string[] {
  const ids = new Set([...(changes.get('slices') ?? [])].map(String));
  const links = changes.get('external_links');
  if (links?.size) {
    for (const row of conn.prepare(CHANGED_FIXES).all(JSON.stringify([...links]))) ids.add(String(row.slice_id));
  }
  return [...ids];
}

class PlanSource implements ViewSource<Plan> {
  readonly tables: ReadonlySet<string> = new Set(['milestones', 'slices', 'work_links', 'external_links']);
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

  archived(): MilestoneView[] {
    return [...this.build(this.conn.prepare(ARCHIVED).all() as unknown as PlanRow[], new Map()).values()];
  }

  /** Archived slices of live milestones (each with its milestone) and archived standalone quick tasks, each newest archived first. */
  archivedSlices(): { slices: ArchivedSliceView[]; quick: SliceView[] } {
    const slices: ArchivedSliceView[] = [];
    const quick: SliceView[] = [];
    for (const row of this.conn.prepare(ARCHIVED_SLICES).all() as unknown as SliceRow[]) {
      if (row.milestoneId === null) quick.push(sliceView(row));
      else slices.push({ ...sliceView(row), milestoneId: row.milestoneId as MilestoneId });
    }
    return { slices, quick };
  }

  milestone(id: string): MilestoneView | undefined {
    return this.build(this.conn.prepare(ONE_MILESTONE).all(id) as unknown as PlanRow[], new Map()).get(id);
  }

  update(current: Plan, changes: Changes): Plan {
    const byId = new Map(current.milestones.map((milestone) => [milestone.milestoneId as string, milestone]));
    const reread = new Set([...(changes.get('milestones') ?? []), ...this.linkedMilestones(changes)].map(String));
    const replaced = this.updateSlices(byId, changedSlices(this.conn, changes), reread);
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

  /** The milestones the changed links now belong to; one indexed read, and none when no link changed. */
  private linkedMilestones(changes: Changes): string[] {
    const links = [...(changes.get('work_links') ?? [])].map(String);
    if (links.length === 0) return [];
    return (this.conn.prepare(LINKED_MILESTONES).all(JSON.stringify(links)) as { id: string }[]).map(({ id }) => id);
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
        if (row?.milestoneId) reread.add(row.milestoneId);
        continue;
      }
      const { milestone, at } = place;
      const slice = keepSlice(milestone.slices[at], sliceView(row));
      if (slice === milestone.slices[at]) continue;
      const slices = [...milestone.slices]; // a new list of the same slice objects, one replaced
      slices[at] = slice;
      replaced.set(milestone.milestoneId, { ...milestone, status: milestoneStatus(slices), slices });
    }
    return replaced;
  }

  /** The milestones `rows` hold, in their order, reusing each slice and milestone of `old` that shows the same. */
  private build(rows: readonly PlanRow[], old: ReadonlyMap<string, MilestoneView>): Map<string, MilestoneView> {
    const groups = new Map<string, { row: PlanRow; attachments: ReturnType<typeof attachmentsOf>; slices: SliceView[]; before: Map<string, SliceView> }>();
    for (const row of rows) {
      let group = groups.get(row.milestoneId);
      if (!group) {
        const before = new Map((old.get(row.milestoneId)?.slices ?? []).map((slice) => [slice.sliceId as string, slice]));
        group = { row, attachments: attachmentsOf(row.attachmentsJson), slices: [], before }; // each slice row repeats the milestone's JSON: parsed once
        groups.set(row.milestoneId, group);
        this.positions.set(row.milestoneId, row.position);
      }
      const slice = plannedSlice(row);
      if (slice === null) continue;
      group.slices.push(keepSlice(group.before.get(slice.sliceId), sliceView(slice)));
      this.home.set(slice.sliceId, row.milestoneId);
    }
    const built = new Map<string, MilestoneView>();
    for (const [id, { row, attachments, slices }] of groups) {
      const ticket = linkedKeyOf(row.ticketJson);
      const next: MilestoneView = {
        milestoneId: id as MilestoneId, code: row.code, title: row.milestoneTitle, purpose: row.purpose, status: milestoneStatus(slices), ...attachments,
        ...(ticket === undefined ? {} : { ticket }),
        ...(row.landingStatus !== null && row.landingMessage !== null && row.landingFinishedAt !== null
          ? { landingResult: { status: row.landingStatus, message: row.landingMessage, finishedAt: row.landingFinishedAt } } : {}),
        ...present({ branchName: row.branchName, prNumber: row.milestonePrNumber, prUrl: row.milestonePrUrl, prState: row.milestonePrState }), slices,
        ...(row.archivedAt === null ? {} : { archivedAt: row.archivedAt }), // a live milestone's view carries no archive time
      };
      built.set(id, keepMilestone(old.get(id), next));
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

type QuickTask = Extract<ViewPatch['view'], { name: 'quickTasks' }>['value']['tasks'][number];
type QuickTasks = { readonly tasks: readonly QuickTask[]; readonly finishedTotal?: number };
type QuickTaskRow = Omit<QuickTask, 'hold' | 'holdDetail' | 'ticket' | 'relatedPrNumber'> & ProjectedHoldColumns & { readonly relatedPrNumber: number | null; readonly ticketJson: string | null };

const QUICK_FINISHED_SHOWN = 50;
/** Finished pairing workspaces the `worktrees` view lists beside the ones being worked in. */
export const FINISHED_WORKSPACES_LISTED = 20;
const INTENT_SHOWN = 200;
const QUICK_COLUMNS = `s.id AS sliceId, s.title, substr(s.spec_markdown, 1, ${INTENT_SHOWN}) AS intent, s.state, ${LIST_HOLD_COLUMNS},
    s.current_step AS currentStep, coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug, s.queued_seq AS queuedSeq,
    s.updated_at AS updatedAt, s.delivery_branch AS deliveryBranch, ${SLICE_PULL_COLUMNS},
    s.landed_branch AS landedBranch, s.release_id AS releaseId, ${linkedKeyColumn('slice_id', 's.id')} AS ticketJson`;
/**
 * Unfinished tasks seek `slices_active` by state, so their cost grows with live work only: walking `slices_standalone`
 * for them would step over every finished task. The finished walk `slices_standalone` newest first and stop at the LIMIT.
 */
const QUICK_TASKS = `SELECT * FROM (SELECT ${QUICK_COLUMNS} FROM slices AS s INDEXED BY slices_active ${RUNTIME_JOIN}
    WHERE s.state IN ('planned', 'queued', 'active') AND +s.milestone_id IS NULL AND s.archived_at IS NULL)
  UNION ALL SELECT * FROM (SELECT ${QUICK_COLUMNS} FROM slices AS s INDEXED BY slices_active_quick ${RUNTIME_JOIN}
    WHERE s.archived_at IS NULL AND s.milestone_id IS NULL AND s.state IN ('completed', 'released') ORDER BY s.updated_at DESC, s.id DESC LIMIT ${QUICK_FINISHED_SHOWN})`;
/**
 * The finished tasks the listed pairing workspaces handed off, however old, so a merged Prototype still reads as merged
 * once newer tasks have finished: primary-key lookups for at most the listed workspaces.
 */
const HANDED_OFF_TASKS = `SELECT ${QUICK_COLUMNS} FROM slices AS s ${RUNTIME_JOIN}
  WHERE s.id IN (SELECT slice_id FROM worktree_sessions WHERE handed_off_at IS NOT NULL OR discarded_at IS NOT NULL
      ORDER BY created_at DESC, session_id LIMIT ${FINISHED_WORKSPACES_LISTED})
    AND +s.milestone_id IS NULL AND s.archived_at IS NULL AND +s.state IN ('completed', 'released')`;
const FINISHED_TOTAL = `SELECT count(*) AS total FROM slices INDEXED BY slices_active_quick
  WHERE archived_at IS NULL AND milestone_id IS NULL AND state IN ('completed', 'released')`;
/** Whether any changed slice is a standalone task: primary-key lookups (`+` keeps off the standalone index). */
const QUICK_PROBE = 'SELECT 1 FROM slices WHERE id IN (SELECT value FROM json_each(?)) AND +milestone_id IS NULL LIMIT 1';

function quickTask(row: QuickTaskRow): QuickTask {
  const ticket = linkedKeyOf(row.ticketJson);
  return {
    sliceId: row.sliceId, title: row.title, intent: row.intent, state: row.state, ...listHold(row).fields,
    nextRetryAt: row.nextRetryAt, currentStep: row.currentStep, workflowSlug: row.workflowSlug,
    queuedSeq: row.queuedSeq, updatedAt: row.updatedAt, revision: row.revision, deliveryBranch: row.deliveryBranch,
    prNumber: row.prNumber, prUrl: row.prUrl, prState: row.prState, ...present({ relatedPrNumber: row.relatedPrNumber }),
    landedBranch: row.landedBranch, releaseId: row.releaseId, ...(ticket === undefined ? {} : { ticket }),
  };
}

/** Standalone quick tasks, most recently updated first; re-read only when a shown or standalone slice changed. */
export function quickTasksSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<QuickTasks> {
  const load = (): QuickTasks => {
    const listed = conn.prepare(QUICK_TASKS).all() as unknown as QuickTaskRow[];
    const seen = new Set(listed.map((row) => row.sliceId));
    const handedOff = (conn.prepare(HANDED_OFF_TASKS).all() as unknown as QuickTaskRow[]).filter((row) => !seen.has(row.sliceId));
    const tasks = [...listed, ...handedOff].map(quickTask).sort((a, b) => b.updatedAt - a.updatedAt || (a.sliceId < b.sliceId ? 1 : -1));
    const finished = tasks.filter((task) => task.state === 'completed' || task.state === 'released').length;
    const total = finished < QUICK_FINISHED_SHOWN ? finished : (conn.prepare(FINISHED_TOTAL).get() as { total: number }).total;
    return { tasks, ...(total > finished ? { finishedTotal: total } : {}) };
  };
  return {
    tables: new Set(['slices', 'work_links', 'external_links']),
    load,
    update(current, changes) {
      const ids = changedSlices(conn, changes);
      // a link changes only when work is started or promoted, so any change re-reads the bounded list
      const touched = changes.has('work_links') || current.tasks.some((task) => ids.includes(task.sliceId)) // promoted or removed
        || conn.prepare(QUICK_PROBE).get(JSON.stringify(ids)) !== undefined;
      if (!touched) return current;
      const next = load();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}
