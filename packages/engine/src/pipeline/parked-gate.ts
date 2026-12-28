// Which gate a thinking-playbook run is parked at, and how often the owner already sent its step back. Kept apart from the
// runner so chat cards (`views/card-reconciler.ts`) can ask without importing it (the runner imports `views/session`, which
// imports the reconciler).
import { enabledSteps, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/**
 * What one step left, as the steps after it are handed it. A step run side by side leaves one entry per model (`model`) in lane
 * order, and one for each lane of a round that carried on without it (`failed`, why).
 */
export interface Handed { readonly step: string; readonly summary: string | null; readonly model?: string; readonly failed?: string }

/** The succeeded dispatches, and the failed lanes of a round that has a succeeded one (a round with none is retried, so its lanes are no news). */
const DONE_ROWS = `SELECT step_name AS step, outcome, summary, last_error AS error, runner_kind AS runner, model_id AS model,
    json_extract(config_json, '$.round') AS round, json_extract(config_json, '$.lane') AS lane
  FROM step_dispatches WHERE run_id = ?1 AND (outcome = 'succeeded' OR (outcome IN ('failed', 'timed_out') AND json_extract(config_json, '$.round') IN
    (SELECT json_extract(config_json, '$.round') FROM step_dispatches WHERE run_id = ?1 AND outcome = 'succeeded'))) ORDER BY rowid`;
interface DoneRow { step: string; outcome: string; summary: string | null; error: string | null; runner: string | null; model: string | null; round: string | null; lane: number | null }

/** What each succeeded step of the run left, in the order it ran; a round's lanes sit together in lane order, at its first lane's place. */
export function doneSteps(conn: SqlConnection, runId: string): Handed[] {
  const rows = conn.prepare(DONE_ROWS).all(runId) as unknown as DoneRow[];
  const place = new Map<string, number>();
  const placed = rows.map((row, at) => {
    if (row.round !== null && !place.has(row.round)) place.set(row.round, at);
    return { row, at: row.round === null ? at : place.get(row.round)! };
  });
  const ordered = placed.toSorted((a, b) => a.at - b.at || (a.row.lane ?? 0) - (b.row.lane ?? 0));
  return ordered.map(({ row }) => {
    const model = laneLabel(row);
    if (model === undefined) return { step: row.step, summary: row.summary };
    return row.outcome === 'succeeded' ? { step: row.step, summary: row.summary, model } : { step: row.step, summary: null, model, failed: row.summary ?? row.error ?? 'It failed' };
  });
}

/** Whose answer a side-by-side lane's dispatch is (`runner/model`, else its lane number); undefined for a step run on one model. */
export function laneLabel(row: { readonly runner: string | null; readonly model: string | null; readonly round: string | null; readonly lane: number | null }): string | undefined {
  if (row.round === null) return undefined;
  return row.runner && row.model ? `${row.runner}/${row.model}` : `lane ${(row.lane ?? 0) + 1}`;
}
const PARKED = `SELECT pipeline_json AS playbook FROM runs
  WHERE id = ? AND ended_at IS NULL AND state = 'awaiting_gate' AND slice_id IS NULL AND workflow_kind = 'thinking'`;
/** How often the owner already sent a gate's step back: each re-park at that gate is a new revision. */
const GATE_REVISIONS = "SELECT COUNT(*) AS n FROM step_dispatches WHERE run_id = ? AND step_name = ? AND outcome = 'revised'";

/** A gate one run is parked at: its step name and revision (0 the first time it is reached). */
export interface ParkedGate {
  readonly gateStep: string;
  readonly revision: number;
}

/** How often the owner sent gate `stepName` of run `runId` back. */
function gateRevisions(conn: SqlConnection, runId: string, stepName: string): number {
  return (conn.prepare(GATE_REVISIONS).get(runId, stepName) as { n: number }).n;
}

/** The gate step run `runId` is open and parked at, with its revision; null when it is not parked at a gate. */
export function parkedGate(conn: SqlConnection, runId: string): (ParkedGate & { readonly step: WorkflowStep }) | null {
  const row = conn.prepare(PARKED).get(runId) as { playbook: string } | undefined;
  if (!row) return null;
  const doneNames = new Set(doneSteps(conn, runId).map((each) => each.step));
  const step = enabledSteps(JSON.parse(row.playbook) as Workflow).find((each) => !doneNames.has(each.step_name));
  return step?.step_type === 'gate' ? { gateStep: step.step_name, revision: gateRevisions(conn, runId, step.step_name), step } : null;
}
