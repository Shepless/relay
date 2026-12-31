import { serverToEngine, type ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { Handoffs } from './handoffs';

test('one stalled project and a pending pull do not block siblings, and stale replies cannot settle a new generation', async ({ onTestFinished }) => {
  vi.useFakeTimers({ now: 100 });
  const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
  const { store, conn } = openGlobalStore(join(dir, 'global.db'));
  onTestFinished(() => {
    vi.useRealTimers();
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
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
