// Test-only: never imported by a program.
import { DEFAULT_WORKFLOW_TEMPLATES, isModelStepType, type HoldCode, type ReviewVerdict, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import type { DatabaseSync } from 'node:sqlite';
import type { CoordinatorOptions } from '../../src/pipeline/coordinator';
import type { HoldDetail } from '../../src/pipeline/fsm';
import { WorkflowRunner, type Advance, type StepAdapters, type StepContext, type StepResult } from '../../src/index';
import type { StepAdapter } from '../../src/pipeline/runner';

type BuiltInWorkflowSlug = keyof typeof DEFAULT_WORKFLOW_TEMPLATES;

export function idleMergeQueue(): CoordinatorOptions['mergeQueue'] {
  return { setScheduler: () => undefined, resume: () => undefined, awaitsSharedCheck: () => Promise.resolve(false) };
}

export const MINUTE = 60_000;

/** A clock the test moves by hand. */
export function testClock(start = 1_000_000): { now: () => number; set: (at: number) => void; add: (ms: number) => void } {
  let at = start;
  return { now: () => at, set: (to) => (at = to), add: (ms) => (at += ms) };
}

/** A migrated `project.db` (in memory unless `path` is given) holding milestone `m1` with decision 1. */
export function testProject(path = ':memory:'): ReturnType<typeof openProjectDatabase> {
  const conn = openProjectDatabase(path, () => 1);
  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Engine', 1, 1, 1);
    INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('d1', 'm1', 1, 'Six states only', 'Spec', 1);`);
  return conn;
}

/** Adds slice `id` to `m1` in `state`. */
export function addSlice(conn: SqlConnection, id: string, state = 'queued'): void {
  conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at)
    VALUES (?, 'm1', ?, (SELECT count(*) FROM slices) + 1, ?, 1, 1)`).run(id, `Slice ${id}`, state);
}

const SLOT = { runner: 'claude', model: 'opus' } as const;

/** A stored `test` command step as old run snapshots still carry it, for view tests that render such a snapshot: no delivery runner dispatches it. */
const LEGACY_TEST_STEP: WorkflowStep = {
  step_name: 'test', step_type: 'command', adapter: 'project-check', enabled: true, models: [], max_retries: 0,
  timeout_ms: 20 * MINUTE, idle_timeout_ms: null,
};

/** Built-in workflow `slug` as an old run snapshot stored it, with the legacy `test` step after `build`. */
export function legacyCheckedTemplate(slug: BuiltInWorkflowSlug): (typeof DEFAULT_WORKFLOW_TEMPLATES)[BuiltInWorkflowSlug] {
  const template = DEFAULT_WORKFLOW_TEMPLATES[slug];
  const at = template.steps.findIndex((step) => step.step_name === 'build');
  return at < 0 ? template : { ...template, steps: [...template.steps.slice(0, at + 1), LEGACY_TEST_STEP, ...template.steps.slice(at + 1)] };
}

/** Built-in workflow `slug` with one model on every model step, `patch` applied, and steps changed by `steps`. */
export function workflow(slug: BuiltInWorkflowSlug, patch: Partial<Workflow> = {}, steps: Record<string, Partial<WorkflowStep>> = {}): Workflow {
  const template = DEFAULT_WORKFLOW_TEMPLATES[slug];
  return {
    ...template, id: `wf-${slug}`, ...patch,
    steps: template.steps.map((step) => ({ ...step, models: isModelStepType(step.step_type) ? [SLOT] : [], ...steps[step.step_name] })),
  };
}

/** The `architecture.design` step the one replan runs on. */
const REPLAN_STEP = workflow('architecture').steps[0] as WorkflowStep;

/** What a scripted step answers, in turn: `ok`, `fail`, a review verdict, `hang` (never answers) or `hang_routed` (never answers, once routed). */
type Scripted = 'ok' | 'fail' | 'hang' | 'hang_routed' | ReviewVerdict | StepResult;

/**
 * Adapters that answer from `script` by step name, one entry per dispatch, then `ok` (or `approve` for a review)
 * once a step's entries run out. `calls` lists every dispatched step name in order; `contexts` every context.
 */
export function scriptedAdapters(script: Record<string, Scripted[]> = {}): { adapters: StepAdapters; calls: string[]; contexts: StepContext[] } {
  const calls: string[] = [];
  const contexts: StepContext[] = [];
  const queues = new Map(Object.entries(script).map(([step, answers]) => [step, [...answers]]));
  const adapter: StepAdapter = {
    run(context) {
      calls.push(context.step.step_name);
      contexts.push(context);
      const answer = queues.get(context.step.step_name)?.shift() ?? (context.step.step_type === 'review' ? 'approve' : 'ok');
      if (answer === 'hang_routed') context.routed(SLOT);
      if (answer === 'hang' || answer === 'hang_routed') return new Promise<never>(() => {});
      return Promise.resolve(toResult(answer));
    },
  };
  return { adapters: { agent: adapter, review: adapter, repair: adapter, command: adapter, merge: adapter }, calls, contexts };
}

function toResult(answer: Exclude<Scripted, 'hang' | 'hang_routed'>): StepResult {
  if (typeof answer === 'object') return answer;
  if (answer === 'ok') return { outcome: 'succeeded', route: SLOT };
  if (answer === 'fail') return { outcome: 'failed', route: SLOT, summary: 'Checks failed' };
  return { outcome: 'succeeded', route: SLOT, verdict: answer, summary: `Reviewer: ${answer}`, findings: ['One finding'] };
}

export function testRunner(conn: SqlConnection, adapters: StepAdapters, clock = testClock()): WorkflowRunner {
  return new WorkflowRunner({ conn, adapters, replanStep: REPLAN_STEP, now: clock.now });
}

/** Runs the slice until it is done, held or waiting at a gate, letting every retry backoff elapse on `clock`. */
export async function drive(runner: WorkflowRunner, clock: ReturnType<typeof testClock>, sliceId: string): Promise<Advance> {
  for (;;) {
    const result = await runner.run(sliceId);
    if (result.status !== 'waiting' || result.until === null) return result;
    clock.set(result.until);
  }
}

/** The slice's lifecycle row, with its hold's detail parsed. */
export function sliceRow(conn: SqlConnection, id: string): {
  state: string; step: string | null; hold: { code: HoldCode; reason: string; since: number; detail: HoldDetail | null } | null;
} {
  const row = conn.prepare(`SELECT state, current_step AS step, hold_code AS code, hold_message AS message, hold_since AS since,
      hold_detail_json AS detail FROM slices WHERE id = ?`)
    .get(id) as { state: string; step: string | null; code: HoldCode | null; message: string | null; since: number | null; detail: string | null };
  const detail = row.detail === null ? null : JSON.parse(row.detail) as HoldDetail;
  return {
    state: row.state, step: row.step,
    hold: row.code === null ? null : { code: row.code, reason: row.message ?? '', since: row.since ?? 0, detail },
  };
}

/** The slice's `pipeline_runtime` row, as stored. */
export function runtimeRow(conn: SqlConnection, id: string): Record<string, unknown> {
  return { ...conn.prepare('SELECT * FROM pipeline_runtime WHERE slice_id = ?').get(id) };
}

/** `db` in the shape a store takes, with no statement cache, so `withinBudget` counts every statement it runs. */
export function plainConnection(db: DatabaseSync): SqlConnection {
  return {
    db,
    prepare: (sql) => db.prepare(sql),
    transaction<T>(work: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    changed: () => undefined,
  };
}
