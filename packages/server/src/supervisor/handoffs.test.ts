import { serverToEngine, type ServerToEngine } from '@relay-v3/contract';
import { GlobalStore, openGlobalStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Handoffs } from './handoffs';

function fixture() {
  vi.useFakeTimers({ now: 100 });
  const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
  const { store, conn } = openGlobalStore(join(dir, 'global.db'));
  onTestFinished(() => {
    vi.useRealTimers();
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, conn };
}

test('one stalled project and a pending pull do not block siblings, and stale replies cannot settle a new generation', async () => {
  const { dir, store } = fixture();
  const pending = store.pendingHandoffs;
  const repo = 'o/r';
  for (const id of ['a', 'b']) {
    store.projects.add({ id, name: id, path: join(dir, id), position: 0 });
    const numbers = id === 'a' ? [1, 2, 3] : [1];
    store.githubPulls.syncProjectPulls(id, numbers.map((prNumber) => ({
      repo, prNumber, prKind: 'slice', localId: String(prNumber), title: 'linked', url: 'u', branch: 'b',
    })));
    for (const n of numbers) pending.enqueuePull(id, repo, n);
  }
  const sequence = pending.enqueuePreview('a', 1, 'failed');
  const sent: [string, ServerToEngine][] = [];
  const diagnostics: string[] = [];
  let stalled = true;
  const wake = vi.fn(async (id: string) => {
    if (id === 'b' && stalled) await new Promise<void>(() => {});
  });
  const service = new Handoffs({ pending, diagnose: (reason) => diagnostics.push(reason), engines: {
    wake, send: (id, message) => {
      sent.push([id, serverToEngine.parse(message)]);
      return true;
    },
  } });
  const pull = (prNumber: number, generation = 1) => ({ type: 'handoff.pull', repo, prNumber, generation } as const);
  const first = service.sweep();
  await vi.advanceTimersByTimeAsync(0);
  expect(wake).toHaveBeenCalledTimes(2);
  expect(sent).toHaveLength(4);
  expect(sent.splice(0)).toEqual(expect.arrayContaining([
    ['a', { type: 'handoff.previews', failures: [{ sequence, occurredAt: 1, detail: 'failed' }] }],
    ['a', pull(1)], ['a', pull(2)], ['a', pull(3)],
  ]));
  service.receiveHandoff('a', { type: 'handoff.previewsAck', through: sequence });
  const ack = { type: 'handoff.pullAck', repo, prNumber: 1, generation: 1, outcome: 'reconciled' } as const;
  service.receiveHandoff('a', { ...ack, outcome: 'pending' });
  service.receiveHandoff('a', { ...ack, prNumber: 2, outcome: 'unlinked' });
  pending.enqueuePull('a', repo, 3);
  service.receiveHandoff('a', { ...ack, prNumber: 3 });
  await vi.advanceTimersByTimeAsync(10_000);
  await first;
  expect(diagnostics).toHaveLength(2);
  await service.sweep();
  expect(sent.splice(0)).toEqual([['a', pull(3, 2)]]);
  service.receiveHandoff('a', { ...ack, prNumber: 3, generation: 2 });
  stalled = false;
  await vi.advanceTimersByTimeAsync(20_000);
  await service.sweep();
  expect(sent.splice(0)).toEqual([['b', pull(1)]]);
  await vi.advanceTimersByTimeAsync(30_000);
  await service.sweep();
  expect(sent.splice(0)).toEqual([['b', pull(1)]]);
  service.receiveHandoff('b', ack);
  await vi.advanceTimersByTimeAsync(60_000);
  await service.sweep();
  expect(sent).toEqual([['a', pull(1)]]);
});

test('one sweep claims one page per queue from 100 pages and acknowledges by index', async () => {
  const { conn, store, dir } = fixture();
  store.projects.add({ id: 'a', name: 'a', path: join(dir, 'a'), position: 0 });
  conn.db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 3200)
    INSERT INTO pending_handoffs(project_id, occurred_at, detail, due_at)
      SELECT 'a', 1, 'failed', iif(i = 1, 1, ${Number.MAX_SAFE_INTEGER}) FROM n;
    INSERT INTO github_pulls(project_id, repo, pr_number, pr_kind, local_id, title, url, branch, sync_generation, sync_due_at)
      SELECT project_id, 'o/r', sequence, 'slice', sequence, 'linked', 'u', 'b', 1, 1 FROM pending_handoffs;
  `);
  const sent: ServerToEngine[] = [];
  const wake = vi.fn(() => Promise.resolve());
  const plans: string[] = [];
  const budget = (maxQueries: number, work: (service: Handoffs) => void | Promise<void>) =>
    withinBudget(conn.db, { maxQueries }, db => {
      const { pendingHandoffs } = new GlobalStore({
        db, transaction: conn.transaction.bind(conn), changed: conn.changed.bind(conn),
        prepare(sql) {
          const plan = conn.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
          expect(plan).not.toContain('TEMP B-TREE');
          plans.push(plan);
          return db.prepare(sql);
        },
      });
      return work(new Handoffs({
        pending: pendingHandoffs, diagnose: reason => { throw new Error(reason); },
        engines: { wake, send: (_, message) => { sent.push(message); return true; } },
      }));
    });

  await budget(3, service => service.sweep());
  expect(wake).toHaveBeenCalledTimes(1);
  const previews = sent.filter(message => message.type === 'handoff.previews');
  expect(previews).toHaveLength(1);
  const firstPage = Array.from({ length: 32 }, (_, i) => i + 1);
  expect(previews[0]!.failures.map(row => row.sequence)).toEqual(firstPage);
  const pulls = sent.filter(message => message.type === 'handoff.pull');
  expect(pulls.map(row => row.prNumber).sort((a, b) => a - b)).toEqual(firstPage);
  for (const index of ['pending_handoffs_due', 'pending_handoffs_project', 'github_pulls_sync_due']) {
    expect(plans.join('\n')).toMatch(new RegExp(`SEARCH .* INDEX ${index}\\b`));
  }
  await budget(2, service => service.receiveHandoff('a', { type: 'handoff.previewsAck', through: 32 }));
  await budget(1, service => service.receiveHandoff('a', {
    type: 'handoff.pullAck', repo: 'o/r', prNumber: 1, generation: 1, outcome: 'reconciled',
  }));
  expect(store.pendingHandoffs.claimPreviews()?.failures[0]?.sequence).toBe(33);
  expect(conn.prepare("SELECT sync_due_at FROM github_pulls WHERE project_id = 'a' AND pr_number = 1").get()?.sync_due_at).toBeNull();
});
