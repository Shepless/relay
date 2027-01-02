import { withinBudget } from '@relay-v3/storage/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection, storeAt } from '../../src/global/fixture';
import { openGlobalStore } from '../../src/global/store';
import { GLOBAL_MIGRATIONS, migrate } from '../../src/index';

describe('Host access', () => {
  test('host access starts local and undismissed, saves a patch, dismisses onboarding and resets to the local hatch, announcing each write', () => {
    const clock = { now: 5_000 };
    const announced: (readonly [string, string | number])[] = [];
    const { hostAccess } = storeAt(migratedGlobalDb(), clock, announced);

    expect(hostAccess.get()).toMatchObject({ listenMode: 'local', port: 4170, authMode: 'local', tokenBlob: null, tokenGeneration: 1, onboardingDismissedAt: null, updatedAt: 0 });

    const token = new Uint8Array([1, 2, 3]);
    const saved = hostAccess.save({ listenMode: 'network', authMode: 'token', tokenBlob: token, tokenKeyVersion: 1, tokenHint: 'rly_…abcd', previewDomain: 'p.example.com' });
    expect(saved).toMatchObject({ listenMode: 'network', authMode: 'token', tokenKeyVersion: 1, tokenHint: 'rly_…abcd', previewDomain: 'p.example.com', updatedAt: 5_000 });
    expect(new Uint8Array(saved.tokenBlob ?? [])).toEqual(token);
    expect(hostAccess.save({ port: 8080 })).toMatchObject({ port: 8080, authMode: 'token' }); // a field left out is kept

    hostAccess.dismissOnboarding(7_000);
    expect(hostAccess.get().onboardingDismissedAt).toBe(7_000);

    expect(hostAccess.reset()).toMatchObject({ listenMode: 'local', port: 4170, authMode: 'local', tokenBlob: null, tokenHint: null, previewDomain: 'p.example.com', onboardingDismissedAt: 7_000 });
    expect(announced).toEqual([['host_access', 1], ['host_access', 1], ['host_access', 1], ['host_access', 1]]);
  });

  test('a network listener without token or Cloudflare auth is rejected and leaves the row unchanged', () => {
    const { hostAccess } = storeAt(migratedGlobalDb(), { now: 1 });
    expect(() => hostAccess.save({ listenMode: 'network' })).toThrow(/needs token or Cloudflare/);
    expect(hostAccess.save({ listenMode: 'network', authMode: 'cloudflare' }).listenMode).toBe('network');
    expect(() => hostAccess.save({ authMode: 'local' })).toThrow(/needs token or Cloudflare/);
    expect(hostAccess.get().authMode).toBe('cloudflare');
  });
});

describe('Host inbox state', () => {
  const signIn = { kind: 'sign_in', entityId: 'claude', occurrence: '1' };
  const preview = { kind: 'preview_down', entityId: 'p1', occurrence: '7', projectId: 'p1' };

  test('triage and sent alerts hold for one occurrence and are forgotten once the alert clears or its project goes', () => {
    const db = migratedGlobalDb();
    const clock = { now: 100 };
    const announced: (readonly [string, string | number])[] = [];
    const store = storeAt(db, clock, announced);
    store.projects.add({ id: 'p1', name: 'p1', path: '/w/p1', position: 0 });
    announced.length = 0;

    store.hostInbox.markAlerted(signIn);
    store.hostInbox.snooze(signIn, 500);
    clock.now = 200;
    store.hostInbox.snooze(preview, 900);
    expect(store.hostInbox.list()).toEqual([
      { ...signIn, projectId: null, snoozedUntil: 500, alertedAt: 100 },
      { ...preview, snoozedUntil: 900, alertedAt: null },
    ]);
    expect(announced).toContainEqual(['host_inbox_state', 'claude']);

    store.hostInbox.unsnooze(signIn);
    store.hostInbox.unsnooze(preview);
    expect(store.hostInbox.list()).toMatchObject([{ snoozedUntil: null, alertedAt: 100 }, { snoozedUntil: null }]);

    // a new occurrence does not inherit what was done with the last one
    store.hostInbox.snooze({ ...signIn, occurrence: '2' }, 900);
    expect(store.hostInbox.list()[0]).toMatchObject({ occurrence: '2', snoozedUntil: 900, alertedAt: null });

    expect(store.hostInbox.retain([{ ...signIn, occurrence: '2' }, preview])).toBe(0);
    expect(store.hostInbox.retain([preview])).toBe(1);
    expect(store.hostInbox.list().map((row) => row.kind)).toEqual(['preview_down']);
    store.projects.remove('p1');
    expect(store.hostInbox.list()).toEqual([]);
    store.hostInbox.markAlerted(signIn);
    expect(store.hostInbox.retain([])).toBe(1);
  });
});

describe('Inbox head', () => {
  type Item = Parameters<ReturnType<typeof storeAt>['inboxHead']['replace']>[1][number];

  const item = (entityId: string, over: Partial<Item> = {}): Item => ({
    kind: 'question', entityId, priority: 'low', occurrence: '1', occurredAt: 1, title: entityId, subtitle: '',
    readAt: null, snoozedUntil: null, metaJson: null, badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
    actions: [{ verb: 'open', label: 'Open' }], ...over,
  });
  // Home reads every project's head at once; the cap keeps both tables to a few rows per project.
  const allowScans = { inbox_head: 'every head, capped per project', inbox_head_meta: 'one row per project' };
  const counts = { high: 2 };
  const addProject = (store: ReturnType<typeof storeAt>, id: string, position = 0): void =>
    store.projects.add({ id, name: id, path: `/w/${id}`, position });

  test('039 adds the inbox head to a populated database without touching its projects', () => {
    const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 38));
    db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'A', '/w/a', 0, 1, 'A', 1)");
    const before = db.prepare('SELECT * FROM projects').all();

    migrate(plainConnection(db), GLOBAL_MIGRATIONS.slice(0, 39)); // 039 alone: a later migration may add project columns
    expect(db.prepare('SELECT * FROM projects').all()).toEqual(before);

    migrate(plainConnection(db), GLOBAL_MIGRATIONS);
    expect(storeAt(db, { now: 0 }).inboxHead.listAll(0)).toEqual([]); // not reported yet, not an empty inbox
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('replace swaps one project\'s head whole, keeps the most important rows, and removal cascades', async () => {
    const db = migratedGlobalDb();
    const announced: (readonly [string, string | number])[] = [];

    await withinBudget(db, { maxQueries: 700, allowScans }, (counted) => {
      const store = storeAt(counted, { now: 0 }, announced);
      addProject(store, 'p1');
      addProject(store, 'p2', 1);
      store.inboxHead.replace('p2', [item('other')], counts, 5);

      const activity = Array.from({ length: 51 }, (_, i) => item(`a${i}`, { occurredAt: 100 + i }));
      const question = item('old-question', { priority: 'high', snoozedUntil: 900 });
      const card = item('card', { priority: 'high' });
      expect(store.inboxHead.itemsOf('p1')).toEqual({ synced: false, items: [] });
      expect(store.inboxHead.replace('p1', [...activity, question, card], { high: 1 }, 10)).toBe(true);
      const head = (now: number) => store.inboxHead.listAll(now).find((row) => row.projectId === 'p1')!;
      const ids = (now: number): string[] => head(now).items.map((row) => row.entityId);
      expect(ids(899)).toHaveLength(51); // High rows sit beside the cap of the rest
      expect(ids(899)).not.toContain('a0');
      expect(ids(900)).toContain('old-question');
      expect(head(0).counts).toEqual({ high: 1 });
      expect(head(0).items.find((row) => row.entityId === 'card')).toEqual(card);
      expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high').map((row) => row.entityId).sort()).toEqual(['card', 'old-question']);
      expect(store.inboxHead.dueItems(899)).toEqual([]);
      expect(store.inboxHead.dueItems(900)).toMatchObject([{ projectId: 'p1', entityId: 'old-question' }]);

      // the High rows have their own cap
      const many = Array.from({ length: 201 }, (_, i) => item(`h${i}`, { priority: 'high', occurredAt: i }));
      store.inboxHead.replace('p1', [...many, ...activity], counts, 11);
      expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high')).toHaveLength(200);
      expect(ids(0)).toHaveLength(250);
      store.inboxHead.replace('p1', [...activity, question], counts, 12);

      // a failing replace leaves the last head standing
      expect(() => store.inboxHead.replace('p1', [item('x'), item('x')], { high: 0 }, 20)).toThrow(/UNIQUE/);
      expect(ids(900)).toHaveLength(51);

      expect(store.inboxHead.replace('p1', [], { high: 0 }, 30)).toBe(true);
      expect(ids(900)).toEqual([]);
      expect(store.inboxHead.replace('gone', [item('x')], counts, 30)).toBe(false);

      announced.length = 0;
      expect(store.projects.remove('p2')).toBe(true);
      expect(store.inboxHead.listAll(0).map((head) => head.projectId)).toEqual(['p1']);
    });
    expect(announced).toEqual([['projects', 'p2']]);
    expect(db.prepare("SELECT count(*) AS n FROM inbox_head WHERE project_id = 'p2'").get()).toEqual({ n: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('a stale mark keeps the rows until the next sync, and the earliest future wake time is found by its index', () => {
    const db = migratedGlobalDb();
    const announced: (readonly [string, string | number])[] = [];
    const store = storeAt(db, { now: 0 }, announced);
    addProject(store, 'p1');
    addProject(store, 'p2', 1);
    store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 }), item('c')], counts, 10);
    announced.length = 0;

    store.inboxHead.markStale('p1');
    store.inboxHead.markStale('p1');
    store.inboxHead.markStale('p2'); // crashed before it ever synced
    store.inboxHead.markStale('gone');
    expect(announced).toEqual([['inbox_head', 'p1'], ['inbox_head', 'p2']]);
    expect(store.inboxHead.listAll(0)).toEqual([
      { projectId: 'p1', syncedAt: 10, stale: true, counts, items: [item('c')] },
      { projectId: 'p2', syncedAt: null, stale: true, counts: { high: 0 }, items: [] },
    ]);
    store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 })], counts, 20);
    expect(store.inboxHead.listAll(0)[0]).toMatchObject({ syncedAt: 20, stale: false });

    expect(store.inboxHead.earliestSnooze(0)).toBe(200);
    expect(store.inboxHead.earliestSnooze(200)).toBe(300);
    expect(store.inboxHead.earliestSnooze(300)).toBeNull();
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT MIN(snoozed_until) FROM inbox_head WHERE snoozed_until IS NOT NULL AND snoozed_until > 0').all() as { detail: string }[];
    expect(plan.map(({ detail }) => detail)).toEqual([expect.stringMatching(/USING COVERING INDEX inbox_head_snoozed/)]);
  });
});

describe('Pending handoffs', () => {
  test('a lost preview page survives restart and only a delivered project prefix can advance the queue', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
    let now = 10;
    const open = () => openGlobalStore(join(dir, 'global.db'), () => now);
    let host = open();
    onTestFinished(() => {
      host.conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    for (const id of ['a', 'b']) host.store.projects.add({ id, name: id, path: join(dir, id), position: 0 });
    const pending = host.store.pendingHandoffs;
    const failures = host.conn.transaction(() => Array.from({ length: 33 }, (_, i) => {
      if (i === 1) pending.enqueuePreview('b', 1, 'other');
      const detail = `failure ${i}`;
      return { sequence: pending.enqueuePreview('a', 1, detail), occurredAt: 1, detail };
    }));
    expect(pending.claimPreviews()).toEqual({ projectId: 'a', failures: failures.slice(0, 32), attempt: 1 });
    expect(pending.acknowledgePreviews('a', failures[32]!.sequence)).toBe(false);
    expect(pending.acknowledgePreviews('b', failures[0]!.sequence)).toBe(false);
    expect(pending.claimPreviews()).toMatchObject({ projectId: 'b' });
    host.conn.db.close();
    host = open();
    const recovered = host.store.pendingHandoffs;
    const newer = recovered.enqueuePreview('a', now, 'new');
    expect(recovered.claimPreviews()).toBeUndefined();
    now += 30_000;
    expect(recovered.claimPreviews()).toEqual({ projectId: 'a', failures: failures.slice(0, 32), attempt: 2 });
    const through = failures[30]!.sequence;
    expect(recovered.acknowledgePreviews('a', through)).toBe(true);
    expect(recovered.acknowledgePreviews('a', through)).toBe(false);
    expect(recovered.claimPreviews()?.failures).toEqual([...failures.slice(31), { sequence: newer, occurredAt: 10, detail: 'new' }]);
  });
});
