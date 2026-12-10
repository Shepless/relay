import { afterEach, expect, test } from 'vitest';
import { IDLE_MS, previewHost, visit } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
afterEach(() => host.close());

test('an unvisited preview stops after the idle window, a visited or pinned one keeps running', async () => {
  host = await previewHost();
  const { manager, store, clock, url } = host;
  await manager.control('p-a', { action: 'start' });
  await manager.control('p-b', { action: 'start' });
  await manager.control('p-b', { action: 'pin', pinned: true });

  clock.now += IDLE_MS - 1;
  expect(await manager.stopIdle()).toEqual([]);
  await visit(url, '/', 'p-a.preview.example.test');

  clock.now += IDLE_MS - 1;
  expect(await manager.stopIdle()).toEqual([]);

  clock.now += 2;
  expect(await manager.stopIdle()).toEqual(['p-a']);
  expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped', url: null });
  expect(store.previews.get('p-b')).toMatchObject({ state: 'running', pinned: true });
  expect(await manager.status('p-b')).toMatchObject({ state: 'running', pinned: true });
});

test('overlapping idle sweeps stop each preview once, and one restarted after its idle window is not swept', async () => {
  host = await previewHost();
  const { manager, store, clock, sidecar } = host;
  await manager.control('p-a', { action: 'start' });
  await manager.control('p-b', { action: 'start' });

  clock.now += IDLE_MS + 1;
  await manager.control('p-b', { action: 'restart' });
  expect(await Promise.all([manager.stopIdle(), manager.stopIdle()])).toEqual([['p-a'], ['p-a']]);
  expect(sidecar.calls.filter(({ path }) => path === '/previews/p-a/stop')).toHaveLength(1);
  expect(store.previews.get('p-b')).toMatchObject({ state: 'running' });
});
