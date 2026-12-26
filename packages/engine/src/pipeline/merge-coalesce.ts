// Before a merge that has to be re-tested opens its dispatch or test slot, waits a moment for a neighbour on its branch
// that is nearly there, so one check covers both (`git/merge-batch`). The deadline lives in memory only: a restart may
// wait once more, which costs seconds and risks nothing.
import type { Workflow } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { laneKey } from '../git/merge-batch';
import type { MergeQueue } from '../git/merge-queue';
import { readSliceDelivery } from './delivery-target';
import { nextStep, type Advance } from './runner';

export const COALESCE_WAIT_MS = 30_000;
const SAMPLE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MIN_SAMPLES = 3;
/** The most runs whose deadline is remembered; the oldest is forgotten first. */
const MAX_REMEMBERED = 500;

const OTHER_QUEUED = 'SELECT 1 FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL AND slice_id <> ? LIMIT 1';
/** Every other unheld slice with a dispatch open: only open dispatches are walked, never history. */
export const RUNNING_NEIGHBOURS = `SELECT s.id AS sliceId, p.run_id AS runId, d.step_name AS step, d.workflow_slug AS slug,
    r.pipeline_json AS workflow, min(d.created_at) AS since
  FROM step_dispatches AS d INDEXED BY step_dispatches_active
  CROSS JOIN runs AS r ON r.id = d.run_id
  CROSS JOIN slices AS s ON s.id = r.slice_id
  CROSS JOIN pipeline_runtime AS p ON p.slice_id = s.id AND p.run_id = d.run_id
  WHERE d.ended_at IS NULL AND s.id <> ? AND s.state = 'active' AND s.hold_code IS NULL AND s.current_step = d.step_name
    AND p.merge_queue_seq IS NULL
  GROUP BY d.run_id`;
export const STEP_DURATIONS = `SELECT ended_at - created_at AS ms FROM step_dispatches INDEXED BY step_dispatches_step_time
  WHERE workflow_slug = ? AND step_name = ? AND created_at >= ? AND ended_at IS NOT NULL AND outcome = 'succeeded' ORDER BY ms`;
/** A watched neighbour still on its way: in its final step, or just past it and not yet in the queue. */
const STILL_COMING = `SELECT s.current_step AS step, r.pipeline_json AS workflow,
    EXISTS (SELECT 1 FROM step_dispatches AS d WHERE d.run_id = p.run_id AND d.step_name = s.current_step AND d.ended_at IS NULL) AS running
  FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id JOIN runs AS r ON r.id = p.run_id
  WHERE p.slice_id = ? AND p.run_id = ? AND s.state = 'active' AND s.hold_code IS NULL AND p.merge_queue_seq IS NULL`;

interface Neighbour {
  readonly sliceId: string;
  readonly runId: string;
  readonly step: string;
  readonly slug: string;
  readonly workflow: string;
  readonly since: number;
}

interface Wait {
  readonly sliceId: string;
  readonly deadline: number;
  readonly watched: Pick<Neighbour, 'sliceId' | 'runId'>;
  /** Over, however it ended: a run waits only once. */
  done: boolean;
}

/** The merge at the head of the queue that asks whether to wait. */
export interface MergeHead {
  readonly sliceId: string;
  readonly runId: string;
  readonly currentStep: string | null;
}

interface CoalesceOptions {
  readonly conn: SqlConnection;
  readonly now: () => number;
  readonly mergeQueue: Pick<MergeQueue, 'awaitsSharedCheck'>;
}

/** Whether the step after `step` is the merge itself, with no gate or other work between. */
function isFinalStep(workflow: Workflow, step: string): boolean {
  const current = workflow.steps.find((each) => each.step_name === step);
  return current !== undefined && current.step_type !== 'repair' && nextStep(workflow, step)?.step_type === 'merge';
}

export class MergeCoalesce {
  /** By run id. */
  private readonly waits = new Map<string, Wait>();

  constructor(private readonly options: CoalesceOptions) {}

  /** How long `head` should wait before its merge is dispatched; null to dispatch now. */
  async hold(head: MergeHead): Promise<Extract<Advance, { status: 'waiting' }> | null> {
    const known = this.waits.get(head.runId);
    if (known) {
      known.done ||= this.options.now() >= known.deadline || !this.worthWaiting(known);
      return known.done ? null : { status: 'waiting', until: known.deadline };
    }
    // The cheap reads first: git is only asked once a neighbour is close.
    if (!this.nearNeighbour(head.sliceId)) return null;
    if (!(await this.options.mergeQueue.awaitsSharedCheck(head.sliceId, head.runId, String(head.currentStep)))) return null;
    // Looked up again: the neighbour may have moved while git was read.
    const watched = this.nearNeighbour(head.sliceId);
    if (!watched) return null;
    const deadline = this.options.now() + COALESCE_WAIT_MS;
    this.remember(head.runId, { sliceId: head.sliceId, deadline, watched, done: false });
    return { status: 'waiting', until: deadline };
  }

  /** The waiting slices whose reason to wait has just gone, each told once: advance them now. */
  released(): string[] {
    const released: string[] = [];
    for (const wait of this.waits.values()) {
      if (wait.done || this.worthWaiting(wait)) continue;
      wait.done = true;
      released.push(wait.sliceId);
    }
    return released;
  }

  private remember(runId: string, wait: Wait): void {
    if (this.waits.size >= MAX_REMEMBERED) this.waits.delete(this.waits.keys().next().value!);
    this.waits.set(runId, wait);
  }

  private otherQueued(sliceId: string): boolean {
    return this.options.conn.prepare(OTHER_QUEUED).get(sliceId) !== undefined;
  }

  private worthWaiting({ sliceId, watched }: Wait): boolean {
    if (this.otherQueued(sliceId)) return false;
    const row = this.options.conn.prepare(STILL_COMING).get(watched.sliceId, watched.runId) as
      { step: string; workflow: string; running: number } | undefined;
    if (!row) return false;
    const workflow = JSON.parse(row.workflow) as Workflow;
    if (workflow.steps.some((each) => each.step_name === row.step && each.step_type === 'merge')) return true;
    return row.running === 1 && isFinalStep(workflow, row.step);
  }

  /** A neighbour on the same local branch past halfway through its final step, unless a merge is already queued behind. */
  private nearNeighbour(sliceId: string): Neighbour | undefined {
    const { conn } = this.options;
    if (this.otherQueued(sliceId)) return undefined;
    const lane = laneKey(readSliceDelivery(conn, sliceId)?.target);
    if (lane === null) return undefined;
    return (conn.prepare(RUNNING_NEIGHBOURS).all(sliceId) as unknown as Neighbour[]).find((each) =>
      isFinalStep(JSON.parse(each.workflow) as Workflow, each.step)
      && laneKey(readSliceDelivery(conn, each.sliceId)?.target) === lane
      && this.pastHalfway(each));
  }

  private pastHalfway({ slug, step, since }: Neighbour): boolean {
    const at = this.options.now();
    const rows = this.options.conn.prepare(STEP_DURATIONS).all(slug, step, at - SAMPLE_WINDOW_MS) as { ms: number }[];
    if (rows.length < MIN_SAMPLES) return false;
    const middle = rows.length >> 1;
    const median = rows.length % 2 === 1 ? rows[middle]!.ms : (rows[middle - 1]!.ms + rows[middle]!.ms) / 2;
    return at - since >= median / 2;
  }
}
