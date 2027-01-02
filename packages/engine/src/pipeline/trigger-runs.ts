// A trigger's run history as its output viewer reads it: its newest runs (through `runs_trigger_created`), each with its
// steps, the records they kept, what it cost and the head of its final report. Read in at most four statements whatever
// the limit, and whole from `runs` + `step_dispatches` when the run's card in Lead's chat is gone (or never was: no Lead
// chat was open). The card, when there is one, adds the records it saw kept and the run's error as it drew it.
import { enabledSteps, playbookCardKey, TRIGGER_RUNS_MAX, type CostSource, type PlaybookFailureCause, type RunId, type SessionId, type TriggerId, type TriggerRunStatus, type Workflow } from '@relay-v3/contract';
import { costSourceOf, type SqlConnection } from '@relay-v3/storage';
import { open } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ReadBlob } from '../views/chat-items';
import { keptIn } from './kept-records';
import { type Artifact, type PlaybookCard } from './playbook-runner';
import { keepsRecords, lanesOf, parkedStepName, roundOf, shownAttemptOf, stepStatusOf, type LaneDetail, type PlaybookStepStatus } from './playbook-steps';

interface TriggerRunStep {
  readonly name: string;
  readonly type: string;
  readonly status: PlaybookStepStatus;
  /** The step session of its latest attempt, whose transcript the viewer opens; null before one starts (and for a `command` step). */
  readonly sessionId: SessionId | null;
  readonly artifacts: readonly Artifact[];
  readonly summary: string | null;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  /** Each lane of a step that ran several models side by side, with its own transcript, summary and kept reports; absent for a single-model step. */
  readonly lanes?: readonly (LaneDetail<SessionId> & { readonly artifacts: readonly Artifact[] })[];
}

interface TriggerRunItem {
  readonly runId: RunId;
  readonly state: TriggerRunStatus;
  readonly createdAt: number;
  readonly endedAt: number | null;
  readonly durationMs: number | null;
  /** Every attempt's cost, retries included. */
  readonly costUsd: number;
  readonly costSource: CostSource;
  readonly unread: boolean;
  readonly steps: readonly TriggerRunStep[];
  readonly cause?: PlaybookFailureCause;
  readonly error: string | null;
  /** The last report its steps kept, in step order (the final synthesis), under the records' `reports/`. */
  readonly reportPath: string | null;
  /** At most REPORT_PREVIEW_MAX_BYTES of that report; null when there is none or it cannot be read. */
  readonly reportMarkdown: string | null;
  readonly reportTruncated: boolean;
}

interface RunRow {
  readonly runId: RunId;
  readonly leadSessionId: string | null;
  readonly state: string;
  readonly pipelineJson: string;
  readonly cause: PlaybookFailureCause | null;
  readonly createdAt: number;
  readonly endedAt: number | null;
}

interface DispatchRow {
  readonly runId: string;
  readonly stepName: string;
  readonly stepType: string;
  readonly outcome: string | null;
  readonly summary: string | null;
  readonly lastError: string | null;
  readonly costUsd: number;
  readonly costSource: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly sessionId: SessionId | null;
  readonly round: string | null;
  readonly lane: number | null;
  readonly runner: string | null;
  readonly model: string | null;
}

const REPORT_PREVIEW_MAX_BYTES = 16_384;
const ENDED = new Set<string>(['completed', 'failed', 'stopped']);

const TRIGGER = 'SELECT last_read_at AS lastReadAt FROM workflow_triggers WHERE id = ?';
const RUNS = `SELECT id AS runId, lead_session_id AS leadSessionId, state, pipeline_json AS pipelineJson, json_extract(pipeline_json, '$.cause') AS cause, created_at AS createdAt, ended_at AS endedAt
  FROM runs WHERE trigger_id = ?1 AND (?2 IS NULL OR created_at < ?2 OR (created_at = ?2 AND id < ?3)) ORDER BY created_at DESC, id DESC LIMIT ?4`;
const RUN_COUNT = 'SELECT count(*) AS total FROM runs WHERE trigger_id = ?';
// Oldest attempt first, so the last row of a step is its latest attempt.
const DISPATCHES = `SELECT sd.run_id AS runId, sd.step_name AS stepName, sd.step_type AS stepType, sd.outcome, sd.summary, sd.last_error AS lastError,
  sd.runner_kind AS runner, sd.model_id AS model, json_extract(sd.config_json, '$.round') AS round, json_extract(sd.config_json, '$.lane') AS lane,
  sd.cost_usd AS costUsd, sd.cost_source AS costSource, sd.created_at AS startedAt, sd.ended_at AS endedAt,
  (SELECT s.id FROM sessions s WHERE s.dispatch_id = sd.id ORDER BY s.created_at DESC LIMIT 1) AS sessionId
  FROM step_dispatches sd WHERE sd.run_id IN (SELECT value FROM json_each(?)) ORDER BY sd.run_id, sd.created_at, sd.attempt`;
const CARDS = `SELECT item_key AS itemKey, payload_json AS payloadJson, (SELECT hash FROM item_blobs WHERE item_id = items.id) AS hash FROM items
  WHERE session_id IN (SELECT value FROM json_each(?1)) AND item_key IN (SELECT value FROM json_each(?2))`;

/** A run's status as a trigger shows it: open is running, whatever its state says, unless it is parked at its gate; null for an ended state no playbook writes. */
export function runStatusOf(state: string, endedAt: number | null): TriggerRunStatus | null {
  if (endedAt === null) return state === 'awaiting_gate' ? 'awaiting_gate' : 'running';
  return ENDED.has(state) ? state as TriggerRunStatus : null;
}

function costOf(dispatches: readonly DispatchRow[]): { costUsd: number; costSource: CostSource } {
  const count = (source: string): number => dispatches.filter((each) => each.costSource === source).length;
  return { costUsd: dispatches.reduce((sum, each) => sum + each.costUsd, 0), costSource: costSourceOf(count('reported'), count('estimated'), count('mixed')) };
}

/** The card a run's chat holds, by run id; read in one statement for every run that had a chat. */
function cardsOf(conn: SqlConnection, readBlob: ReadBlob, runs: readonly RunRow[]): Map<string, PlaybookCard> {
  const chats = [...new Set(runs.flatMap((run) => (run.leadSessionId === null ? [] : [run.leadSessionId])))];
  if (chats.length === 0) return new Map();
  const keys = runs.map((run) => playbookCardKey(run.runId));
  const rows = conn.prepare(CARDS).all(JSON.stringify(chats), JSON.stringify(keys)) as { itemKey: string; payloadJson: string | null; hash: string | null }[];
  return new Map(rows.flatMap(({ itemKey, payloadJson: inline, hash }) => {
    const payloadJson = hash === null ? inline : readBlob(hash);
    if (!payloadJson) return [];
    const card = JSON.parse((JSON.parse(payloadJson) as { text: string }).text) as PlaybookCard;
    return [[itemKey, card] as const];
  }));
}

const attemptOf = (shown: DispatchRow | undefined) =>
  ({ sessionId: shown?.sessionId ?? null, summary: shown?.summary ?? null, startedAt: shown?.startedAt ?? null, endedAt: shown?.endedAt ?? null });

/** The run's steps in workflow order, else (no steps in its snapshot) in the order they were first dispatched. */
function stepsOf(run: RunRow, dispatches: readonly DispatchRow[], card: PlaybookCard | undefined): TriggerRunStep[] {
  const snapshot = JSON.parse(run.pipelineJson) as Partial<Workflow>;
  const declared = snapshot.steps === undefined ? [] : enabledSteps(snapshot as Workflow);
  const named = declared.length > 0
    ? declared.map((step) => ({ name: step.step_name, type: step.step_type as string }))
    : [...new Map(dispatches.map((each) => [each.stepName, { name: each.stepName, type: each.stepType }])).values()];
  const parked = parkedStepName(run, named.map(({ name }) => name), dispatches);
  return named.map(({ name, type }) => {
    const round = roundOf(dispatches, name);
    const shown = shownAttemptOf(round);
    // A round's step reads every lane's kept reports; a single attempt reads its card's (or its own summary's).
    const kept = (each: DispatchRow | undefined): Artifact[] => (keepsRecords(each) ? keptIn(each?.summary ?? null) : []);
    const lanes = lanesOf(round);
    const artifacts = card?.steps.find((each) => each.name === name)?.artifacts ?? (lanes ? round.flatMap(kept) : kept(shown));
    const detail = lanes?.map((lane, at) => ({ ...lane, artifacts: kept(round[at]) }));
    return { name, type, status: stepStatusOf(round, run, parked === name), artifacts, ...attemptOf(shown), ...(detail ? { lanes: detail } : {}) };
  });
}

/**
 * The first REPORT_PREVIEW_MAX_BYTES of report `path` (relative to `recordsDir`), cut on a character boundary. Nothing for
 * a path outside the records' `reports/`, or a report gone or unreadable: the history reads on without it.
 */
async function previewOf(recordsDir: string | undefined, path: string | null): Promise<{ reportMarkdown: string | null; reportTruncated: boolean }> {
  const none = { reportMarkdown: null, reportTruncated: false };
  if (recordsDir === undefined || path === null) return none;
  const file = resolve(recordsDir, path);
  if (!file.startsWith(resolve(recordsDir, 'reports') + sep)) return none;
  try {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(REPORT_PREVIEW_MAX_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const reportTruncated = bytesRead > REPORT_PREVIEW_MAX_BYTES;
      // A decoder holds back a character split by the cut rather than mangling it.
      return { reportMarkdown: new StringDecoder('utf8').write(buffer.subarray(0, Math.min(bytesRead, REPORT_PREVIEW_MAX_BYTES))), reportTruncated };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`relay-engine: reading report ${path}:`, error);
    return none;
  }
}

/** The run's error: as its card drew it when it has one, else the summary (or error) of its last failed attempt when it failed. */
function errorOf(state: TriggerRunStatus, own: readonly DispatchRow[], card: PlaybookCard | undefined): string | null {
  if (card) return card.error;
  if (state !== 'failed') return null;
  const failedLast = own.findLast((each) => each.outcome === 'failed');
  return failedLast?.summary ?? failedLast?.lastError ?? null;
}

interface TriggerRunPage {
  readonly runs: TriggerRunItem[];
  readonly total: number;
  /** The cursor of the older runs; null once the oldest is read. */
  readonly next: string | null;
}

/** A run's place in newest-first order: `<createdAt>:<runId>`. */
function placeOf(cursor: string | undefined): readonly [number | null, string | null] {
  if (cursor === undefined) return [null, null];
  const at = cursor.indexOf(':');
  const createdAt = Number(cursor.slice(0, at));
  if (at < 1 || !Number.isFinite(createdAt)) throw new Error('That page of runs is no longer there');
  return [createdAt, cursor.slice(at + 1)];
}

/** One page (1–20) of trigger `triggerId`'s runs, newest first; their report previews read only when `recordsDir` is given. */
export async function readTriggerRuns(conn: SqlConnection, triggerId: TriggerId, limit: number, recordsDir: string | undefined, readBlob: ReadBlob, cursor?: string): Promise<TriggerRunPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > TRIGGER_RUNS_MAX) throw new Error(`limit must be a whole number from 1 to ${TRIGGER_RUNS_MAX}`);
  const trigger = conn.prepare(TRIGGER).get(triggerId) as { lastReadAt: number | null } | undefined;
  if (!trigger) throw new Error(`No trigger ${triggerId}`);
  const found = conn.prepare(RUNS).all(triggerId, ...placeOf(cursor), limit + 1) as unknown as RunRow[];
  const { total } = conn.prepare(RUN_COUNT).get(triggerId) as { total: number };
  const runs = found.slice(0, limit);
  const last = runs.at(-1);
  const next = found.length > limit && last ? `${last.createdAt}:${last.runId}` : null;
  if (runs.length === 0) return { runs: [], total, next };
  const dispatches = conn.prepare(DISPATCHES).all(JSON.stringify(runs.map((run) => run.runId))) as unknown as DispatchRow[];
  const byRun = new Map<string, DispatchRow[]>();
  for (const each of dispatches) {
    const own = byRun.get(each.runId);
    if (own) own.push(each);
    else byRun.set(each.runId, [each]);
  }
  const cards = cardsOf(conn, readBlob, runs);
  const items = await Promise.all(runs.map(async (run): Promise<TriggerRunItem> => {
    const own = byRun.get(run.runId) ?? [];
    const card = cards.get(playbookCardKey(run.runId));
    const steps = stepsOf(run, own, card);
    const state = runStatusOf(run.state, run.endedAt) ?? 'failed';
    const reportPath = steps.flatMap((step) => step.artifacts).findLast((each) => each.type === 'report')?.path ?? null;
    const { endedAt } = run;
    return {
      runId: run.runId, state, createdAt: run.createdAt, endedAt, durationMs: endedAt === null ? null : Math.max(0, endedAt - run.createdAt),
      ...costOf(own), unread: endedAt !== null && endedAt > (trigger.lastReadAt ?? 0), steps, ...(run.cause && { cause: run.cause }), error: errorOf(state, own, card), reportPath,
      ...await previewOf(recordsDir, reportPath),
    };
  }));
  return { runs: items, total, next };
}
