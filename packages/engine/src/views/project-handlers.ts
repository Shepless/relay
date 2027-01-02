// The project's roadmap, pipeline and efficiency procedures and its `slice` and `releases` views, answered from `project.db`
// through indexed, bounded reads.
import { annotateParallelDispatches, formatCheckLabel, ownerLabel, plainLabel, type DispatchId, type ReviewVerdict, type RpcHandlerMap, type RpcInput, type RpcOutput, type SessionId, type SliceId, type Workflow } from '@relay-v3/contract';
import { EfficiencyStore, RoadmapStore, readEffectiveAttachments, readReleaseSlices, readSliceWaterfall, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { extractHighlights, stripAnsi } from '../pipeline/log-excerpt';
import { MOST_LOOK_CLOSELY, type LookClosely } from '../pipeline/dual-review';
import { efficiencyReport } from '../efficiency/report';
import { readySlice } from '../release/store';
import { assertSavedRecord } from '../tools/records';
import type { Changes, ViewSource } from './hub';
import { DECISION_COLUMNS, projectHold, RUNTIME_JOIN, type ProjectedHoldColumns } from './plan';
import { searchRoadmap } from './roadmap-search';
import { carriedReplan, recoveryScopeWarnedSql, returnOrigin, trackVerdict } from './work-rail';
import { mergeProgressOf, mergeStepOf, projectTrack, ruledTrackStatus } from './track';

type Target = RpcInput<'roadmap.item'>;
/** Where a check run's output is kept. */
type Blobs = Pick<BlobStore, 'read'> | undefined;
type SliceDetail = RpcOutput<'pipeline.slice'>;

const DONE = { ok: true } as const;
/** How many events a `pipeline.slice` page (and runs a `pipeline.runs` page) holds when the caller names no `limit`. */
const EVENT_PAGE = 50;
/** How many evidence items and revisions a slice's detail shows. */
const [EVIDENCE_PAGE, REVISION_PAGE] = [50, 20];
/** How many shipped releases the release list shows beside the open ones. */
const SHIPPED_PAGE = 50;
const ITEM = { slice: 'SELECT title, spec_markdown AS plan, revision FROM slices WHERE id = ?',
  milestone: 'SELECT title, goal AS plan, revision FROM milestones WHERE id = ?' } as const;
const SLICE = `SELECT s.id AS sliceId, s.state, s.hold_detail_json AS holdDetailJson,
    ${DECISION_COLUMNS}, coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug, s.current_step AS currentStep,
    pr.replan_dispatch_id AS replanDispatchId,
    CASE WHEN pr.merge_queue_seq IS NOT NULL THEN (SELECT count(*) FROM pipeline_runtime AS ahead WHERE ahead.merge_queue_seq < pr.merge_queue_seq) END AS mergeAhead
  FROM slices AS s ${RUNTIME_JOIN} WHERE s.id = ?`;
type SliceRow = Omit<SliceDetail, 'hold' | 'holdDetail'> & ProjectedHoldColumns
  & { readonly replanDispatchId: string | null; readonly mergeAhead: number | null };
/** The run's open dispatch (through `step_dispatches_active`): the merge phase it records, its batch, and a slot it still waits for. */
const MERGE_LIVE = `SELECT json_extract(config_json, '$.mergePhase') AS phase, json_extract(config_json, '$.mergeCheck.slices') AS slices,
    json_extract(config_json, '$.waitingFor') AS waitingFor FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL ORDER BY updated_at DESC LIMIT 1`;
/** The size of the batch an open merge dispatch (of an active head, through `step_dispatches_active`) is checking this slice in. */
const BATCH_OF = `SELECT json_array_length(json_extract(config_json, '$.mergeCheck.slices')) AS size FROM step_dispatches
  WHERE ended_at IS NULL AND json_extract(config_json, '$.mergePhase') = 'batch_checking' AND run_id <> ?
    AND EXISTS (SELECT 1 FROM json_each(config_json, '$.mergeCheck.slices') WHERE value = ?) LIMIT 1`;
const TASKS_DONE = 'SELECT position FROM slice_checklist WHERE slice_id = ? AND done = 1 ORDER BY position';
const TASK = 'SELECT c.id, s.revision FROM slice_checklist AS c JOIN slices AS s ON s.id = c.slice_id WHERE c.slice_id = ? AND c.position = ?';
/** The slice's newest events (before `before`, an event time), newest first, by its event index: two statements, so the cursor bounds the seek.
 * Their data only when it is JSON (migrated rows may hold anything). */
const EVENTS_SELECT = `SELECT at, kind, CASE WHEN json_valid(data_json) THEN data_json END AS data FROM pipeline_events`;
const EVENTS = `${EVENTS_SELECT} WHERE slice_id = ? ORDER BY id DESC LIMIT ?`;
const EVENTS_BEFORE = `${EVENTS_SELECT} WHERE slice_id = ? AND at < ? ORDER BY id DESC LIMIT ?`;
const EVENTS_AT = `${EVENTS_SELECT} WHERE slice_id = ? AND at = ? ORDER BY id DESC`;
const OLDER_EVENT = 'SELECT 1 FROM pipeline_events WHERE slice_id = ? AND at < ? LIMIT 1';
const SLICE_RUN_COUNT = 'SELECT count(*) AS total FROM runs WHERE slice_id = ?';

type EventRow = { at: number; kind: string; data: string | null };
/** What the pipeline records with an event (`writeMove`'s `data`), or a migrated v2 event's `text`. */
type EventData = { text?: unknown; step?: unknown; attempt?: unknown; restartAt?: unknown; workflow?: unknown; reason?: unknown; until?: unknown;
  hold?: unknown; holdReason?: unknown };
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Why the slice was held: `holdReason`, the reason of a recorded `hold` (or `hold` itself, as a sentence); null when it repeats `reason`. */
const holdText = ({ hold, holdReason, reason }: EventData): string | null => {
  const held = text(holdReason) ?? (typeof hold === 'object' && hold !== null ? text((hold as { reason?: unknown }).reason) : text(hold));
  return held === text(reason) ? null : held;
};

/** The time an event waits until, when it is a real instant. */
const untilText = (until: unknown): string | null => {
  const at = typeof until === 'number' ? new Date(until) : null;
  return at !== null && Number.isFinite(at.getTime()) ? `until ${at.toISOString()}` : null;
};

/** The step an event is about, with its attempt after the first. */
const stepText = ({ step, attempt }: EventData): string | null => {
  const name = text(step) && ownerLabel('step', text(step) as string);
  return name && typeof attempt === 'number' && attempt > 1 ? `${name} (attempt ${attempt})` : name;
};

/** An event told in one line from what it recorded: its step and attempt, the step a rebuild restarts at, its workflow, its
 * reason, why it was held and the time it waits until; an event that recorded nothing has no detail (its kind says it all). */
function eventDetail({ data }: Pick<EventRow, 'data'>): string {
  const recorded = data === null ? null : JSON.parse(data) as unknown;
  const d: EventData = typeof recorded === 'object' && recorded !== null ? recorded as EventData : {};
  const parts = [
    text(d.text),
    stepText(d),
    text(d.restartAt) && `restarts at ${ownerLabel('step', text(d.restartAt) as string)}`,
    text(d.workflow) && `${plainLabel(text(d.workflow) as string)} workflow`,
    text(d.reason),
    holdText(d),
    untilText(d.until),
  ].filter((part): part is string => Boolean(part));
  return parts.join(' · ');
}

type ProjectProcedures = {
  /** `revision` is the one the removal was decided on (an approval card's); the owner's own removal takes the current one. */
  readonly 'roadmap.remove': (target: Target, revision?: number) => ReturnType<RpcHandlerMap['roadmap.remove']>;
} & Pick<RpcHandlerMap, 'roadmap.search' | 'roadmap.item' | 'roadmap.attach' | 'roadmap.detach' | 'roadmap.archiveMilestone' | 'roadmap.tick' | 'pipeline.slice' | 'pipeline.runs' | 'pipeline.dispatchHandoff'
  | 'efficiency.stepRankings' | 'efficiency.runMeasures' | 'efficiency.report' | 'efficiency.releaseSlices' | 'efficiency.sliceWaterfall'>;

/** `recordsDir`: the project's kept records, which `roadmap.attach` finds the record in; without it, attaching is refused. */
export function projectHandlers(conn: SqlConnection, now: () => number, blobs?: Blobs, recordsDir?: string): ProjectProcedures {
  const roadmap = new RoadmapStore(conn, now);
  const efficiency = new EfficiencyStore(conn, now);
  const item = (target: Target): { title: string; plan: string; revision: number } => {
    const [sql, id] = target.target === 'slice' ? [ITEM.slice, target.sliceId] : [ITEM.milestone, target.milestoneId];
    const row = conn.prepare(sql).get(id) as { title: string; plan: string; revision: number } | undefined;
    if (!row) throw new Error(`No ${target.target} ${id}`);
    return row;
  };
  /** The owner table and id of `target`, at its current revision. */
  const owner = (target: Target): [table: 'slices' | 'milestones', id: string, revision: number] =>
    [target.target === 'slice' ? 'slices' : 'milestones', target.target === 'slice' ? target.sliceId : target.milestoneId, item(target).revision];
  return {
    'roadmap.search': (input) => Promise.resolve(searchRoadmap(conn, input)),
    'roadmap.item': (target) => { const { title, plan } = item(target); return Promise.resolve({ title, plan }); },
    'roadmap.remove': (target, revision = item(target).revision) => {
      if (target.target === 'slice') roadmap.removeSlice(target.sliceId, revision);
      else roadmap.removeMilestone(target.milestoneId, revision);
      return Promise.resolve(DONE);
    },
    'roadmap.attach': async ({ path, note, ...target }) => {
      if (recordsDir === undefined) throw new Error('this engine keeps no records');
      await assertSavedRecord(recordsDir, path);
      roadmap.attachRecord(...owner(target), path, note);
      return DONE;
    },
    // No disk check: a record whose file has gone can still be detached.
    'roadmap.detach': ({ path, ...target }) => {
      roadmap.detachRecord(...owner(target), path);
      return Promise.resolve(DONE);
    },
    'roadmap.archiveMilestone': ({ milestoneId, archived }) => {
      roadmap.archiveMilestone(milestoneId, item({ target: 'milestone', milestoneId }).revision, archived);
      return Promise.resolve(DONE);
    },
    'roadmap.tick': ({ sliceId, task, done }) => {
      const row = conn.prepare(TASK).get(sliceId, task) as { id: number; revision: number } | undefined;
      if (!row) throw new Error(`Slice ${sliceId} has no task ${task}`);
      roadmap.updateChecklistItem(sliceId, row.revision, row.id, { done });
      return Promise.resolve(DONE);
    },
    'pipeline.slice': (input) => Promise.resolve(existingSlice(conn, input, blobs)),
    'pipeline.runs': (input) => Promise.resolve(listRuns(conn, input)),
    'pipeline.dispatchHandoff': ({ dispatchId }) => Promise.resolve(dispatchHandoff(conn, blobs, dispatchId)),
    'efficiency.stepRankings': (filter) => Promise.resolve({ rows: efficiency.stepRankings(filter) }),
    'efficiency.runMeasures': ({ runId }) => Promise.resolve(efficiency.runMeasures(runId)),
    'efficiency.report': (input) => Promise.resolve(efficiencyReport(conn, now, input, blobs)),
    'efficiency.releaseSlices': ({ releaseId, limit }) => {
      const slices = readReleaseSlices(conn, releaseId, limit);
      if (!slices) throw new Error(`No release ${releaseId}`);
      return Promise.resolve(slices);
    },
    'efficiency.sliceWaterfall': ({ sliceId, runId, limit }) => {
      const waterfall = readSliceWaterfall(conn, sliceId, runId, limit);
      if (!waterfall) throw new Error(`No slice ${sliceId}`);
      return Promise.resolve(waterfall);
    },
  };
}

type Result = SliceDetail['evidence'][number]['result'];
/** How a check run or baseline ended, spelled as the pipeline records it; anything else is unknown. */
const [PASSED, FAILED] = ['passed', 'failed'] as const;
export const resultOf = (outcome: string | null): Result => (outcome === PASSED || outcome === FAILED ? outcome : 'unknown');

/** The slice's latest run, through `runs_slice`. */
const LATEST_RUN = `SELECT r.id, r.pipeline_json AS pipeline,
    CASE WHEN r.ended_at IS NULL THEN (${returnOrigin('r.id')}) END AS origin,
    CASE WHEN r.ended_at IS NULL THEN (${recoveryScopeWarnedSql('r.id')}) ELSE 0 END AS scopeWarned
  FROM runs AS r WHERE r.slice_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT 1`;
type LatestRun = { id: string; pipeline: string; origin: string | null; scopeWarned: number };
/** A dispatch's standing: running until it ends, then how it ended. */
const statusSql = (alias = ''): string => {
  const column = (name: string): string => `${alias}${name}`;
  return `CASE WHEN ${column('ended_at')} IS NULL THEN 'running' ELSE coalesce(${column('outcome')}, ${column('state')}) END`;
};
/** A step's worker session (the dispatch's latest, through `sessions_dispatch`), its agent (else the runner the route stamped) and the
 * attempt's times. */
const stepSession = (summary: string): string => 's.id AS sessionId, coalesce(s.agent_name, d.runner_kind) AS agent, d.created_at AS startedAt, d.ended_at AS endedAt, '
  + `d.worker_id AS workerId, d.runner_kind AS runner, d.model_id AS model, ${summary} AS summary, ` + 'd.attempt AS attempt, d.effort AS effort, '
  + 'd.input_tokens AS inputTokens, d.output_tokens AS outputTokens, d.cache_read_tokens AS cacheReadTokens, d.cache_write_tokens AS cacheWriteTokens, '
  + 'd.thought_tokens AS thoughtTokens, d.cost_usd AS costUsd, d.telemetry_quality = \'partial\' AS partialTelemetry, '
  // Only the compact parts of `$.handoff`: its inline text and blob are read by `pipeline.dispatchHandoff`, never by a list.
  + "json_extract(d.config_json, '$.handoff.kind') AS handoffKind, json_extract(d.config_json, '$.handoff.tokens') AS handoffTokens, "
  + "json_extract(d.config_json, '$.handoff.preview') AS handoffPreview, json_extract(d.config_json, '$.handoff.fromStep') AS handoffFrom";
/** Another lane of `lane`'s review round that carries the round's merged ruling, through the run's dispatch key. */
const mergedSibling = (lane: string): string => `FROM step_dispatches AS ruling
    WHERE ruling.run_id = ${lane}.run_id AND ruling.step_name = ${lane}.step_name AND ruling.id <> ${lane}.id
      AND json_extract(ruling.config_json, '$.round') = json_extract(${lane}.config_json, '$.round') AND json_extract(ruling.config_json, '$.merged') = 1`;
/** The latest attempt at each step of one run, a parallel review telling its round's merged ruling, in the order the steps first ran: each a seek on the unique `(run_id, step_name, attempt)` key. */
const STEPS = `SELECT d.id AS dispatchId, d.step_name AS name, d.step_type AS type, ${statusSql('d.')} AS status,
    ${trackVerdict('d.run_id', 'd.step_name', "json_extract(d.config_json, '$.round')", 'd.verdict')} AS verdict,
    CASE WHEN d.ended_at IS NOT NULL THEN max(0, d.ended_at - d.created_at) END AS durationMs, ${stepSession(`coalesce((SELECT ruling.summary ${mergedSibling('d')} LIMIT 1), d.summary)`)}
  FROM step_dispatches AS d
  LEFT JOIN sessions AS s ON s.id = (SELECT id FROM sessions WHERE dispatch_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1)
  WHERE (d.run_id = ?1 AND d.attempt = (SELECT max(attempt) FROM step_dispatches WHERE run_id = ?1 AND step_name = d.step_name))
    OR d.id = (${carriedReplan('?1', '?2')})
  ORDER BY (SELECT created_at FROM step_dispatches WHERE run_id = ?1 AND step_name = d.step_name ORDER BY attempt LIMIT 1), d.step_name`;
/** Every dispatch of every listed run (both dual-review lanes and earlier attempts too, so each transcript can be opened), in one
 * batch (`run_id` seeks the dispatch key). Each lane tells its own ruling: a dual review's primary keeps its reviewer's summary in `$.own`. */
const RUNS_STEPS = `SELECT d.run_id AS runId, d.id AS dispatchId, d.step_name AS name, d.step_type AS type, ${statusSql('d.')} AS status, d.verdict AS verdict,
    json_extract(d.config_json, '$.round') AS roundKey, json_extract(d.config_json, '$.lane') AS laneIndex,
    ${stepSession("coalesce(json_extract(d.config_json, '$.own.summary'), d.summary)")}
  FROM step_dispatches AS d
  LEFT JOIN sessions AS s ON s.id = (SELECT id FROM sessions WHERE dispatch_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1)
  WHERE d.run_id IN (SELECT value FROM json_each(?1))
  ORDER BY d.created_at, d.rowid`;
/** The run's running dispatches with each one's latest session, in dispatch order: the live lanes, whichever attempt of a step each is. */
const LANES = `SELECT d.id AS dispatchId, (SELECT id FROM sessions WHERE dispatch_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1) AS sessionId
  FROM step_dispatches AS d WHERE d.run_id = ? AND d.ended_at IS NULL ORDER BY d.created_at, d.rowid`;
/** Each acceptance check in order, with its persisted ruling, else its latest check run's (`check_runs_acceptance`) and that run's step. */
const CHECKS = `SELECT a.check_key AS checkId, a.position AS n, a.met, a.proof, a.ruled_reason AS reason, a.ruled_by AS ruledBy,
    a.ruled_at AS ruledAt, c.outcome, c.command, c.created_at AS ranAt, d.step_name AS step
  FROM acceptance_checks AS a
  LEFT JOIN check_runs AS c ON c.id = (SELECT max(id) FROM check_runs WHERE acceptance_check_id = a.id)
  LEFT JOIN step_dispatches AS d ON d.id = c.dispatch_id
  WHERE a.slice_id = ? ORDER BY a.position`;
/** Check runs, each with its check, the run it was part of, its own saved output. */
const TESTS_SELECT = `SELECT c.id * 2 AS id, c.id AS checkRunId, a.check_key AS checkId, c.outcome, c.command, c.cwd, c.exit_code AS exitCode, c.counts_known AS countsKnown,
    c.passed, c.failed, c.created_at AS at, d.step_name AS step, d.run_id AS runId, c.output_hash AS outputHash
  FROM check_runs AS c LEFT JOIN acceptance_checks AS a ON a.id = c.acceptance_check_id
  LEFT JOIN step_dispatches AS d ON d.id = c.dispatch_id`;
/** The slice's newest check runs (`check_runs_slice`), and the ones of it named by id. */
const TESTS = `${TESTS_SELECT} WHERE c.slice_id = ? ORDER BY c.id DESC LIMIT ${EVIDENCE_PAGE}`;
const TESTS_NAMED = `${TESTS_SELECT} WHERE c.slice_id = ? AND c.id IN (SELECT value FROM json_each(?)) ORDER BY c.id DESC`;
/** The slice's newest finished or ruled reviews (a merged round counts once, as its ruling), through `runs_slice` and the dispatch key; odd ids, never colliding with check runs' even ones. */
const REVIEWS = `SELECT d.rowid * 2 + 1 AS id, d.verdict, d.outcome, d.step_name AS step, d.summary, d.findings_json AS findings,
    json_extract(d.config_json, '$.lookClosely') AS looks, coalesce(d.ended_at, d.updated_at) AS at, d.run_id AS runId
  FROM runs AS r JOIN step_dispatches AS d ON d.run_id = r.id
  WHERE r.slice_id = ? AND d.step_type = 'review' AND (d.ended_at IS NOT NULL OR d.verdict IS NOT NULL)
    AND NOT EXISTS (SELECT 1 ${mergedSibling('d')})
  ORDER BY at DESC, d.rowid DESC LIMIT ${EVIDENCE_PAGE}`;
/** The run's latest review verdict (`v`), a merged round's being its ruling, through the run's dispatch key. */
const LATEST_VERDICT = `FROM step_dispatches AS v WHERE v.run_id = r.id AND v.verdict IS NOT NULL
      AND NOT EXISTS (SELECT 1 ${mergedSibling('v')}) ORDER BY v.created_at DESC, v.rowid DESC LIMIT 1`;
/** The slice's newest runs (`runs_slice`), each with the checks ruled met while it ran (`acceptance_checks_slice`), its latest review
 * verdict and summary, and the newest commit its steps left. */
const REVISIONS = `SELECT r.id, r.created_at AS at,
    (SELECT head_commit FROM step_dispatches WHERE run_id = r.id AND head_commit IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1) AS head,
    (SELECT count(*) FROM acceptance_checks WHERE slice_id = r.slice_id AND met = 1
      AND ruled_at >= r.created_at AND ruled_at <= coalesce(r.ended_at, ruled_at)) AS met,
    (SELECT v.verdict ${LATEST_VERDICT}) AS verdict, (SELECT v.summary ${LATEST_VERDICT}) AS summary
  FROM runs AS r WHERE r.slice_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ${REVISION_PAGE}`;
const RUN_COUNT = 'SELECT count(*) AS n, (SELECT landed_to FROM slices WHERE id = ?1) AS landedTo FROM runs WHERE slice_id = ?1';

type Check = SliceDetail['checks'][number];
type StepRow = {
  dispatchId: string; name: string; type: string; status: string; durationMs: number | null;
  sessionId: SessionId | null; agent: string | null; startedAt: number; endedAt: number | null;
  runner: string | null; model: string | null; summary: string | null; attempt: number; effort: string | null; workerId: string | null;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; thoughtTokens: number; costUsd: number;
  partialTelemetry: number; handoffKind: HandoffKind | null; handoffTokens: number | null; handoffPreview: string | null; handoffFrom: string | null;
};
type HandoffKind = NonNullable<NonNullable<SliceDetail['steps'][number]['handoff']>['kind']>;

/** A step row as the owner and Lead read it: `handoff` is its compact summary, present only when the step was handed one. */
function stepOf<T extends Pick<StepRow, 'dispatchId' | 'partialTelemetry' | 'handoffKind' | 'handoffTokens' | 'handoffPreview' | 'handoffFrom'>>(
  { handoffKind, handoffTokens, handoffPreview, handoffFrom, partialTelemetry, ...step }: T,
) {
  return {
    ...step, dispatchId: step.dispatchId as DispatchId, partialTelemetry: partialTelemetry === 1,
    ...(handoffKind === null ? {} : { handoff: { kind: handoffKind, tokens: handoffTokens ?? 0, preview: handoffPreview ?? '', fromStep: handoffFrom } }),
  };
}
type Evidence = SliceDetail['evidence'][number];
type Revision = SliceDetail['revisions'][number];

const CHECK_STATUS = { passed: 'met', failed: 'not-met', unknown: 'unknown' } as const;
const REVIEW_OUTCOME: Record<string, Revision['outcome']> = {
  approve: 'approved', approve_with_fixes: 'approved_with_fixes', changes_needed: 'changes', needs_decision: 'needs_decision',
};

/** Live merge progress and the checks-off marker, as the work rail shows them. */
function mergeProgress(conn: Pick<SqlConnection, 'prepare'>, row: SliceRow, run: LatestRun | undefined): ReturnType<typeof mergeProgressOf> {
  if (run === undefined || row.state === 'planned' || row.state === 'queued') return {};
  // A finished slice keeps its checks-off marker but stands at no step, so it shows no live progress and reads nothing more.
  const currentStep = row.state === 'active' ? row.currentStep : null;
  const input = { pipeline: run.pipeline, currentStep, held: row.unifiedCode !== null, waitingForTestSlot: false, ahead: row.mergeAhead, phase: null, batch: null, followerOf: null };
  // Only a slice standing at its merge step reads the open dispatch; every other slice costs no statement.
  if (currentStep === null || mergeStepOf(run.pipeline)?.step_name !== currentStep) return mergeProgressOf(input);
  return mergeProgressOf({ ...input, ...liveMerge(conn, row, run.id) });
}

function liveMerge(conn: Pick<SqlConnection, 'prepare'>, row: SliceRow, runId: string) {
  const live = conn.prepare(MERGE_LIVE).get(runId) as { phase: string | null; slices: string | null; waitingFor: string | null } | undefined;
  const phase = live?.phase ?? null;
  const follower = phase === null && row.mergeAhead !== null ? (conn.prepare(BATCH_OF).get(runId, row.sliceId) as { size: number } | undefined)?.size : undefined;
  return { phase, waitingForTestSlot: live?.waitingFor === 'test_slot', batch: live?.slices ? (JSON.parse(live.slices) as string[]) : null, followerOf: follower ?? null };
}

/** The latest run's steps and its projected track (order, surviving outcomes, and return arrow); a slice put back to planned (or queued again) waits to be built
 * afresh, so its stopped run's steps are not its track. */
function latestTrack(
  conn: Pick<SqlConnection, 'prepare'>,
  row: SliceRow,
  run: LatestRun | undefined,
  awaitingSignOff: boolean,
): Pick<SliceDetail, 'steps' | 'stepNames' | 'stepOutcomes' | 'loopBack'> {
  if (run === undefined || row.state === 'planned' || row.state === 'queued') return { steps: [] };
  const rows = conn.prepare(STEPS).all(run.id, row.replanDispatchId) as (StepRow & { verdict: ReviewVerdict | null })[];
  const steps: SliceDetail['steps'][number][] = rows.map(({ verdict, ...step }) => stepOf({ ...step, status: ruledTrackStatus(step.status, verdict) }));
  const attempts = Object.fromEntries(rows.map((step) => [step.name, {
    outcome: step.endedAt === null ? null : step.status,
    verdict: step.verdict,
    elapsedMs: step.durationMs,
  }]));
  const track = projectTrack({
    pipeline: run.pipeline,
    attempts,
    currentStep: row.currentStep,
    origin: run.origin,
    scopeWarned: run.scopeWarned === 1,
    stopped: row.unifiedCode === 'stopped',
    awaitingSignOff,
  });
  if (track.stepNames.length === 0) return { steps };
  const projected = steps.map((step) => (
    step.endedAt !== null && !Object.hasOwn(track.stepOutcomes, step.name) && (step.status === 'succeeded' || (step.status === 'failed' && awaitingSignOff && step.name === row.currentStep))
      ? { ...step, status: 'pending' }
      : step
  ));
  return {
    steps: projected,
    stepNames: track.stepNames,
    stepOutcomes: track.stepOutcomes,
    ...(track.loopBack === undefined ? {} : { loopBack: track.loopBack }),
  };
}

/** The newest `limit` events, widened to hold every event of its oldest instant: the next page is `before` that time, so none is skipped. */
function eventPage(conn: Pick<SqlConnection, 'prepare'>, sliceId: string, before: number | undefined, limit: number): { events: EventRow[]; more: boolean } {
  const rows = (before === undefined
    ? conn.prepare(EVENTS).all(sliceId, limit + 1)
    : conn.prepare(EVENTS_BEFORE).all(sliceId, before, limit + 1)) as EventRow[];
  const events = rows.slice(0, limit);
  const oldest = events.at(-1);
  if (rows.length <= limit || oldest === undefined) return { events, more: false };
  if (rows[limit]!.at !== oldest.at) return { events, more: true };
  const instant = conn.prepare(EVENTS_AT).all(sliceId, oldest.at) as EventRow[];
  return { events: [...events.filter((event) => event.at !== oldest.at), ...instant], more: conn.prepare(OLDER_EVENT).get(sliceId, oldest.at) !== undefined };
}

/** Where one slice stands: its latest run's steps, its checks with their rulings, its newest evidence and revisions, its ticked tasks and
 * a page of its events. A fixed number of statements, each through an index, each bounded. */
function sliceDetail(conn: Pick<SqlConnection, 'prepare'>, { sliceId, checkRunIds, before, limit = EVENT_PAGE }: RpcInput<'pipeline.slice'>, blobs: Blobs): SliceDetail | null {
  const row = conn.prepare(SLICE).get(sliceId) as SliceRow | undefined;
  if (!row) return null;
  const run = conn.prepare(LATEST_RUN).get(sliceId) as LatestRun | undefined;
  const latest = run?.id ?? null;
  const tasks = conn.prepare(TASKS_DONE).all(sliceId) as { position: number }[];
  const { events, more } = eventPage(conn, sliceId, before, limit);
  const checks = sliceChecks(conn, sliceId);
  const attachments = readEffectiveAttachments(conn, sliceId);
  const lanes = latest === null ? [] : (conn.prepare(LANES).all(latest) as { dispatchId: DispatchId; sessionId: SessionId | null }[]);
  const { hold, holdDetail, awaitingSignOff } = projectHold(row);
  const { steps, stepNames, stepOutcomes, loopBack } = latestTrack(conn, row, run, awaitingSignOff);
  return {
    sliceId: row.sliceId, state: row.state, hold, holdDetail, nextRetryAt: row.nextRetryAt,
    workflowSlug: row.workflowSlug, currentStep: row.currentStep,
    ...(stepNames === undefined ? {} : { stepNames }),
    ...(stepOutcomes === undefined ? {} : { stepOutcomes }),
    ...(loopBack === undefined ? {} : { loopBack }),
    ...mergeProgress(conn, row, run),
    steps,
    ...(lanes.length === 0 ? {} : { lanes }),
    checks, evidence: sliceEvidence(conn, sliceId, latest, blobs, checkRunIds), revisions: sliceRevisions(conn, sliceId, checks),
    tasksDone: tasks.map((task) => task.position), ...(attachments.length === 0 ? {} : { attachments }),
    events: events.map((event) => ({ at: event.at, kind: event.kind, detail: eventDetail(event) })), more,
  };
}

/** `sliceDetail` of a slice that must exist. */
function existingSlice(conn: Pick<SqlConnection, 'prepare'>, input: RpcInput<'pipeline.slice'>, blobs: Blobs): SliceDetail {
  const detail = sliceDetail(conn, input, blobs);
  if (detail === null) throw new Error(`No slice ${input.sliceId}`);
  return detail;
}

type CheckRow = { checkId: string; n: number; met: number; proof: string; reason: string | null; ruledBy: string | null; ruledAt: number | null;
  outcome: string | null; command: string | null; ranAt: number | null; step: string | null };
/** A check never ruled stands as its latest check run, else as its stored `met` flag. */
const unruledStatus = (row: CheckRow): Check['status'] =>
  row.outcome === null ? (row.met === 1 ? 'met' : 'unknown') : CHECK_STATUS[resultOf(row.outcome)];

/** Each check as last ruled (by a reviewer or the passing check that proved it), with the reason given; one ruled before rulings were
 * kept stands as its latest check run, by its proof when none ran. */
function sliceChecks(conn: Pick<SqlConnection, 'prepare'>, sliceId: string): Check[] {
  return (conn.prepare(CHECKS).all(sliceId) as CheckRow[]).map((row) => ({
    checkId: row.checkId, n: row.n,
    status: row.ruledAt === null ? unruledStatus(row) : row.met === 1 ? 'met' : 'not-met',
    reason: row.reason, evidence: row.command === null ? [] : [row.command],
    ruledBy: row.ruledBy ?? row.step ?? row.proof, ruledAt: row.ruledAt ?? row.ranAt ?? 0,
  }));
}

/** A review's verdict as a result: approvals pass, the rest fail; one with no verdict stands as it ended. */
const VERDICT_RESULT: Readonly<Record<string, Result>> = {
  approve: 'passed', approve_with_fixes: 'passed', changes_needed: 'failed', needs_decision: 'failed',
};

type Test = { id: number; checkRunId: number; checkId: string | null; outcome: string; command: string; cwd: string; exitCode: number | null; countsKnown: number; passed: number;
  failed: number; at: number; step: string | null; runId: string | null; outputHash: string | null };
/** How much of a failed check's output its evidence shows: the end, where a failure is told. */
const TAIL_CHARS = 2_000;
function testOutput(row: Test, blobs: Blobs): Pick<Evidence, 'text' | 'highlights'> {
  const ended = `${formatCheckLabel(row)}: ${row.exitCode === null ? 'exit code unknown' : `exited ${row.exitCode}`}, ${
    row.countsKnown === 1 ? `${row.passed} passed, ${row.failed} failed` : 'counts unknown'}`;
  if (row.outcome !== FAILED || !blobs || row.outputHash === null) return { text: ended };
  const output = stripAnsi(blobs.read(row.outputHash)).trim();
  return output ? { text: `${ended}\n${output.slice(-TAIL_CHARS)}`, highlights: extractHighlights(output) } : { text: ended };
}

/** A finding line as `verdict` writes it: an optional `[severity]`, a `file` with an optional `:line`, then what is wrong. */
const PLACED_FINDING = /^(?:\[(\w+)\]\s+)?([^\s:]+\.\w+)(?::(\d+))?\s+(\S.*)$/;

/** A review's hunks to read closely: its own callouts, else (deterministically) its findings that name a file, `[must]` ones first, at most 5. */
function lookCloselyOf(looks: string | null, findings: readonly string[] | null): LookClosely[] {
  const own = looks === null ? [] : JSON.parse(looks) as LookClosely[];
  if (own.length > 0) return own;
  const placed = (findings ?? []).flatMap((line) => {
    const [, severity, file, at, note] = PLACED_FINDING.exec(line) ?? [];
    return file === undefined || note === undefined ? [] : [{ must: severity === 'must', item: { file, ...(at === undefined ? {} : { line: Number(at) }), note } }];
  });
  return [...placed.filter((p) => p.must), ...placed.filter((p) => !p.must)].slice(0, MOST_LOOK_CLOSELY).map((p) => p.item);
}

/** The `lookClosely` field of a review's evidence: absent when it has no hunks to show. */
function lookCloselyField(looks: string | null, findings: readonly string[] | null): { lookClosely?: LookClosely[] } {
  const items = lookCloselyOf(looks, findings);
  return items.length > 0 ? { lookClosely: items } : {};
}

/** The slice's newest check runs and reviews, or only the check runs named, newest first; those of its latest run are current. */
function sliceEvidence(conn: Pick<SqlConnection, 'prepare'>, sliceId: string, latest: string | null, blobs: Blobs, checkRunIds?: readonly number[]): Evidence[] {
  type Review = { id: number; verdict: string | null; outcome: string | null; step: string; summary: string | null; findings: string | null; looks: string | null;
    at: number; runId: string };
  const rows = checkRunIds === undefined ? conn.prepare(TESTS).all(sliceId) : conn.prepare(TESTS_NAMED).all(sliceId, JSON.stringify(checkRunIds));
  const tests = (rows as Test[]).map((row): Evidence => ({
    id: row.id, checkId: row.checkId, kind: 'tests', result: resultOf(row.outcome),
    checkRunId: row.checkRunId, ...testOutput(row, blobs), files: [], by: row.step ?? 'tests', at: row.at,
    current: row.runId !== null && row.runId === latest,
  }));
  if (checkRunIds !== undefined) return tests;
  const reviews = (conn.prepare(REVIEWS).all(sliceId) as Review[]).map((row): Evidence => {
    const findings = row.findings === null ? null : JSON.parse(row.findings) as string[];
    return {
    id: row.id, checkId: null, kind: 'review',
    result: row.verdict === null ? resultOf(row.outcome) : VERDICT_RESULT[row.verdict] ?? 'unknown',
    text: [`${row.step}: ${row.verdict === null ? row.outcome ?? 'ended' : REVIEW_OUTCOME[row.verdict] ?? row.verdict}`, text(row.summary)]
      .filter(Boolean).join('\n'),
    files: [], by: row.step, at: row.at, current: row.runId === latest,
    ...(findings === null ? {} : { findings }),
    ...lookCloselyField(row.looks, findings),
    };
  });
  return [...tests, ...reviews].sort((a, b) => b.at - a.at || b.id - a.id).slice(0, EVIDENCE_PAGE);
}

/** The slice's newest runs as revisions, numbered from its first run; the newest is current, its commit the one it landed when it did,
 * its met count the checks as they now stand. An older one counts the checks ruled met while it ran and still met. */
function sliceRevisions(conn: Pick<SqlConnection, 'prepare'>, sliceId: string, checks: readonly Check[]): Revision[] {
  type Row = { id: string; at: number; head: string | null; met: number; verdict: string | null; summary: string | null };
  const rows = conn.prepare(REVISIONS).all(sliceId) as Row[];
  if (rows.length === 0) return [];
  const { n, landedTo } = conn.prepare(RUN_COUNT).get(sliceId) as { n: number; landedTo: string | null };
  const metNow = checks.filter((check) => check.status === 'met').length;
  return rows.map((row, index) => ({
    n: n - index, commit: (index === 0 ? landedTo : null) ?? row.head, at: row.at, met: index === 0 ? metNow : row.met,
    total: checks.length, current: index === 0,
    outcome: row.verdict === null ? null : REVIEW_OUTCOME[row.verdict] ?? null, outcomeText: text(row.summary),
  }));
}

/** Which of a slice's rows a batch of changes touched, by table: its own row, its runs, its runs' dispatches and their worker sessions
 * (a session starts after its dispatch was announced), its check runs, its acceptance checks, its tasks and its milestone.
 * Each a single indexed probe; changes to other slices never reload it. */
const TOUCHES: Readonly<Record<string, string>> = {
  runs: 'SELECT 1 FROM runs WHERE id IN (SELECT value FROM json_each(?1)) AND slice_id = ?2 LIMIT 1',
  step_dispatches: `SELECT 1 FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE d.id IN (SELECT value FROM json_each(?1)) AND r.slice_id = ?2 LIMIT 1`,
  sessions: `SELECT 1 FROM sessions AS s JOIN step_dispatches AS d ON d.id = s.dispatch_id JOIN runs AS r ON r.id = d.run_id
    WHERE s.id IN (SELECT value FROM json_each(?1)) AND r.slice_id = ?2 LIMIT 1`,
  check_runs: 'SELECT 1 FROM check_runs WHERE id IN (SELECT value FROM json_each(?1)) AND slice_id = ?2 LIMIT 1',
  acceptance_checks: 'SELECT 1 FROM acceptance_checks WHERE id IN (SELECT value FROM json_each(?1)) AND slice_id = ?2 LIMIT 1',
  slice_checklist: 'SELECT 1 FROM slice_checklist WHERE id IN (SELECT value FROM json_each(?1)) AND slice_id = ?2 LIMIT 1',
  // A milestone's attachments reach its slices: only the slice's own milestone counts, found by the slice's primary key.
  milestones: 'SELECT 1 FROM slices WHERE id = ?2 AND milestone_id IN (SELECT value FROM json_each(?1)) LIMIT 1',
};

/** The `slice` view: the slice's detail with its first page of events, re-read only when a change touched it. Once the slice is
 * removed it stands as last read, until its watcher lets it go. */
export function sliceSource(conn: Pick<SqlConnection, 'prepare'>, sliceId: SliceId, blobs?: Blobs): ViewSource<SliceDetail> {
  // A slice waiting in the merge queue or a batch check moves with other slices: one ahead leaving the queue (`slices`) or a
  // head starting or ending its batch check (`step_dispatches`). Only then does any such change re-read it.
  const waitsOnOthers = (current: SliceDetail): boolean => current.mergeActivity?.phase === 'queued' || current.mergeActivity?.phase === 'batch_checking';
  const touched = (current: SliceDetail, changes: Changes): boolean => (waitsOnOthers(current) && (changes.has('slices') || changes.has('step_dispatches')))
    || [...changes].some(([table, ids]) => {
      if (table === 'slices') return ids.has(sliceId);
      const sql = TOUCHES[table];
      return sql !== undefined && conn.prepare(sql).get(JSON.stringify([...ids]), sliceId) !== undefined;
    });
  return {
    tables: new Set(['slices', ...Object.keys(TOUCHES)]),
    load: () => existingSlice(conn, { sliceId }, blobs),
    update: (current, changes) => {
      const next = touched(current, changes) ? sliceDetail(conn, { sliceId }, blobs) : null;
      return next === null ? current : same(current, next);
    },
  };
}

/** `next`, or `current` when it shows the same, so an unchanged view is not pushed. Both are bounded in size. */
const same = <V>(current: V, next: V): V => (JSON.stringify(current) === JSON.stringify(next) ? current : next);

type Runs = RpcOutput<'pipeline.runs'>;
type Run = Runs['runs'][number];

/** A run as the owner sees it: the step it is on (its newest dispatch, through the run's dispatch key) and how it stands. */
const RUN_COLUMNS = `SELECT r.id AS runId, r.slice_id AS sliceId, r.lead_session_id AS sessionId,
    (SELECT step_name FROM step_dispatches WHERE run_id = r.id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS step,
    CASE WHEN r.ended_at IS NULL THEN 'running' WHEN r.state = 'completed' THEN 'succeeded' WHEN r.state = 'failed' THEN 'failed' ELSE 'stopped' END AS status,
    r.created_at AS startedAt, r.ended_at AS endedAt FROM runs AS r`;
const NEWEST = 'ORDER BY r.created_at DESC, r.id DESC LIMIT ?';
/** One statement per scope, each seeking its index (`runs_slice`, `runs_session`, `runs_created`) before a run's start time. */
export const RUNS = {
  one: `${RUN_COLUMNS} WHERE r.id = ?`,
  slice: `${RUN_COLUMNS} WHERE r.slice_id = ? AND r.created_at < ? ${NEWEST}`,
  session: `${RUN_COLUMNS} WHERE r.lead_session_id = ? AND r.created_at < ? ${NEWEST}`,
  all: `${RUN_COLUMNS} WHERE r.created_at < ? ${NEWEST}`,
  // Open runs through `runs_open`, kept only while a dispatch is running: as many as there are jobs, however many finished since.
  running: `${RUN_COLUMNS} WHERE r.ended_at IS NULL AND EXISTS (SELECT 1 FROM step_dispatches WHERE run_id = r.id AND ended_at IS NULL)
    ORDER BY r.created_at DESC`,
} as const;

const HANDOFF = `SELECT json_extract(config_json, '$.handoff.kind') AS kind, json_extract(config_json, '$.handoff.tokens') AS tokens,
    json_extract(config_json, '$.handoff.fromStep') AS fromStep, json_extract(config_json, '$.handoff.inlineText') AS inlineText,
    handoff_blob_hash AS hash FROM step_dispatches WHERE id = ?`;

/** The full text step `dispatchId` was handed: inline, else from its blob; empty (no kind) for a step from before handoffs were kept. */
function dispatchHandoff(conn: Pick<SqlConnection, 'prepare'>, blobs: Blobs, dispatchId: DispatchId): RpcOutput<'pipeline.dispatchHandoff'> {
  const row = conn.prepare(HANDOFF).get(dispatchId) as
    { kind: HandoffKind | null; tokens: number | null; fromStep: string | null; inlineText: string | null; hash: string | null } | undefined;
  if (!row) throw new Error(`No dispatch ${dispatchId}`);
  if (row.hash !== null && !blobs) throw new Error('this engine keeps no blobs');
  const text = row.hash !== null && blobs ? blobs.read(row.hash) : row.inlineText ?? '';
  return { dispatchId, kind: row.kind, tokens: row.tokens ?? 0, text, fromStep: row.fromStep };
}

/** Each run with its steps, all read by one batched statement however many runs there are. */
function withSteps(conn: Pick<SqlConnection, 'prepare'>, runs: Run[]): Run[] {
  if (runs.length === 0) return runs;
  type RunStepRow = Omit<StepRow, 'durationMs'> & { runId: string; verdict: ReviewVerdict | null; roundKey: string | null; laneIndex: number | null };
  const rows = conn.prepare(RUNS_STEPS).all(JSON.stringify(runs.map((run) => run.runId))) as unknown as RunStepRow[];
  const placed = annotateParallelDispatches(rows.map(({ runId, name, dispatchId, roundKey, laneIndex }) => ({ runId, stepName: name, dispatchId, roundKey, laneIndex })));
  const byRun = new Map<string, Run['steps']>();
  rows.forEach(({ runId, roundKey: _roundKey, laneIndex: _laneIndex, status, verdict, ...step }, at) => {
    const { round, lane, laneCount } = placed[at]!;
    const shown = { ...step, status: ruledTrackStatus(status, verdict), verdict, round, ...(lane === undefined ? {} : { lane, laneCount }) };
    byRun.set(runId, [...(byRun.get(runId) ?? []), stepOf(shown)]);
  });
  return runs.map((run) => ({ ...run, steps: byRun.get(run.runId) ?? [] }));
}

/** One run, every running one, or a page of a slice's (named first), a chat's or the project's runs, newest first. */
function listRuns(conn: Pick<SqlConnection, 'prepare'>, input: RpcInput<'pipeline.runs'>): Runs {
  if (input.scope === 'one') return { runs: withSteps(conn, conn.prepare(RUNS.one).all(input.runId) as unknown as Run[]), more: false };
  if (input.scope === 'running') return { runs: withSteps(conn, conn.prepare(RUNS.running).all() as unknown as Run[]), more: false };
  const { sliceId, sessionId, before = Number.MAX_SAFE_INTEGER, limit = EVENT_PAGE } = input;
  const page = [before, limit + 1] as const;
  const rows = (sliceId !== undefined ? conn.prepare(RUNS.slice).all(sliceId, ...page)
    : sessionId !== undefined ? conn.prepare(RUNS.session).all(sessionId, ...page)
    : conn.prepare(RUNS.all).all(...page)) as unknown as Run[];
  const total = sliceId === undefined ? undefined : (conn.prepare(SLICE_RUN_COUNT).get(sliceId) as { total: number }).total;
  return { runs: withSteps(conn, rows.slice(0, limit)), more: rows.length > limit, ...(total === undefined ? {} : { total }) };
}

type Releases = RpcOutput<'release.list'>;
type Release = Releases['releases'][number];
type ReleaseStep = Release['steps'][number];

/** A release's extra data, read only when it is JSON (migrated rows may hold anything). */
const releaseData = (path: string): string => `CASE WHEN json_valid(r.data_json) THEN json_extract(r.data_json, '${path}') END`;
// SQLite returns the row containing max(). Fixed-width keys break ties by rowid without sorting the Inbox.
export const LATEST_RELEASE_RUN = `(SELECT n.id FROM runs AS n WHERE n.release_id = r.id
  GROUP BY n.release_id HAVING max(printf('%d%020d%020d', n.ended_at IS NULL, n.created_at, n.rowid)) IS NOT NULL)`;
export const releaseFailureSql = (runId: string): string => `CASE WHEN r.state = 'held' THEN (
  SELECT d.last_error FROM step_dispatches AS d
  WHERE d.run_id = ${runId} AND d.ended_at IS NOT NULL AND d.outcome NOT IN ('succeeded', 'interrupted')
  GROUP BY d.run_id HAVING max(printf('%020d%020d', d.ended_at, d.rowid)) IS NOT NULL) END`;
const RELEASE_COLUMNS = `SELECT r.id AS releaseId, r.milestone_id AS milestoneId, nullif(m.code, '') AS milestoneCode,
    coalesce(m.title, r.title) AS milestoneTitle, nullif(r.version, '') AS version, r.state, r.notes, coalesce(${releaseData('$.notYet')}, 0) AS notYet,
    ${releaseData('$.notYetNote')} AS notYetNote, ${releaseData('$.publishPhase')} AS publishPhase,
    ${releaseData('$.publishDetail')} AS publishDetail,
    ${releaseData('$.publishPlan')} AS publishPlan, ${releaseData('$.publishedImages')} AS publishedImages,
    (r.state IN ('awaiting_gate', 'held') AND ${releaseData('$.publishPlan')} IS NULL
      AND CASE WHEN json_valid(r.target) THEN coalesce(json_array_length(r.target ->> '$.companions') > 0, 0) ELSE 1 END) AS imagesUnchecked,
    ${releaseData('$.baseVersion')} AS baseVersion, ${releaseData('$.notesVersion')} AS notesVersion, ${releaseData('$.notesSource')} AS notesSource, ${releaseData('$.notesModel')} AS notesModel, (SELECT count(*) FROM slices AS p WHERE p.release_id = r.id) AS sliceCount, r.commit_id AS commitId, r.released_at AS releasedAt, r.updated_at AS updatedAt, u.id AS runId, u.pipeline_json AS workflow,
    ${releaseFailureSql('u.id')} AS lastError
  FROM releases AS r LEFT JOIN milestones AS m ON m.id = r.milestone_id
  LEFT JOIN runs AS u ON u.id = ${LATEST_RELEASE_RUN}`;
/** Open releases through `releases_open`, then the newest shipped ones through `releases_recent`. */
export const RELEASES = {
  open: `${RELEASE_COLUMNS} WHERE r.released_at IS NULL ORDER BY r.updated_at DESC`,
  shipped: `${RELEASE_COLUMNS} WHERE r.released_at IS NOT NULL ORDER BY r.released_at DESC, r.id DESC LIMIT ${SHIPPED_PAGE}`,
} as const;
/** The latest attempt at each step of the open release runs, in one batch. */
const RELEASE_ATTEMPTS = `SELECT run_id AS runId, step_name AS name, ${statusSql()} AS status, created_at AS startedAt, max(attempt) AS attempt
  FROM step_dispatches WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id, step_name`;

/** The milestones each listed release (`?`, a JSON array of ids) carries slices of; `released` once every slice of the milestone (on any release) is out. */
const RELEASE_MILESTONES = `SELECT s.release_id AS releaseId, m.id AS milestoneId, nullif(m.code, '') AS code, m.title, count(*) AS sliceCount,
    NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = m.id AND o.state <> 'released') AS released
  FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id WHERE s.release_id IN (SELECT value FROM json_each(?)) GROUP BY s.release_id, m.id ORDER BY m.position`;
/** The standalone quick tasks each listed release (`?`, a JSON array of ids) carries; `+` keeps the read on `slices_release`, never a walk of every quick task. */
const RELEASE_QUICK_TASKS = `SELECT release_id AS releaseId, id AS sliceId, title, state, coalesce(workflow_slug, slice_kind) AS workflowSlug
  FROM slices WHERE release_id IN (SELECT value FROM json_each(?)) AND +milestone_id IS NULL ORDER BY created_at, id`;
/** What the next train would carry: the completed slices on no release that are ready (quick tasks last), then (for their milestones) how far each is. */
const TRAIN = {
  slices: `SELECT s.id AS sliceId, s.milestone_id AS milestoneId, nullif(m.code, '') AS milestoneCode, m.title AS milestoneTitle, s.title, s.landed_to AS commitId
    FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id
    WHERE s.state = 'completed' AND s.release_id IS NULL AND ${readySlice('s')} ORDER BY m.position IS NULL, m.position, s.position, s.created_at, s.id`,
  milestones: `SELECT m.id AS milestoneId, nullif(m.code, '') AS code, m.title,
      count(*) FILTER (WHERE s.state = 'completed' AND s.release_id IS NULL AND ${readySlice('s')}) AS readyCount, count(*) AS totalCount,
      count(*) FILTER (WHERE s.state NOT IN ('completed', 'released') OR (s.state = 'completed' AND NOT (${readySlice('s')}))) = 0 AS complete
    FROM milestones AS m JOIN slices AS s ON s.milestone_id = m.id WHERE m.id IN (SELECT value FROM json_each(?)) GROUP BY m.id ORDER BY m.position`,
  target: 'SELECT target_branch AS targetBranch FROM project_settings WHERE id = 1',
} as const;

/** A release's publish phase as it was recorded; anything else is none. */
const PUBLISH_PHASES = new Set<string>(['build', 'verify', 'git', 'push']);
/** Who wrote a release's notes, as recorded (older rows say `llm`, which is no one of these). */
const NOTES_SOURCES = new Set<string>(['agent', 'deterministic', 'owner']);

type ReleaseRow = Omit<Release, 'notYet' | 'steps' | 'publishPhase' | 'notesSource' | 'milestones' | 'publishPlan' | 'publishedImages' | 'imagesUnchecked'> & {
  notYet: number; imagesUnchecked: number; publishPhase: string | null; notesSource: string | null; runId: string | null; workflow: string | null;
  publishPlan: string | null; publishedImages: string | null;
};
type QuickRow = NonNullable<Release['quickTasks']>[number] & { releaseId: string };
type MilestoneRow = Omit<NonNullable<Release['milestones']>[number], 'released'> & { releaseId: string; released: number };

/** The images a release will push (its plan) and those it pushed, as stored; each is left out when it is not JSON, which only a hand-edited row can be. */
function publishedOf(plan: string | null, images: string | null): Pick<Release, 'publishPlan' | 'publishedImages'> {
  const parse = <T>(json: string | null): T | undefined => {
    try {
      return json === null ? undefined : JSON.parse(json) as T;
    } catch {
      return undefined;
    }
  };
  const publishPlan = parse<NonNullable<Release['publishPlan']>>(plan);
  const publishedImages = parse<NonNullable<Release['publishedImages']>>(images);
  return { ...(publishPlan ? { publishPlan } : {}), ...(publishedImages ? { publishedImages } : {}) };
}

/** The `train` of the `releases` view. */
function readTrain(conn: Pick<SqlConnection, 'prepare'>): NonNullable<Releases['train']> {
  const slices = conn.prepare(TRAIN.slices).all() as unknown as NonNullable<Releases['train']>['slices'];
  const ids = [...new Set(slices.flatMap((slice) => (slice.milestoneId === null ? [] : [slice.milestoneId])))];
  const milestones = ids.length === 0 ? [] : (conn.prepare(TRAIN.milestones).all(JSON.stringify(ids)) as unknown as { complete: number }[])
    .map((row) => ({ ...row, complete: row.complete === 1 }));
  const { targetBranch } = conn.prepare(TRAIN.target).get() as { targetBranch: string | null };
  return { targetBranch, slices, milestones: milestones as unknown as NonNullable<Releases['train']>['milestones'] };
}

/** The `releases` view (what `release.list` answers): open releases, then the newest shipped ones, at most four reads. */
export function releasesSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<Releases> {
  const load = (): Releases => {
    const rows = [...conn.prepare(RELEASES.open).all(), ...conn.prepare(RELEASES.shipped).all()] as unknown as ReleaseRow[];
    const runIds = rows.flatMap((row) => (row.runId === null ? [] : [row.runId]));
    const attempts = runIds.length === 0 ? [] : conn.prepare(RELEASE_ATTEMPTS).all(JSON.stringify(runIds)) as ({ runId: string; name: string } & Attempt)[];
    const releaseIds = rows.map((row) => row.releaseId);
    const tags = new Map<string, NonNullable<Release['milestones']>>();
    if (releaseIds.length > 0) {
      for (const { releaseId, released, ...tag } of conn.prepare(RELEASE_MILESTONES).all(JSON.stringify(releaseIds)) as unknown as MilestoneRow[]) {
        tags.set(releaseId, [...(tags.get(releaseId) ?? []), { ...tag, released: released === 1 }]);
      }
    }
    const quick = new Map<string, Required<Pick<Release, 'quickTasks'>>>();
    if (releaseIds.length > 0) {
      for (const { releaseId, ...task } of conn.prepare(RELEASE_QUICK_TASKS).all(JSON.stringify(releaseIds)) as unknown as QuickRow[]) {
        quick.set(releaseId, { quickTasks: [...(quick.get(releaseId)?.quickTasks ?? []), task] });
      }
    }
    const byRun = new Map<string, Map<string, Attempt>>();
    for (const { runId, name, status, startedAt } of attempts) byRun.set(runId, (byRun.get(runId) ?? new Map<string, Attempt>()).set(name, { status, startedAt }));
    // `releases.state` is the one truth (migration 014 healed every v2 state): it is shown as it is stored.
    return { train: readTrain(conn), releases: rows.map(({ runId, workflow, publishPhase, notesSource, publishPlan, publishedImages, imagesUnchecked, baseVersion, notesVersion, ...row }) => {
      const steps = workflow === null ? [] : releaseSteps(JSON.parse(workflow) as Workflow, byRun.get(runId ?? '') ?? new Map(), row.state);
      const phase = publishPhase !== null && PUBLISH_PHASES.has(publishPhase) ? publishPhase as NonNullable<Release['publishPhase']> : null;
      const milestones = tags.get(row.releaseId) ?? [];
      return {
        ...row, notYet: row.notYet === 1, publishPhase: phase, steps, milestones, ...publishedOf(publishPlan, publishedImages),
        ...quick.get(row.releaseId),
        ...(imagesUnchecked === 1 ? { imagesUnchecked: true } : {}),
        ...(baseVersion ? { baseVersion } : {}),
        ...(notesVersion ? { notesVersion } : {}),
        notesSource: notesSource !== null && NOTES_SOURCES.has(notesSource) ? notesSource as NonNullable<Release['notesSource']> : null,
      };
    }) };
  };
  // A new release arrives as a `releases` change; a slice change moves the train and a release's slice count, and the target branch
  // sits in the settings; a milestone change matters only to a release or the train shown.
  const shown = ({ releases, train }: Releases, changes: Changes): boolean => changes.has('releases') || changes.has('slices') || changes.has('project_settings')
    || [...(changes.get('milestones') ?? [])].some((id) => releases.some((release) => release.milestones?.some((tag) => tag.milestoneId === id) || release.milestoneId === id)
      || train?.milestones.some((tag) => tag.milestoneId === id));
  return { tables: new Set(['releases', 'milestones', 'slices', 'project_settings']), load, update: (current, changes) => (shown(current, changes) ? same(current, load()) : current) };
}

/** A step's latest attempt: how it stands and when it began. */
type Attempt = { readonly status: string; readonly startedAt: number };

/** Each enabled step of the release's workflow: as its latest attempt stands, the gate it waits at, or still to come. */
function releaseSteps(workflow: Workflow, attempts: ReadonlyMap<string, Attempt>, state: Release['state']): ReleaseStep[] {
  let waiting = state === 'awaiting_gate';
  return workflow.steps.filter((step) => step.enabled).map((step) => {
    const attempt = attempts.get(step.step_name);
    if (attempt !== undefined) return { name: step.step_name, type: step.step_type, status: dispatchStatus(attempt.status), startedAt: attempt.startedAt };
    const atGate = waiting && step.step_type === 'gate';
    if (atGate) waiting = false;
    return { name: step.step_name, type: step.step_type, status: atGate ? 'waiting' : 'pending' };
  });
}

/** An attempt's standing; one a restart interrupted is to be run again. */
const dispatchStatus = (status: string): ReleaseStep['status'] =>
  status === 'running' || status === 'succeeded' ? status : status === 'interrupted' ? 'pending' : 'failed';
