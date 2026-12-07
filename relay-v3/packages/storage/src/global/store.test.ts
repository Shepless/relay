import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const LISTS = 'a list read returns every row of its table, in order';

test('the global store reads back what it writes in every table, finding single rows by index', async () => {
  const db = migratedGlobalDb();
  const clock = { now: 1_000 };
  const announced: (readonly [string, string | number])[] = [];

  // Writes and single-row reads: no scan of any table is allowed.
  await withinBudget(db, { maxQueries: 60 }, (counted) => {
    const store = storeAt(counted, clock, announced);

    store.projects.add({ id: 'p2', name: 'Beta', path: '/w/beta', position: 2 });
    store.projects.add({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1 });
    expect(store.projects.get('p2')?.summary).toEqual({ title: 'Beta', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1_000 });
    const summary = { title: 'Alpha app', active: 2, queued: 5, needs: 1, releaseReady: 1, updatedAt: 900 };
    expect(store.projects.setSummary('p1', summary)).toBe(true);
    expect(store.projects.get('p1')).toEqual({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1, createdAt: 1_000, summary });

    store.previews.save({ projectId: 'p1', state: 'running', url: 'https://p1.preview', pinned: false, recipe: 'npm start', lastActiveAt: 500 });
    store.previews.save({ projectId: 'p2', state: 'running', url: null, pinned: true, recipe: null, lastActiveAt: 100 });
    expect(store.previews.get('p2')?.pinned).toBe(true);
    expect(store.previews.idle(600)).toEqual(['p1']);

    const coder = { name: 'Coder', role: 'coder', instructions: 'Build it.', readOnly: false, tools: [], knowledgePacks: [], custom: false };
    store.agents.save(coder);
    store.agents.save({ ...coder, instructions: 'Build it well.', readOnly: true, tools: ['ask'], knowledgePacks: ['v3'], custom: true });
    expect(store.agents.read('Coder')).toEqual({ ...coder, instructions: 'Build it well.', readOnly: true, tools: ['ask'], knowledgePacks: ['v3'], custom: true });

    store.usageLimits.save({ id: 'u1', runner: 'claude', label: 'Work' });
    expect(store.usageLimits.recordUsage('u1', true, { usedPercent: 42, resetsAt: 5_000 })).toBe(true);

    store.pushSubscriptions.save({ endpoint: 'https://push/a', p256dh: 'k1', auth: 'a1' });
    store.pushSubscriptions.save({ endpoint: 'https://push/a', p256dh: 'k2', auth: 'a2' });

    store.settings.set({ theme: 'carbon', highlight: 'rose', notifyEvents: { failures: false }, leadDefault: { runner: 'codex', model: 'gpt-5', speed: 'fast' } });
    store.settings.set({ notify: false, spillWatermarkPercent: 60 }); // a field left out is kept
  });

  // Every write announces its row by the table's own key; a push subscription and a lease by their integer id.
  expect(announced).toEqual([
    ['projects', 'p2'],
    ['projects', 'p1'],
    ['projects', 'p1'],
    ['previews', 'p1'],
    ['previews', 'p2'],
    ['agents', 'Coder'],
    ['agents', 'Coder'],
    ['usage_limits', 'u1'],
    ['usage_limits', 'u1'],
    ['push_subscriptions', 1],
    ['push_subscriptions', 1],
    ['settings', 1],
    ['settings', 1],
  ]);

  // List reads, each of which returns its whole table.
  await withinBudget(
    db,
    { maxQueries: 6, allowScans: { projects: LISTS, agents: LISTS, usage_limits: LISTS, push_subscriptions: LISTS } },
    (counted) => {
      const store = storeAt(counted, clock);
      expect(store.projects.list().map((project) => project.id)).toEqual(['p1', 'p2']);
      expect(store.agents.list()).toEqual([{ name: 'Coder', role: 'coder', readOnly: true, custom: true }]);
      expect(store.usageLimits.list()).toMatchObject([
        { id: 'u1', providerKey: 'claude', label: 'Work', auth: { signedIn: true }, quotaWindows: [{ usedPercent: 42, resetsAt: 5_000 }] },
      ]);
      expect(store.pushSubscriptions.list()).toEqual([{ endpoint: 'https://push/a', p256dh: 'k2', auth: 'a2' }]);
      expect(store.settings.get()).toMatchObject({
        theme: 'carbon', highlight: 'rose', notify: false, notifyEvents: { failures: false, questions: true },
        leadDefault: { runner: 'codex', model: 'gpt-5', speed: 'fast' }, spillWatermarkPercent: 60,
      });
    },
  );

  // Removals, again with no scan allowed; a project takes its preview with it.
  await withinBudget(db, { maxQueries: 20 }, (counted) => {
    const store = storeAt(counted, clock);
    expect(store.pushSubscriptions.remove('https://push/a')).toBe(true);
    expect(store.usageLimits.remove('u1')).toBe(true);
    expect(store.agents.remove('Coder')).toBe(true);
    store.settings.set({ leadDefault: null });
    expect(store.settings.get().leadDefault).toBeNull();
    expect(store.projects.remove('p1')).toBe(true);
    expect(store.previews.get('p1')).toBeUndefined();
  });

  expect(() => db.prepare('INSERT INTO settings (id) VALUES (2)').run()).toThrow(/CHECK/);
  expect(() => db.prepare('INSERT INTO settings (id) VALUES (1)').run()).toThrow(/UNIQUE/);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
