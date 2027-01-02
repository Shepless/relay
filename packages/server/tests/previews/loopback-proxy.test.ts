import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { Agent, createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SessionId } from '@relay-v3/contract';
import type { Annotate } from '../../src/previews/annotate';
import { PreviewBrowserManager } from '../../src/previews/browser';
import { APP, IDLE_MS, NODE, SILENT, TOKEN, previewHost } from './fixture';
import { PreviewError } from '../../src/previews/errors';
import { LoopbackProxyPool, localRelayOrigins } from '../../src/previews/loopback-proxy';
import { WebComposeAdapter } from '../../src/previews/web-compose';

const SESSION = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as SessionId;
type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

/** Every probe opens its own connection: a pooled socket to a released port fails with a reset on macOS, not a refusal. */
const agent = new Agent({ keepAlive: false });
/** Sockets the probes upgraded, which no server or agent closes for them. */
const upgraded = new Set<Duplex>();
afterEach(() => {
  for (const socket of upgraded) socket.destroy();
  upgraded.clear();
});

/** A GET to `127.0.0.1:port`; `headers` may replace the `Host` the client would send. */
const get = (port: number, path: string, headers: Record<string, string> = {}): Promise<Answer> =>
  new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers, agent }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    })
      .on('error', reject)
      .end();
  });

/** A WebSocket upgrade request: its status, and the open socket once the answer is 101. */
const upgrade = (port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; socket: Duplex | null }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('upgrade', (res, socket) => {
      upgraded.add(socket);
      // the far end going away is what several tests do; macOS may report it as ECONNRESET, and `close` still follows
      socket.on('error', () => socket.destroy());
      resolve({ status: res.statusCode ?? 0, socket });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, socket: null });
    });
    req.on('error', reject);
    req.end();
  });

const closed = (socket: Duplex): Promise<void> => new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', () => resolve())));
const echoed = (socket: Duplex): Promise<string> => new Promise((resolve) => socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8'))));
/** 'closed' when a fresh connection to `port` is not served: refused, or on macOS reset as the listener goes away. */
const probe = (port: number): Promise<unknown> =>
  get(port, '/').then(() => 'answered', (error: NodeJS.ErrnoException) => (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' ? 'closed' : error.code));
/** A listener holding `port`, or null when something else already does. */
const occupy = (port: number): Promise<Server | null> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? resolve(null) : reject(error)));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
const shut = (server: Server | null): Promise<unknown> => new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
/** How many ports past `from` the port `to` is, wrapping within 4200–4999. */
const stepsPast = (from: number, to: number): number => (to - from + 800) % 800;
const inRange = (port: number): boolean => port >= 4200 && port <= 4999;

describe('the pool', () => {
  const onRequest = vi.fn(async (projectId: string, _req: unknown, res: { end: (text: string) => void }) => res.end(`ok ${projectId}`));
  const onUpgrade = vi.fn(async (_projectId: string, _req: unknown, socket: Duplex) => void socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
  let pool: LoopbackProxyPool;
  beforeEach(() => {
    onRequest.mockClear();
    onUpgrade.mockClear();
    pool = new LoopbackProxyPool({ onRequest: onRequest as never, onUpgrade: onUpgrade as never });
  });
  afterEach(() => pool.closeAll());

  test('a project gets one deterministic port, skipping excluded or busy ones, and releasing it ends upgraded sockets', async () => {
    {
      const [first, again] = await Promise.all([pool.ensure('p-a'), pool.ensure('p-a')]);
      expect(again).toBe(first);
      expect(inRange(first)).toBe(true);
      expect(pool.portOf('p-a')).toBe(first);
      expect((await get(first, '/')).body).toBe('ok p-a');

      pool.release('p-a');
      expect(pool.portOf('p-a')).toBeNull();
      expect(await probe(first)).toBe('closed');
      // the same project lands on the same port, so its origin (and the storage under it) survives a restart
      expect(await pool.ensure('p-a')).toBe(first);
    }
    {
      const preferred = await pool.ensure('p-a');
      pool.release('p-a');

      // other test workers bind in this range too, so which later port is free is not known: only that it walks forward
      const excluded = await pool.ensure('p-a', new Set([preferred]));
      expect(inRange(excluded)).toBe(true);
      expect(stepsPast(preferred, excluded)).toBeGreaterThan(0);
      expect(stepsPast(preferred, excluded)).toBeLessThan(32);
      pool.release('p-a');

      const next = 4200 + ((preferred - 4200 + 1) % 800);
      const busy = await Promise.all([occupy(preferred), occupy(next)]);
      try {
        expect([preferred, next]).not.toContain(await pool.ensure('p-a'));
      } finally {
        await Promise.all(busy.map(shut));
      }
      pool.release('p-a');

      const everyPort = new Set(Array.from({ length: 800 }, (_, index) => 4200 + index));
      expect(inRange(await pool.ensure('p-a', everyPort))).toBe(false);
    }
    {
      const [a, b] = await Promise.all([pool.ensure('p-a'), pool.ensure('p-b')]);
      const [socketA, socketB] = await Promise.all([upgrade(a, '/hmr'), upgrade(b, '/hmr')]);

      pool.release('p-a');
      await closed(socketA.socket as Duplex);
      expect(socketB.socket?.destroyed).toBe(false);

      await pool.closeAll();
      await closed(socketB.socket as Duplex);
      expect(await probe(b)).toBe('closed');
    }
  });

  test('binds racing a vacate, release or shutdown never leave a port held', async () => {
    {
      {
        const port = await pool.ensure('p-a');
        expect(await pool.vacatePort(port + 1)).toBeNull();
        expect(pool.portOf('p-a')).toBe(port);
        expect(await pool.vacatePort(port)).toBe('p-a');
        expect(pool.portOf('p-a')).toBeNull();
        // the listener has closed when it resolves: Relay can bind the port at once
        const relay = createServer();
        await new Promise<void>((resolve, reject) => relay.once('error', reject).listen(port, '127.0.0.1', resolve));
        await new Promise((resolve) => relay.close(resolve));
      }
      pool.release('p-a');
      {
        let bound: number | null = null;
        const binding = pool.ensure('p-a').then((port) => (bound = port));
        expect(bound).toBeNull();
        // the port a bind lands on is only known once it has, so a vacate of it must see that bind through
        expect(await pool.vacatePort(4199)).toBeNull();
        expect(bound).not.toBeNull();
        expect(await binding).toBe(pool.portOf('p-a'));
      }
      pool.release('p-a');
      {
        const port = await pool.ensure('p-a');
        pool.release('p-a');
        expect(await pool.vacatePort(port)).toBeNull();
        const relay = createServer();
        await new Promise<void>((resolve, reject) => relay.once('error', reject).listen(port, '127.0.0.1', resolve));
        await new Promise((resolve) => relay.close(resolve));
      }
    }
    {
      const doomed = pool.ensure('p-a');
      pool.release('p-a');
      const fresh = pool.ensure('p-a');
      await expect(doomed).rejects.toThrow('released');
      const port = await fresh;
      expect(pool.portOf('p-a')).toBe(port);
      expect((await get(port, '/')).body).toBe('ok p-a');

      const cancelled = pool.ensure('p-b');
      pool.release('p-b');
      const all = pool.closeAll();
      await expect(cancelled).rejects.toThrow('released');
      await all;
      expect(pool.portOf('p-a')).toBeNull();
    }
  });

  test('requests and upgrades are admitted only for this machine at the proxy’s own address and origin, and a handler that throws answers 502', async () => {
    expect(localRelayOrigins(4170, '::1')).toEqual(['http://127.0.0.1:4170', 'http://localhost:4170', 'http://[::1]:4170']);
    {
      const port = await pool.ensure('p-a');
      expect((await get(port, '/')).status).toBe(200);
      for (const headers of [{ host: 'evil.example' }, { host: `localhost:${port}` }, { host: '127.0.0.1' }, { 'x-forwarded-for': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }, { 'cf-connecting-ip': '203.0.113.9' }]) {
        expect(await get(port, '/', headers), JSON.stringify(headers)).toMatchObject({ status: 403 });
      }
      expect(onRequest).toHaveBeenCalledTimes(1);
    }
    {
      const port = await pool.ensure('p-a');
      for (const headers of [{}, { origin: `http://127.0.0.1:${port}` }]) {
        expect((await upgrade(port, '/hmr', headers)).status).toBe(101);
      }
      for (const headers of [{ origin: 'https://evil.example' }, { origin: 'http://127.0.0.1:4170' }, { host: 'evil.example' }, { 'x-forwarded-for': '203.0.113.9' }]) {
        expect((await upgrade(port, '/hmr', headers)).status, JSON.stringify(headers)).toBe(403);
      }
      expect(onUpgrade).toHaveBeenCalledTimes(2);
    }
    {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onRequest.mockRejectedValueOnce(new Error('boom'));
      onUpgrade.mockRejectedValueOnce(new Error('boom'));
      const port = await pool.ensure('p-a');
      expect(await get(port, '/')).toMatchObject({ status: 502 });
      expect((await upgrade(port, '/hmr')).status).toBe(502);
      error.mockRestore();
    }
  });

});

describe('the manager', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  const opened: Server[] = [];
  /** A real folder for the projects that run local processes. */
  let folder = '';
  /** What the stand-in app saw of each request. */
  const seen: IncomingHttpHeaders[] = [];
  const annotate = vi.fn<Annotate>(async () => ({ sessionId: SESSION, screenshotPath: null, messageSent: true }));
  /** A Preview Browser that is never started: its status and close are stubbed per test. */
  const previewBrowser = new PreviewBrowserManager({ profileDirOf: () => '/unused', onChange: () => undefined, deps: { platform: 'win32' } });
  const LOCAL = { listenMode: 'local', previewDomain: null, relayPort: 4170, bindHost: '127.0.0.1' } as const;
  const portOf = (url: string | null): number => Number(/^http:\/\/127\.0\.0\.1:(\d+)\/$/.exec(url ?? '')?.[1]);
  const urlOf = async (projectId = 'p-a'): Promise<string | null> => (await host.manager.status(projectId)).url;

  beforeEach(async () => {
    seen.length = 0;
    const app = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "frame-ancestors 'none'" }).end(`<html><head></head><body>${req.url}</body></html>`);
    });
    app.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n');
      socket.on('data', (chunk: Buffer) => socket.write(`hello ${chunk.toString('utf8')}`));
      socket.on('end', () => socket.end());
      socket.on('error', () => socket.destroy());
    });
    opened.push(app);
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'relay-loopback-')));
    annotate.mockClear();
    host = await previewHost(undefined, undefined, annotate, previewBrowser);
    host.sidecar.upstreams.set('p-a', `http://127.0.0.1:${(app.address() as AddressInfo).port}`);
    host.manager.configure('p-a', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true });
    await host.manager.setNetwork(LOCAL);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await host.manager.closeAll();
    await Promise.all(opened.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    await host.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a local preview is served at its own loopback origin with the Dev Bridge and HMR, and takes annotations from that origin only', async () => {
    {
      await host.manager.control('p-a', { action: 'start' });
      const url = await urlOf();
      const port = portOf(url);
      expect(inRange(port)).toBe(true);
      expect(host.store.previews.get('p-a')?.url).toBe(url);

      const signIn = { cookie: 'CF_Authorization=secret; relay_session=abc; theme=dark', 'cf-access-jwt-assertion': 'jwt' };
      const page = await get(port, '/assets/app?x=1', { accept: 'text/html', referer: 'http://localhost:4170/preview', ...signIn });
      expect(page.body).toContain('/assets/app?x=1');
      expect(page.body).toContain('<script src="/__relay_dev_bridge.js" data-relay-origin="http://localhost:4170" defer></script>');
      expect(page.headers['content-security-policy']).toBe("frame-ancestors 'self' http://127.0.0.1:4170 http://localhost:4170");
      expect(seen[0]).toMatchObject({ cookie: 'theme=dark', 'x-forwarded-host': `127.0.0.1:${port}` });
      expect(Object.keys(seen[0] ?? {})).not.toContain('cf-access-jwt-assertion');

      // another site's page is not the bridge's parent
      expect((await get(port, '/', { accept: 'text/html', referer: 'https://evil.example/' })).body).not.toContain('data-relay-origin');
      expect(await get(port, '/__relay_dev_bridge.js')).toMatchObject({ status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8' } });

      const { socket } = await upgrade(port, '/hmr');
      const reply = echoed(socket as Duplex);
      socket?.write('ping');
      expect(await reply).toBe('hello ping');
      socket?.destroy();
    }
    seen.length = 0;
    {
      await host.manager.control('p-a', { action: 'start' });
      const port = portOf(await urlOf());
      const annotation = { kind: 'web', route: '/', viewport: { width: 800, height: 600 }, pins: [{ n: 1, mode: 'element', category: 'bug', note: '', rect: { x: 0, y: 0, width: 1, height: 1 } }] };
      const send = (headers: Record<string, string>): Promise<Answer> =>
        new Promise((resolve, reject) => {
          const base = { 'content-type': 'application/json', 'x-relay-bridge': '1', origin: `http://127.0.0.1:${port}`, ...headers };
          request({ host: '127.0.0.1', port, path: '/__relay_dev_bridge/annotate', method: 'POST', headers: base, agent }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          })
            .on('error', reject)
            .end(JSON.stringify(annotation));
        });

      expect((await send({ origin: 'http://localhost:4170' })).status).toBe(403);
      expect(annotate).not.toHaveBeenCalled();
      expect(await send({})).toMatchObject({ status: 200 });
      expect(annotate).toHaveBeenCalledExactlyOnceWith('p-a', annotation);
      expect(seen).toEqual([]);
    }
  });

  test('stop, idle, crash, removal and shutdown close the port and its sockets, and a restart keeps it', async () => {
    {
      await host.manager.control('p-a', { action: 'start' });
      const port = portOf(await urlOf());
      const { socket } = await upgrade(port, '/hmr');

      await host.manager.control('p-a', { action: 'restart' });
      expect(portOf(await urlOf())).toBe(port);
      expect(socket?.destroyed).toBe(false);

      await host.manager.control('p-a', { action: 'stop' });
      await closed(socket as Duplex);
      expect(await probe(port)).toBe('closed');
      expect(host.store.previews.get('p-a')?.url).toBeNull();

      await host.manager.control('p-a', { action: 'start' });
      host.clock.now += IDLE_MS + 1;
      expect(await host.manager.stopIdle()).toEqual(['p-a']);
      expect(await probe(port)).toBe('closed');

      await host.manager.control('p-a', { action: 'start' });
      host.sidecar.failing.add('p-a');
      await host.manager.checkActive();
      expect(await probe(port)).toBe('closed');
      expect(host.store.previews.get('p-a')).toMatchObject({ state: 'failed', url: null });
    }
    host.sidecar.failing.delete('p-a');
    {
      await host.manager.control('p-a', { action: 'start' });
      const port = portOf(await urlOf());
      const { socket } = await upgrade(port, '/hmr');
      await host.manager.removeProject('p-a');
      await closed(socket as Duplex);
      expect(await probe(port)).toBe('closed');
      expect(host.store.previews.get('p-a')?.state).toBe('stopped');

      await host.manager.control('p-a', { action: 'start' });
      const again = portOf(await urlOf());
      await host.manager.closeAll();
      expect(await probe(again)).toBe('closed');
    }
    await host.manager.setNetwork(LOCAL);
    {
      await host.manager.control('p-a', { action: 'start' });
      const port = portOf(await urlOf());
      vi.spyOn(WebComposeAdapter.prototype, 'refresh').mockRejectedValue(new PreviewError('failed', 'the reload crashed'));
      await expect(host.manager.control('p-a', { action: 'refresh' })).rejects.toMatchObject({ code: 'failed' });
      expect(host.store.previews.get('p-a')).toMatchObject({ state: 'failed', url: null });
      expect(await probe(port)).toBe('closed');
    }
  });

  test('a start that fails, a console or a move to one leaves no port bound, and a pinned service port is never taken', async () => {
    host.store.projects.add({ id: 'w1', name: 'Web', path: folder, position: 6 });
    host.manager.configure('w1', { kind: 'web-process', services: [{ name: 'web', command: `${NODE} "process.exit(1)"`, port: 'auto', entry: true }] });
    const ensure = vi.spyOn(LoopbackProxyPool.prototype, 'ensure');
    await expect(host.manager.control('w1', { action: 'start' })).rejects.toMatchObject({ code: 'failed' });
    expect(await probe(await (ensure.mock.results[0]?.value as Promise<number>))).toBe('closed');
    expect(host.store.previews.get('w1')).toMatchObject({ state: 'failed', url: null });
    vi.restoreAllMocks();
    const bound = vi.spyOn(LoopbackProxyPool.prototype, 'ensure');
    host.manager.configure('w1', { kind: 'console', name: 'job', command: SILENT });
    await host.manager.control('w1', { action: 'start' });
    expect(await urlOf('w1')).toBeNull();
    expect(bound).not.toHaveBeenCalled();
    host.manager.configure('w1', { kind: 'web-compose', composeFile: 'docker-compose.yml' });
    host.sidecar.upstreams.set('w1', host.sidecar.upstreams.get('p-a') ?? '');
    // the port this project's proxy would take, learned by starting it
    await host.manager.control('w1', { action: 'start' });
    const pinned = portOf(await urlOf('w1'));
    await host.manager.control('w1', { action: 'stop' });
    host.manager.configure('w1', { kind: 'web-process', services: [{ name: 'web', command: APP, port: pinned, entry: true }] });
    await host.manager.control('w1', { action: 'start' });
    const port = portOf(await urlOf('w1'));
    expect(port).not.toBe(pinned);
    host.manager.configure('w1', { kind: 'console', name: 'job', command: SILENT });
    await host.manager.control('w1', { action: 'start' });
    expect(await probe(port)).toBe('closed');
  });

  test('a network change moves the preview’s address at once, closing its old port, sockets and Preview Browser', async () => {
    {
      await host.manager.control('p-a', { action: 'start' });
      const port = portOf(await urlOf());
      const { socket } = await upgrade(port, '/hmr');

      await host.manager.setNetwork({ ...LOCAL, listenMode: 'network' });
      await closed(socket as Duplex);
      expect(await probe(port)).toBe('closed');
      expect(host.store.previews.get('p-a')?.url).toBe('/preview/p-a/');

      await host.manager.setNetwork(LOCAL);
      expect(portOf(await urlOf())).toBe(port);

      await host.manager.setNetwork({ ...LOCAL, previewDomain: 'example.test' });
      expect(await probe(port)).toBe('closed');
      expect(host.store.previews.get('p-a')?.url).toBe('https://preview-a.example.test/');
    }
    await host.manager.control('p-a', { action: 'stop' });
    await host.manager.setNetwork(LOCAL);
    await host.manager.control('p-a', { action: 'start' });
    {
      await host.manager.control('p-a', { action: 'start' });
      vi.spyOn(previewBrowser, 'status').mockReturnValue({ state: 'open', reason: null });
      const close = vi.spyOn(previewBrowser, 'close').mockResolvedValue();
      await host.manager.setNetwork({ ...LOCAL });
      expect(close).not.toHaveBeenCalled();
      // out of local mode the preview is at its path on Relay's own address, an origin of its own no more
      await host.manager.setNetwork({ ...LOCAL, listenMode: 'network' });
      expect(close).toHaveBeenCalledExactlyOnceWith('p-a');
    }
    await host.manager.control('p-a', { action: 'stop' });
    {
      await host.manager.setNetwork({ ...LOCAL, listenMode: 'network' });
      // the sidecar runs p-b, which this manager never started
      await fetch(`${host.sidecar.url}/previews/p-b/start`, { method: 'POST', headers: { 'x-docker-token': TOKEN } });
      host.store.previews.save({ projectId: 'p-b', state: 'running', pinned: false, config: host.store.previews.get('p-b')?.config ?? null, lastActiveAt: host.clock.now, url: '/preview/p-b/' });

      await host.manager.setNetwork(LOCAL);
      const url = host.store.previews.get('p-b')?.url ?? null;
      expect(inRange(portOf(url))).toBe(true);
      expect((await get(portOf(url), '/')).status).toBe(200);
    }
  });

  test('Relay’s own port is never a preview’s: a port taken from one is given up, and Relay’s port move vacates the preview there', async () => {
    await host.manager.control('p-a', { action: 'start' });
    const port = portOf(await urlOf());
    const close = vi.spyOn(previewBrowser, 'close').mockResolvedValue();

    expect(await host.manager.vacatePort(port + 1)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(await host.manager.vacatePort(port)).toBe(true);
    expect(await probe(port)).toBe('closed');
    // its Preview Browser was on the vacated port, which a later network change can no longer tell it moved from
    expect(close).toHaveBeenCalledExactlyOnceWith('p-a');

    await host.manager.setNetwork({ ...LOCAL, relayPort: port });
    const moved = portOf(await urlOf());
    expect(moved).not.toBe(port);
    expect(inRange(moved)).toBe(true);
  });

});
