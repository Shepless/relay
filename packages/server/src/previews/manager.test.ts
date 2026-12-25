import { expect, test } from 'vitest';
import { controlStore } from '../control/fixture';
import { PreviewManager } from './manager';

type Adapter = ConstructorParameters<typeof PreviewManager>[0]['adapters'][number];
type Read = Awaited<ReturnType<Adapter['status']>>;

const running: Read = { state: 'running', services: [] };
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a health check reads four previews at once, so a stalled one holds up no other, and never overlaps itself', async () => {
  const store = controlStore({ now: 1 });
  /** The status reads not yet answered, by project. */
  const reads = new Map<string, (read: Read) => void>();
  const asked: string[] = [];
  const adapter = {
    kind: 'console',
    surface: 'console',
    capabilities: { httpProxy: false, worktrees: false },
    start: async () => running,
    status: (projectId: string) => {
      asked.push(projectId);
      return new Promise<Read>((resolve) => reads.set(projectId, resolve));
    },
  } as unknown as Adapter;
  const manager = new PreviewManager({ store, adapters: [adapter], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1 });
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `p-${n}`);
  for (const [position, id] of ids.entries()) {
    store.projects.add({ id, name: id, path: `/projects/${id}`, position: position + 10 });
    manager.configure(id, { kind: 'console', name: 'job', command: 'node' });
    await manager.control(id, { action: 'start' });
  }
  const answer = async (id: string, read: Read = running) => {
    reads.get(id)!(read);
    reads.delete(id);
    await flush();
  };

  const check = manager.checkActive();
  expect(manager.checkActive()).toBe(check);
  await flush();
  expect(asked).toEqual(ids.slice(0, 4));

  // p-1 stays stalled while every other project is read and recorded
  await answer('p-2', { state: 'failed', services: [] });
  for (const id of ids.slice(2)) await answer(id);
  expect(asked).toEqual(ids);
  expect(store.previews.get('p-2')?.state).toBe('failed');

  await answer('p-1');
  await check;
});
