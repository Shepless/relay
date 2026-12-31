// The `roadmapScope` view: only the slices and milestones a Lead turn's roadmap card names, live. A load costs at most
// four statements whatever the card's size, each seeking an index through the card's own ids; a commit that touches
// nothing the card shows costs no reload. Ids that no longer exist are left out, never an error.
import {
  DEFAULT_WORKFLOW_TEMPLATES, readPlan, sliceStatusOf, type LifecycleState, type MilestoneId, type SliceId, type SliceStatus,
  type ViewPatch, type WorkflowStep,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { Changes, ViewSource } from './hub';
import { CHANGED_FIXES, HOLD_COLUMNS, holdOf, pullFields, RUNTIME_JOIN, SLICE_PULL_COLUMNS, type HoldColumns, type PullColumns } from './plan';

type Scope = Extract<ViewPatch['view'], { name: 'roadmapScope' }>['value'];
type ScopeSlice = Scope['slices'][number];
type ScopeMilestone = Scope['milestones'][number];
type ScopeStep = ScopeSlice['steps'][number];

/** The steps of each workflow the host knows of, by slug; null until its first `snapshot.workflows`. */
type KnownWorkflows = () => readonly { readonly slug: string; readonly steps: readonly WorkflowStep[] }[] | null;

/** Each named slice with its check counts (a check met by its latest run, else by its stored mark) and its latest run. */
const SLICES = `SELECT s.id AS sliceId, s.milestone_id AS milestoneId, s.position, s.title, s.state, ${HOLD_COLUMNS}, s.current_step AS currentStep,
    coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug, s.created_at AS createdAt, s.spec_markdown AS plan, ${SLICE_PULL_COLUMNS},
    (SELECT count(*) FROM acceptance_checks WHERE slice_id = s.id) AS checkTotal,
    (SELECT count(*) FROM acceptance_checks AS a
      LEFT JOIN check_runs AS c ON c.id = (SELECT max(id) FROM check_runs WHERE acceptance_check_id = a.id)
      WHERE a.slice_id = s.id AND coalesce(c.outcome = 'passed', a.met = 1)) AS checkMet,
    (SELECT r.id FROM runs AS r WHERE r.slice_id = s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS runId
  FROM slices AS s ${RUNTIME_JOIN} WHERE s.id IN (SELECT value FROM json_each(?)) ORDER BY s.position, s.id`;
/**
 * Each milestone with how many of its slices share a state, hold code and retry-due flag, through `slices_milestone`:
 * one row per such group (one with a null state for a milestone with no slices), so the rows grow with the kinds of
 * standing, never with the slices.
 */
const MILESTONES = `SELECT m.id AS milestoneId, m.code, m.title, m.position,
    m.pr_number AS prNumber, m.pr_url AS prUrl, m.pr_state AS prState,
    s.state, s.hold_code AS unifiedCode, pr.next_retry_at IS NOT NULL AS retrying, count(s.id) AS n
  FROM milestones AS m LEFT JOIN slices AS s ON s.milestone_id = m.id ${RUNTIME_JOIN}
  WHERE m.id IN (SELECT value FROM json_each(?)) GROUP BY m.id, s.state, s.hold_code, retrying ORDER BY m.position, m.id`;
/** The latest runs: the workflow each started on and when it ran. */
const RUNS = `SELECT id AS runId, pipeline_json AS workflow, created_at AS startedAt, ended_at AS endedAt
  FROM runs WHERE id IN (SELECT value FROM json_each(?))`;
/** The latest attempt at each step of those runs (its other columns are the max-attempt row's), by the unique dispatch key. */
const ATTEMPTS = `SELECT run_id AS runId, step_name AS name, step_type AS type,
    runner_kind AS activeRunner, model_id AS activeModel, effort AS activeEffort,
    CASE WHEN ended_at IS NULL THEN 'running' ELSE coalesce(outcome, state) END AS status,
    created_at AS startedAt, ended_at AS endedAt, active_ms AS activeMs, max(attempt) AS attempt
  FROM step_dispatches WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id, step_name`;

/** Whether a change to a table the card does not hold ids of touches it: each one indexed probe of the changed ids. */
const PROBES: Readonly<Record<string, string>> = {
  external_links: `${CHANGED_FIXES} AND slice_id IN (SELECT value FROM json_each(?2)) LIMIT 1`,
  slices: `SELECT 1 FROM slices WHERE id IN (SELECT value FROM json_each(?1))
    AND milestone_id IN (SELECT value FROM json_each(?2)) LIMIT 1`,
  runs: `SELECT 1 FROM runs WHERE id IN (SELECT value FROM json_each(?1))
    AND slice_id IN (SELECT value FROM json_each(?2)) LIMIT 1`,
  step_dispatches: `SELECT 1 FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE d.id IN (SELECT value FROM json_each(?1)) AND r.slice_id IN (SELECT value FROM json_each(?2)) LIMIT 1`,
  check_runs: `SELECT 1 FROM check_runs WHERE id IN (SELECT value FROM json_each(?1))
    AND slice_id IN (SELECT value FROM json_each(?2)) LIMIT 1`,
};
/** The pseudo-table `ViewHub.notify` names when the host's workflows arrive. */
const WORKFLOWS = 'workflows';

interface SliceRow extends HoldColumns, PullColumns {
  readonly relatedPrNumber: number | null;
  readonly sliceId: SliceId;
  /** Null for a standalone quick task. */
  readonly milestoneId: MilestoneId | null;
  readonly position: number;
  readonly title: string;
  readonly state: LifecycleState;
  readonly currentStep: string | null;
  readonly workflowSlug: string;
  readonly createdAt: number;
  readonly plan: string;
  readonly checkTotal: number;
  readonly checkMet: number;
  readonly runId: string | null;
}
/** One group of a milestone's slices: those sharing a state, a hold code and whether a retry is due. */
type MilestoneRow = Omit<ScopeMilestone, 'status' | 'stateCounts' | keyof PullColumns> & PullColumns & {
  readonly state: LifecycleState | null;
  readonly unifiedCode: HoldColumns['unifiedCode'];
  readonly retrying: number;
  readonly n: number;
};
type StateCounts = { -readonly [K in keyof ScopeMilestone['stateCounts']]: number };
interface RunRow { readonly runId: string; readonly workflow: string; readonly startedAt: number; readonly endedAt: number | null }
interface Attempt {
  readonly runId: string;
  readonly name: string;
  readonly type: string;
  readonly status: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly activeRunner: string | null;
  readonly activeModel: string | null;
  readonly activeEffort: string | null;
  readonly activeMs: number | null;
}

/** What the last load found: what a change must touch to matter. */
interface Watched {
  readonly milestoneIds: readonly string[];
  readonly runIds: ReadonlySet<string>;
  /** Whether a shown slice has no run yet, so its steps come from the host's workflows. */
  readonly planned: boolean;
}

const TEMPLATES: Readonly<Record<string, { readonly steps: readonly WorkflowStep[] } | undefined>> = DEFAULT_WORKFLOW_TEMPLATES;

/** The steps of workflow `slug` as the host has it, else as built in; an unknown slug has none, never invented ones. */
function stepsOf(slug: string, workflows: KnownWorkflows): readonly WorkflowStep[] {
  return workflows()?.find((workflow) => workflow.slug === slug)?.steps ?? TEMPLATES[slug]?.steps ?? [];
}

/** The steps a run started on, or null when its stored workflow cannot be read (a migrated run may hold anything). */
function runSteps(workflow: string): readonly WorkflowStep[] | null {
  try {
    const steps = (JSON.parse(workflow) as { steps?: unknown }).steps;
    return Array.isArray(steps) ? steps as WorkflowStep[] : null;
  } catch {
    return null;
  }
}

/** An attempt's standing; one a restart interrupted is to be run again. */
const attemptStatus = (status: string): ScopeStep['status'] =>
  status === 'running' || status === 'succeeded' ? status : status === 'interrupted' ? 'pending' : 'failed';

/**
 * Each enabled step (a repair step only once it ran): as its latest attempt stands, else the gate the slice waits at,
 * done for a slice already finished, or still to come.
 */
function sliceSteps(steps: readonly WorkflowStep[], attempts: ReadonlyMap<string, Attempt>, status: SliceStatus): ScopeStep[] {
  let waiting = status.kind === 'waiting_owner' && status.code === 'waiting_owner';
  const finished = status.kind === 'merged' || status.kind === 'released';
  return steps.filter((step) => step.enabled && (step.step_type !== 'repair' || attempts.has(step.step_name))).map((step) => {
    const attempt = attempts.get(step.step_name);
    const base = { name: step.step_name, type: step.step_type };
    if (attempt) return { ...base, status: attemptStatus(attempt.status) };
    const atGate = waiting && step.step_type === 'gate';
    if (atGate) waiting = false;
    return { ...base, status: atGate ? 'waiting' : finished ? 'succeeded' : 'pending' };
  });
}

/** How long the merge took: its active time, else its wall time once ended. */
function mergeMs(attempts: ReadonlyMap<string, Attempt>): number | null {
  const merge = [...attempts.values()].find((attempt) => attempt.type === 'merge');
  if (!merge) return null;
  if (merge.activeMs) return merge.activeMs;
  return merge.endedAt === null ? null : Math.max(0, merge.endedAt - merge.startedAt);
}

function dispatchMetadata(running: Attempt | undefined) {
  if (!running) return {};
  const { activeRunner, activeModel, activeEffort } = running;
  return {
    ...(activeRunner && { activeRunner }),
    ...(activeModel && { activeModel }),
    ...(activeEffort && { activeEffort }),
  };
}

function sliceView(row: SliceRow, run: RunRow | undefined, attempts: ReadonlyMap<string, Attempt>, workflows: KnownWorkflows): ScopeSlice {
  const plan = readPlan(row.plan);
  const steps = (run && runSteps(run.workflow)) ?? stepsOf(row.workflowSlug, workflows);
  const running = [...attempts.values()].find((attempt) => attempt.endedAt === null);
  const hold = holdOf(row);
  const status = sliceStatusOf({ state: row.state, hold, nextRetryAt: row.nextRetryAt });
  return {
    ...pullFields(row),
    sliceId: row.sliceId,
    milestoneId: row.milestoneId,
    position: row.position,
    title: row.title,
    state: row.state,
    hold,
    nextRetryAt: row.nextRetryAt,
    workflowSlug: row.workflowSlug,
    currentStep: row.currentStep,
    ...dispatchMetadata(running),
    outcome: plan.outcomeLine,
    steps: sliceSteps(steps, attempts, status),
    // A slice whose checks are not stored yet counts its plan's, none of them met.
    checks: row.checkTotal > 0 ? { met: row.checkMet, total: row.checkTotal } : { met: 0, total: plan.checks.size },
    timing: {
      createdAt: row.createdAt,
      startedAt: run?.startedAt ?? null,
      endedAt: run?.endedAt ?? null,
      mergeMs: mergeMs(attempts),
      currentStepStartedAt: running?.startedAt ?? null,
    },
  };
}

/** Which non-overlapping count each display status adds to: they sum to `total`. */
const COUNTED: Readonly<Record<SliceStatus['kind'], keyof StateCounts>> = {
  planned: 'planned', queued: 'queued', building: 'active', retrying: 'active', waiting_owner: 'waitingOwner',
  stopped: 'stopped', held: 'held', merged: 'completed', released: 'released',
};

const noCounts = (): StateCounts => ({
  total: 0, planned: 0, queued: 0, active: 0, waitingOwner: 0, stopped: 0, held: 0, completed: 0, released: 0,
});

/** Each milestone's counts, its groups each classified once by `sliceStatusOf`. */
function milestoneViews(rows: readonly MilestoneRow[]): ScopeMilestone[] {
  const byId = new Map<string, { row: MilestoneRow; counts: StateCounts }>();
  for (const row of rows) {
    const entry = byId.get(row.milestoneId) ?? { row, counts: noCounts() };
    byId.set(row.milestoneId, entry);
    if (row.state === null) continue;
    const hold = row.unifiedCode === null ? null : { code: row.unifiedCode, reason: '', since: 0 };
    const key = COUNTED[sliceStatusOf({ state: row.state, hold, nextRetryAt: row.retrying ? 1 : null }).kind];
    entry.counts[key] += row.n;
    entry.counts.total += row.n;
  }
  return [...byId.values()].map(({ row, counts: stateCounts }) => {
    const { milestoneId, code, title, position } = row;
    // None started is `scoped`, every one released is `shipped`, anything between is `active`.
    const status = stateCounts.total > 0 && stateCounts.released === stateCounts.total ? 'shipped'
      : stateCounts.planned === stateCounts.total ? 'scoped' : 'active';
    return { milestoneId, code, title, position, stateCounts, status, ...pullFields(row) };
  });
}

const overlaps = (ids: ReadonlySet<string | number> | undefined, watched: Iterable<string>): boolean =>
  ids !== undefined && [...watched].some((id) => ids.has(id));

/**
 * The source of one `roadmapScope` target. `workflows`: the host's workflows, read whenever a slice with no run yet is
 * shown, so its steps follow the owner's edits once `ViewHub.notify('workflows', …)` says they arrived.
 */
export function roadmapScopeSource(
  conn: Pick<SqlConnection, 'prepare'>,
  scope: { readonly sliceIds: readonly SliceId[]; readonly milestoneIds: readonly MilestoneId[] },
  workflows: KnownWorkflows,
): ViewSource<Scope> {
  const sliceIds = new Set<string>(scope.sliceIds);
  const sliceIdsJson = JSON.stringify([...sliceIds]);
  let watched: Watched = { milestoneIds: scope.milestoneIds, runIds: new Set(), planned: false };

  const load = (): Scope => {
    const rows = sliceIds.size === 0 ? [] : conn.prepare(SLICES).all(sliceIdsJson) as unknown as SliceRow[];
    const milestoneIds = [...new Set<string>([...scope.milestoneIds, ...rows.flatMap((row) => (row.milestoneId === null ? [] : [row.milestoneId]))])];
    const milestones = milestoneIds.length === 0 ? [] : conn.prepare(MILESTONES).all(JSON.stringify(milestoneIds)) as unknown as MilestoneRow[];
    const runIds = rows.flatMap((row) => (row.runId === null ? [] : [row.runId]));
    const runsJson = JSON.stringify(runIds);
    const runs = new Map(runIds.length === 0 ? [] : (conn.prepare(RUNS).all(runsJson) as unknown as RunRow[]).map((run) => [run.runId, run]));
    const attempts = new Map<string, Map<string, Attempt>>();
    for (const attempt of runIds.length === 0 ? [] : conn.prepare(ATTEMPTS).all(runsJson) as unknown as Attempt[]) {
      attempts.set(attempt.runId, (attempts.get(attempt.runId) ?? new Map<string, Attempt>()).set(attempt.name, attempt));
    }
    watched = { milestoneIds, runIds: new Set(runIds), planned: rows.some((row) => row.runId === null) };
    return {
      milestones: milestoneViews(milestones),
      slices: rows.map((row) => sliceView(row, runs.get(row.runId ?? ''), attempts.get(row.runId ?? '') ?? new Map(), workflows)),
    };
  };

  /** A change to a shown id, or found by one probe per other changed table; checks stop at the first that matters. */
  const touched = (changes: Changes): boolean => {
    if (overlaps(changes.get('slices'), sliceIds) || overlaps(changes.get('milestones'), watched.milestoneIds)) return true;
    if (overlaps(changes.get('runs'), watched.runIds) || (changes.has(WORKFLOWS) && watched.planned)) return true;
    return Object.entries(PROBES).some(([table, sql]) => {
      const ids = changes.get(table);
      const within = table === 'slices' ? watched.milestoneIds : [...sliceIds];
      return ids !== undefined && within.length > 0 && conn.prepare(sql).get(JSON.stringify([...ids]), JSON.stringify(within)) !== undefined;
    });
  };

  return {
    tables: new Set(['milestones', 'slices', 'runs', 'step_dispatches', 'check_runs', 'external_links', WORKFLOWS]),
    load,
    update: (current, changes) => {
      if (!touched(changes)) return current;
      const next = load();
      return JSON.stringify(current) === JSON.stringify(next) ? current : next; // bounded by the card's size
    },
  };
}
