import { openGlobalStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { bootRecover } from './main';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test('bootRecover purges stale concurrency_leases and wakes only projects with active, queued, or release-ready work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-boot-'));
  dirs.push(dir);
  const { conn, store } = openGlobalStore(join(dir, 'global.db'), () => 1_000);
  try {
    store.projects.add({ id: 'p-active', name: 'Active', path: '/a', position: 1 });
    store.projects.add({ id: 'p-queued', name: 'Queued', path: '/q', position: 2 });
    store.projects.add({ id: 'p-release', name: 'Release', path: '/r', position: 3 });
    store.projects.add({ id: 'p-idle', name: 'Idle', path: '/i', position: 4 });
    store.projects.setSummary('p-active', { title: 'Active', active: 1, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-queued', { title: 'Queued', active: 0, queued: 2, needs: 0, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-release', { title: 'Release', active: 0, queued: 0, needs: 0, releaseReady: 1, updatedAt: 1_000 });
    store.projects.setSummary('p-idle', { title: 'Idle', active: 0, queued: 0, needs: 1, releaseReady: 0, updatedAt: 1_000 });

    // Seed stale leases from a prior crashed server instance.
    store.leases.acquire({ scope: 'agent', holder: 'agent:stale', projectId: 'p-active', capacity: 4, ttlMs: 120_000 });
    store.leases.acquire({ scope: 'test', holder: 'test:stale', projectId: 'p-queued', capacity: 2, ttlMs: 120_000 });
    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 2 });

    const wake = vi.fn<(id: string) => Promise<void>>(() => Promise.resolve());
    const woken = bootRecover(conn, store, { wake });

    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 0 });
    expect(woken).toEqual(['p-active', 'p-queued', 'p-release']);
    expect(wake.mock.calls.map(([id]) => id)).toEqual(['p-active', 'p-queued', 'p-release']);
  } finally {
    conn.db.close();
  }
});
