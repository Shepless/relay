import { afterEach, expect, test } from 'vitest';
import { previewHost, visit } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
afterEach(() => host.close());

test('two projects run concurrent previews, each on its own wildcard origin with its own previews row', async () => {
  host = await previewHost();
  const { manager, store, url } = host;

  await manager.control('p-a', { action: 'start' });
  await manager.control('p-b', { action: 'start' });

  expect(await manager.status('p-a')).toMatchObject({ state: 'running', url: 'https://p-a.preview.example.test/' });
  expect(await manager.status('p-b')).toMatchObject({ state: 'running', url: 'https://p-b.preview.example.test/' });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: 'https://p-a.preview.example.test/' });
  expect(store.previews.get('p-b')).toMatchObject({ state: 'running', url: 'https://p-b.preview.example.test/' });

  expect(await visit(url, '/page?x=1', 'p-a.preview.example.test')).toMatch(/^A \/page\?x=1 127\.0\.0\.1:\d+$/);
  expect(await visit(url, '/page?x=1', 'P-B.preview.example.test:443')).toMatch(/^B \/page\?x=1 /);
  // with no preview host, the path fallback reaches the project named in the path
  expect(await visit(url, '/preview/p-b/deep/page', 'relay.example.test')).toMatch(/^B \/deep\/page /);
  // a host for no running preview is refused, never sent to another project's
  expect(await visit(url, '/', 'p-c.preview.example.test')).toContain('not running');
  // a path that names another host is refused, never sent there (here: the sidecar)
  const inside = host.sidecar.url.replace(/^http:/, '');
  const sidecarCalls = host.sidecar.calls.length;
  expect(await visit(url, `/${inside}/previews/p-b`, 'p-a.preview.example.test')).toContain('not inside the preview');
  expect(await visit(url, `/preview/p-a/${inside}/previews/p-b`, 'relay.example.test')).toContain('not inside the preview');
  expect(host.sidecar.calls.length).toBe(sidecarCalls);
});
