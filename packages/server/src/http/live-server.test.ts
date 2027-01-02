import { request, Server, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { CodedError } from '../ws/project-served';
import { acceptWebSocket, type Peer } from '../ws/socket';
import { LiveHttpServer } from './live-server';
import { guardedHandler, type AuthProvider } from '../index';
import { openDatabase } from '@relay-v3/storage';
import { serve } from './fixture';
import { mcpOAuthRoutes } from './mcp-oauth';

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

test('a same-port 127.0.0.1 -> 0.0.0.0 swap keeps an open /ws socket alive and serves on the new listener', async () => {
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
});

test('a bind that fails, or a commit that throws, leaves the previous listener serving and commits nothing', async () => {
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
});

test('concurrent rebinds run one at a time and the last one wins', async () => {
  const { live, get } = await started();
  const order: string[] = [];
  const first = live.rebind('127.0.0.1', 0, () => void order.push('first'));
  const second = live.rebind('0.0.0.0', 0, () => void order.push('second'));
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'second']);
  expect(live.address()?.host).toBe('0.0.0.0');
  expect(await get()).toBe('ok');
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

  test('a completed sign-in answers 200 HTML that tells the opener, with no-store, referrer and per-response nonce CSP', async () => {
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
  });

  test('a refused sign-in answers 400 HTML and escapes the provider text', async () => {
    finish.mockRejectedValue(new CodedError('failed', 'Sign-in was refused (access_denied)'));
    const res = await fetch(`${await base()}/api/mcp/oauth/callback?state=st&error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`);
    expect(finish).toHaveBeenLastCalledWith({ state: 'st', error: 'access_denied' });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('data-ok="false"');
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
