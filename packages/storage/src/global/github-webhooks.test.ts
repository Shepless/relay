import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const SECRET = new Uint8Array([1, 2, 3]);
const hook = (hookId: number, nextSyncAt = 5000) => ({ hookId, hookUrl: `https://api.github.com/repos/o/r/hooks/${hookId}`, secretBlob: SECRET, secretKeyVersion: 1, nextSyncAt });

function setup() {
  const db = migratedGlobalDb();
  const clock = { now: 1000 };
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, clock, announced);
  const watch = (id: string, repo: string) => {
    store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });
    store.githubPulls.setProjectRepo(id, repo);
  };
  const told = () => announced.splice(0).filter(([t]) => t === 'github_webhooks').map(([, id]) => id);
  return { clock, hooks: store.githubWebhooks, watch, told, announced };
}

test('wanted is the distinct watched repositories and the shared count says how many projects use one', () => {
  const { hooks, watch } = setup();
  watch('a', 'O/R');
  watch('b', 'o/r');
  watch('c', 'o/other');
  expect(hooks.wanted()).toEqual(['o/other', 'o/r']);
  expect(hooks.sharedProjectCount('O/r')).toBe(2);
});

test('a hook is registered, found by repository or GitHub id, verified once and only announced on state changes', () => {
  const { clock, hooks, told } = setup();
  hooks.upsertPending('O/R');
  expect(told()).toEqual(['o/r']);
  hooks.upsertPending('o/r');
  expect(told()).toEqual([]);
  expect(hooks.get('o/r')).toMatchObject({ state: 'pending', hookId: null });

  hooks.saveSynced('o/r', hook(7));
  expect(told()).toEqual(['o/r']);
  hooks.saveSynced('o/r', hook(7, 9000));
  expect(told()).toEqual([]);
  expect(hooks.getByHookId(7)).toMatchObject({ repo: 'o/r', state: 'registered', nextSyncAt: 9000 });
  expect(hooks.getByHookId(8)).toBeUndefined();
  expect(hooks.markDelivered(99, 1)).toBe(false);

  clock.now = 2000;
  expect(hooks.markDelivered(7, 2000)).toBe(true);
  expect(told()).toEqual(['o/r']);
  expect(hooks.verifiedRepos()).toEqual(['o/r']);
  // a re-sync under the same hook id keeps it verified
  hooks.saveSynced('o/r', hook(7));
  expect(hooks.get('o/r')?.state).toBe('verified');

  // within five seconds: no write; after: the timestamp moves, still silent
  hooks.markDelivered(7, 2000 + 4_999);
  expect(hooks.get('o/r')?.lastDeliveryAt).toBe(2000);
  hooks.markDelivered(7, 2000 + 5_000);
  expect(hooks.get('o/r')?.lastDeliveryAt).toBe(7_000);
  expect(told()).toEqual([]);

  // a problem drops a verified hook back to registered, keeping its secret
  hooks.saveProblem('o/r', { problem: 'delivery_failed', detail: 'timeout', responseCode: 502, nextSyncAt: 3000, blocked: false });
  expect(hooks.get('o/r')).toMatchObject({ state: 'registered', problem: 'delivery_failed', lastResponseCode: 502, failures: 1, hookId: 7 });
  expect(told()).toEqual(['o/r']);
  hooks.saveProblem('o/r', { problem: 'delivery_failed', detail: 'timeout', responseCode: 502, nextSyncAt: 4000, blocked: false });
  expect(told()).toEqual([]);
  // the next sync records GitHub's fresh response code; the signed delivery that verifies it again clears the stale one
  hooks.saveSynced('o/r', { ...hook(7), lastResponseCode: 200 });
  expect(hooks.get('o/r')).toMatchObject({ state: 'registered', problem: null, lastResponseCode: 200, lastDeliveryAt: null });
  hooks.saveProblem('o/r', { problem: 'delivery_failed', detail: null, responseCode: 403, nextSyncAt: 4000, blocked: false });
  hooks.markDelivered(7, 70_000);
  expect(hooks.get('o/r')).toMatchObject({ state: 'verified', lastResponseCode: null, lastDeliveryAt: 70_000 });

  // the same hook id with a new URL or a renewed secret must prove itself with a new signed delivery
  for (const changed of [{ hookUrl: 'https://new.example/api/webhooks/github' }, { secretBlob: new Uint8Array([9, 9, 9]) }, { secretKeyVersion: 2 }]) {
    hooks.markDelivered(7, 70_000);
    told();
    hooks.saveSynced('o/r', { ...hook(7), ...changed });
    expect(hooks.get('o/r')).toMatchObject({ state: 'registered', lastDeliveryAt: null });
    expect(told()).toEqual(['o/r']);
  }

  hooks.saveProblem('p/q', { problem: 'no_admin', detail: null, responseCode: 404, nextSyncAt: 1, blocked: true });
  expect(hooks.get('p/q')).toMatchObject({ state: 'blocked', hookId: null });
});

test('listDue returns due rows oldest first and markDueForRecheck picks them by whether they work', () => {
  const { hooks } = setup();
  hooks.saveSynced('a/a', hook(1, 100));
  hooks.saveSynced('b/b', hook(2, 50));
  hooks.saveSynced('c/c', hook(3, 900));
  hooks.markDelivered(1, 10);
  expect(hooks.listDue(100, 10).map((r) => r.repo)).toEqual(['b/b', 'a/a']);
  expect(hooks.listDue(100, 1).map((r) => r.repo)).toEqual(['b/b']);
  expect(hooks.markDueForRecheck('unverified')).toBe(2);
  expect(hooks.listDue(0, 10).map((r) => r.repo)).toEqual(['b/b', 'c/c']);
  expect(hooks.markDueForRecheck('verified')).toBe(1);
  expect(hooks.listDue(0, 10)).toHaveLength(3);
});

test('setRemoved keeps a removed row out of due work and summaries, upsertPending restarts it, remove deletes it', () => {
  const { hooks, told } = setup();
  hooks.saveSynced('o/r', hook(7));
  hooks.markDelivered(7, 2000);
  hooks.saveProblem('o/r', { problem: 'delivery_failed', detail: null, responseCode: 502, nextSyncAt: 1, blocked: false });
  told();
  hooks.setRemoved('o/r');
  expect(told()).toEqual(['o/r']);
  hooks.setRemoved('o/r');
  expect(told()).toEqual([]);
  expect(hooks.get('o/r')).toMatchObject({ state: 'removed', hookId: null, secretBlob: null, lastResponseCode: null, lastDeliveryAt: null });
  expect(hooks.listDue(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  expect(hooks.summary().totalCount).toBe(0);
  hooks.upsertPending('o/r');
  expect(hooks.get('o/r')).toMatchObject({ state: 'pending', lastResponseCode: null, lastDeliveryAt: null });
  hooks.remove('o/r');
  expect(hooks.get('o/r')).toBeUndefined();
  expect(told()).toEqual(['o/r', 'o/r']);
});

test('summary counts exactly, lists every attention row and listConnected filters and pages past 100 repositories', () => {
  const { hooks, watch } = setup();
  watch('p', 'x/attn-0');
  watch('q', 'x/attn-0');
  for (let i = 0; i < 130; i++) {
    hooks.saveSynced(`x/repo-${String(i).padStart(3, '0')}`, hook(1000 + i));
    hooks.markDelivered(1000 + i, 10 + i);
  }
  for (let i = 0; i < 3; i++) hooks.upsertPending(`x/attn-${i}`);
  hooks.saveProblem('x/attn-1', { problem: 'no_admin', detail: 'Not Found', responseCode: 404, nextSyncAt: 1, blocked: true });
  hooks.saveSynced('x/waiting', hook(5000));
  hooks.upsertPending('x/gone');
  hooks.setRemoved('x/gone');

  const s = hooks.summary();
  expect(s).toMatchObject({ totalCount: 134, verifiedCount: 130, attentionCount: 4 });
  expect(s.attention.map((a) => [a.repo, a.state, a.projectCount])).toEqual([
    ['x/attn-0', 'pending', 2],
    ['x/attn-1', 'blocked', 0],
    ['x/attn-2', 'pending', 0],
    ['x/waiting', 'registered', 0],
  ]);

  const all = hooks.listConnected({ limit: 200 });
  expect(all.total).toBe(130);
  expect(all.rows).toHaveLength(130);
  const page = hooks.listConnected({ offset: 100, limit: 50 });
  expect(page.total).toBe(130);
  expect(page.rows.map((r) => r.repo)).toEqual(all.rows.slice(100).map((r) => r.repo));
  expect(hooks.listConnected({ query: 'REPO-12', limit: 5 })).toMatchObject({ total: 10 });
  expect(hooks.listConnected({ query: 'attn' })).toEqual({ total: 0, rows: [] });
});
