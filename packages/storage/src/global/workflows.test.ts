import { BUILT_IN_WORKFLOW_SLUGS, DEFAULT_WORKFLOW_TEMPLATES, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import type { GlobalStore } from '../index';
import { migratedGlobalDb, storeAt } from './fixture';

const OPUS: StepSlotConfig = { runner: 'claude', model: 'opus', effort: 'high' };
const SONNET: StepSlotConfig = { runner: 'claude', model: 'sonnet' };
const GPT: StepSlotConfig = { runner: 'codex', model: 'gpt-5', speed: 'fast' };

/** `workflow` with `models` on the step named `stepName`. */
function withModels(workflow: WorkflowDefinition, stepName: string, models: StepSlotConfig[]): WorkflowDefinition {
  return { ...workflow, steps: workflow.steps.map((step) => (step.step_name === stepName ? { ...step, models } : step)) };
}

const models = (store: GlobalStore, slug: string, stepName: string, projectId?: string): readonly StepSlotConfig[] | undefined =>
  store.workflows.list(projectId).find((scoped) => scoped.workflow.slug === slug)?.workflow.steps.find((step) => step.step_name === stepName)?.models;

/** A host with the built-in workflows and three projects, `p1` overriding `feature`. */
function seededHost() {
  const db = migratedGlobalDb();
  const clock = { now: 1_000 };
  const store = storeAt(db, clock);
  for (const id of ['p1', 'p2', 'p3']) store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });
  expect(store.workflows.seedDefaults()).toBe(9);
  return { db, clock, store };
}

test('the built-in workflows seed once, and a project override replaces the host\'s workflow for that project alone', async () => {
  const { db, clock, store } = seededHost();
  expect(store.workflows.seedDefaults()).toBe(0); // never overwrites
  const host = store.workflows.list();
  expect(host.map((scoped) => scoped.workflow.slug)).toEqual([...BUILT_IN_WORKFLOW_SLUGS].sort());
  expect(host.find((scoped) => scoped.workflow.slug === 'release')).toMatchObject({
    scope: 'global', overridden: false, workflow: { ...DEFAULT_WORKFLOW_TEMPLATES.release, id: expect.any(String) },
  });

  const announced: (readonly [string, string | number])[] = [];
  await withinBudget(db, { maxQueries: 60 }, (counted) => {
    const scoped = storeAt(counted, clock, announced);
    scoped.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.feature, 'build', [OPUS, GPT]), 'p1');
    scoped.workflows.save({ ...DEFAULT_WORKFLOW_TEMPLATES.research, slug: 'triage', title: 'Triage' }); // a custom host workflow
  });
  expect(announced.map(([table]) => table)).toEqual(['workflows', 'workflows']);

  // The effective set for one project: three indexed reads, no scan, whatever the other projects hold.
  const p1 = await withinBudget(db, { maxQueries: 3 }, (counted) => storeAt(counted, clock).workflows.list('p1'));
  expect(p1.find((scoped) => scoped.workflow.slug === 'feature')).toMatchObject({ scope: 'project', overridden: true, workflow: { builtIn: true } });
  expect(p1.filter((scoped) => scoped.scope === 'project')).toHaveLength(1);
  expect(store.workflows.resolveEffective('p1')).toEqual(p1.map((scoped) => scoped.workflow));
  expect(models(store, 'feature', 'build', 'p1')).toEqual([OPUS, GPT]);
  expect(models(store, 'feature', 'build', 'p2')).toEqual([]);
  expect(models(store, 'feature', 'build')).toEqual([]);

  // A built-in host workflow is reset, never removed; a custom one and an override are.
  expect(() => store.workflows.remove('feature')).toThrow(/built in/);
  expect(store.workflows.remove('triage')).toBe(true);
  expect(store.workflows.remove('feature', 'p1')).toBe(true);
  expect(store.workflows.remove('feature', 'p1')).toBe(false);
  expect(store.workflows.list('p1').every((scoped) => scoped.scope === 'global')).toBe(true);

  // An invalid workflow is refused before anything is written.
  expect(() => store.workflows.save({ ...DEFAULT_WORKFLOW_TEMPLATES.feature, onFailure: 'repair_only', steps: [] })).toThrow(/needs an enabled repair step/);
  expect(store.workflows.list()).toHaveLength(9);
});

test('a Quick task added to a set-up host takes Bug fix\'s models, else Feature\'s, step by step', () => {
  const { db, store } = seededHost();
  db.prepare("DELETE FROM workflows WHERE slug = 'quick'").run(); // a host from before Quick task shipped
  store.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.bugfix, 'build', [OPUS, GPT]));
  store.workflows.save(withModels(withModels(DEFAULT_WORKFLOW_TEMPLATES.feature, 'build', [SONNET]), 'repair', [SONNET]));
  expect(store.workflows.seedDefaults()).toBe(1);
  expect(models(store, 'quick', 'build')).toEqual([OPUS, GPT]);
  expect(models(store, 'quick', 'repair')).toEqual([SONNET]);
});

test('an owner\'s own workflow named quick is never overwritten and stays removable', () => {
  const { db, store } = seededHost();
  db.prepare("DELETE FROM workflows WHERE slug = 'quick'").run();
  store.workflows.save({ ...DEFAULT_WORKFLOW_TEMPLATES.research, slug: 'quick', title: 'Mine' });
  db.prepare("UPDATE workflows SET built_in = 0 WHERE slug = 'quick'").run(); // as it was saved before the slug was built in
  expect(store.workflows.seedDefaults()).toBe(0);
  expect(store.workflows.list().find((scoped) => scoped.workflow.slug === 'quick')?.workflow).toMatchObject({ title: 'Mine', builtIn: false });
  expect(store.workflows.remove('quick')).toBe(true);
});

test('a model step\'s brief and output round-trip, and a save without them clears them', () => {
  const { store } = seededHost();
  const research = DEFAULT_WORKFLOW_TEMPLATES.research;
  const steps = (slug: string) => store.workflows.list().find((scoped) => scoped.workflow.slug === slug)?.workflow.steps;
  expect(steps('research')).toEqual(research.steps);
  const briefed = { ...research, steps: research.steps.map((step) => ({ ...step, brief: 'Cite every source.', output: 'slices' as const })) };
  store.workflows.save(briefed);
  expect(steps('research')).toEqual(briefed.steps);
  store.workflows.save({ ...research, steps: research.steps.map(({ step_name, step_type, adapter, enabled, models, max_retries, timeout_ms, idle_timeout_ms }) =>
    ({ step_name, step_type, adapter, enabled, models, max_retries, timeout_ms, idle_timeout_ms })) });
  expect(steps('research')?.[0]).not.toHaveProperty('brief');
  expect(steps('research')?.[0]).not.toHaveProperty('output');
});

test('a merge step\'s checkBeforeMerge round-trips: off stays off, omitted stays omitted', () => {
  const { store } = seededHost();
  const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;
  const merge = () => store.workflows.list().find((scoped) => scoped.workflow.slug === 'feature')?.workflow.steps.find((step) => step.step_type === 'merge');
  store.workflows.save({ ...feature, steps: feature.steps.map((step) => (step.step_type === 'merge' ? { ...step, checkBeforeMerge: false } : step)) });
  expect(merge()?.checkBeforeMerge).toBe(false);
  store.workflows.save(feature);
  expect(merge()).not.toHaveProperty('checkBeforeMerge');
});

test('a Checks and a merge step\'s checkNames round-trip in the host workflow and a project override, and a save without them clears them', () => {
  const { store } = seededHost();
  const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;
  const merge = feature.steps.find((step) => step.step_type === 'merge')!;
  const checks = { ...merge, step_name: 'checks', step_type: 'command' as const, adapter: 'project-check', checkNames: ['lint'] };
  const picking = (names: string[]) => ({
    ...feature,
    steps: feature.steps.flatMap((step) => (step.step_type === 'merge' ? [checks, { ...step, checkNames: names }] : [step])),
  });
  const picked = (projectId?: string) => store.workflows.list(projectId).find((scoped) => scoped.workflow.slug === 'feature')?.workflow.steps
    .flatMap((step) => (step.checkNames ? [[step.step_name, step.checkNames]] : []));
  store.workflows.save(picking(['unit', 'e2e']));
  store.workflows.save(picking(['types']), 'p1');
  expect(picked()).toEqual([['checks', ['lint']], [merge.step_name, ['unit', 'e2e']]]);
  expect(picked('p1')).toEqual([['checks', ['lint']], [merge.step_name, ['types']]]);
  store.workflows.save(feature);
  expect(picked()).toEqual([]);
});

test('a review step\'s parallelModels round-trips, and a save without it clears it', () => {
  const { db, store } = seededHost();
  const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;
  const review = () => store.workflows.list().find((scoped) => scoped.workflow.slug === 'feature')?.workflow.steps.find((step) => step.step_name === 'review');
  store.workflows.save({ ...feature, steps: feature.steps.map((step) => (step.step_name === 'review' ? { ...step, parallelModels: 2 as const } : step)) });
  expect(review()?.parallelModels).toBe(2);
  expect(() => db.prepare("UPDATE workflow_steps SET parallel_models = 4 WHERE step_name = 'review'").run()).toThrow(/CHECK/);
  store.workflows.save(feature);
  expect(review()).not.toHaveProperty('parallelModels');
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a step saved with a historical role is stored but never listed with one', () => {
  const { db, store } = seededHost();
  const research = DEFAULT_WORKFLOW_TEMPLATES.research;
  store.workflows.save({ ...research, steps: research.steps.map((step) => ({ ...step, role: 'researcher' })) });
  expect(store.workflows.list().find((scoped) => scoped.workflow.slug === 'research')?.workflow.steps).toEqual(research.steps);
  expect(db.prepare(`SELECT s.role FROM workflow_steps AS s JOIN workflows AS w ON w.id = s.workflow_id WHERE w.slug = 'research'`).all()).toEqual([{ role: 'researcher' }]);
});

test('removing a project takes its overrides, their steps and their models with it', () => {
  const { db, store } = seededHost();
  const id = store.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.bugfix, 'review', [GPT]), 'p2');
  expect(store.projects.remove('p2')).toBe(true);
  const left = db
    .prepare(`SELECT (SELECT count(*) FROM workflows WHERE id = ?) AS workflows,
      (SELECT count(*) FROM workflow_steps WHERE workflow_id = ?) AS steps,
      (SELECT count(*) FROM workflow_step_models WHERE runner = 'codex') AS models`)
    .get(id, id);
  expect(left).toEqual({ workflows: 0, steps: 0, models: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('replaceModel swaps a model everywhere in one indexed transaction, keeping each slot\'s effort unless told one, closing up a step that would list it twice', async () => {
  const { db, clock, store } = seededHost();
  store.workflows.save(withModels(withModels(DEFAULT_WORKFLOW_TEMPLATES.feature, 'build', [OPUS, GPT]), 'review', [GPT]));
  store.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.feature, 'build', [OPUS, SONNET, GPT]), 'p1');
  store.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.docs, 'build', [OPUS]), 'p3');

  // One project only: the host's workflows and other projects keep the old model.
  const scopedResult = await withinBudget(db, { maxQueries: 12 }, (counted) => storeAt(counted, clock).workflows.replaceModel(OPUS, GPT, 'p3'));
  expect(scopedResult).toEqual({ updatedSlots: 1, affectedWorkflows: ['docs'] });
  expect(models(store, 'docs', 'build', 'p3')).toEqual([{ ...GPT, effort: 'high' }]); // no effort given: the slot keeps its own
  expect(models(store, 'feature', 'build')).toEqual([OPUS, GPT]);

  // Host-wide, through the route index: no scan, and no read per project.
  const result = await withinBudget(db, { maxQueries: 16 }, (counted) => storeAt(counted, clock).workflows.replaceModel({ runner: 'claude', model: 'opus' }, { ...SONNET, effort: 'default' }));
  expect(result).toEqual({ updatedSlots: 2, affectedWorkflows: ['feature'] });
  expect(models(store, 'feature', 'build')).toEqual([SONNET, GPT]);
  expect(models(store, 'feature', 'build', 'p1')).toEqual([SONNET, GPT]); // the repeat is dropped and positions close up
  const positions = db.prepare(`SELECT m.position FROM workflow_step_models AS m JOIN workflow_steps AS s ON s.id = m.step_id
    JOIN workflows AS w ON w.id = s.workflow_id WHERE w.project_id = 'p1' AND s.step_name = 'build' ORDER BY m.position`).all();
  expect(positions).toEqual([{ position: 0 }, { position: 1 }]);
  expect(db.prepare("SELECT count(*) AS n FROM workflow_step_models WHERE model = 'opus'").get()).toEqual({ n: 0 });

});
