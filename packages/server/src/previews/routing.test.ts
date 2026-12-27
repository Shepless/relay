import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { PreviewManager, WebComposeAdapter } from '../index';
import { IDLE_MS, TOKEN, previewHost, visit } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
afterEach(() => host.close());

test('two projects run concurrent previews, each on its own wildcard origin with its own previews row', async () => {
  host = await previewHost();
  const { manager, store, url } = host;

  await manager.control('p-a', { action: 'start' });
  await manager.control('p-b', { action: 'start' });

  expect(await manager.status('p-a')).toMatchObject({ state: 'running', url: 'https://preview-a.example.test/' });
  expect(await manager.status('p-b')).toMatchObject({ state: 'running', url: 'https://preview-b.example.test/' });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: 'https://preview-a.example.test/' });
  expect(store.previews.get('p-b')).toMatchObject({ state: 'running', url: 'https://preview-b.example.test/' });

  expect(await visit(url, '/page?x=1', 'preview-p-a.example.test')).toMatch(/^A \/page\?x=1 127\.0\.0\.1:\d+$/);
  expect(await visit(url, '/page?x=1', 'PREVIEW-P-B.example.test:443')).toMatch(/^B \/page\?x=1 /);
  // with no preview host, the path fallback reaches the project named in the path
  expect(await visit(url, '/preview/p-b/deep/page', 'relay.example.test')).toMatch(/^B \/deep\/page /);
  // a host for no running preview is refused, never sent to another project's
  expect(await visit(url, '/', 'preview-p-c.example.test')).toContain('not running');
  // a path that names another host is refused, never sent there (here: the sidecar)
  const inside = host.sidecar.url.replace(/^http:/, '');
  const sidecarCalls = host.sidecar.calls.length;
  expect(await visit(url, `/${inside}/previews/p-b`, 'preview-p-a.example.test')).toContain('not inside the preview');
  expect(await visit(url, `/preview/p-a/${inside}/previews/p-b`, 'relay.example.test')).toContain('not inside the preview');
  expect(host.sidecar.calls.length).toBe(sidecarCalls);
});

test('a project is served on its readable name slug, colliding names are told apart by ID, and the project ID still routes', async () => {
  host = await previewHost();
  const { store, sidecar, manager, url } = host;
  const add = async (id: string, name: string, app: string) => {
    store.projects.add({ id, name, path: `/projects/${id}`, position: 5 });
    manager.configure(id, { kind: 'web-compose', composeFile: 'docker-compose.yml' });
    sidecar.upstreams.set(id, sidecar.upstreams.get(app) ?? '');
    await manager.control(id, { action: 'start' });
  };
  await add('abcd1111', 'TikTok', 'p-a');
  expect(await manager.status('abcd1111')).toMatchObject({ url: 'https://preview-tiktok.example.test/' });
  expect(await visit(url, '/x', 'preview-tiktok.example.test')).toMatch(/^A \/x /);
  expect(await visit(url, '/x', 'preview-abcd1111.example.test')).toMatch(/^A \/x /);

  await add('wxyz2222', '  TikTok! ', 'p-b');
  expect(await manager.status('abcd1111')).toMatchObject({ url: 'https://preview-tiktok-abcd.example.test/' });
  expect(await manager.status('wxyz2222')).toMatchObject({ url: 'https://preview-tiktok-wxyz.example.test/' });
  expect(await visit(url, '/', 'preview-tiktok-abcd.example.test')).toMatch(/^A /);
  expect(await visit(url, '/', 'preview-tiktok-wxyz.example.test')).toMatch(/^B /);
  // the shared slug names neither project
  expect(await visit(url, '/', 'preview-tiktok.example.test')).toContain('not running');

  // a rename moves the address at once, and frees the shared slug for the project left with it
  const rename = (name: string) => manager.renameProject('wxyz2222', () => void store.projects.rename('wxyz2222', name));
  expect(await rename('Vine')).toBe('https://preview-vine.example.test/');
  expect(store.previews.get('abcd1111')?.url).toBe('https://preview-tiktok.example.test/');
  expect(await visit(url, '/', 'preview-vine.example.test')).toMatch(/^B /);
  expect(await visit(url, '/', 'preview-tiktok.example.test')).toMatch(/^A /);
  expect(await rename('TikTok')).toBe('https://preview-tiktok-wxyz.example.test/');
});

test('a project whose host label would pass 63 characters, or a host with no domain, is served only at its path', async () => {
  host = await previewHost();
  const { store, sidecar, manager } = host;
  const long = 'a'.repeat(56);
  expect(`preview-${long}`).toHaveLength(64);
  store.projects.add({ id: long, name: '長い', path: '/projects/long', position: 2 });
  manager.configure(long, { kind: 'web-compose', composeFile: 'docker-compose.yml' });
  sidecar.upstreams.set(long, sidecar.upstreams.get('p-a') ?? '');
  await manager.control(long, { action: 'start' });
  expect(await manager.status(long)).toMatchObject({ url: `/preview/${long}/` });

  const bare = new PreviewManager({
    store, adapters: [new WebComposeAdapter({ baseUrl: sidecar.url, token: TOKEN })], targets: async () => [], headCommit: async () => null, domain: null, idleMs: IDLE_MS, now: () => host.clock.now,
  });
  await bare.control('p-a', { action: 'start' });
  expect(await bare.status('p-a')).toMatchObject({ url: '/preview/p-a/' });
  expect(await visit(host.url, '/', 'preview-p-a.example.test')).toMatch(/^A /);
});

test('the preview app is never handed Relay’s Cloudflare or session sign-in, header or cookie, but keeps its own cookies', async () => {
  host = await previewHost();
  const app = createServer((req, res) => res.end(JSON.stringify(req.headers)));
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  host.sidecar.upstreams.set('p-a', `http://127.0.0.1:${(app.address() as AddressInfo).port}`);
  try {
    await host.manager.control('p-a', { action: 'start' });
    const headers = {
      host: 'preview-p-a.example.test', 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'me@example.test',
      cookie: 'CF_Authorization=secret; relay_session=abc.def; theme=dark',
    };
    const seen = await new Promise<Record<string, string>>((resolve, reject) => {
      request(host.url, { headers }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
        res.on('end', () => resolve(JSON.parse(text) as Record<string, string>));
      }).on('error', reject).end();
    });
    expect(seen).toMatchObject({ cookie: 'theme=dark', 'x-forwarded-host': 'preview-p-a.example.test' });
    expect(Object.keys(seen).filter((name) => name.startsWith('cf-access-'))).toEqual([]);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('a browser at a preview that is not running gets an escaped dark placeholder page, an API caller keeps the JSON error', async () => {
  host = await previewHost();
  const { store, manager, url } = host;
  store.projects.add({ id: 'xss1', name: '<script>alert(1)</script>', path: '/projects/xss1', position: 9 });
  manager.configure('xss1', { kind: 'web-compose', composeFile: 'docker-compose.yml' });
  const get = (path: string, hostName: string, accept?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      request(`${url}${path}`, { headers: { host: hostName, ...(accept ? { accept } : {}) } }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }).on('error', reject).end();
    });

  const page = await get('/', 'preview-p-c.example.test', 'text/html,application/xhtml+xml');
  expect(page).toMatchObject({ status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  expect(page.body).toContain('This preview is not running');
  expect(page.body).toContain('Retry');

  await manager.control('xss1', { action: 'start' });
  await manager.control('xss1', { action: 'stop' });
  const stopped = await get('/preview/xss1/', 'relay.example.test', 'text/html');
  expect(stopped.status).toBe(503);
  expect(stopped.body).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
  expect(stopped.body).not.toContain('<script>alert');

  const api = await get('/', 'preview-p-c.example.test', 'application/json');
  expect(api).toMatchObject({ status: 503, headers: { 'content-type': 'application/json' } });
  expect(JSON.parse(api.body)).toEqual({ error: 'This preview is not running' });

  const row = store.previews.get('xss1');
  if (!row) throw new Error('xss1 has no previews row');
  store.previews.save({ ...row, state: 'starting' });
  const starting = await get('/preview/xss1/', 'relay.example.test', 'text/html');
  expect(starting.status).toBe(503);
  expect(starting.body).toContain('This preview is starting');
  expect(starting.body).toContain('<meta http-equiv="refresh" content="3">');
  expect(starting.body).toContain('reloads automatically');

  store.previews.save({ ...row, state: 'failed' });
  const failed = await get('/preview/xss1/', 'relay.example.test', 'text/html');
  expect(failed.status).toBe(503);
  expect(failed.body).toContain('<span class="badge">failed</span>');
  expect(failed.body).not.toContain('http-equiv="refresh"');

  // a running preview whose upstream has gone away is a 502: the page for a browser, the JSON error for anyone else
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  host.sidecar.upstreams.set('p-a', `http://127.0.0.1:${(gone.address() as AddressInfo).port}`);
  await new Promise((resolve) => gone.close(resolve));
  await manager.control('p-a', { action: 'start' });
  const down = await get('/', 'preview-p-a.example.test', 'text/html');
  expect(down).toMatchObject({ status: 502, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  expect(down.body).toContain('The preview did not answer');
  expect(down.body).toContain('Retry');
  const downApi = await get('/', 'preview-p-a.example.test');
  expect(downApi).toMatchObject({ status: 502, headers: { 'content-type': 'application/json' } });
  expect(JSON.parse(downApi.body)).toMatchObject({ error: expect.stringContaining('The preview did not answer') });
});

test('setNetwork moves previews to another domain at once, and a network host with none serves them only at their path', async () => {
  host = await previewHost();
  const { manager, store, url } = host;
  await manager.control('p-a', { action: 'start' });

  await manager.setNetwork({ listenMode: 'network', previewDomain: 'other.test', relayPort: 4170 });
  expect(await visit(url, '/x', 'preview-p-a.other.test')).toMatch(/^A \/x /);
  expect(await visit(url, '/x', 'preview-p-a.example.test')).not.toMatch(/^A /);
  expect((await manager.status('p-a')).url).toBe('https://preview-a.other.test/');
  expect(store.previews.get('p-a')?.url).toBe('https://preview-a.other.test/');

  await manager.setNetwork({ listenMode: 'network', previewDomain: null, relayPort: 4170 });
  expect(await visit(url, '/x', 'preview-p-a.other.test')).not.toMatch(/^A /);
  expect(await visit(url, '/preview/p-a/x', 'relay.other.test')).toMatch(/^A \/x /);
  expect((await manager.status('p-a')).url).toBe('/preview/p-a/');
  expect(store.previews.get('p-a')?.url).toBe('/preview/p-a/');
});

test('the public address of a preview is known while stopped, and Relay’s own host under the domain is learned from the pages it serves', async () => {
  host = await previewHost();
  const { manager, url } = host;
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', url: null, publicUrl: 'https://preview-a.example.test/' });
  manager.configure('p-b', { kind: 'external', integrationKey: 'docker-registry', url: 'https://staging.example.org/' });
  expect(await manager.status('p-b')).toMatchObject({ publicUrl: 'https://staging.example.org/' });

  expect(manager.hostNames()).toEqual({ previewDomain: 'example.test' });
  // the launcher's own host is not Relay's main one, and no other has been seen yet
  await visit(url, '/', 'preview.example.test');
  expect(manager.hostNames()).toEqual({ previewDomain: 'example.test' });
  // the bare domain counts only once Relay was reached there, and a sibling host is preferred to it
  await visit(url, '/', 'example.test');
  expect(manager.hostNames().relayHost).toBe('example.test');
  await visit(url, '/', 'relay.example.test');
  expect(manager.hostNames().relayHost).toBe('relay.example.test');
  await manager.setNetwork({ previewDomain: null, listenMode: 'network', relayPort: 4170 });
  expect(manager.hostNames()).toEqual({});
});
