// The rail reads running and held slices and the first 50 queued in one indexed statement.
// Live codes count preceding siblings within their milestone. A change to an unseen sibling can renumber a visible
// slice, so recheck ranks on slice changes and reuse unchanged lists to avoid redundant patches. A second
// statement reads the Playbook runs (every open one and the 4 last finished, from their chat cards), and runs again only
// when one of those runs or cards changed (or a dispatch of an open one, or a shown run's Prototype), or a thinking run was added. A view asked for
// a `runId` reads that run with them, however old. A dispatch of an
// active slice's run (its route stamped, say) re-reads the slices; a commit with no dispatch of a shown run costs none.
// The releases at their gate are a statement of their own, read again when a release or a shown one's milestone changes.
// So are the open A/B tests (their cards, off `runs`, and their trials' sessions), read again only when one of their runs
// changes or one of their trials opens a session.
import { isDeepStrictEqual } from 'node:util';
import { enabledSteps, MERGE_REPAIR_STEP_NAMES, stepOutputOf, type AbTestCard, type LifecycleState, type MilestoneId, type ReviewVerdict, type SliceId, type ViewPatch, type Workflow } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { Changes, ViewSource } from './hub';
import { keptIn } from '../pipeline/kept-records';
import { keepsRecords, lanesOf, parkedStepName, roundOf, shownAttemptOf, stepStatusOf } from '../pipeline/playbook-steps';
import { REPLAN } from '../pipeline/policy';
import { LIST_HOLD_COLUMNS, listHold, RUNTIME_JOIN, type ProjectedHoldColumns } from './plan';
import { mergeProgressOf, projectTrack } from './track';

type WorkRail = Extract<ViewPatch['view'], { name: 'workRail' }>['value'];
type RailSlice = WorkRail['active'][number];
type RailPlaybook = WorkRail['playbooks'][number];
type RailStep = RailPlaybook['steps'][number];
type RailGate = WorkRail['gates'][number];
type RailArchitecture = NonNullable<WorkRail['architecture']>;
type RailAbTest = NonNullable<WorkRail['abTests']>[number];

const QUEUED_SHOWN = 50;
const FINISHED_PLAYBOOKS_SHOWN = 4;

// WorkBoard numbers all siblings in plan order, including slices outside this view.
export const RANK = `(SELECT count(*) FROM slices AS sibling WHERE sibling.milestone_id = s.milestone_id
    AND (sibling.position, sibling.id) <= (s.position, s.id))`;
// Older budget holds recorded the cap only in the runner's lastError.
const COLUMNS = `s.id AS sliceId, s.milestone_id AS milestoneId, m.code AS milestoneCode, m.title AS milestoneTitle,
    CASE WHEN m.code IS NOT NULL AND s.state IN ('active', 'planned', 'queued') THEN m.code || '-' || ${RANK} END AS sliceCode, s.title, s.state,
    ${LIST_HOLD_COLUMNS}, s.current_step AS currentStep, coalesce(s.workflow_slug, s.slice_kind) AS workflowSlug,
    CASE WHEN s.hold_code = 'escalation_exhausted' THEN coalesce(
      json_extract(s.hold_detail_json, '$.budgetCapReached'),
      json_extract(s.hold_detail_json, '$.lastError') GLOB 'Budget cap [0-9]* reached: spent [0-9]*'
    ) END AS budgetCapReached,
    s.queued_seq AS queuedSeq, s.updated_at AS updatedAt`;
/** A merged review verdict can be on a different dispatch in the latest attempt's round. */
export const trackVerdict = (run: string, step: string, round: string, verdict: string) => `coalesce(
  CASE WHEN ${round} IS NOT NULL THEN (
    SELECT ruling.verdict FROM step_dispatches AS ruling
    WHERE ruling.run_id = ${run} AND ruling.step_name = ${step}
      AND json_extract(ruling.config_json, '$.round') = ${round} AND json_extract(ruling.config_json, '$.merged') = 1
    LIMIT 1
  ) END, ${verdict})`;

/** Replan closes its run. Follow the runtime's dispatch pointer, never the slice's run history. */
export const carriedReplan = (run: string, dispatch: string) => `SELECT recovery.id FROM step_dispatches AS recovery
  WHERE recovery.id = ${dispatch} AND recovery.run_id <> ${run}
    AND recovery.ended_at IS NOT NULL AND recovery.outcome = 'succeeded'`;

/** Event ids order returns even within one clock tick. A gate has no dispatch and Replan starts a new run. */
export const returnOrigin = (run: string) => `SELECT CASE e.kind
    WHEN 'gate_changes_requested' THEN json_extract(e.data_json, '$.from')
    WHEN 'replanned' THEN '${REPLAN}'
    ELSE d.step_name END
  FROM pipeline_events AS e
  LEFT JOIN step_dispatches AS d ON e.kind = 'dispatch' AND d.id = e.dispatch_id
  WHERE e.run_id = ${run} AND (
    (d.step_type = 'repair' AND d.outcome = 'succeeded')
    OR e.kind = 'replanned'
    OR (e.kind = 'gate_changes_requested' AND json_valid(e.data_json) AND NOT EXISTS (
      SELECT 1 FROM pipeline_events AS entered WHERE entered.run_id = e.run_id AND entered.id > e.id AND entered.kind = 'gate'
        AND (entered.data_json IS NULL OR json_extract(entered.data_json, '$.step') = json_extract(e.data_json, '$.from'))
    )))
  ORDER BY e.id DESC LIMIT 1`;

const MERGE_REPAIR_LIST = MERGE_REPAIR_STEP_NAMES.map((name) => `'${name}'`).join(', ');
/** Whether a merge repair (any of `MERGE_REPAIR_STEP_NAMES`, as the runner reads it) of `run` since its latest review strayed out of scope (`repair_scope_warning`). */
export const recoveryScopeWarnedSql = (run: string) => `EXISTS (SELECT 1 FROM step_dispatches AS sr JOIN pipeline_events AS se ON se.dispatch_id = sr.id
    WHERE sr.run_id = ${run} AND sr.step_name IN (${MERGE_REPAIR_LIST}) AND se.kind = 'repair_scope_warning'
      AND sr.rowid > (SELECT coalesce(max(sv.rowid), 0) FROM step_dispatches AS sv WHERE sv.run_id = ${run} AND sv.step_type = 'review'))`;

/**
 * An active slice's run, its running dispatch (the run's newest unended one, by `step_dispatches_active`) and its run's
 * workflow snapshot, by primary keys. The unique dispatch key supplies the latest attempt per step of that run.
 * During retry backoff the dispatch has closed, but its start still anchors the current step's elapsed time.
 * A dual review's merged verdict can be on a different dispatch in that attempt's round.
 * Its lanes run at once, so `waitingFor` reads every open dispatch of the run: it stays until the last queued lane is through.
 * `runStartedAt` is the order's fixed key: the run's start, which no step change moves; a slice with no run yet keeps its last update.
 * The other arms carry NULLs. A change to one of that run's dispatches re-reads these.
 */
const LIVE_COLUMNS = `pr.run_id AS liveRunId, coalesce(lr.created_at, s.updated_at) AS runStartedAt, d.runner_kind AS activeRunner, d.model_id AS activeModel, d.effort AS activeEffort, d.worker_id AS activeWorkerId,
    (SELECT json_extract(w.config_json, '$.waitingFor') FROM step_dispatches AS w WHERE w.run_id = pr.run_id AND w.ended_at IS NULL
      AND json_extract(w.config_json, '$.waitingFor') IS NOT NULL LIMIT 1) AS waitingFor,
    coalesce(d.created_at, CASE WHEN pr.next_retry_at IS NOT NULL THEN (
      SELECT created_at FROM step_dispatches WHERE run_id = pr.run_id AND step_name = s.current_step
      ORDER BY attempt DESC LIMIT 1
    ) END) AS stepStartedAt,
    lr.pipeline_json AS pipeline,
    CASE WHEN pr.merge_queue_seq IS NOT NULL THEN (SELECT count(*) FROM pipeline_runtime AS ahead WHERE ahead.merge_queue_seq < pr.merge_queue_seq) END AS mergeAhead,
    json_extract(d.config_json, '$.mergePhase') AS mergePhase, json_extract(d.config_json, '$.mergeCheck.slices') AS mergeSlices,
    (${returnOrigin('pr.run_id')}) AS origin,
    (${recoveryScopeWarnedSql('pr.run_id')}) AS scopeWarned,
    (SELECT json_group_object(step, json_array(outcome, resolvedVerdict, elapsedMs)) FROM (
      SELECT a.step_name AS step, CASE WHEN a.ended_at IS NOT NULL THEN coalesce(a.outcome, a.state) END AS outcome,
        CASE WHEN a.ended_at IS NOT NULL THEN max(0, a.ended_at - a.created_at) END AS elapsedMs,
        ${trackVerdict('a.run_id', 'a.step_name', "json_extract(a.config_json, '$.round')", 'a.verdict')} AS resolvedVerdict,
        max(a.attempt)
      FROM step_dispatches AS a WHERE a.run_id = pr.run_id GROUP BY a.step_name
      UNION ALL
      SELECT step_name, outcome, max(0, ended_at - created_at) AS elapsedMs, verdict AS resolvedVerdict, attempt
      FROM step_dispatches WHERE id = (${carriedReplan('pr.run_id', 'pr.replan_dispatch_id')})
    )) AS attempts`;
const NO_LIVE = 'NULL AS liveRunId, NULL AS runStartedAt, NULL AS activeRunner, NULL AS activeModel, NULL AS activeEffort, NULL AS activeWorkerId, NULL AS waitingFor, NULL AS stepStartedAt, NULL AS pipeline, NULL AS mergeAhead, NULL AS mergePhase, NULL AS mergeSlices, NULL AS origin, 0 AS scopeWarned, NULL AS attempts';
const LIVE_JOIN = `LEFT JOIN step_dispatches AS d ON d.id = (SELECT id FROM step_dispatches WHERE run_id = pr.run_id AND ended_at IS NULL
      ORDER BY updated_at DESC LIMIT 1)
    LEFT JOIN runs AS lr ON lr.id = pr.run_id`;
const FROM = `FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id ${RUNTIME_JOIN}`;
/**
 * Each arm seeks its own index: `slices_active` for running and held slices and `slices_queued_order` for the queue. The
 * arms' orders are applied in code, as a compound select keeps no order across them.
 */
const LOAD = `SELECT * FROM (SELECT 0 AS arm, ${COLUMNS}, ${LIVE_COLUMNS} ${FROM} ${LIVE_JOIN}
    WHERE s.state = 'active' OR (s.hold_code IS NOT NULL AND s.state IN ('planned', 'queued')))
  UNION ALL SELECT * FROM (SELECT 1 AS arm, ${COLUMNS}, ${NO_LIVE} ${FROM}
    WHERE s.state = 'queued' AND s.hold_code IS NULL ORDER BY s.queued_seq, s.updated_at LIMIT ${QUEUED_SHOWN})`;
/** The whole queue's size, read (from `slices_queued_order` alone) only when the listed part is full. */
const QUEUED_TOTAL = "SELECT count(*) AS total FROM slices WHERE state = 'queued' AND hold_code IS NULL";
/** Whether any changed slice could appear: one primary-key lookup per changed id. */
const PROBE = `SELECT 1 FROM slices AS s WHERE s.id IN (SELECT value FROM json_each(?))
  AND (s.state IN ('active', 'queued') OR (s.state = 'planned' AND s.hold_code IS NOT NULL)) LIMIT 1`;

const PLAYBOOK_COLUMNS = `r.id AS runId, r.trigger_id AS triggerId, r.objective, r.pipeline_json AS pipeline, json_extract(r.pipeline_json, '$.cause') AS cause, r.state, r.ended_at AS endedAt, r.created_at AS createdAt,
    r.updated_at AS updatedAt, i.id AS itemId, i.payload_json AS payload,
    ws.session_id AS prototypeId, ps.title AS prototypeTitle, wt.branch AS prototypeBranch`;
/**
 * A run's progress card in the chat it was started from, by that chat's `(session_id, item_key)` key; none once the chat is gone.
 * A chat that is a Prototype adds its title and branch, each by primary key.
 */
const PLAYBOOK_FROM = `FROM runs AS r %INDEX% LEFT JOIN items AS i ON i.session_id = r.lead_session_id AND i.item_key = 'playbook:' || r.id
  LEFT JOIN worktree_sessions AS ws ON ws.session_id = r.lead_session_id LEFT JOIN sessions AS ps ON ps.id = ws.session_id
  LEFT JOIN worktrees AS wt ON wt.id = 'pair-' || ws.session_id`;
const PLAYBOOK = "r.slice_id IS NULL AND r.workflow_kind = 'thinking'";
/**
 * The open Playbook runs through `runs_open`, and the 4 last finished through `runs_playbook_recent` (newest started first,
 * stopping at the LIMIT, over finished Playbook runs only: no slice's run is stepped over, nothing sorted). That partial
 * index holds only rows matching its predicate, so `PLAYBOOK` below spells it exactly. The arms' orders are applied in code.
 */
const PLAYBOOKS = `SELECT * FROM (SELECT 0 AS arm, ${PLAYBOOK_COLUMNS} ${PLAYBOOK_FROM.replace('%INDEX%', 'INDEXED BY runs_open')}
    WHERE r.ended_at IS NULL AND ${PLAYBOOK})
  UNION ALL SELECT * FROM (SELECT 1 AS arm, ${PLAYBOOK_COLUMNS} ${PLAYBOOK_FROM.replace('%INDEX%', 'INDEXED BY runs_playbook_recent')}
    WHERE r.ended_at IS NOT NULL AND ${PLAYBOOK} ORDER BY r.created_at DESC, r.id DESC LIMIT ${FINISHED_PLAYBOOKS_SHOWN})`;
/** The one Playbook run a view names, by primary key; its `arm` orders nothing. */
const PLAYBOOK_BY_ID = `SELECT 0 AS arm, ${PLAYBOOK_COLUMNS} ${PLAYBOOK_FROM.replace('%INDEX%', '')} WHERE r.id = ? AND ${PLAYBOOK}`;
/** Every dispatch of the shown Playbook runs, oldest first, read by primary-key-bounded `run_id` seeks. */
const DISPATCHES = `SELECT run_id AS runId, step_name AS stepName, outcome, created_at AS startedAt, ended_at AS endedAt,
    runner_kind AS runner, model_id AS model, summary,
    json_extract(config_json, '$.round') AS round, json_extract(config_json, '$.lane') AS lane,
    (SELECT s.id FROM sessions AS s WHERE s.dispatch_id = d.id ORDER BY s.created_at DESC LIMIT 1) AS sessionId
  FROM step_dispatches AS d WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY run_id, d.rowid`;
/** The runs that own the changed dispatches, by primary-key lookups. */
const DISPATCH_RUNS = `SELECT DISTINCT run_id AS runId FROM step_dispatches WHERE id IN (SELECT value FROM json_each(?))`;
/** Whether any changed run is a Playbook run: one primary-key lookup per changed id. */
const PROBE_RUNS = `SELECT 1 FROM runs AS r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${PLAYBOOK} LIMIT 1`;

/** The open releases waiting at their gate, through `releases_open`: a cost that does not grow with shipped history. */
const GATES = `SELECT g.id AS releaseId, g.milestone_id AS milestoneId, nullif(m.code, '') AS milestoneCode,
    coalesce(m.title, g.title) AS milestoneTitle, nullif(g.version, '') AS version, g.updated_at AS updatedAt
  FROM releases AS g INDEXED BY releases_open LEFT JOIN milestones AS m ON m.id = g.milestone_id
  WHERE g.released_at IS NULL AND g.state = 'awaiting_gate' ORDER BY g.updated_at DESC`;

/** An A/B test is a delivery run of no slice and no release; its whole card is kept on the run. */
const AB_TEST = "r.slice_id IS NULL AND r.release_id IS NULL AND r.workflow_kind = 'delivery'";
/** The open A/B runs, newest first, through `runs_open`, each with every session its dispatches opened (by run, then by dispatch). */
const AB_TESTS = `SELECT r.created_at AS startedAt, json_extract(r.pipeline_json, '$.card') AS card,
    (SELECT json_group_array(s.id) FROM step_dispatches AS d CROSS JOIN sessions AS s ON s.dispatch_id = d.id WHERE d.run_id = r.id) AS sessionIds
  FROM runs AS r INDEXED BY runs_open
  WHERE r.ended_at IS NULL AND ${AB_TEST} AND json_extract(r.pipeline_json, '$.card') IS NOT NULL ORDER BY r.created_at DESC`;
/** Whether any changed run is an A/B run: one primary-key lookup per changed id. */
const PROBE_AB_TESTS = `SELECT 1 FROM runs AS r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${AB_TEST} LIMIT 1`;
/** The runs whose dispatches opened the changed sessions, by primary-key lookups. */
const SESSION_RUNS = `SELECT DISTINCT d.run_id AS runId FROM sessions AS s CROSS JOIN step_dispatches AS d ON d.id = s.dispatch_id
  WHERE s.id IN (SELECT value FROM json_each(?))`;

/** What the rail shows of an A/B test's stored card: its progress and the trial now running. */
function abTestOf({ startedAt, card, sessionIds }: { readonly startedAt: number; readonly card: string; readonly sessionIds: string }): RailAbTest {
  const { runId, workflowSlug, workflowTitle, stepName, challenger, trials } = JSON.parse(card) as AbTestCard;
  const current = trials.find((trial) => trial.status === 'running');
  const ended = trials.filter((trial) => trial.status !== 'pending' && trial.status !== 'running');
  const passed = ended.filter((trial) => trial.challenger?.passed).length;
  return {
    runId, workflowSlug, workflowTitle, stepName, challenger,
    completedTrials: ended.length, totalTrials: trials.length, passedTrials: passed, failedTrials: ended.length - passed,
    currentTrialTitle: current?.title ?? null, currentTrialStartedAt: current?.startedAt ?? null, currentSessionId: current?.challenger?.sessionId ?? null,
    sessionIds: JSON.parse(sessionIds) as RailAbTest['sessionIds'], startedAt,
  };
}

interface GateRow extends RailGate {
  readonly milestoneId: string | null;
}

interface PlaybookRow {
  readonly arm: 0 | 1;
  readonly runId: RailPlaybook['runId'];
  readonly triggerId: NonNullable<RailPlaybook['triggerId']> | null;
  readonly objective: string;
  readonly pipeline: string;
  readonly cause: RailPlaybook['cause'] | null;
  readonly state: string;
  readonly endedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly itemId: number | null;
  readonly payload: string | null;
  readonly prototypeId: NonNullable<RailPlaybook['prototype']>['sessionId'] | null;
  readonly prototypeTitle: string | null;
  readonly prototypeBranch: string | null;
}

interface DispatchRow {
  readonly runId: string;
  readonly stepName: string;
  readonly outcome: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly runner: string | null;
  readonly model: string | null;
  readonly summary: string | null;
  readonly sessionId: RailStep['sessionId'];
  readonly round: string | null;
  readonly lane: number | null;
}

interface RailRow extends ProjectedHoldColumns {
  readonly arm: 0 | 1;
  readonly sliceId: SliceId;
  readonly milestoneId: MilestoneId | null;
  readonly milestoneCode: string | null;
  readonly milestoneTitle: string | null;
  readonly title: string;
  readonly state: LifecycleState;
  readonly currentStep: string | null;
  readonly workflowSlug: string;
  readonly queuedSeq: number | null;
  readonly budgetCapReached: number | null;
  readonly updatedAt: number;
  readonly liveRunId: string | null;
  readonly runStartedAt: number | null;
  readonly activeRunner: string | null;
  readonly sliceCode: string | null;
  readonly activeEffort: string | null;
  readonly activeWorkerId: string | null;
  readonly waitingFor: RailSlice['waitingFor'] | null;
  readonly activeModel: string | null;
  readonly stepStartedAt: number | null;
  readonly pipeline: string | null;
  readonly mergeAhead: number | null;
  readonly mergePhase: string | null;
  readonly mergeSlices: string | null;
  readonly origin: string | null;
  readonly scopeWarned: number;
  readonly attempts: string | null;
}

/**
 * A row's arm, the slice it shows and the run it shows live: its stored columns pass through untouched, but for its hold
 * columns, folded into one hold, and its live columns, kept only when known.
 */
const railEntry = (row: RailRow, followers: ReadonlyMap<string, number>): readonly [RailRow['arm'], RailSlice, string | null] => {
  // The hold's stored columns fold into `fields`; the rest of the shown columns pass through as they are.
  const { arm, unifiedCode, holdMessage, holdSince, holdDetailJson, holdRunId, revision, checkedTip, budgetCapReached, liveRunId, runStartedAt, sliceCode, activeEffort, activeRunner, activeModel, activeWorkerId, waitingFor, stepStartedAt, pipeline, mergeAhead, mergePhase, mergeSlices, origin, scopeWarned, attempts, ...shown } = row;
  const { fields, awaitingSignOff } = listHold({ ...shown, unifiedCode, holdMessage, holdSince, holdDetailJson, holdRunId, revision, checkedTip });
  const { hold } = fields;
  return [arm, { ...shown, ...fields,
    ...(budgetCapReached === null ? {} : { budgetCapReached: Boolean(budgetCapReached) }),
    ...(runStartedAt === null ? {} : { runStartedAt }), ...(sliceCode ? { sliceCode } : {}), ...(activeEffort ? { activeEffort } : {}),
    ...(activeRunner ? { activeRunner } : {}), ...(activeModel ? { activeModel } : {}), ...(activeWorkerId ? { activeWorkerId } : {}), ...(waitingFor ? { waitingFor } : {}),
    ...(stepStartedAt === null ? {} : { stepStartedAt }), ...trackOf(pipeline, attempts, shown.currentStep, origin, scopeWarned === 1, hold?.code === 'stopped',
      awaitingSignOff),
    ...mergeOf({ mergeAhead, mergePhase, mergeSlices, pipeline, currentStep: shown.currentStep, waitingFor, sliceId: shown.sliceId }, hold !== null, followers) }, liveRunId];
};

const mergeOf = (row: Pick<RailRow, 'mergeAhead' | 'mergePhase' | 'mergeSlices' | 'pipeline' | 'currentStep' | 'waitingFor' | 'sliceId'>, held: boolean, followers: ReadonlyMap<string, number>) => mergeProgressOf({
  pipeline: row.pipeline, currentStep: row.currentStep, held, waitingForTestSlot: row.waitingFor === 'test_slot', ahead: row.mergeAhead, phase: row.mergePhase,
  batch: batchOf(row.mergeSlices), followerOf: followers.get(row.sliceId) ?? null,
});

const batchOf = (json: string | null): string[] | null => (json === null ? null : JSON.parse(json) as string[]);

/** Each slice waiting in an active head's batch check, with the size of that batch; the head itself reads its own dispatch. */
function followersOf(rows: readonly RailRow[]): ReadonlyMap<string, number> {
  const followers = new Map<string, number>();
  for (const row of rows) {
    // A head past its batch check (landing, pushing) keeps `mergeCheck.slices`, but its followers no longer wait in a check.
    if (row.mergePhase !== 'batch_checking') continue;
    const batch = batchOf(row.mergeSlices) ?? [];
    for (const id of batch) if (id !== row.sliceId) followers.set(id, batch.length);
  }
  return followers;
}

function trackOf(pipeline: string | null, attemptsJson: string | null, currentStep: string | null, origin: string | null, scopeWarned: boolean, stopped: boolean, awaitingSignOff: boolean): Partial<RailSlice> {
  const raw = attemptsJson === null ? {} : JSON.parse(attemptsJson) as Record<string, [string | null, ReviewVerdict | null, number | null]>;
  const attempts = Object.fromEntries(Object.entries(raw).map(([step, [outcome, verdict, elapsedMs]]) => [step, { outcome, verdict, elapsedMs }]));
  const { stepNames, stepOutcomes, stepDurationsMs, stepTypes, stepIndex, stepTotal, loopBack } = projectTrack({
    pipeline, attempts, currentStep, origin, scopeWarned, stopped, awaitingSignOff,
  });
  if (stepNames.length === 0) return {};
  return {
    stepNames, stepOutcomes, stepDurationsMs, stepTypes,
    ...(stepIndex === undefined ? {} : { stepIndex, stepTotal }),
    ...(loopBack === undefined ? {} : { loopBack }),
  };
}

// Ties break by id in code-point order, as SQLite's BINARY collation orders them.
const byId = (a: RailSlice, b: RailSlice): number => (a.sliceId < b.sliceId ? -1 : a.sliceId > b.sliceId ? 1 : 0);
type Order = (a: RailSlice, b: RailSlice) => number;
/** Each arm's order: running and held by when their run started (a step change never moves one), queued in queue order. */
const ORDERS: readonly [Order, Order] = [
  (a, b) => (a.runStartedAt ?? a.updatedAt) - (b.runStartedAt ?? b.updatedAt) || byId(a, b),
  (a, b) => (a.queuedSeq ?? 0) - (b.queuedSeq ?? 0) || a.updatedAt - b.updatedAt || byId(a, b),
];

/** `next`, or `old` when it lists the same entries, so an unchanged list keeps its identity. */
const keepList = <T>(old: readonly T[], next: T[]): readonly T[] =>
  old.length === next.length && old.every((slice, i) => slice === next[i]) ? old : next;

/** A lane's kept records: none of one the owner sent back. */
const keptBy = (attempt: DispatchRow | undefined) => (keepsRecords(attempt) ? keptIn(attempt?.summary ?? null) : []);

/**
 * A step's shown attempt's (`shownAttemptOf`) runner, model and summary, each only when it has one; a parallel round adds
 * every lane with the records it kept.
 */
function attemptMeta(round: readonly DispatchRow[]): Pick<RailStep, 'runner' | 'model' | 'summary' | 'lanes'> {
  const attempt = shownAttemptOf(round);
  const lanes = lanesOf(round)?.map((lane, at) => ({ ...lane, artifacts: keptBy(round[at]) }));
  return {
    ...(attempt?.runner ? { runner: attempt.runner } : {}), ...(attempt?.model ? { model: attempt.model } : {}),
    ...(attempt?.summary ? { summary: attempt.summary } : {}), ...(lanes ? { lanes } : {}),
  };
}

function triggerOf(row: PlaybookRow, source: { initiatedBy?: string }) {
  return row.triggerId || source.initiatedBy === 'trigger' ? { triggerId: row.triggerId } : {};
}

function prototypeOf({ prototypeId, prototypeTitle, prototypeBranch }: PlaybookRow): Pick<RailPlaybook, 'prototype'> {
  return prototypeId === null ? {} : { prototype: { sessionId: prototypeId, title: prototypeTitle ?? '', branch: prototypeBranch || null } };
}

/**
 * The playbook a run's chat card draws: its own fields, each step as the card has it. The objective is the run's own, whole:
 * the card may have clipped it.
 */
function playbookFromCard(row: PlaybookRow, text: string, dispatches: readonly DispatchRow[]): RailPlaybook {
  const card = JSON.parse(text) as RailPlaybook & { initiatedBy?: string };
  const { runId, workflowSlug, title, state, error, steps } = card;
  return {
    ...(row.cause && { cause: row.cause }), ...triggerOf(row, card), ...prototypeOf(row),
    runId, workflowSlug, title, objective: row.objective, state, error, createdAt: row.createdAt, updatedAt: row.updatedAt,
    steps: steps.map(({ name, type, output, status, sessionId, artifacts, startedAt, endedAt, gateNote }) => (
      { name, type, output, status, sessionId, artifacts, startedAt, endedAt, ...(gateNote === undefined ? {} : { gateNote }),
        ...attemptMeta(roundOf(dispatches, name)) })),
  };
}

/**
 * A run whose card is gone (its chat ended, or none was open) from `runs` and its dispatches: each enabled step of its
 * snapshot as its latest attempt left it, with that attempt's session and the records its summary names (none of an
 * attempt sent back by the owner).
 */
function playbookFromRun(row: PlaybookRow, dispatches: readonly DispatchRow[]): RailPlaybook {
  const workflow = JSON.parse(row.pipeline) as Workflow & { initiatedBy?: string };
  const open = row.endedAt === null;
  const steps = enabledSteps(workflow);
  const parked = parkedStepName(row, steps.map((step) => step.step_name), dispatches);
  const shown = steps.map((step): RailStep => {
    const round = roundOf(dispatches, step.step_name);
    const attempt = round.at(-1);
    // A round's step reads every lane's kept records, as a trigger's run history does.
    return {
      name: step.step_name, type: step.step_type, output: stepOutputOf(step), status: stepStatusOf(round, row, step.step_name === parked),
      sessionId: shownAttemptOf(round)?.sessionId ?? null, artifacts: round.flatMap(keptBy), startedAt: attempt?.startedAt ?? null, endedAt: attempt?.endedAt ?? null, ...attemptMeta(round),
    };
  });
  const state = open ? (row.state === 'awaiting_gate' ? 'awaiting_gate' : 'running') : (row.state as RailPlaybook['state']);
  const error = state === 'failed' ? dispatches.findLast((each) => each.outcome === 'failed')?.summary ?? null : null;
  return { ...(row.cause && { cause: row.cause }), ...triggerOf(row, workflow), ...prototypeOf(row),
    runId: row.runId, workflowSlug: workflow.slug, title: workflow.title, objective: row.objective, state, error, createdAt: row.createdAt, updatedAt: row.updatedAt, steps: shown };
}

/** Open runs first, each group newest started first. */
const byPlaybookOrder = (a: PlaybookRow, b: PlaybookRow): number => a.arm - b.arm || b.createdAt - a.createdAt || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0);

/** The slice lists of `value` as they stand, with the queue's size. */
const keptSlices = ({ active, queued, queuedTotal }: WorkRail): Pick<WorkRail, 'active' | 'queued' | 'queuedTotal'> => ({ active, queued, queuedTotal: queuedTotal ?? queued.length });

/** The playbooks and named run of `value` as they stand; `run` only when the view names one. */
const keptPlaybooks = ({ playbooks, run }: WorkRail): Pick<WorkRail, 'playbooks' | 'run'> => ({ playbooks, ...(run === undefined ? {} : { run }) });

/** `architecture` answers the Architecture review under way, from memory; `runId` names a run to show as `run`. */
export function workRailSource(conn: Pick<SqlConnection, 'prepare'>, architecture?: () => RailArchitecture | null, runId?: RailPlaybook['runId']): ViewSource<WorkRail> {
  return new WorkRailSource(conn, architecture, runId);
}

class WorkRailSource implements ViewSource<WorkRail> {
  readonly tables: ReadonlySet<string> = new Set(['slices', 'milestones', 'runs', 'items', 'step_dispatches', 'sessions', 'worktree_sessions', 'worktrees', 'releases', 'architecture_stage2_runs']);
  /** The slices and milestones the value shows: a change to one of them always re-reads it. */
  private readonly shownSlices = new Set<string>();
  private readonly shownMilestones = new Set<string>();
  /** The runs and chat cards the playbooks show: a change to one of them always re-reads them. */
  private readonly shownRuns = new Set<string>();
  private readonly shownCards = new Set<string | number>();
  /** The Prototype chats the shown runs name: a change to one's chat, workspace or branch re-reads the playbooks. */
  private readonly shownPrototypes = new Set<string>();
  /** The shown runs still open: a change to one of their dispatches (a step's model, summary or outcome) re-reads them. */
  private readonly openRuns = new Set<string>();
  /** The runs of the slices shown live: a change to one of their dispatches (a step opened, its route stamped) re-reads the slices. */
  private readonly liveRuns = new Set<string>();
  /** The open A/B runs shown: a change to one of them always re-reads them. */
  private readonly shownAbTests = new Set<string>();
  /** The sessions those runs already list: their own later changes re-read nothing. */
  private readonly shownAbSessions = new Set<string>();
  /** The milestones the gates name: a change to one of them re-reads the gates. */
  private readonly gateMilestones = new Set<string>();

  constructor(
    private readonly conn: Pick<SqlConnection, 'prepare'>,
    private readonly architecture?: () => RailArchitecture | null,
    private readonly runId?: RailPlaybook['runId'],
  ) {}

  private hasRanks = false;
  /** Whether the queue is longer than what is listed, so a change to an unlisted slice can still move its total. */
  private queueCut = false;

  load(): WorkRail {
    return this.withArchitecture({ ...this.readSlices(null), ...this.readPlaybooks({ playbooks: [] }), gates: this.readGates([]), abTests: this.readAbTests([]) });
  }

  private withArchitecture(value: WorkRail): WorkRail {
    return this.architecture ? { ...value, architecture: this.architecture() } : value;
  }

  update(current: WorkRail, changes: Changes): WorkRail {
    const next = this.updateStored(current, changes);
    if (!changes.has('architecture_stage2_runs')) return next;
    const live = this.withArchitecture(next);
    return JSON.stringify(live.architecture) === JSON.stringify(next.architecture) ? next : live;
  }

  private updateStored(current: WorkRail, changes: Changes): WorkRail {
    const owners = this.dispatchOwners(changes);
    const slicesTouched = this.slicesTouched(changes, owners);
    const playbooksTouched = this.playbooksTouched(changes, owners);
    const gatesTouched = this.gatesTouched(changes);
    const abTestsTouched = this.abTestsTouched(changes);
    if (!slicesTouched && !playbooksTouched && !gatesTouched && !abTestsTouched) return current;
    const next = {
      ...(slicesTouched ? this.readSlices(current) : keptSlices(current)),
      ...(playbooksTouched ? this.readPlaybooks(current) : keptPlaybooks(current)),
      gates: gatesTouched ? this.readGates(current.gates) : current.gates,
      abTests: abTestsTouched ? this.readAbTests(current.abTests ?? []) : current.abTests ?? [],
    };
    return (Object.keys(next) as (keyof typeof next)[]).every((key) => next[key] === current[key]) ? current : { ...current, ...next };
  }

  /** Whether `changes` touch a shown A/B run, an A/B run not yet shown, or a session newly opened by a shown one. */
  private abTestsTouched(changes: Changes): boolean {
    const runs = [...(changes.get('runs') ?? [])].map(String);
    return runs.some((id) => this.shownAbTests.has(id))
      || (runs.length > 0 && this.conn.prepare(PROBE_AB_TESTS).get(JSON.stringify(runs)) !== undefined)
      || this.abSessionOpened(changes);
  }

  /** A trial's session is stored before its run's card names it; no statement when no A/B test is shown. */
  private abSessionOpened(changes: Changes): boolean {
    if (this.shownAbTests.size === 0) return false;
    const sessions = [...(changes.get('sessions') ?? [])].map(String).filter((id) => !this.shownAbSessions.has(id));
    return sessions.length > 0
      && (this.conn.prepare(SESSION_RUNS).all(JSON.stringify(sessions)) as unknown as { runId: string }[]).some(({ runId }) => this.shownAbTests.has(runId));
  }

  /** Whether `changes` touch a shown slice or milestone, a dispatch of a live slice's run, or a slice that could now be on the rail. */
  private slicesTouched(changes: Changes, owners: readonly string[]): boolean {
    const slices = [...(changes.get('slices') ?? [])].map(String);
    // A moved or deleted sibling can renumber a visible slice even when its old milestone is no longer known.
    return (slices.length > 0 && (this.hasRanks || this.queueCut)) || slices.some((id) => this.shownSlices.has(id))
      || [...(changes.get('milestones') ?? [])].some((id) => this.shownMilestones.has(String(id)))
      || owners.some((runId) => this.liveRuns.has(runId))
      || (slices.length > 0 && this.conn.prepare(PROBE).get(JSON.stringify(slices)) !== undefined);
  }

  /** Whether `changes` touch a shown run or card, a dispatch of a shown open run, or a Playbook run not yet shown. */
  private playbooksTouched(changes: Changes, owners: readonly string[]): boolean {
    const runs = [...(changes.get('runs') ?? [])].map(String);
    return runs.some((id) => this.shownRuns.has(id))
      || [...(changes.get('items') ?? [])].some((id) => this.shownCards.has(id))
      || owners.some((runId) => this.openRuns.has(runId))
      || this.prototypeTouched(changes)
      || (runs.length > 0 && this.conn.prepare(PROBE_RUNS).get(JSON.stringify(runs)) !== undefined);
  }

  private prototypeTouched(changes: Changes): boolean {
    const shown = (table: string, prefix = '') => [...(changes.get(table) ?? [])].some((id) => String(id).startsWith(prefix) && this.shownPrototypes.has(String(id).slice(prefix.length)));
    return shown('sessions') || shown('worktree_sessions') || shown('worktrees', 'pair-');
  }

  /** Whether `changes` touch a release, or a milestone a gate names. */
  private gatesTouched(changes: Changes): boolean {
    return changes.has('releases') || [...(changes.get('milestones') ?? [])].some((id) => this.gateMilestones.has(String(id)));
  }

  /** The runs owning the changed dispatches; no statement when none changed or no shown run (open Playbook or live slice) could own one. */
  private dispatchOwners(changes: Changes): readonly string[] {
    const dispatches = [...(changes.get('step_dispatches') ?? [])].map(String);
    if (dispatches.length === 0 || (this.openRuns.size === 0 && this.liveRuns.size === 0)) return [];
    return (this.conn.prepare(DISPATCH_RUNS).all(JSON.stringify(dispatches)) as unknown as { runId: string }[]).map(({ runId }) => runId);
  }

  /** The slice lists as stored, reusing every slice and list of `old` that shows the same. */
  private readSlices(old: Pick<WorkRail, 'active' | 'queued'> | null): Pick<WorkRail, 'active' | 'queued' | 'queuedTotal'> {
    const rows = this.conn.prepare(LOAD).all() as unknown as RailRow[];
    const was = old ?? { active: [], queued: [] };
    const before = new Map([...was.active, ...was.queued].map((slice) => [slice.sliceId, slice]));
    const arms: [RailSlice[], RailSlice[]] = [[], []];
    this.hasRanks = rows.some(row => row.sliceCode !== null);
    this.shownSlices.clear();
    this.shownMilestones.clear();
    this.liveRuns.clear();
    const followers = followersOf(rows);
    for (const row of rows) {
      const [arm, next, liveRunId] = railEntry(row, followers);
      const kept = before.get(next.sliceId);
      arms[arm].push(kept && isDeepStrictEqual(kept, next) ? kept : next);
      this.shownSlices.add(row.sliceId);
      if (row.milestoneId !== null) this.shownMilestones.add(row.milestoneId);
      if (liveRunId !== null) this.liveRuns.add(liveRunId);
    }
    const [active, queued] = arms;
    return {
      active: keepList(was.active, active.sort(ORDERS[0])),
      queued: keepList(was.queued, queued.sort(ORDERS[1])),
      queuedTotal: this.readQueuedTotal(queued.length),
    };
  }

  private readQueuedTotal(listed: number): number {
    const total = listed < QUEUED_SHOWN ? listed : (this.conn.prepare(QUEUED_TOTAL).get() as { total: number }).total;
    this.queueCut = total > listed;
    return total;
  }

  /** The open A/B tests as stored, keeping `old` itself when they show the same. */
  private readAbTests(old: readonly RailAbTest[]): readonly RailAbTest[] {
    const next = (this.conn.prepare(AB_TESTS).all() as unknown as Parameters<typeof abTestOf>[0][]).map(abTestOf);
    this.shownAbTests.clear();
    this.shownAbSessions.clear();
    for (const { runId, sessionIds } of next) {
      this.shownAbTests.add(runId);
      for (const id of sessionIds) this.shownAbSessions.add(id);
    }
    return JSON.stringify(old) === JSON.stringify(next) ? old : next;
  }

  /** The gates as stored, reusing every one of `old` that shows the same, and the list itself when none changed. */
  private readGates(old: readonly RailGate[]): readonly RailGate[] {
    const rows = this.conn.prepare(GATES).all() as unknown as GateRow[];
    const before = new Map(old.map((gate) => [gate.releaseId, gate]));
    this.gateMilestones.clear();
    const next = rows.map(({ milestoneId, ...gate }) => {
      if (milestoneId !== null) this.gateMilestones.add(milestoneId);
      const kept = before.get(gate.releaseId);
      return kept && isDeepStrictEqual(kept, gate) ? kept : gate;
    });
    return keepList(old, next);
  }

  /** Remembers what the shown runs are drawn from, so a change to any of it re-reads them. */
  private trackPlaybooks(rows: readonly PlaybookRow[]): void {
    this.shownRuns.clear();
    this.shownCards.clear();
    this.openRuns.clear();
    this.shownPrototypes.clear();
    for (const row of rows) {
      this.shownRuns.add(row.runId);
      if (row.itemId !== null) this.shownCards.add(row.itemId);
      if (row.prototypeId !== null) this.shownPrototypes.add(row.prototypeId);
      if (row.endedAt === null) this.openRuns.add(row.runId);
    }
  }

  /**
   * The playbooks as stored, and the named run when the view asks for one, reusing every run of `old` that shows the
   * same, and the list itself when none changed.
   */
  private readPlaybooks({ playbooks: old, run: oldRun }: Pick<WorkRail, 'playbooks' | 'run'>): Pick<WorkRail, 'playbooks' | 'run'> {
    const listed = (this.conn.prepare(PLAYBOOKS).all() as unknown as PlaybookRow[]).sort(byPlaybookOrder);
    const listedNamed = listed.find((row) => row.runId === this.runId);
    const named = listedNamed ?? (this.runId === undefined ? undefined : this.conn.prepare(PLAYBOOK_BY_ID).get(this.runId) as PlaybookRow | undefined);
    const rows = named && !listedNamed ? [...listed, named] : listed;
    this.trackPlaybooks(rows);
    const dispatches = rows.length === 0 ? [] : this.conn.prepare(DISPATCHES).all(JSON.stringify(rows.map((row) => row.runId))) as unknown as DispatchRow[];
    const before = new Map([...old, ...(oldRun ? [oldRun] : [])].map((playbook) => [playbook.runId, playbook]));
    const shown = rows.map((row) => {
      const own = dispatches.filter((each) => each.runId === row.runId);
      const fresh = row.payload === null ? playbookFromRun(row, own) : playbookFromCard(row, (JSON.parse(row.payload) as { text: string }).text, own);
      const kept = before.get(fresh.runId);
      return kept && JSON.stringify(kept) === JSON.stringify(fresh) ? kept : fresh;
    });
    const playbooks = keepList(old, shown.slice(0, listed.length));
    if (this.runId === undefined) return { playbooks };
    return { playbooks, run: shown.find((playbook) => playbook.runId === this.runId) ?? null };
  }
}
