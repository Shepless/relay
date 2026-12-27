import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const LISTS = 'a list read returns every row of its table, in order';

test('the global store reads back what it writes in every table (subscriptions in their own test), finding single rows by index', async () => {
  const db = migratedGlobalDb();
  const clock = { now: 1_000 };
  const announced: (readonly [string, string | number])[] = [];

  // Writes and single-row reads: no scan of any table is allowed.
  await withinBudget(db, { maxQueries: 60 }, (counted) => {
    const store = storeAt(counted, clock, announced);

    store.projects.add({ id: 'p2', name: 'Beta', path: '/w/beta', position: 2 });
    store.projects.add({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1 });
    expect(store.projects.get('p2')?.summary).toEqual({ title: 'Beta', active: 0, queued: 0, releaseReady: 0, updatedAt: 1_000 });
    const summary = { title: 'Alpha app', active: 2, queued: 5, releaseReady: 1, updatedAt: 900 };
    expect(store.projects.setSummary('p1', summary)).toBe(true);
    expect(store.projects.get('p1')).toEqual({ id: 'p1', name: 'Alpha', icon: null, path: '/w/alpha', position: 1, createdAt: 1_000, summary });
    expect(store.projects.setSummary('p1', { ...summary, architectureEnabled: true })).toBe(true);
    expect(store.projects.get('p1')?.summary).toEqual({ ...summary, architectureEnabled: true });
    expect(store.projects.setSummary('p1', summary)).toBe(true);
    expect(store.projects.get('p1')?.summary).toEqual(summary);
    expect(store.projects.rename('p1', 'Gamma')).toBe(true);
    expect(store.projects.get('p1')).toMatchObject({ id: 'p1', name: 'Gamma', path: '/w/alpha', summary: { ...summary, title: 'Gamma' } });
    expect(store.projects.rename('nowhere', 'Gamma')).toBe(false);

    const config = { kind: 'web-process', services: [{ name: 'web', command: 'npm start', port: 'auto', entry: true }], devBridge: false } as const;
    store.previews.save({ projectId: 'p1', state: 'running', url: 'https://p1.preview', pinned: false, config, lastActiveAt: 500 });
    store.previews.save({ projectId: 'p2', state: 'running', url: null, pinned: true, config: null, lastActiveAt: 100 });
    expect(store.previews.get('p1')).toEqual({ projectId: 'p1', state: 'running', url: 'https://p1.preview', pinned: false, config, lastActiveAt: 500 });
    expect(store.previews.get('p2')).toMatchObject({ pinned: true, config: null });
    expect(store.previews.idle(600)).toEqual(['p1']);

    store.pushSubscriptions.save({ endpoint: 'https://push/a', p256dh: 'k1', auth: 'a1' });
    store.pushSubscriptions.save({ endpoint: 'https://push/a', p256dh: 'k2', auth: 'a2' });

    store.settings.set({ theme: 'ash', accent: 'rose', notifyEvents: { failures: false }, leadDefault: { runner: 'codex', model: 'gpt-5', speed: 'fast' }, architectureDeepModel: { runner: 'claude', model: 'opus', effort: 'high' } });
    store.settings.set({ notify: false, spillWatermarkPercent: 60, governorTestSlots: 3, governorMaxParallelSlices: 8 }); // a field left out is kept
  });

  // Every write announces its row by the table's own key; a push subscription and a lease by their integer id.
  expect(announced).toEqual([
    ['projects', 'p2'],
    ['projects', 'p1'],
    ['projects', 'p1'],
    ['projects', 'p1'],
    ['projects', 'p1'],
    ['projects', 'p1'],
    ['previews', 'p1'],
    ['previews', 'p2'],
    ['push_subscriptions', 1],
    ['push_subscriptions', 1],
    ['settings', 1],
    ['settings', 1],
  ]);

  // List reads, each of which returns its whole table.
  await withinBudget(
    db,
    { maxQueries: 5, allowScans: { projects: LISTS, push_subscriptions: LISTS } },
    (counted) => {
      const store = storeAt(counted, clock);
      expect(store.projects.list().map((project) => project.id)).toEqual(['p1', 'p2']);
      expect(store.pushSubscriptions.list()).toEqual([{ endpoint: 'https://push/a', p256dh: 'k2', auth: 'a2' }]);
      expect(store.settings.get()).toMatchObject({
        theme: 'ash', accent: 'rose', notify: false, notifyEvents: { failures: false, questions: true },
        leadDefault: { runner: 'codex', model: 'gpt-5', speed: 'fast' }, spillWatermarkPercent: 60,
        architectureModel: null, architectureDeepModel: { runner: 'claude', model: 'opus', effort: 'high' },
        governorReservedCores: null, governorTestSlots: 3, governorCoresPerTest: null, governorMaxParallelSlices: 8,
      });
    },
  );

  // Removals, again with no scan allowed; a project takes its preview with it.
  await withinBudget(db, { maxQueries: 20 }, (counted) => {
    const store = storeAt(counted, clock);
    expect(store.pushSubscriptions.remove('https://push/a')).toBe(true);
    store.settings.set({ leadDefault: null, architectureDeepModel: null, governorTestSlots: null, governorMaxParallelSlices: null });
    expect(store.settings.get()).toMatchObject({ leadDefault: null, architectureDeepModel: null, governorTestSlots: null, governorMaxParallelSlices: null });
    expect(store.projects.remove('p1')).toBe(true);
    expect(store.previews.get('p1')).toBeUndefined();
  });

  expect(() => db.prepare('INSERT INTO settings (id) VALUES (2)').run()).toThrow(/CHECK/);
  expect(() => db.prepare('INSERT INTO settings (id) VALUES (1)').run()).toThrow(/UNIQUE/);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a preview row keeps its legacy recipe as a summary of its config, and reads a config that no longer fits as the recipe says', () => {
  const db = migratedGlobalDb();
  const store = storeAt(db, { now: 1 });
  store.projects.add({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1 });
  const summary = (): unknown => db.prepare('SELECT recipe FROM previews WHERE project_id = ?').get('p1');
  const save = (config: Parameters<typeof store.previews.save>[0]['config']) => store.previews.save({ projectId: 'p1', state: 'stopped', url: null, pinned: false, config, lastActiveAt: null });

  const saved: [Parameters<typeof save>[0], string][] = [
    [{ kind: 'web-process', services: [{ name: 'api', command: 'node api.js' }, { name: 'web', command: 'vite', entry: true }] }, 'vite'],
    [{ kind: 'web-compose', composeFile: 'deploy/compose.yml' }, 'deploy/compose.yml'],
    [{ kind: 'console', name: 'job', command: 'node', args: ['job.js', '-v'] }, 'node job.js -v'],
    [{ kind: 'external', integrationKey: 'figma', url: 'https://example.com/a' }, 'https://example.com/a'],
  ];
  for (const [config, expected] of saved) {
    save(config);
    expect([summary(), store.previews.get('p1')?.config]).toEqual([{ recipe: expected }, config]);
  }

  // a config the contract refuses (or unreadable JSON) is read as the recipe beside it means, else as none
  db.prepare("UPDATE previews SET config_json = '{\"kind\":\"web-process\",\"services\":[]}', recipe = 'npm run dev' WHERE project_id = 'p1'").run();
  expect(store.previews.get('p1')?.config).toEqual({ kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false });
  db.prepare("UPDATE previews SET config_json = 'not json', recipe = 'docker compose up' WHERE project_id = 'p1'").run();
  expect(store.previews.get('p1')?.config).toEqual({ kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false });
  db.prepare("UPDATE previews SET config_json = 'not json', recipe = NULL WHERE project_id = 'p1'").run();
  expect(store.previews.get('p1')?.config).toBeNull();
  save(null);
  expect(summary()).toEqual({ recipe: null });
});

test('023 keeps trigger hints sparsely, finds due schedules by the partial index and drops them with their project', () => {
  const db = migratedGlobalDb();
  const store = storeAt(db, { now: 1 });
  for (const id of ['p1', 'p2', 'p3']) store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });

  store.triggerHints.set('p1', { nextScheduleAt: 500, hasPreviewTrigger: false });
  store.triggerHints.set('p2', { nextScheduleAt: null, hasPreviewTrigger: true });
  store.triggerHints.set('p3', { nextScheduleAt: 900, hasPreviewTrigger: true });
  store.triggerHints.set('p1', { nextScheduleAt: 400, hasPreviewTrigger: false }); // replaces
  expect(store.triggerHints.list()).toEqual(
    new Map([
      ['p1', { nextScheduleAt: 400, hasPreviewTrigger: false }],
      ['p2', { nextScheduleAt: null, hasPreviewTrigger: true }],
      ['p3', { nextScheduleAt: 900, hasPreviewTrigger: true }],
    ]),
  );
  expect(store.triggerHints.due(899)).toEqual(['p1']);
  expect(store.triggerHints.due(900)).toEqual(['p1', 'p3']);

  store.triggerHints.set('p1', { nextScheduleAt: null, hasPreviewTrigger: false }); // needs nothing: no row
  expect([...store.triggerHints.list().keys()]).toEqual(['p2', 'p3']);

  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT project_id FROM trigger_wake_hints WHERE next_schedule_at IS NOT NULL AND next_schedule_at <= 900 ORDER BY next_schedule_at').all() as { detail: string }[];
  expect(plan.map(({ detail }) => detail)).toEqual([expect.stringMatching(/^SEARCH trigger_wake_hints USING INDEX trigger_wake_due/)]);

  expect(store.projects.remove('p3')).toBe(true);
  expect([...store.triggerHints.list().keys()]).toEqual(['p2']);
  expect(() => db.prepare('INSERT INTO trigger_wake_hints (project_id, next_schedule_at, has_preview_trigger) VALUES (?, NULL, 0)').run('p2')).toThrow(/CHECK|UNIQUE/);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('legacy settings return a valid tint and keep it across unrelated writes', () => {
  const db = migratedGlobalDb();
  db.exec("UPDATE settings SET theme = 'espresso'");
  const { settings } = storeAt(db, { now: 0 });
  expect(settings.get().theme).toBe('ash');
  settings.set({ accent: 'sky' });
  expect(db.prepare('SELECT theme FROM settings').get()).toEqual({ theme: 'ash' });
});
