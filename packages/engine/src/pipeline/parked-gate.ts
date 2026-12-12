// Which gate a thinking-playbook run is parked at, and how often the owner already sent its step back. Kept apart from the
// runner so chat cards (`views/card-reconciler.ts`) can ask without importing it (the runner imports `views/session`, which
// imports the reconciler).
import { enabledSteps, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** What each succeeded step of the run left, in the order it ran. */
export const DONE_STEPS = "SELECT step_name AS step, summary FROM step_dispatches WHERE run_id = ? AND outcome = 'succeeded' ORDER BY rowid";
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
export function gateRevisions(conn: SqlConnection, runId: string, stepName: string): number {
  return (conn.prepare(GATE_REVISIONS).get(runId, stepName) as { n: number }).n;
}

/** The gate step run `runId` is open and parked at, with its revision; null when it is not parked at a gate. */
export function parkedGate(conn: SqlConnection, runId: string): (ParkedGate & { readonly step: WorkflowStep }) | null {
  const row = conn.prepare(PARKED).get(runId) as { playbook: string } | undefined;
  if (!row) return null;
  const doneNames = new Set((conn.prepare(DONE_STEPS).all(runId) as unknown as { step: string }[]).map((each) => each.step));
  const step = enabledSteps(JSON.parse(row.playbook) as Workflow).find((each) => !doneNames.has(each.step_name));
  return step?.step_type === 'gate' ? { gateStep: step.step_name, revision: gateRevisions(conn, runId, step.step_name), step } : null;
}
