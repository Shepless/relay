import { request, Server, type IncomingMessage, type RequestListener, type ServerResponse, createServer, type IncomingHttpHeaders } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket, type AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { randomUUID, createHmac, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi, describe } from 'vitest';
import type { InboxItem, ServerToast, ViewPatch } from '@relay-v3/contract';
import { controlStore } from '../control/fixture';
import { Multiplexer } from '../../src/ws/multiplexer';
import { NotificationService } from '../../src/http/notifications';
import { isLocalhostVapidSubject, loadVapidKeys, pushRoutes, WebPush, type PushPost } from '../../src/http/push';
import { openDatabase } from '@relay-v3/storage';
import { CodedError } from '../../src/ws/project-served';
import { acceptWebSocket, type Peer } from '../../src/ws/socket';
import { LiveHttpServer } from '../../src/http/live-server';
import { guardedHandler, type AuthProvider } from '../../src/index';
import { serve, scratch } from './fixture';
import { mcpOAuthRoutes } from '../../src/http/mcp-oauth';
import { router } from '../../src/http/router';
import { spaFallback, spaRoutes } from '../../src/http/spa';
import { handoverRoutes, recoverImports } from '../../src/http/handover';
import { githubWebhookRoutes } from '../../src/http/github-webhook';

describe('live-server', () => {
  const opened: { live: LiveHttpServer; sockets: Socket[]; blockers: TcpServer[] }[] = [];
  afterEach(async () => {
    for (const { live, sockets, blockers } of opened.splice(0)) {
      sockets.forEach((socket) => socket.destroy());
      blockers.forEach((blocker) => blocker.close());
      await live.close();
    }
  });

  /** A server that answers every request `ok` and accepts WebSocket upgrades, remembering the server side of each. */
  async function started(handler: RequestListener = (_req, res) => void res.end('ok'), bodyIdleMs?: number) {
    const peers: Peer[] = [];
    const live = new LiveHttpServer(
      handler,
      (req, socket, head) => acceptWebSocket(req, socket, head, (peer) => (peers.push(peer), { message: () => undefined, closed: () => undefined })),
      bodyIdleMs,
    );
    await live.listen('127.0.0.1', 0);
    const track = { live, sockets: [] as Socket[], blockers: [] as TcpServer[] };
    opened.push(track);
    const port = (): number => live.address()?.port ?? 0;
    const get = (): Promise<string> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: port(), agent: false }, (res: IncomingMessage) => void res.setEncoding('utf8').once('data', resolve)).on('error', reject).end();
    });
    const upgrade = (): Promise<Socket> => new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: port(), headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } })
        .on('upgrade', (_res, socket) => (track.sockets.push(socket), resolve(socket))).on('error', reject).end();
    });
    return { live, peers, get, upgrade, track, port };
  }

  test('a rebind keeps an open /ws socket alive, and a failed bind or commit leaves the previous listener serving', async () => {
    const { live, peers, get, upgrade, port } = await started();
    const socket = await upgrade();
    const before = port();
    const commit = vi.fn();
    await live.rebind('0.0.0.0', before, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(live.address()).toEqual({ host: '0.0.0.0', port: before });
    expect(await get()).toBe('ok');
    const echoed = new Promise<string>((resolve) => socket.once('data', (chunk: Buffer) => resolve(chunk.subarray(2).toString())));
    peers[0]?.send('still here');
    expect(await echoed).toBe('still here');

    {
      const { live, peers, get, upgrade, track, port } = await started();
      await upgrade();
      const taken = createTcpServer();
      track.blockers.push(taken);
      await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
      const takenPort = (taken.address() as { port: number }).port;
      const original = live.address();

      const commit = vi.fn();
      await expect(live.rebind('127.0.0.1', takenPort, commit)).rejects.toBeInstanceOf(CodedError);
      expect(commit).not.toHaveBeenCalled();
      expect(live.address()).toEqual(original);
      expect(await get()).toBe('ok');

      // the save failing after a same-port swap puts the old host back
      const before = port();
      await expect(live.rebind('0.0.0.0', before, () => { throw new Error('disk full'); })).rejects.toThrow(/disk full/);
      expect(live.address()).toEqual(original);
      expect(await get()).toBe('ok');
      expect(peers).toHaveLength(1);
    }
  });

  test('a body may take any time while it keeps arriving, but one that stalls is cut; a slow answer is not', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const cut = vi.fn();
    const { get, port } = await started((req, res) => {
      if (req.method === 'PUT') return void req.on('error', cut).resume();
      res.once('timeout', () => res.end('slow')); // answers only once the socket has been quiet for the whole limit
    }, 50);
    const [server] = listen.mock.contexts as Server[];
    listen.mockRestore();
    expect([server?.requestTimeout, server?.headersTimeout]).toEqual([0, 60_000]);

    expect(await get()).toBe('slow');
    await new Promise<void>((resolve) => {
      request({ host: '127.0.0.1', port: port(), method: 'PUT', headers: { 'content-length': 8 } }).on('error', () => resolve()).write('1234');
    });
    await vi.waitFor(() => expect(cut).toHaveBeenCalledOnce());
  });

  describe('mcp-oauth', () => {
    const finish = vi.fn();
    const base = () => serve(mcpOAuthRoutes({ finish }));
    const nonceOf = (csp: string | null): string => /'nonce-([^']+)'/.exec(csp ?? '')?.[1] ?? '';

    test('the OAuth callback answers uncached nonce-CSP HTML, and escapes provider text when the sign-in is refused', async () => {
      finish.mockResolvedValue({ serverId: 's1' });
      const url = await base();
      const first = await fetch(`${url}/api/mcp/oauth/callback?state=st&code=c1`);
      expect(finish).toHaveBeenCalledWith({ state: 'st', code: 'c1' });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toContain('text/html');
      expect(first.headers.get('cache-control')).toBe('no-store');
      expect(first.headers.get('referrer-policy')).toBe('no-referrer');
      const nonce = nonceOf(first.headers.get('content-security-policy'));
      const html = await first.text();
      expect(html).toContain(`<script nonce="${nonce}">`);
      expect(html).toContain('data-server="s1"');
      const second = await fetch(`${url}/api/mcp/oauth/callback?state=st&code=c1`);
      expect(nonceOf(second.headers.get('content-security-policy'))).not.toBe(nonce);

      {
        finish.mockRejectedValue(new CodedError('failed', 'Sign-in was refused (access_denied)'));
        const res = await fetch(`${await base()}/api/mcp/oauth/callback?state=st&error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`);
        expect(finish).toHaveBeenLastCalledWith({ state: 'st', error: 'access_denied' });
        expect(res.status).toBe(400);
        const html = await res.text();
        expect(html).not.toContain('<script>alert(1)');
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html).toContain('data-ok="false"');
      }
    });

    test('the callback is not exempt from edge auth', async () => {
      const served = vi.fn();
      const deny: AuthProvider = { authenticate: async () => null } as unknown as AuthProvider;
      const out = { status: 0 };
      const res = { setHeader: () => res, writeHead: (status: number) => { out.status = status; return res; }, end: () => res };
      const req = { method: 'GET', url: '/api/mcp/oauth/callback?state=x&code=y', headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
      await guardedHandler({ db: openDatabase(':memory:'), auth: deny, version: '3.0.0', serve: served })(req, res as unknown as ServerResponse);
      expect(out.status).toBe(401);
      expect(served).not.toHaveBeenCalled();
    });
  });
});

describe('spa', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  const SMALL_JS = 'export const answer = 42;\n'.repeat(200);
  /** Over the in-memory limit, so it is streamed. */
  const HUGE_JS = 'export const answer = 42;\n'.repeat(100_000);

  /** A built web folder (shell, hashed assets, the manifest) with a secret beside it, served behind the router. */
  async function serveBuild(): Promise<{ base: string; web: string }> {
    const outside = scratch();
    const web = join(outside, 'web');
    mkdirSync(join(web, 'assets'), { recursive: true });
    writeFileSync(join(web, 'index.html'), '<!doctype html><div id="root"></div>');
    for (const name of ['app-1a2b.js', 'app-1a2b.css', 'logo-3c4d.svg', 'inter-5e6f.woff2']) writeFileSync(join(web, 'assets', name), name);
    writeFileSync(join(web, 'assets', 'vendor-7a8b.js'), SMALL_JS);
    writeFileSync(join(web, 'assets', 'huge-9c0d.js'), HUGE_JS);
    writeFileSync(join(web, 'manifest.json'), '{}');
    writeFileSync(join(web, 'sw.js'), 'self.skipWaiting();');
    writeFileSync(join(web, 'favicon.ico'), 'ico');
    writeFileSync(join(web, 'favicon.svg'), '<svg/>');
    mkdirSync(join(web, 'icons'));
    writeFileSync(join(web, 'icons', 'icon-192.png'), 'png');
    writeFileSync(join(outside, 'secret'), 'do not serve');
    symlinkSync(join(outside, 'secret'), join(web, 'assets', 'leak.js'));
    const server = createServer(router(spaRoutes(web), spaFallback(web)));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, web };
  }

  test('built files are served with their type and caching, and paths that leave the web folder are refused', async () => {
    const { base } = await serveBuild();
    const types = {
      '/assets/app-1a2b.js': 'text/javascript; charset=utf-8',
      '/assets/app-1a2b.css': 'text/css; charset=utf-8',
      '/assets/logo-3c4d.svg': 'image/svg+xml',
      '/assets/inter-5e6f.woff2': 'font/woff2',
    };
    for (const [path, type] of Object.entries(types)) {
      const res = await fetch(`${base}${path}`);
      expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, type, 'public, max-age=31536000, immutable']);
      expect(await res.text()).toBe(path.slice('/assets/'.length));
    }
    const manifest = await fetch(`${base}/manifest.json`);
    expect([manifest.headers.get('content-type'), manifest.headers.get('cache-control')]).toEqual(['application/manifest+json', 'no-cache']);
    const worker = await fetch(`${base}/sw.js`);
    expect([worker.status, worker.headers.get('content-type'), worker.headers.get('cache-control'), worker.headers.get('service-worker-allowed')]).toEqual([
      200,
      'text/javascript; charset=utf-8',
      'no-cache',
      '/',
    ]);
    for (const [path, type, body] of [
      ['/favicon.ico', 'image/x-icon', 'ico'],
      ['/favicon.svg', 'image/svg+xml', '<svg/>'],
      ['/icons/icon-192.png', 'image/png', 'png'],
    ] as const) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status, res.headers.get('content-type'), await res.text()]).toEqual([path, 200, type, body]);
    }
    for (const path of ['/assets/app-1a2b.js', '/manifest.json']) {
      const head = await fetch(`${base}${path}`, { method: 'HEAD' });
      expect([path, head.status, head.headers.get('content-length'), await head.text()]).toEqual([path, 200, String(path === '/manifest.json' ? 2 : 'app-1a2b.js'.length), '']);
    }

    // a hashed asset a stale page asks for is a 404, never the shell parsed as script
    expect((await fetch(`${base}/assets/app-old.js`)).status).toBe(404);
    for (const escape of ['/assets/..%2F..%2Fsecret', '/assets%2F..%2F..%2Fsecret', '/..%5Csecret', '/index.html%00']) {
      const res = await fetch(`${base}${escape}`);
      expect([escape, res.status]).toEqual([escape, 400]);
    }
    // `fetch` folds `..` parts before sending, so these go out raw, as an attacker's client would send them
    for (const escape of ['/assets/../../secret', '/assets/%2e%2e/%2e%2e/secret', '/assets/.%2e/manifest.json', '/%2e./secret']) {
      expect([escape, (await raw(base, escape)).status]).toEqual([escape, 400]);
    }
    // a link inside the web folder that leads out of it is not served
    expect((await fetch(`${base}/assets/leak.js`)).status).toBe(404);
  });

  /** A GET for `path` exactly as written, unnormalised and undecoded. */
  function raw(base: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request(`${base}/`, { path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject).end();
    });
  }

  test('page routes get an uncached shell with ETag 304s, while unknown /api and /preview paths stay JSON 404s', async () => {
    const { base } = await serveBuild();
    for (const page of ['/', '/workflows', '/projects/demo/lead']) {
      const res = await fetch(`${base}${page}`);
      expect([page, res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([page, 200, 'text/html; charset=utf-8', 'no-cache']);
      expect(await res.text()).toContain('id="root"');
    }
    const head = await fetch(`${base}/workflows`, { method: 'HEAD' });
    expect([head.status, head.headers.get('content-type'), await head.text()]).toEqual([200, 'text/html; charset=utf-8', '']);
    for (const path of ['/api/nothing', '/api', '/preview', '/preview/']) {
      const res = await fetch(`${base}${path}`);
      expect([path, res.status, res.headers.get('content-type')]).toEqual([path, 404, 'application/json']);
    }
    expect((await fetch(`${base}/workflows`, { method: 'POST' })).status).toBe(404);

    {
      const { base } = await serveBuild();
      const first = await raw(base, '/workflows');
      const etag = first.headers['etag'] as string;
      expect([first.status, etag]).toEqual([200, expect.stringMatching(/^W\/".+"$/)]);
      const again = await raw(base, '/', { 'if-none-match': `"other", ${etag}` });
      expect([again.status, again.body.length, again.headers['cache-control']]).toEqual([304, 0, 'no-cache']);
      expect((await raw(base, '/', { 'if-none-match': '"other"' })).status).toBe(200);
    }
  });

  test('unreadable static and streamed files answer JSON 500 before sending 200 headers', async () => {
    if (process.getuid?.() === 0) return;
    const { base, web } = await serveBuild();
    const favicon = join(web, 'favicon.svg');
    const huge = join(web, 'assets', 'huge-9c0d.js');
    const first = await raw(base, '/favicon.svg');
    expect((await raw(base, '/favicon.svg', { 'if-none-match': first.headers['etag'] as string })).status).toBe(304);

    chmodSync(favicon, 0o000);
    chmodSync(huge, 0o000);
    try {
      for (const [path, headers] of [
        ['/favicon.svg', {}],
        ['/assets/huge-9c0d.js', { 'accept-encoding': 'gzip' }],
      ] as const) {
        const res = await raw(base, path, headers);
        expect([path, res.status, res.headers['content-type']]).toEqual([path, 500, 'application/json']);
        expect(JSON.parse(res.body.toString('utf8'))).toMatchObject({ error: expect.stringContaining('EACCES') });
      }
    } finally {
      chmodSync(favicon, 0o644);
      chmodSync(huge, 0o644);
    }
  });
});

describe('handover', () => {
  /** Every file under `dir` but the database with its contents, by path from `dir`. */
  function contents(dir: string): Record<string, string> {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.startsWith('project.db'));
    return Object.fromEntries(files.map((entry) => [relative(dir, join(entry.parentPath, entry.name)), readFileSync(join(entry.parentPath, entry.name), 'latin1')]));
  }

  /** A host whose one project `p-a` (at `/repos/a`) has state; `registered` holds what an import registered. */
  function host(running = false) {
    const home = scratch();
    const registered: string[] = [];
    const routes = handoverRoutes({
      home,
      project: (id) => (id === 'p-a' ? { name: 'A', path: '/repos/a' } : null),
      isCold: () => !running,
      register: async (path) => {
        registered.push(path);
        // as adding a project does: a fresh project.db, which the handed-over one replaces
        mkdirSync(join(home, 'projects', 'p-new'), { recursive: true });
        writeFileSync(join(home, 'projects', 'p-new', 'project.db'), 'fresh');
        return 'p-new';
      },
      unregister: () => undefined,
    });
    return { home, registered, routes };
  }

  type Status = { state: string; projectId?: string; error: string | null };

  /** Sends `bundle` to the host at `base` in two chunks and polls its import until it stops importing. */
  async function importBundle(base: string, bundle: Uint8Array<ArrayBuffer>): Promise<{ importId: string; status: Status }> {
    const started = await fetch(`${base}/api/handover/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a.relay.tgz', bytes: bundle.length }),
    });
    const { importId } = (await started.json()) as { importId: string };
    const half = Math.floor(bundle.length / 2);
    for (const chunk of [bundle.subarray(0, half), bundle.subarray(half)]) {
      expect((await fetch(`${base}/api/handover/import-chunk?importId=${importId}`, { method: 'POST', body: chunk })).status).toBe(200);
    }
    let status: Status = { state: 'importing', error: null };
    for (let tries = 0; status.state === 'importing' && tries < 500; tries++) {
      status = (await (await fetch(`${base}/api/handover/import-status?importId=${importId}`)).json()) as Status;
    }
    return { importId, status };
  }

  test('a handed-over project arrives whole (WAL commits too), and a running project is not exported', async () => {
    const from = host();
    const state = join(from.home, 'projects', 'p-a');
    for (const dir of ['blobs/ab', 'records/milestones', 'uploads']) mkdirSync(join(state, dir), { recursive: true });
    writeFileSync(join(state, 'blobs/ab/abcdef'), 'blob');
    writeFileSync(join(state, 'records/milestones/M1.md'), '# M1');
    writeFileSync(join(state, 'uploads/shot.png'), 'png');
    // as an engine leaves it when it dies: the last commit is still only in project.db-wal
    const engineDb = new DatabaseSync(join(state, 'project.db'));
    engineDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE work (what TEXT); INSERT INTO work VALUES ('latest');");
    expect(existsSync(join(state, 'project.db-wal'))).toBe(true);

    const bundle = Buffer.from(await (await fetch(`${await serve(from.routes)}/api/handover/export?projectId=p-a`)).arrayBuffer());
    engineDb.close();

    const to = host();
    const { importId, status } = await importBundle(await serve(to.routes), bundle);

    expect(status).toEqual({ state: 'done', projectId: 'p-new', error: null });
    expect(to.registered).toEqual(['/repos/a']);
    expect(contents(join(to.home, 'projects', 'p-new'))).toEqual(contents(state));
    const arrived = new DatabaseSync(join(to.home, 'projects', 'p-new', 'project.db'));
    expect(arrived.prepare('SELECT what FROM work').all()).toEqual([{ what: 'latest' }]);
    arrived.close();
    // the bundle is gone by the time the import says it is done
    expect(readdirSync(join(to.home, 'imports', importId))).toEqual(['state.json']);

    {
      const { routes } = host(true);
      expect((await fetch(`${await serve(routes)}/api/handover/export?projectId=p-a`)).status).toBe(409);
    }
  });

  test('a bundle that cannot be unpacked, or an import the server stopped midway, ends failed with its bundle gone', async () => {
    const to = host();
    const { importId, status } = await importBundle(await serve(to.routes), Buffer.from('not a gzipped tar'));

    expect(status.state).toBe('failed');
    expect(to.registered).toEqual([]);
    expect(readdirSync(join(to.home, 'imports', importId))).toEqual(['state.json']);

    {
      const home = scratch();
      const dir = join(home, 'imports', randomUUID());
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'bundle.tgz'), 'half unpacked');
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'importing', bytes: 13, error: null }));

      await recoverImports(home);

      expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))).toMatchObject({ state: 'failed', bytes: 13 });
      expect(readdirSync(dir)).toEqual(['state.json']);
    }
  });

});

describe('github-webhook', () => {
  afterEach(() => vi.useRealTimers());

  const SECRET = 'It\'s a Secret to Everybody';
  const sign = (secret: string, body: string): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  function setup(secrets: string[] = [SECRET], deadlineMs?: number) {
    const nudge = vi.fn();
    const delivered = vi.fn(() => true);
    const handler = githubWebhookRoutes({
      webhooks: { secretForHook: (id) => (id === 7 ? secrets : []), delivered },
      store: { githubWebhooks: { getByHookId: (id: number) => (id === 7 ? { repo: 'old/name' } : undefined) } } as never,
      watcher: { nudge },
      now: () => 5,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    })['/api/webhooks/github']!;
    /** Sends one delivery; `body` null leaves the request open for the caller to feed. */
    const send = (headers: Record<string, string>, body: string | null) => {
      const req = Object.assign(new PassThrough(), { headers }) as unknown as IncomingMessage & PassThrough;
      const out = { status: 0, headers: {} as Record<string, string>, body: '' };
      const res = {
        setHeader: (k: string, v: string) => void (out.headers[k] = v),
        writeHead: (status: number) => ((out.status = status), res),
        end: (text?: string) => void (out.body = text ?? ''),
      };
      const done = handler({ req, res: res as unknown as ServerResponse, id: '', rest: '', query: new URLSearchParams() });
      if (body !== null) req.end(body);
      return { req, out, done };
    };
    return { send, nudge, delivered };
  }

  const headers = (body: string, extra: Record<string, string> = {}): Record<string, string> => ({
    'x-github-hook-id': '7', 'x-github-event': 'status', 'x-hub-signature-256': sign(SECRET, body), 'content-length': String(Buffer.byteLength(body)), ...extra,
  });
  const status = JSON.stringify({ sha: 'abc', repository: { full_name: 'new/name' } });

  test('a signed event nudges the hook\'s stored repository (old secret accepted during grace), while pings and ignored events only mark it delivered', async () => {
    const { send, nudge, delivered } = setup();
    const { out, done } = send(headers(status), status);
    await done;
    expect(out.status).toBe(202);
    expect(JSON.parse(out.body)).toEqual({ ok: true });
    expect(delivered).toHaveBeenCalledWith(7, 5);
    expect(nudge).toHaveBeenCalledWith(expect.objectContaining({ repo: 'old/name', headSha: 'abc' }));

    {
      const { send, nudge, delivered } = setup();
      const ping = '{"zen":"x","hook_id":7}';
      const first = send(headers(ping, { 'x-github-event': 'ping' }), ping);
      await first.done;
      const other = send(headers(ping, { 'x-github-event': 'fork' }), ping);
      await other.done;
      expect([first.out.status, other.out.status]).toEqual([204, 204]);
      expect(delivered).toHaveBeenCalledTimes(2);
      expect(nudge).not.toHaveBeenCalled();
    }

    {
      const { send } = setup(['new-secret', SECRET]);
      const { out, done } = send(headers(status), status);
      await done;
      expect(out.status).toBe(202);
    }
  });

  test('a bad hook, signature, length or oversized stream is refused before parsing, and signed non-JSON is 400', async () => {
    const { send, nudge } = setup();
    for (const id of ['8', '07', 'abc', '']) {
      const { out, done, req } = send(headers(status, { 'x-github-hook-id': id }), null);
      await done;
      expect([id, out.status, out.headers.connection, req.readableFlowing]).toEqual([id, 404, 'close', null]);
    }
    expect(nudge).not.toHaveBeenCalled();

    {
      const { send } = setup();
      const bad = [
        [headers(status, { 'x-hub-signature-256': 'sha1=abc' }), 401],
        [headers(status, { 'x-hub-signature-256': sign(SECRET, status).toUpperCase() }), 401],
        [headers(status, { 'content-length': 'x' }), 411],
        [headers(status, { 'content-length': '1048577' }), 413],
      ] as const;
      for (const [h, want] of bad) {
        const { out, done, req } = send(h, null);
        await done;
        expect([out.status, out.headers.connection, req.readableFlowing]).toEqual([want, 'close', null]);
      }
    }

    {
      const { send, delivered, nudge } = setup();
      const parse = vi.spyOn(JSON, 'parse');
      const wrong = send(headers(status, { 'x-hub-signature-256': sign('other', status) }), status);
      await wrong.done;
      const big = send(headers(status, { 'content-length': '10' }), 'x'.repeat(1_048_577));
      await big.done;
      expect([wrong.out.status, big.out.status]).toEqual([401, 413]);
      expect(parse).not.toHaveBeenCalled();
      expect(delivered).not.toHaveBeenCalled();
      expect(nudge).not.toHaveBeenCalled();
      parse.mockRestore();

      {
        const { send } = setup();
        const { out, done } = send(headers('nope'), 'nope');
        await done;
        expect(out.status).toBe(400);
      }
    }
  });

  test('slow and excess bodies are cut off: 408 past the deadline, 503 for a ninth in flight', async () => {
    vi.useFakeTimers();
    const { send } = setup([SECRET], 10_000);
    const { out, done } = send(headers(status), null);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect([out.status, out.headers.connection]).toEqual([408, 'close']);
    vi.useRealTimers();

    {
      const { send } = setup();
      const open = Array.from({ length: 8 }, () => send(headers(status), null));
      const ninth = send(headers(status), status);
      await ninth.done;
      expect(ninth.out.status).toBe(503);
      for (const o of open) o.req.end(status);
      await Promise.all(open.map((o) => o.done));
      expect(open.map((o) => o.out.status)).toEqual(Array(8).fill(202));
      const after = send(headers(status), status);
      await after.done;
      expect(after.out.status).toBe(202);
    }
  });

});

describe('notifications', () => {
  const CHAT = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9';
  const OTHER_CHAT = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';

  /**
   * The assembled path: the real multiplexer's watch presence and `NotificationService` to `WebPush`, whose decrypted push
   * requests land in `posted`.
   */
  async function host(projectName?: (projectId: string) => string | null, projectIconPath?: (projectId: string) => string | null) {
    const store = controlStore({ now: 1_000 });
    const browser = createECDH('prime256v1');
    const publicKey = browser.generateKeys();
    const auth = randomBytes(16);
    store.pushSubscriptions.save({ endpoint: 'https://push.example/a', p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') });
    const posted: Record<string, string>[] = [];
    const push = new WebPush(store, await loadVapidKeys(scratch()), async (_endpoint, { body }) => {
      posted.push(JSON.parse(decrypt(browser, publicKey, auth, body)) as Record<string, string>);
      return 201;
    });
    const mux = new Multiplexer({
      global: {},
      engines: { hold: async () => () => undefined, send: () => true },
      readView: (name) => ({ name, value: {} }) as ViewPatch['view'],
      project: { rpcs: {}, views: {}, streams: {} },
    });
    const toasts: ServerToast[] = [];
    const notifications = new NotificationService({
      settings: () => store.settings.get(),
      isWatched: (p, s) => mux.isWatched(p, s),
      push,
      onToast: (toast) => {
        toasts.push(toast);
        mux.broadcastToast(toast);
      },
      now: () => 1_234,
      ...(projectName && { projectName }),
      ...(projectIconPath && { projectIconPath }),
    });
    const tab = () => {
      const socket = mux.connect({ isLocal: true, send: () => undefined, close: () => undefined });
      return { watch: (projectId: string | null, sessionId: string | null) => socket.message(JSON.stringify({ type: 'client.watching', projectId, sessionId })), close: socket.closed };
    };
    return { store, posted, toasts, tab, notifications };
  }

  /** An Inbox item as alerting hands it over: a lapsed sign-in unless told otherwise. */
  const item = (over: Partial<InboxItem> = {}): InboxItem => ({
    kind: 'sign_in', entityId: 'claude', occurrence: '9', title: 'Claude sign-in expired', subtitle: 'Sign in again', occurredAt: 1,
    readAt: null, priority: 'high', badge: 'Sign-in expired', canDismiss: false, canSnooze: true, actions: [{ verb: 'sign_in', label: 'Sign in' }],
    alertKey: 'highSignIn', ...over,
  });

  /** What a browser would read of an `aes128gcm` push body (RFC 8291). */
  function decrypt(browser: ReturnType<typeof createECDH>, publicKey: Buffer, auth: Buffer, body: Buffer): string {
    const salt = body.subarray(0, 16);
    const senderKey = body.subarray(21, 21 + (body[20] as number));
    const sealed = body.subarray(21 + senderKey.length);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey]);
    const ikm = Buffer.from(hkdfSync('sha256', browser.computeSecret(senderKey), auth, info, 32));
    const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const decipher = createDecipheriv('aes-128-gcm', key, nonce).setAuthTag(sealed.subarray(-16));
    return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).subarray(0, -1).toString();
  }

  /** A High question asked in `CHAT`. */
  const question = item({ kind: 'question', priority: 'high', alertKey: 'highQuestion', title: 'Which colour?', sessionId: CHAT as never });

  test('a chat watched in a visible tab is not pushed, until every watching tab has hidden or closed', async () => {
    const { posted, tab, notifications } = await host();
    const a = tab();
    const b = tab();
    a.watch('p-a', CHAT);
    b.watch('p-a', CHAT);

    expect(await notifications.alert('p-a', question)).toBe(false);
    // one tab hiding leaves the chat watched by the other
    b.watch(null, null);
    expect(await notifications.alert('p-a', question)).toBe(false);
    // the same chat id in another project is not this chat; a tab on another chat does not watch it
    a.watch('p-b', CHAT);
    b.watch('p-a', OTHER_CHAT);
    expect(await notifications.alert('p-a', question)).toBe(true);
    // closing the socket ends its watch
    a.watch('p-a', CHAT);
    expect(await notifications.alert('p-a', question)).toBe(false);
    a.close();
    expect(await notifications.alert('p-a', question)).toBe(true);
    expect(posted).toHaveLength(2);
  });

  test('nothing is pushed with notifications off; otherwise an Inbox item needs its type on and its chat unwatched, and opens where it leads', async () => {
    const { store, posted, notifications } = await host();
    store.settings.set({ notify: false });
    expect(await notifications.alert('p-a', question)).toBe(false);
    expect(posted).toEqual([]);

    {
      const { store, posted, toasts, tab, notifications } = await host((projectId) => (projectId === 'p-a' ? 'relay' : null));
      tab().watch('p-a', CHAT);
      expect(await notifications.alert('p-a', question)).toBe(false);
      store.settings.set({ notifyEvents: { highSignIn: false } });
      expect(await notifications.alert(null, item())).toBe(false);
      store.settings.set({ notifyEvents: { highSignIn: true, highQuestion: false } });
      expect(await notifications.alert('p-b', question)).toBe(false);
      expect(await notifications.alert(null, item())).toBe(true);
      store.settings.set({ notifyEvents: { highQuestion: true } });
      expect(await notifications.alert('p-b', question)).toBe(true);
      expect(await notifications.alert('p-a', item({ kind: 'preview_down', priority: 'high', alertKey: 'highPreviewDown' }))).toBe(true);

      expect(posted.map((message) => message['url'])).toEqual(['/#/?settings=subscriptions', `/#/p/p-b/lead?chat=${CHAT}`, '/#/p/p-a/preview']);
      expect(posted.map((message) => message['title'])).toEqual(['Claude sign-in expired', 'Which colour?', 'relay - Claude sign-in expired']);
      expect(toasts[0]).toEqual({
        type: 'server.toast', id: 'host:sign_in:claude:9', event: 'highSignIn', tone: 'error', title: 'Claude sign-in expired',
        body: 'Sign in again', url: '/#/?settings=subscriptions', at: 1_234,
      });

      await notifications.alert('p-a', item({ kind: 'baseline', entityId: 'main', alertKey: 'highBaselineFailed', title: 'Checks failed on def456' }));
      expect(posted.at(-1)?.['url']).toBe('/#/p/p-a/work?panel=checks');
      expect(toasts.at(-1)?.url).toBe('/#/p/p-a/work?panel=checks');
    }
  });

  describe('push', () => {
    /** A browser's push keys, and the decryption it would do of an `aes128gcm` body (RFC 8291). */
    function browser() {
      const ecdh = createECDH('prime256v1');
      const publicKey = ecdh.generateKeys();
      const auth = randomBytes(16);
      const read = (body: Buffer): string => {
        const salt = body.subarray(0, 16);
        const senderKey = body.subarray(21, 21 + (body[20] as number));
        const sealed = body.subarray(21 + senderKey.length);
        const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey]);
        const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(senderKey), auth, info, 32));
        const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
        const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
        const decipher = createDecipheriv('aes-128-gcm', key, nonce).setAuthTag(sealed.subarray(-16));
        const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
        expect(plain.at(-1)).toBe(2);
        return plain.subarray(0, -1).toString();
      };
      return { keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') }, read };
    }

    test('a push reaches each subscribed browser encrypted to its keys, and a subscription the service calls gone is removed', async () => {
      const store = controlStore({ now: 1_000 });
      const live = browser();
      const gone = browser();
      store.pushSubscriptions.save({ endpoint: 'https://push.example/live', ...live.keys });
      store.pushSubscriptions.save({ endpoint: 'https://push.example/gone', ...gone.keys });
      const posted: { endpoint: string; headers: Record<string, string>; body: Buffer }[] = [];
      const post: PushPost = async (endpoint, init) => {
        posted.push({ endpoint, ...init });
        return endpoint.endsWith('/gone') ? 410 : 201;
      };
      const keys = await loadVapidKeys(scratch());

      const tally = await new WebPush(store, keys, post, () => 1_000_000).dispatch({ title: 'Relay', body: 'Slice done' });

      expect(tally).toEqual({ sent: 1, removed: 1, failed: 0 });
      expect(store.pushSubscriptions.list().map((subscription) => subscription.endpoint)).toEqual(['https://push.example/live']);
      const delivered = posted.find((request) => request.endpoint.endsWith('/live'))!;
      expect(JSON.parse(live.read(delivered.body))).toEqual({ title: 'Relay', body: 'Slice done' });
      expect(delivered.headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: expect.stringMatching(/^\d+$/) });
      expect(delivered.headers['authorization']).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
    });

    test('RELAY_VAPID_SUBJECT is the claim sent, and the key route warns while the subject is on localhost', async () => {
      const store = controlStore({ now: 1_000 });
      store.pushSubscriptions.save({ endpoint: 'https://push.example/a', ...browser().keys });
      const keys = await loadVapidKeys(scratch());
      const claims: { sub: string }[] = [];
      const post: PushPost = async (_endpoint, { headers }) => {
        claims.push(JSON.parse(Buffer.from(headers['authorization']!.split('.')[1]!, 'base64url').toString()) as { sub: string });
        return 201;
      };
      const own = new WebPush(store, keys, post, () => 1_000_000, 'mailto:owner@example.com');
      await own.dispatch({ title: 'Relay', body: 'x' });
      expect(claims).toEqual([expect.objectContaining({ sub: 'mailto:owner@example.com' })]);

      const key = (push: WebPush) => pushRoutes(store, push, keys.publicKey)['/api/push/key']!({}, undefined as never) as Promise<unknown>;
      expect(await key(own)).toEqual({ publicKey: keys.publicKey, subjectWarning: false });
      expect(await key(new WebPush(store, keys))).toMatchObject({ subjectWarning: true });
      expect(['https://localhost:8080', 'mailto:a@127.0.0.1', 'https://relay.example.com'].map(isLocalhostVapidSubject)).toEqual([true, true, false]);
    });
  });
});
