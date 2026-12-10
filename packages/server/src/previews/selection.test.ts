import { afterEach, expect, test } from 'vitest';
import { previewHost } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
afterEach(() => host.close());

test('a preview runs on the adapter its recipe needs, and one with no Compose preview is stopped without a sidecar 404', async () => {
  host = await previewHost();
  const { manager, sidecar, store } = host;
  store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
  manager.saveRecipe('p-a', 'docker compose -f compose.yaml up');
  manager.saveRecipe('p-b', 'npm run dev');

  // a Compose recipe asks the sidecar; a plain local recipe, or none saved yet, never does
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', adapter: 'web-compose' });
  const sidecarCalls = sidecar.calls.length;
  expect(await manager.status('p-b')).toMatchObject({ state: 'stopped', services: [], adapter: 'web-process' });
  expect(await manager.status('p-c')).toMatchObject({ state: 'stopped', url: null, services: [], adapter: 'web-process' });
  expect(sidecar.calls.length).toBe(sidecarCalls);

  // a sidecar without preview routes (v2's) answers 404: the Compose preview is stopped, not an error
  sidecar.serves = false;
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', services: [], adapter: 'web-compose' });
});

test('a recipe saved after a run picks its adapter afresh: Compose to a local command and back', async () => {
  host = await previewHost();
  const { manager, sidecar } = host;
  const sidecarCalls = (action: string) => sidecar.calls.filter((call) => call.path === `/previews/p-a/${action}`).length;
  await manager.control('p-a', { action: 'start' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });

  // a running preview stays on its adapter until it is started again, which stops it there and moves it
  manager.saveRecipe('p-a', 'npm run dev');
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });
  // (the fixture's folder does not exist, so the local process fails to spawn: it was asked, not the sidecar)
  await expect(manager.control('p-a', { action: 'start' })).rejects.toThrow('spawn');
  expect(sidecarCalls('stop')).toBe(1);
  expect((await manager.status('p-a')).adapter).toBe('web-process');

  // stopped, a Compose recipe goes back to the sidecar for status and start alike
  await manager.control('p-a', { action: 'stop' });
  manager.saveRecipe('p-a', 'docker compose up');
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', adapter: 'web-compose' });
  await manager.control('p-a', { action: 'start' });
  expect(sidecarCalls('start')).toBe(2);
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });
});
