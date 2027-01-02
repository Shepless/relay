import { createServer, request, type IncomingHttpHeaders, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, onTestFinished, test, describe } from 'vitest';
import { openDatabase } from '@relay-v3/storage';
import { localProvider, type AuthProvider } from '../../src/auth/provider';
import { guardedUpgrade, guardedHandler } from '../../src/index';
import { json, router } from '../../src/http/router';
import { IDLE_MS, TOKEN, previewHost, visit } from './fixture';
import { once } from 'node:events';
import { previewSlotKey, type SessionId } from '@relay-v3/contract';
import { PreviewManager } from '../../src/previews/manager';
import { WebComposeAdapter } from '../../src/previews/web-compose';
import { RedirectError, type Resolve } from '../../src/mcp/bounded-fetch';
import { PreviewRouteProber } from '../../src/previews/route-probe';

const sessionId = '0efb884a-2222-4333-8444-555555555555' as SessionId;
const workspaceKey = previewSlotKey('p-a', sessionId);
const workspaceHost = 'preview-a-0efb884a.example.test';
const mount = `/preview/p-a/w/${sessionId}`;

describe('proxy', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  const opened: Server[] = [];
  /** What the stand-in app saw of each upgrade or request, and the sockets it holds. */
  const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const held: Duplex[] = [];
  let app: string;

  const listen = async (server: Server): Promise<string> => {
    opened.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  /** The preview app: an upgrade to `/socket` becomes a raw echo that greets what it is sent; one to `/drop` is closed at once, as a crashed app would. */
  beforeEach(async () => {
    seen.length = 0;
    held.length = 0;
    const server = createServer();
    server.on('upgrade', (req, socket) => {
      seen.push({ url: req.url, headers: req.headers });
      held.push(socket);
      if (req.url?.startsWith('/drop')) return socket.destroy();
      // as SvelteKit, Rails or Relay's own `/ws` do: an `Origin` that is not the `Host` is another site's page
      if (req.url?.startsWith('/strict') && req.headers.origin !== undefined && new URL(req.headers.origin).host !== req.headers.host) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      const cookies = req.url?.startsWith('/cookies') ? 'Set-Cookie: relay_session=; Max-Age=0\r\nSet-Cookie: CF_Authorization=x\r\nSet-Cookie: theme=dark\r\n' : '';
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n${cookies}\r\n`);
      socket.on('data', (chunk: Buffer) => socket.write(`hello ${chunk.toString('utf8')}`));
      socket.on('end', () => socket.end());
      socket.on('error', () => socket.destroy());
    });
    server.on('request', (req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      const own = `http://${req.headers.host}`;
      switch (req.url) {
        case '/to-self':
          return void res.writeHead(302, { location: `${own}/login?next=%2Fa#top` }).end();
        case '/to-root':
          return void res.writeHead(302, { location: '/login' }).end();
        case '/to-mounted':
          return void res.writeHead(302, { location: '/preview/p-a/login' }).end();
        case '/to-external':
          return void res.writeHead(302, { location: 'https://other.example/login' }).end();
        case '/set-cookies':
          return void res.writeHead(200, { 'set-cookie': ['relay_session=x; Path=/', 'theme=dark; Path=/', 'CF_Authorization=y; Path=/'] }).end();
        case '/set-sign-in-only':
          return void res.writeHead(200, { 'set-cookie': ['relay_session=; Max-Age=0; Path=/'] }).end();
        case '/to-protocol-relative':
          return void res.writeHead(302, { location: '//other.example/login' }).end();
        default:
          return void res.writeHead(200, { 'content-type': 'text/html', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }).end('<html><head></head><body>hi</body></html>');
      }
    });
    app = await listen(server);
    host = await previewHost();
    host.sidecar.upstreams.set('p-a', app);
    host.sidecar.upstreams.set('p-b', app);
  });
  afterEach(async () => {
    for (const socket of held) socket.destroy();
    await Promise.all(opened.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    await host.close();
  });

  /** The Relay server as `main.ts` builds it: previews in front, `/ws` and refusals behind `guardedUpgrade`. */
  async function relay(auth: AuthProvider = localProvider()): Promise<number> {
    const routes = router({ '/preview/:id/*': host.manager.pathRoute }, (_req, res) => json(res, 404, { error: 'Not found' }));
    const server = createServer(host.manager.serve(routes));
    const upgrade = guardedUpgrade(auth, (_req, socket) => socket.destroy(), host.manager.upgrades);
    server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
    return Number(new URL(await listen(server)).port);
  }

  /** A GET to the Relay server as `headers.host` would reach it: the answer's status and headers. */
  function get(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      request({ port, host: '127.0.0.1', path, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      })
        .on('error', reject)
        .end();
    });
  }

  type Upgraded = { status: number; socket: Duplex | null; setCookie: string[] };
  /** An upgrade request to `path` as `headers.host`: its status, and the open socket when the answer was 101. */
  function upgrade(port: number, path: string, headers: Record<string, string>): Promise<Upgraded> {
    return new Promise((resolve, reject) => {
      const req = request({ port, host: '127.0.0.1', path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
      req.on('upgrade', (res, socket) => resolve({ status: res.statusCode ?? 0, socket, setCookie: res.headers['set-cookie'] ?? [] }));
      req.on('response', (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, socket: null, setCookie: [] });
      });
      req.on('error', reject);
      req.end();
    });
  }

  const received = (socket: Duplex, length: number): Promise<string> =>
    new Promise((resolve) => {
      let text = '';
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        if (text.length >= length) resolve(text);
      });
    });

  const closed = (socket: Duplex): Promise<void> => new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', () => resolve())));

  test('a signed-in upgrade is proxied both ways without Relay’s sign-in, counts as a visit, and cannot set its cookies', async () => {
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      await host.manager.control('p-b', { action: 'start' });
      host.clock.now += IDLE_MS - 1;
      const signIn = { 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'me@example.test', cookie: 'CF_Authorization=secret; relay_session=abc.def; theme=dark' };

      const byHost = await upgrade(port, '/hmr?token=1', { host: 'PREVIEW-P-A.example.test:443', ...signIn });
      expect(byHost.status).toBe(101);
      const socket = byHost.socket as Duplex;
      const echo = received(socket, 'hello ping'.length);
      socket.write('ping');
      expect(await echo).toBe('hello ping');

      expect(seen[0]).toMatchObject({ url: '/hmr?token=1', headers: { cookie: 'theme=dark', 'x-forwarded-host': 'PREVIEW-P-A.example.test:443', upgrade: 'websocket' } });
      expect(Object.keys(seen[0]?.headers ?? {}).filter((name) => name.startsWith('cf-access-'))).toEqual([]);

      const byPath = await upgrade(port, '/preview/p-b/socket?x=1', { host: 'relay.example.test', ...signIn });
      expect(byPath.status).toBe(101);
      expect(seen[1]).toMatchObject({ url: '/socket?x=1' });
      byPath.socket?.destroy();

      // the upgrade was the visit that kept p-a running
      host.clock.now += IDLE_MS - 1;
      expect(await host.manager.stopIdle()).toEqual([]);
      socket.destroy();
    }
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      const answer = await upgrade(port, '/cookies', { host: 'preview-p-a.example.test' });
      expect(answer.status).toBe(101);
      expect(answer.setCookie).toEqual(['theme=dark']);
      answer.socket?.destroy();
    }
  });

  test('an upgrade needs the sign-in and this server’s own page, and only previews take paths other than /ws', async () => {
    {
      const deny: AuthProvider = { authenticate: async () => null };
      const denied = await relay(deny);
      await host.manager.control('p-a', { action: 'start' });
      expect((await upgrade(denied, '/hmr', { host: 'preview-p-a.example.test' })).status).toBe(401);
      expect((await upgrade(denied, '/preview/p-a/hmr', { host: 'relay.example.test' })).status).toBe(401);

      const port = await relay();
      expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test', origin: 'https://evil.example' })).status).toBe(403);
      expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test', origin: 'https://preview-p-a.example.test' })).status).toBe(101);
      expect((await upgrade(port, '/hmr', { host: 'relay.example.test' })).status).toBe(404);
      expect((await upgrade(port, '/preview//hmr', { host: 'relay.example.test' })).status).toBe(404);
      // a `/` in the query is not the end of the project's name
      expect((await upgrade(port, '/preview/p-a?x=a/b', { host: 'relay.example.test' })).status).toBe(404);
      // a preview that is not running is refused, never sent to another project's app
      expect((await upgrade(port, '/hmr', { host: 'preview-p-b.example.test' })).status).toBe(503);
      // a path that names another host is refused
      expect((await upgrade(port, '/preview/p-a//evil.example/hmr', { host: 'relay.example.test' })).status).toBe(400);
      expect(seen).toHaveLength(1);
      // a project's name slug is its host too, upgrades included
      expect((await upgrade(port, '/hmr', { host: 'preview-a.example.test', origin: 'https://preview-a.example.test' })).status).toBe(101);
    }
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      for (const [origin, hostHeader] of [
        ['https://preview-p-a.example.test', 'PREVIEW-P-A.example.test'],
        ['https://preview-p-a.example.test', 'preview-p-a.example.test:443'],
        ['http://preview-p-a.example.test', 'preview-p-a.example.test:80'],
      ] as const) expect((await upgrade(port, '/hmr', { host: hostHeader, origin })).status).toBe(101);
      expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test:8443', origin: 'https://preview-p-a.example.test' })).status).toBe(403);
    }
  });

  test('an upstream that drops, or a client that leaves, ends both sockets', async () => {
    const port = await relay();
    await host.manager.control('p-a', { action: 'start' });

    expect((await upgrade(port, '/drop', { host: 'preview-p-a.example.test' })).status).toBe(502);

    const { socket } = await upgrade(port, '/socket', { host: 'preview-p-a.example.test' });
    (socket as Duplex).write('x');
    await received(socket as Duplex, 'hello x'.length);
    held[held.length - 1]?.destroy();
    await closed(socket as Duplex);

    const again = (await upgrade(port, '/socket', { host: 'preview-p-a.example.test' })).socket as Duplex;
    const upstream = held[held.length - 1] as Duplex;
    again.destroy();
    await closed(upstream);
    expect(upstream.destroyed).toBe(true);
  });

  test('requests follow the upstream’s Origin, keep redirects on the preview, guard sign-in cookies and never get a bridgeless 304', async () => {
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      const upstream = new URL(app);

      const own = { host: 'PREVIEW-P-A.example.test:443', origin: 'https://preview-p-a.example.test', referer: 'https://preview-p-a.example.test/a/b?c=1' };
      await get(port, '/page', own);
      expect(seen[0]?.headers).toMatchObject({ host: upstream.host, origin: upstream.origin, referer: `${upstream.origin}/a/b?c=1` });
      expect((await upgrade(port, '/strict', own)).status).toBe(101);

      const foreign = { host: 'preview-p-a.example.test', origin: 'https://evil.example', referer: 'https://evil.example/x' };
      await get(port, '/page', foreign);
      expect(seen[2]?.headers).toMatchObject({ origin: 'https://evil.example', referer: 'https://evil.example/x' });
    }
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      const subdomain = { host: 'preview-p-a.example.test' };
      const path = { host: 'relay.example.test' };

      expect((await get(port, '/to-self', subdomain)).headers.location).toBe('/login?next=%2Fa#top');
      expect((await get(port, '/preview/p-a/to-self', path)).headers.location).toBe('/preview/p-a/login?next=%2Fa#top');
      expect((await get(port, '/to-root', subdomain)).headers.location).toBe('/login');
      expect((await get(port, '/preview/p-a/to-root', path)).headers.location).toBe('/preview/p-a/login');
      expect((await get(port, '/preview/p-a/to-mounted', path)).headers.location).toBe('/preview/p-a/login');
      for (const external of ['to-external', 'to-protocol-relative']) {
        const location = (await get(port, `/preview/p-a/${external}`, path)).headers.location;
        expect(location).toBe(external === 'to-external' ? 'https://other.example/login' : '//other.example/login');
      }
    }
    {
      const port = await relay();
      await host.manager.control('p-a', { action: 'start' });
      const subdomain = { host: 'preview-p-a.example.test' };
      expect((await get(port, '/set-cookies', subdomain)).headers['set-cookie']).toEqual(['theme=dark; Path=/']);
      expect((await get(port, '/preview/p-a/set-sign-in-only', { host: 'relay.example.test' })).headers['set-cookie']).toBeUndefined();
    }
    seen.length = 0;
    {
      const port = await relay();
      host.manager.configure('p-a', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true });
      await host.manager.control('p-a', { action: 'start' });
      const conditional = { host: 'preview-p-a.example.test', 'if-none-match': '"v1"', 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT' };

      const page = await get(port, '/page', { ...conditional, accept: 'text/html' });
      expect(seen[0]?.headers['if-none-match']).toBeUndefined();
      expect(seen[0]?.headers['if-modified-since']).toBeUndefined();
      expect(page.headers['last-modified']).toBeUndefined();

      await get(port, '/app.js', { ...conditional, accept: '*/*' });
      expect(seen[1]?.headers['if-none-match']).toBe('"v1"');
    }
  });

});

describe('routing', () => {
  /** A preview host closed when its test ends. */
  const hosted = async () => {
    const host = await previewHost();
    onTestFinished(host.close);
    return host;
  };

  test('each project is served only on its own origin or path: wildcard hosts, readable slugs and over-long names', async () => {
    {
      const host = await hosted();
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
    }
    {
      {
        const host = await hosted();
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
      }
      {
        const host = await hosted();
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
      }
    }
  });

  test('workspace HTTP and WebSocket requests preserve the path and strip sign-in headers on both routes', async () => {
    const { manager, sidecar, url: http } = await hosted();
    const app = createServer((req, res) => res.end(JSON.stringify([req.url, req.headers.cookie, req.headers['cf-access-jwt-assertion']])));
    const relay = createServer();
    const seen: string[] = [];
    app.on('upgrade', (req, socket) => {
      seen.push([req.url, req.headers.cookie, req.headers['cf-access-jwt-assertion']].join('|'));
      socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    relay.on('upgrade', (req, socket, head) => void manager.upgrades.handle(req, socket, head));
    onTestFinished(() => {
      app.close();
      relay.close();
    });
    const listen = async (server: typeof app) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    };
    sidecar.upstreams.set(workspaceKey, await listen(app));
    sidecar.upstreams.set('p-a', sidecar.upstreams.get(workspaceKey)!);
    await manager.control('p-a', { action: 'start' });
    const url = await listen(relay);
    await manager.control('p-a', { action: 'start', sessionId });
    for (const [host, prefix, path] of [
      [workspaceHost, '', '/page'],
      ['relay.example.test', mount, '/page'],
      ['relay.example.test', '/preview/p-a', '/w/settings?q=/page'],
    ] as const) {
      const headers = { host, cookie: 'relay_session=x; theme=dark', 'cf-access-jwt-assertion': 'secret' };
      const page = await new Promise<string>((resolve, reject) => {
        request(http + prefix + path, { headers }, (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve(body));
        }).on('error', reject).end();
      });
      expect(JSON.parse(page)).toEqual([path, 'theme=dark', null]);
      await new Promise<void>((resolve, reject) => {
        const req = request(url + prefix + path, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
        req.on('upgrade', (_, socket) => { socket.destroy(); resolve(); });
        req.on('response', (res) => { res.resume(); reject(new Error(String(res.statusCode))); });
        req.on('error', reject);
        req.end();
      });
    }
    expect(seen).toEqual(['/page|theme=dark|', '/page|theme=dark|', '/w/settings?q=/page|theme=dark|']);
  });

  test('a browser at a preview that is not running gets an escaped dark placeholder page, an API caller keeps the JSON error', async () => {
    const host = await hosted();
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

});

describe('route-probe', () => {
  const sentHeaders = (init: RequestInit | undefined): Record<string, string> => {
    const sent: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => void (sent[name] = value));
    return sent;
  };
  const URL_OF = 'https://preview-relay-check.example.com/__relay_preview_ping';
  const PUBLIC: Resolve = async () => [{ address: '203.0.113.7', family: 4 }];
  const serve = (_req: IncomingMessage, res: ServerResponse): void => void res.writeHead(200).end('served');

  interface Reply {
    status: number;
    body: string;
  }

  /** One request through the real front door (`guardedHandler`) with the probe hooked in; the local-only sign-in refuses a remote peer with 401. */
  async function receive(prober: PreviewRouteProber, headers: Record<string, string>, url = '/__relay_preview_ping', method = 'GET'): Promise<Reply> {
    const out: Reply = { status: 0, body: '' };
    const res = Object.assign(new EventEmitter(), {
      setHeader: () => res,
      writeHead(status: number) { out.status = status; return res; },
      end(body?: string) { out.body = body ?? ''; return res; },
    });
    const req = { method, url, headers, socket: { remoteAddress: '203.0.113.9' } } as unknown as IncomingMessage;
    await guardedHandler({ db: openDatabase(':memory:'), auth: localProvider(), version: '3.0.0', bootId: 'b', serve, routeProber: prober })(req, res as unknown as ServerResponse);
    return out;
  }

  /** A fetch that delivers the probe to the front door as the wildcard route would, or lets `override` answer instead. */
  function routeTo(prober: () => PreviewRouteProber, override?: (headers: Record<string, string>) => Response | Promise<Response>): typeof fetch {
    return async (input, init) => {
      const headers = sentHeaders(init);
      if (override) return override(headers);
      const reply = await receive(prober(), { ...headers, host: new URL(String(input)).host });
      return new Response(reply.body, { status: reply.status });
    };
  }

  function prober(fetchImpl: (self: () => PreviewRouteProber) => typeof fetch, resolve: Resolve = PUBLIC, now?: () => number): PreviewRouteProber {
    const self: PreviewRouteProber = new PreviewRouteProber({ resolve, fetchImpl: fetchImpl(() => self), ...(now ? { now } : {}) });
    return self;
  }

  test('a route probe is verified only by this server’s single-use proof, and a foreign answer or redirect is never trusted', async () => {
    {
      {
        expect(await prober((self) => routeTo(self)).test(' Example.com ')).toEqual({ ok: true, url: URL_OF, status: 200 });
      }
      {
        const headers: string[] = [];
        const idle = prober((self) => routeTo(self, (sent) => (headers.push(sent['x-relay-preview-probe']!), new Response('', { status: 200 }))));
        await idle.test('example.com');
        const challenge = headers[0]!;
        expect(challenge).toHaveLength(32);
        // the test is over: the challenge is gone, so the replay is refused, as is any probe while none runs
        expect((await receive(idle, { 'x-relay-preview-probe': challenge, host: 'preview-relay-check.example.com' }))).toEqual({ status: 401, body: expect.stringContaining('Not signed in') });

        const live = prober((self) => async (input, init) => {
          const sent = sentHeaders(init);
          const host = new URL(String(input)).host;
          expect((await receive(self(), { ...sent, host: 'other.example.com' })).status).toBe(401);
          expect((await receive(self(), { ...sent, 'x-relay-preview-probe': 'wrong', host })).status).toBe(401);
          expect((await receive(self(), { host })).status).toBe(401);
          expect((await receive(self(), { ...sent, host }, '/__relay_preview_ping', 'POST')).status).toBe(401);
          const first = await receive(self(), { ...sent, host: `${host}:443` }, '/__relay_preview_ping?x=1');
          expect(first.status).toBe(200);
          // single use: the same challenge is consumed by the first answer
          expect((await receive(self(), { ...sent, host })).status).toBe(401);
          return new Response(first.body, { status: first.status });
        });
        expect(await live.test('example.com')).toMatchObject({ ok: true, status: 200 });
      }
    }
    {
      {
        for (const body of [JSON.stringify({ ok: true, proof: 'guess' }), JSON.stringify({ ok: true }), '<html>welcome</html>', 'x'.repeat(5_000)]) {
          const result = await prober(() => routeTo(() => { throw new Error('unused'); }, () => new Response(body, { status: 200 }))).test('example.com');
          expect(result).toEqual({ ok: false, url: URL_OF, status: 200, error: 'Another service answered at preview-relay-check.example.com instead of this Relay server.' });
        }
      }
      {
        const answer = (status: number) => prober(() => routeTo(() => { throw new Error('unused'); }, () => new Response('', { status }))).test('example.com');
        expect(await answer(404)).toEqual({ ok: false, url: URL_OF, status: 404, error: 'Wildcard route answered HTTP 404. Check that *.example.com routes to Relay.' });
        const refused = await prober(() => async () => { throw new Error('connect ECONNREFUSED'); }).test('example.com');
        expect(refused).toEqual({ ok: false, url: URL_OF, error: 'connect ECONNREFUSED' });
        const missing = await prober(() => async () => new Response(''), async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); }).test('example.com');
        expect(missing.error).toBe('No DNS record for preview-relay-check.example.com. Add a wildcard DNS record (*.example.com).');
      }
      {
        const redirect = (location: string | null) => prober(() => async () => { throw new RedirectError(302, location); }).test('example.com');
        expect(await redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login/x')).toMatchObject({ ok: false, status: 302, error: expect.stringContaining('Cloudflare Access intercepted the probe (HTTP 302)') });
        expect(await redirect('https://elsewhere.example.net/')).toMatchObject({ ok: false, status: 302, error: expect.stringContaining('previews must route directly to Relay without redirects') });
        expect(await redirect(null)).toMatchObject({ error: expect.stringContaining('redirected (HTTP 302)') });
      }
    }
  });

  test('route probes refuse private, local and over-long names, and at most four run at once', async () => {
    {
      for (const domain of ['203.0.113.7', '192.168.1.5', 'localhost', 'box.local', 'box.internal', 'mybox', 'https://example.com/path', '']) {
        const p = new PreviewRouteProber({ resolve: async () => { throw new Error('resolved'); }, fetchImpl: async () => { throw new Error('fetched'); } });
        expect(await p.test(domain), domain).toMatchObject({ ok: false, error: 'Enter a public domain such as example.com' });
      }
      for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.0.2', '100.64.0.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:7f00:1']) {
        const p = new PreviewRouteProber({ resolve: async () => [{ address: '203.0.113.7', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }], fetchImpl: async () => { throw new Error('fetched'); } });
        expect(await p.test('example.com'), address).toEqual({ ok: false, url: URL_OF, error: 'preview-relay-check.example.com resolves to a private or local address' });
      }
      {
        const answers = ['203.0.113.7', '127.0.0.1'];
        const p = new PreviewRouteProber({ resolve: async () => [{ address: answers.shift() ?? '127.0.0.1', family: 4 }] });
        expect(await p.test('example.com')).toEqual({ ok: false, url: URL_OF, error: 'Connection refused: 127.0.0.1 is a private or local address' });
      }
      {
        const label = 'a'.repeat(63);
        const domain = `${label}.${label}.${label}.${label}.com`;
        expect(await new PreviewRouteProber({ resolve: PUBLIC }).test(domain)).toMatchObject({ ok: false, error: 'The preview domain is too long for a wildcard subdomain' });
      }
    }
    {
      let clock = 0;
      const release: (() => void)[] = [];
      const hold: typeof fetch = () => new Promise<Response>((resolve) => release.push(() => resolve(new Response('', { status: 404 }))));
      const p = new PreviewRouteProber({ resolve: PUBLIC, fetchImpl: hold, now: () => clock });
      const running = ['a', 'b', 'c', 'd'].map((name) => p.test(`${name}.example.com`));
      expect(await p.test('e.example.com')).toMatchObject({ ok: false, error: 'Too many route checks are already running; try again shortly.' });
      await flush();
      expect(release).toHaveLength(4);
      // the four are stale by now, so a new check is admitted
      clock += 10_001;
      const fifth = p.test('f.example.com');
      await flush();
      expect(release).toHaveLength(5);
      release.forEach((done) => done());
      expect((await Promise.all([...running, fifth])).map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
      // everything has finished: an answer to any challenge now falls through
      expect(await receive(p, { 'x-relay-preview-probe': 'x', host: 'preview-relay-check.a.example.com' })).toMatchObject({ status: 401 });
    }
  });

  const flush = (): Promise<void> => new Promise((done) => setImmediate(done));
});
