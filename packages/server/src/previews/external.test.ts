import { expect, test } from 'vitest';
import type { PreviewConfig } from '@relay-v3/contract';
import { controlStore } from '../control/fixture';
import { ExternalAdapter, externalAvailable } from './external';
import { PreviewManager } from './manager';
import { CATALOG_WITH_PROVIDER } from './fixture';

const connection = { id: 'c1', integrationKey: 'docker-registry', label: 'Staging', config: {} } as const;

const setup = () => {
  const store = controlStore({ now: 1 });
  return { store, adapter: new ExternalAdapter(store, CATALOG_WITH_PROVIDER) };
};
const external = (extra: Partial<Extract<PreviewConfig, { kind: 'external' }>> = {}): PreviewConfig => ({ kind: 'external', integrationKey: 'docker-registry', ...extra });
const start = (adapter: ExternalAdapter, config: PreviewConfig) => adapter.start('p-a', { config, folder: '/projects/a', target: null });

test('only an http(s) address without a sign-in is shown, and it is never reached through the server', async () => {
  const { adapter } = setup();
  expect(await start(adapter, external({ url: 'https://staging.example.com/app?x=1' }))).toEqual({
    state: 'running',
    url: 'https://staging.example.com/app?x=1',
    services: [{ name: 'docker-registry', state: 'running' }],
  });
  expect(await adapter.upstream()).toBeNull();
  expect(await adapter.refresh('p-a')).toMatchObject({ state: 'running' });
  expect(await adapter.stop('p-a')).toEqual({ state: 'stopped', services: [] });
  await expect(adapter.refresh('p-a')).rejects.toMatchObject({ code: 'conflict' });

  for (const url of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///etc/passwd', 'ftp://example.com', 'https://user:secret@example.com/', 'not a url']) {
    await expect(start(adapter, external({ url })), url).rejects.toMatchObject({ code: 'invalid' });
  }
  // shown with no address at all, for a provider whose page the browser finds itself
  expect(await start(adapter, external())).toMatchObject({ state: 'running', url: null });
});

test('the integration must provide an external preview, and a connection named must be its own and connected', async () => {
  const { store, adapter } = setup();
  for (const integrationKey of ['relay', 'local-docker', 'nothing']) {
    await expect(start(adapter, { kind: 'external', integrationKey })).rejects.toMatchObject({ code: 'invalid' });
  }
  await expect(start(adapter, external({ connectionId: 'c1' }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('No docker-registry connection') });

  store.integrations.save(connection);
  await expect(start(adapter, external({ connectionId: 'c1' }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('untested') });
  store.integrations.recordTest('c1', { status: 'connected', error: null });
  expect((await start(adapter, external({ connectionId: 'c1' }))).state).toBe('running');
  // an adapter registered for another project's config kind is refused
  await expect(start(adapter, { kind: 'web-compose', composeFile: 'compose.yaml' })).rejects.toMatchObject({ code: 'invalid' });
});

test('an external preview is available once a provider has a connected connection', () => {
  const { store } = setup();
  expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(false);
  store.integrations.save(connection);
  expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(false);
  store.integrations.recordTest('c1', { status: 'connected', error: null });
  expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(true);
  // the real catalog has no external provider, whatever is connected
  expect(externalAvailable(store)).toBe(false);
});

test('saving an external preview no real provider offers is refused, and nothing is kept', () => {
  const store = controlStore({ now: 1 });
  const manager = new PreviewManager({ store, adapters: [new ExternalAdapter(store)], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 1_000, now: () => 1 });
  expect(() => manager.configure('p-a', { kind: 'external', integrationKey: 'external', url: 'https://staging.example.com' }))
    .toThrow('not an integration that provides an external preview');
  expect(store.previews.get('p-a')?.config ?? null).toBeNull();
});
