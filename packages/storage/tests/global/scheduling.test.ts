import { BUILT_IN_WORKFLOW_SLUGS, DEFAULT_WORKFLOW_TEMPLATES, type StepSlotConfig, type WorkerId, type WorkflowDefinition } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { describe, expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from '../../src/global/fixture';
import type { GlobalStore } from '../../src/index';

describe('Leases', () => {
  test('leases cap a scope, renew only while live, free on release, and lapse when their time is up', async () => {
    const db = migratedGlobalDb();
    const clock = { now: 0 };

    await withinBudget(db, { maxQueries: 70 }, (counted) => {
      const store = storeAt(counted, clock);
      store.projects.add({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1 });
      const lease = (holder: string): boolean => store.leases.acquire({ scope: 'agents', holder, projectId: 'p1', capacity: 2, ttlMs: 100 });

      expect(lease('a')).toBe(true);
      expect(lease('b')).toBe(true);
      expect(lease('c')).toBe(false); // at capacity

      expect(store.leases.release('agents', 'a')).toBe(true);
      expect(store.leases.release('agents', 'a')).toBe(false);
      expect(lease('c')).toBe(true); // a's slot
      expect(() => store.leases.acquire({ scope: 'agents', holder: 'z', projectId: 'p1', capacity: 9, ttlMs: 0 })).toThrow(RangeError);

      clock.now = 90;
      expect(lease('b')).toBe(true); // renewed: now lives to 190

      clock.now = 100;
      expect(lease('d')).toBe(true); // c lapsed at 100, b still holds
      expect(lease('e')).toBe(false);

      expect(store.leases.renew('agents', 'd', 50)).toBe(true); // d now lives to 150
      expect(store.leases.liveByProject('agents')).toEqual(new Map([['p1', 2]]));

      clock.now = 190;
      expect(store.leases.liveByProject('agents')).toEqual(new Map()); // b and d lapsed, though their rows remain
      expect(store.leases.renew('agents', 'b', 100)).toBe(false); // lapsed at 190: renewal is refused, never a fresh take
      expect(store.leases.renew('agents', 'nobody', 100)).toBe(false);
      expect(store.leases.release('agents', 'b')).toBe(false); // lapsed: it held nothing to give back
      expect(lease('e')).toBe(true);
    });

    expect(db.prepare("SELECT holder FROM concurrency_leases WHERE scope = 'agents' ORDER BY holder").all()).toEqual([{ holder: 'e' }]);
    storeAt(db, clock).leases.acquire({ scope: 'tests', holder: 'f', projectId: 'p1', capacity: 1, ttlMs: 100 });
    const rows = db.prepare('SELECT id FROM concurrency_leases ORDER BY id').all() as { id: number }[];
    expect(rows).toHaveLength(2);
    const announced: (readonly [string, string | number])[] = [];
    storeAt(db, clock, announced).leases.purgeAll();
    expect(db.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 0 });
    expect(announced.toSorted(([, a], [, b]) => Number(a) - Number(b))).toEqual(rows.map(({ id }) => ['concurrency_leases', id]));
  });
});

describe('Workers', () => {
  const first = '00000000-0000-4000-8000-000000000001' as WorkerId;
  const second = '00000000-0000-4000-8000-000000000002' as WorkerId;

  function paired() {
    const db = migratedGlobalDb();
    const announced: (readonly [string, string | number])[] = [];
    const clock = { now: 10 };
    const store = storeAt(db, clock, announced);
    store.projects.add({ id: 'p1', name: 'A', path: '/w/a', position: 0 });
    store.workers.create({ id: first, name: 'box', credential: 'first-secret' });
    store.workers.create({ id: second, name: 'other', credential: 'second-secret' });
    // links from before every worker served every project; nothing writes them now
    const link = db.prepare('INSERT INTO worker_projects (worker_id, project_id) VALUES (?, ?)');
    link.run(first, 'p1');
    link.run(second, 'p1');
    const links = () => db.prepare('SELECT worker_id AS id FROM worker_projects ORDER BY id').all();
    return { db, store, clock, announced, links };
  }

  test('a credential is held only as its hash and signs in only its own worker', () => {
    const { db, store } = paired();

    const stored = JSON.stringify(db.prepare('SELECT * FROM workers').all());
    expect(stored).not.toContain('secret');
    expect(JSON.stringify(store.workers.list())).not.toMatch(/secret|hash/i);
    expect(store.workers.authenticate(first, 'first-secret')).toBe(true);
    expect(store.workers.authenticate(first, 'second-secret')).toBe(false);
    expect(() => db.prepare('UPDATE workers SET credential_hash = ?').run('first-secret')).toThrow(/CHECK/);
  });

  test('a pause outlasts a restart and reconnection until resumed, and a revoked worker takes none', () => {
    const { db, store, clock, announced } = paired();
    announced.length = 0;

    expect(store.workers.setPaused(first, true)).toBe(true);
    expect(announced).toEqual([['workers', first]]);

    const reopened = storeAt(db, clock, announced);
    reopened.workers.setStatus(first, 'online');
    expect(reopened.workers.list().map((worker) => worker.paused)).toEqual([true, false]);
    expect(reopened.workers.setPaused(first, false)).toBe(true);
    expect(reopened.workers.list()[0]!.paused).toBe(false);

    reopened.workers.revoke(first);
    expect(reopened.workers.setPaused(first, true)).toBe(false);
  });

  test('revoking, deleting a worker or removing a project cleans up the links', () => {
    const { db, store, announced, links } = paired();
    announced.length = 0;

    expect(store.workers.revoke(first)).toBe(true);
    expect(announced).toEqual([['workers', first], ['worker_projects', 'p1']]);
    expect(links()).toEqual([{ id: second }]);
    expect(store.workers.authenticate(first, 'first-secret')).toBe(false);
    expect([store.workers.setStatus(first, 'online'), store.workers.revoke(first)]).toEqual([false, false]);

    store.projects.remove('p1');
    expect(links()).toEqual([]);

    store.projects.add({ id: 'p2', name: 'B', path: '/w/b', position: 0 });
    db.prepare('INSERT INTO worker_projects (worker_id, project_id) VALUES (?, ?)').run(second, 'p2');
    expect(store.workers.remove(second)).toBe(true);
    expect(links()).toEqual([]);
    expect(store.workers.list().map((worker) => worker.id)).toEqual([first]);
  });
});

describe('Workflows', () => {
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

  test('seeding Quick task onto a set-up host copies Bug fix\'s models, else Feature\'s, and never overwrites an owner\'s own', () => {
    {
      const { db, store } = seededHost();
      db.prepare("DELETE FROM workflows WHERE slug = 'quick'").run(); // a host from before Quick task shipped
      store.workflows.save(withModels(DEFAULT_WORKFLOW_TEMPLATES.bugfix, 'build', [OPUS, GPT]));
      store.workflows.save(withModels(withModels(DEFAULT_WORKFLOW_TEMPLATES.feature, 'build', [SONNET]), 'repair', [SONNET]));
      expect(store.workflows.seedDefaults()).toBe(1);
      expect(models(store, 'quick', 'build')).toEqual([OPUS, GPT]);
      expect(models(store, 'quick', 'repair')).toEqual([SONNET]);
    }
    {
      const { db, store } = seededHost();
      db.prepare("DELETE FROM workflows WHERE slug = 'quick'").run();
      store.workflows.save({ ...DEFAULT_WORKFLOW_TEMPLATES.research, slug: 'quick', title: 'Mine' });
      db.prepare("UPDATE workflows SET built_in = 0 WHERE slug = 'quick'").run(); // as it was saved before the slug was built in
      expect(store.workflows.seedDefaults()).toBe(0);
      expect(store.workflows.list().find((scoped) => scoped.workflow.slug === 'quick')?.workflow).toMatchObject({ title: 'Mine', builtIn: false });
      expect(store.workflows.remove('quick')).toBe(true);
    }
  });

  test('optional step settings are read back as saved, and a save without them clears them', () => {
    const { store } = seededHost();
    const feature = DEFAULT_WORKFLOW_TEMPLATES.feature;
    const steps = () => store.workflows.list().find((scoped) => scoped.workflow.slug === 'feature')?.workflow.steps;
    const set = {
      ...feature,
      steps: feature.steps.map((step) => ({
        ...step,
        ...(step.step_type === 'agent' ? { brief: 'Cite every source.' } : {}),
        ...(step.step_type === 'review' ? { parallelModels: 2 as const } : {}),
        ...(step.step_type === 'merge' ? { checkBeforeMerge: false, checkNames: ['unit', 'e2e'] } : {}),
      })),
    };
    store.workflows.save(set);
    expect(steps()).toEqual(set.steps);
    store.workflows.save(feature);
    expect(steps()).toEqual(feature.steps);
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
});
