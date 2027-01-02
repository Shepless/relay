import {
  BUILT_IN_WORKFLOW_SLUGS,
  DEFAULT_WORKFLOW_TEMPLATES,
  replaceSlotModel,
  workflowProblems,
  type RpcOutput,
  type StepOutputKind,
  type StepSlotConfig,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowStep,
} from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { groupBy } from '../group-by';
import type { SqlConnection } from '../migrations/runner';
import { flag } from './write';

/** One workflow as a project (or the host) runs it, and where its definition comes from. */
type ScopedWorkflow = RpcOutput<'global.workflows.list'>['workflows'][number];

interface WorkflowRow {
  id: string;
  project_id: string | null;
  slug: string;
  title: string;
  kind: Workflow['kind'];
  uses_worktree: number;
  on_failure: Workflow['onFailure'];
  built_in: number;
}

interface StepRow {
  id: number;
  workflow_id: string;
  step_name: string;
  step_type: WorkflowStep['step_type'];
  adapter: string | null;
  enabled: number;
  max_retries: number;
  timeout_ms: number | null;
  idle_timeout_ms: number | null;
  token_or_cost_cap: number | null;
  brief: string | null;
  output: StepOutputKind | null;
  parallel_models: 1 | 2 | 3 | null;
  check_before_merge: 0 | 1 | null;
  check_names_json: string | null;
}

type Effort = NonNullable<StepSlotConfig['effort']>;
type Speed = NonNullable<StepSlotConfig['speed']>;

interface SlotRow {
  step_id: number;
  runner: StepSlotConfig['runner'];
  model: string;
  effort: Effort | null;
  speed: Speed | null;
}

/** The host's workflows, and with a project's id its overrides too: every other project's are left unread. */
const IN_SCOPE = 'w.project_id IS NULL OR w.project_id = ?';

const SELECT_WORKFLOWS = `SELECT w.id, w.project_id, w.slug, w.title, w.kind, w.uses_worktree, w.on_failure, w.built_in
  FROM workflows AS w WHERE ${IN_SCOPE} ORDER BY w.slug, w.project_id`;
const SELECT_STEPS = `SELECT s.id, s.workflow_id, s.step_name, s.step_type, s.adapter, s.enabled, s.max_retries, s.timeout_ms,
    s.idle_timeout_ms, s.token_or_cost_cap, s.brief, s.output, s.parallel_models, s.check_before_merge,
    s.check_names_json
  FROM workflows AS w JOIN workflow_steps AS s ON s.workflow_id = w.id WHERE ${IN_SCOPE} ORDER BY s.workflow_id, s.position`;
const SELECT_SLOTS = `SELECT m.step_id, m.runner, m.model, m.effort, m.speed
  FROM workflows AS w JOIN workflow_steps AS s ON s.workflow_id = w.id JOIN workflow_step_models AS m ON m.step_id = s.id
  WHERE ${IN_SCOPE} ORDER BY m.step_id, m.position`;

/**
 * Every slot of every step that lists `(runner, model)`, with its workflow. Host-wide it starts from the route index;
 * for one project it starts from that project's overrides, so other projects' slots are never read.
 */
const ROUTED_COLUMNS = 'w.id AS workflow_id, w.slug, m.step_id, m.runner, m.model, m.effort, m.speed';
const SELECT_ROUTED = `SELECT ${ROUTED_COLUMNS}
  FROM workflow_step_models AS m JOIN workflow_steps AS s ON s.id = m.step_id JOIN workflows AS w ON w.id = s.workflow_id
  WHERE m.step_id IN (SELECT step_id FROM workflow_step_models WHERE runner = ? AND model = ?)
  ORDER BY m.step_id, m.position`;
const SELECT_ROUTED_IN_PROJECT = `SELECT ${ROUTED_COLUMNS}
  FROM workflows AS w JOIN workflow_steps AS s ON s.workflow_id = w.id JOIN workflow_step_models AS m ON m.step_id = s.id
  WHERE w.project_id = ? AND m.step_id IN (SELECT step_id FROM workflow_step_models WHERE runner = ? AND model = ?)
  ORDER BY m.step_id, m.position`;

const INSERT_WORKFLOW = `INSERT INTO workflows (id, project_id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const UPDATE_ON_CONFLICT = `DO UPDATE SET title = excluded.title, kind = excluded.kind, uses_worktree = excluded.uses_worktree,
  on_failure = excluded.on_failure, updated_at = excluded.updated_at`;
const UPSERT_GLOBAL = `${INSERT_WORKFLOW} ON CONFLICT (slug) WHERE project_id IS NULL ${UPDATE_ON_CONFLICT} RETURNING id`;
const UPSERT_OVERRIDE = `${INSERT_WORKFLOW} ON CONFLICT (project_id, slug) WHERE project_id IS NOT NULL ${UPDATE_ON_CONFLICT} RETURNING id`;
const INSERT_MISSING = `${INSERT_WORKFLOW} ON CONFLICT DO NOTHING RETURNING id`;

const isBuiltIn = (slug: string): boolean => (BUILT_IN_WORKFLOW_SLUGS as readonly string[]).includes(slug);

/** A slot without the effort or speed a row leaves NULL (the runner's default). */
export function slotOf(runner: StepSlotConfig['runner'], model: string, effort: Effort | null, speed: Speed | null): StepSlotConfig {
  return { runner, model, ...(effort === null ? {} : { effort }), ...(speed === null ? {} : { speed }) };
}

/**
 * The `workflows`, `workflow_steps` and `workflow_step_models` tables: the host's Delivery, Thinking and Release
 * workflows (`project_id` NULL) and each project's overrides of them. The server alone writes them; an engine gets a
 * project's effective workflows through `snapshot.workflows`.
 */
export class Workflows {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /**
   * The host's workflows or, given a project, the ones it runs: an override of the project's in place of the host's
   * workflow of the same slug. Three indexed reads, whatever the number of projects.
   */
  list(projectId?: string): ScopedWorkflow[] {
    const scope = projectId ?? null;
    const rows = this.conn.prepare(SELECT_WORKFLOWS).all(scope) as unknown as WorkflowRow[];
    const steps = groupBy(this.conn.prepare(SELECT_STEPS).all(scope) as unknown as StepRow[], (step) => step.workflow_id);
    const slots = groupBy(this.conn.prepare(SELECT_SLOTS).all(scope) as unknown as SlotRow[], (slot) => slot.step_id);
    const effective = new Map<string, ScopedWorkflow>();
    for (const row of rows) {
      // ordered by slug with the host's row first, so a project's override replaces it
      const overrides = row.project_id !== null && effective.has(row.slug);
      const workflow = workflowOf(row, steps.get(row.id) ?? [], slots);
      effective.set(row.slug, { workflow, scope: row.project_id === null ? 'global' : 'project', overridden: overrides });
    }
    return [...effective.values()];
  }

  /** Exactly what `snapshot.workflows` carries to the project's engine. */
  resolveEffective(projectId: string): Workflow[] {
    return this.list(projectId).map((scoped) => scoped.workflow);
  }

  /** Creates or replaces the workflow of `definition.slug` (a project's override, given its id); returns its id. */
  save(definition: WorkflowDefinition, projectId?: string): string {
    const problems = workflowProblems(definition);
    if (problems.length > 0) throw new Error(`Workflow ${definition.slug} is not valid: ${problems.join('; ')}`);
    return this.conn.transaction(() => {
      const id = this.insert(projectId === undefined ? UPSERT_GLOBAL : UPSERT_OVERRIDE, definition, projectId ?? null);
      if (id === undefined) throw new Error(`Workflow ${definition.slug} was not saved`);
      this.conn.prepare('DELETE FROM workflow_steps WHERE workflow_id = ?').run(id);
      this.insertSteps(id, definition.steps);
      this.conn.changed('workflows', id);
      return id;
    });
  }

  /**
   * Removes a custom host workflow or a project's override (so the project runs the host's again); a built-in one is
   * reset, never removed. Built-in is what the stored row says: an owner's workflow may predate a built-in of its slug.
   */
  remove(slug: string, projectId?: string): boolean {
    return this.conn.transaction(() => {
      if (projectId === undefined) {
        const stored = this.conn.prepare('SELECT built_in FROM workflows WHERE project_id IS NULL AND slug = ?').get(slug) as { built_in: number } | undefined;
        if (stored?.built_in === 1) throw new Error(`Workflow ${slug} is built in: it can be reset, not removed`);
      }
      const removed = (
        projectId === undefined
          ? this.conn.prepare('DELETE FROM workflows WHERE project_id IS NULL AND slug = ? RETURNING id').get(slug)
          : this.conn.prepare('DELETE FROM workflows WHERE project_id = ? AND slug = ? RETURNING id').get(projectId, slug)
      ) as { id: string } | undefined;
      if (removed) this.conn.changed('workflows', removed.id);
      return removed !== undefined;
    });
  }

  /**
   * Puts `to` in place of every slot of `from` (in the host's workflows and every override, or one project's
   * overrides only), in one transaction found through the route index, by `replaceSlotModel`'s rule; a step's
   * positions close up where a repeat is dropped.
   */
  replaceModel(from: Pick<StepSlotConfig, 'runner' | 'model'>, to: StepSlotConfig, projectId?: string): { updatedSlots: number; affectedWorkflows: string[] } {
    return this.conn.transaction(() => {
      const routed = projectId === undefined
        ? this.conn.prepare(SELECT_ROUTED).all(from.runner, from.model)
        : this.conn.prepare(SELECT_ROUTED_IN_PROJECT).all(projectId, from.runner, from.model);
      const rows = routed as unknown as (SlotRow & { workflow_id: string; slug: string })[];
      let updatedSlots = 0;
      for (const [stepId, slots] of groupBy(rows, (row) => row.step_id)) {
        const replaced = replaceSlotModel(slots.map((row) => slotOf(row.runner, row.model, row.effort, row.speed)), from, to);
        updatedSlots += slots.filter((row) => row.runner === from.runner && row.model === from.model).length;
        this.conn.prepare('DELETE FROM workflow_step_models WHERE step_id = ?').run(stepId);
        this.insertSlots(stepId, replaced);
      }
      const touch = this.conn.prepare('UPDATE workflows SET updated_at = ? WHERE id = ?');
      for (const workflowId of new Set(rows.map((row) => row.workflow_id))) {
        touch.run(this.now(), workflowId);
        this.conn.changed('workflows', workflowId);
      }
      return { updatedSlots, affectedWorkflows: [...new Set(rows.map((row) => row.slug))].sort() };
    });
  }

  /** Adds each built-in workflow the host does not have yet, as its template; never touches one it has. Returns how many it added. */
  seedDefaults(): number {
    return this.conn.transaction(() => {
      let seeded = 0;
      for (const template of Object.values(DEFAULT_WORKFLOW_TEMPLATES)) {
        const id = this.insert(INSERT_MISSING, template, null);
        if (id === undefined) continue;
        this.insertSteps(id, template.slug === 'quick' ? this.withDeliveryModels(template.steps) : template.steps);
        this.conn.changed('workflows', id);
        seeded++;
      }
      return seeded;
    });
  }

  /**
   * `steps`, each taking the models the host already gives the step of its name in Bug fix (else Feature), so a
   * workflow added to a host that is already set up can run without waiting for the owner to pick models.
   */
  private withDeliveryModels(steps: readonly WorkflowStep[]): WorkflowStep[] {
    const host = this.list();
    const donors = ['bugfix', 'feature'].flatMap((slug) => host.find((scoped) => scoped.workflow.slug === slug)?.workflow.steps ?? []);
    return steps.map((step) => ({
      ...step,
      models: donors.find((donor) => donor.step_name === step.step_name && donor.models.length > 0)?.models ?? step.models,
    }));
  }

  /** The workflow's id: a new one, or on a conflict that updates, the one already stored; undefined when the conflict did nothing. */
  private insert(sql: string, definition: WorkflowDefinition, projectId: string | null): string | undefined {
    const { slug, title, kind, usesWorktree, onFailure } = definition;
    const row = this.conn.prepare(sql).get(randomUUID(), projectId, slug, title, kind, flag(usesWorktree), onFailure, flag(isBuiltIn(slug)), this.now());
    return (row as { id: string } | undefined)?.id;
  }

  private insertSteps(workflowId: string, steps: readonly WorkflowStep[]): void {
    const insert = this.conn.prepare(`INSERT INTO workflow_steps
      (workflow_id, position, step_name, step_type, role, adapter, enabled, max_retries, timeout_ms, idle_timeout_ms, token_or_cost_cap, brief, output, parallel_models, check_before_merge, check_names_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`);
    steps.forEach((step, position) => {
      const { id } = insert.get(
        workflowId, position, step.step_name, step.step_type, step.role ?? null, step.adapter, flag(step.enabled),
        step.max_retries, step.timeout_ms, step.idle_timeout_ms, step.token_or_cost_cap ?? null, step.brief ?? null, step.output ?? null, step.parallelModels ?? null,
        step.checkBeforeMerge === undefined ? null : flag(step.checkBeforeMerge),
        step.checkNames?.length ? JSON.stringify(step.checkNames) : null,
      ) as { id: number };
      this.insertSlots(id, step.models);
    });
  }

  private insertSlots(stepId: number, slots: readonly StepSlotConfig[]): void {
    const insert = this.conn.prepare('INSERT INTO workflow_step_models (step_id, position, runner, model, effort, speed) VALUES (?, ?, ?, ?, ?, ?)');
    slots.forEach((slot, position) => insert.run(stepId, position, slot.runner, slot.model, slot.effort ?? null, slot.speed ?? null));
  }
}

function workflowOf(row: WorkflowRow, steps: readonly StepRow[], slots: ReadonlyMap<number, SlotRow[]>): Workflow {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    usesWorktree: row.uses_worktree === 1,
    onFailure: row.on_failure,
    builtIn: row.built_in === 1,
    steps: steps.map((step) => ({
      step_name: step.step_name,
      step_type: step.step_type,
      adapter: step.adapter,
      enabled: step.enabled === 1,
      models: (slots.get(step.id) ?? []).map((slot) => slotOf(slot.runner, slot.model, slot.effort, slot.speed)),
      max_retries: step.max_retries,
      timeout_ms: step.timeout_ms,
      idle_timeout_ms: step.idle_timeout_ms,
      ...(step.token_or_cost_cap === null ? {} : { token_or_cost_cap: step.token_or_cost_cap }),
      ...(step.brief === null ? {} : { brief: step.brief }),
      ...(step.output === null ? {} : { output: step.output }),
      ...(step.parallel_models === null ? {} : { parallelModels: step.parallel_models }),
      ...(step.check_before_merge === null ? {} : { checkBeforeMerge: step.check_before_merge === 1 }),
      ...checkNamesOf(step.check_names_json),
    })),
  };
}

function checkNamesOf(json: string | null): Pick<WorkflowStep, 'checkNames'> {
  const checkNames = json === null ? [] : (JSON.parse(json) as string[]);
  return checkNames.length === 0 ? {} : { checkNames };
}
