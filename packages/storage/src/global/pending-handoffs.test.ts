import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openGlobalStore } from './store';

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
