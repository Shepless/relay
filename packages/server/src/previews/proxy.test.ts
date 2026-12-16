import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { localProvider, type AuthProvider } from '../auth/provider';
import { guardedUpgrade } from '../index';
import { json, router } from '../http/router';
import { IDLE_MS, previewHost } from './fixture';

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

test('a signed-in upgrade to a preview host or path is proxied both ways, without Relay’s sign-in, and counts as a visit', async () => {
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
});

test('an upgrade answer cannot set or clear Relay’s sign-in cookies, only the preview’s own', async () => {
  const port = await relay();
  await host.manager.control('p-a', { action: 'start' });
  const answer = await upgrade(port, '/cookies', { host: 'preview-p-a.example.test' });
  expect(answer.status).toBe(101);
  expect(answer.setCookie).toEqual(['theme=dark']);
  answer.socket?.destroy();
});

test('an upgrade needs the sign-in and this server’s own page, and only previews take paths other than /ws', async () => {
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

test('a same-host Origin and Referer follow Host to the upstream, on requests and upgrades; another site’s pass untouched', async () => {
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
});

test('an upstream redirect to its own address, or a root-relative one in path mode, stays on the preview; others are left alone', async () => {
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
});

test('a preview cannot set or clear Relay’s own sign-in cookies, but keeps its own', async () => {
  const port = await relay();
  await host.manager.control('p-a', { action: 'start' });
  const subdomain = { host: 'preview-p-a.example.test' };
  expect((await get(port, '/set-cookies', subdomain)).headers['set-cookie']).toEqual(['theme=dark; Path=/']);
  expect((await get(port, '/preview/p-a/set-sign-in-only', { host: 'relay.example.test' })).headers['set-cookie']).toBeUndefined();
});

test('a bridged page is asked for unconditionally and answered without a validator, so a 304 never serves it bridgeless', async () => {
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
});

test('an upgrade’s Origin matches this server’s Host in any case and with its default port written out', async () => {
  const port = await relay();
  await host.manager.control('p-a', { action: 'start' });
  for (const [origin, hostHeader] of [
    ['https://preview-p-a.example.test', 'PREVIEW-P-A.example.test'],
    ['https://preview-p-a.example.test', 'preview-p-a.example.test:443'],
    ['http://preview-p-a.example.test', 'preview-p-a.example.test:80'],
  ] as const) expect((await upgrade(port, '/hmr', { host: hostHeader, origin })).status).toBe(101);
  expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test:8443', origin: 'https://preview-p-a.example.test' })).status).toBe(403);
}); 
