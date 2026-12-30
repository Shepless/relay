import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test, vi } from 'vitest';
import { openDatabase } from '@relay-v3/storage';
import { PassThrough, Readable } from 'node:stream';
import { bearerProvider, cloudflareAccessProvider, guardedHandler, guardedUpgrade, localProvider, tokenProvider, type AuthProvider } from '../index';

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'relay-app-aud';
const NOW = 1_800_000_000_000;

const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const access = pair();
const forger = pair();

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function jwt(claims: object, key: KeyObject = access.privateKey, kid = 'k1'): string {
  const unsigned = `${part({ alg: 'RS256', kid })}.${part(claims)}`;
  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), key).toString('base64url')}`;
}

const valid = { iss: `https://${TEAM}`, aud: [AUD], sub: 'owner-1', email: 'owner@example.com', exp: NOW / 1000 + 60 };

const cloudflare = cloudflareAccessProvider({
  teamDomain: TEAM,
  audience: AUD,
  loadKeys: async () => [{ ...access.publicKey.export({ format: 'jwk' }), kid: 'k1' }],
  now: () => NOW,
});

const serve = (_req: IncomingMessage, res: ServerResponse): void => void res.writeHead(200).end();

/** Runs one request through the guarded front door; `from` is the client's address. */
async function call(auth: AuthProvider, url: string, from: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  const out = { status: 0, body: '', headers: {} as Record<string, string> };
  const res = Object.assign(new EventEmitter(), {
    setHeader(name: string, value: string) { out.headers[name] = value; return res; },
    writeHead(status: number, headers: Record<string, string> = {}) { out.status = status; Object.assign(out.headers, headers); return res; },
    end(body?: string) { out.body = body ?? ''; return res; },
  });
  const req = { method: 'GET', url, headers, socket: { remoteAddress: from } } as unknown as IncomingMessage;
  await guardedHandler({ db: openDatabase(':memory:'), auth, version: '3.0.0', bootId: 'boot-1', serve })(req, res as unknown as ServerResponse);
  return out;
}

const withToken = (token: string) => call(cloudflare, '/probe', '203.0.113.9', { 'cf-access-jwt-assertion': token });

test('a Cloudflare Access JWT is let in only when its signature, audience, issuer and expiry all hold', async () => {
  expect((await withToken(jwt(valid))).status).toBe(200);
  expect((await call(cloudflare, '/probe', '203.0.113.9', { cookie: `a=b; CF_Authorization=${jwt(valid)}` })).status).toBe(200);

  expect((await withToken(jwt(valid, forger.privateKey))).status).toBe(401);
  expect((await withToken(jwt(valid, access.privateKey, 'unknown-kid'))).status).toBe(401);
  expect((await withToken(jwt({ ...valid, exp: NOW / 1000 - 1 }))).status).toBe(401);
  expect((await withToken(jwt({ ...valid, aud: ['someone-else'] }))).status).toBe(401);
  expect((await withToken(jwt({ ...valid, iss: 'https://evil.cloudflareaccess.com' }))).status).toBe(401);
  expect((await withToken('not.a.jwt')).status).toBe(401);
  expect((await call(cloudflare, '/probe', '203.0.113.9')).status).toBe(401);
});

test('the certs are fetched once for concurrent requests, and a failed fetch is not retried within the refetch window', async () => {
  const clock = { now: NOW };
  const loadKeys = vi.fn(() => Promise.reject(new Error('certs down')));
  const flaky = cloudflareAccessProvider({ teamDomain: TEAM, audience: AUD, loadKeys, now: () => clock.now });

  const first = await Promise.all([1, 2, 3].map(() => call(flaky, '/probe', '203.0.113.9', { 'cf-access-jwt-assertion': jwt(valid) })));
  expect(first.map((answer) => answer.status)).toEqual([503, 503, 503]);
  expect((await call(flaky, '/probe', '203.0.113.9', { 'cf-access-jwt-assertion': jwt(valid, access.privateKey, 'junk') })).status).toBe(401);
  expect(loadKeys).toHaveBeenCalledTimes(1);

  clock.now += 60_000;
  await call(flaky, '/probe', '203.0.113.9', { 'cf-access-jwt-assertion': jwt(valid) });
  expect(loadKeys).toHaveBeenCalledTimes(2);
});

test('a verified JWT is kept until its expiry, for the 64 most recently used tokens, without verifying it again', async () => {
  const clock = { now: NOW };
  const keySets = [[{ ...access.publicKey.export({ format: 'jwk' }), kid: 'k1' }], []];
  const cached = cloudflareAccessProvider({ teamDomain: TEAM, audience: AUD, loadKeys: async () => keySets.shift() ?? [], now: () => clock.now });
  const ask = (token: string) => call(cached, '/probe', '203.0.113.9', { 'cf-access-jwt-assertion': token });
  const tokens = Array.from({ length: 65 }, (_, i) => jwt({ ...valid, sub: `owner-${i}`, exp: NOW / 1000 + 3600 }));
  for (const token of tokens.slice(0, 64)) expect((await ask(token)).status).toBe(200);
  expect((await ask(tokens[0] as string)).status).toBe(200); // used again, so tokens[1] is now the least recently used
  expect((await ask(tokens[64] as string)).status).toBe(200);

  // the keys are reloaded without k1: only a token still held is let in, as nothing can verify it again
  clock.now += 60_000;
  expect((await ask(jwt(valid, access.privateKey, 'rotated'))).status).toBe(401);
  expect((await ask(tokens[64] as string)).status).toBe(200);
  expect((await ask(tokens[0] as string)).status).toBe(200);
  expect((await ask(tokens[1] as string)).status).toBe(401); // the least recently used, dropped for the 65th

  // past its expiry a held token is refused
  clock.now = NOW + 3_600_000;
  expect((await ask(tokens[64] as string)).status).toBe(401);
});

test('/api/health answers from this machine without a credential, and from elsewhere only when signed in', async () => {
  const local = await call(cloudflare, '/api/health', '127.0.0.1');
  expect(local).toMatchObject({ status: 200, body: '{"ok":true,"version":"3.0.0","bootId":"boot-1"}' });
  expect(local.headers['cache-control']).toBe('no-store');
  // a cache-busting query still reaches health, not the signed-in routes
  expect(await call(cloudflare, '/api/health?t=1', '127.0.0.1')).toMatchObject({ status: 200, body: local.body });
  expect((await call(cloudflare, '/api/health', '::1')).status).toBe(200);
  expect((await call(cloudflare, '/api/health', '203.0.113.9')).status).toBe(401);
  expect((await call(cloudflare, '/api/health', '203.0.113.9', { 'cf-access-jwt-assertion': jwt(valid) })).status).toBe(200);
  // the exemption is health's alone
  expect((await call(cloudflare, '/probe', '127.0.0.1')).status).toBe(401);
});

test('the provider is pluggable: local lets in this machine only, and a bearer edge asks its own verifier', async () => {
  expect((await call(localProvider(), '/probe', '127.0.0.1')).status).toBe(200);
  expect((await call(localProvider(), '/probe', '203.0.113.9')).status).toBe(401);
  // a reverse proxy on this machine forwards remote users: loopback with proxy headers is not the owner
  for (const header of ['x-forwarded-for', 'forwarded', 'cf-connecting-ip']) expect((await call(localProvider(), '/probe', '127.0.0.1', { [header]: '203.0.113.9' })).status).toBe(401);

  const oidc = bearerProvider(async (token) => (token === 'good' ? { subject: 'oidc-user' } : null));
  expect((await call(oidc, '/probe', '203.0.113.9', { authorization: 'Bearer good' })).status).toBe(200);
  expect((await call(oidc, '/probe', '203.0.113.9', { authorization: 'Bearer bad' })).status).toBe(401);

  const down: AuthProvider = { authenticate: () => Promise.reject(new Error('certs unreachable')) };
  expect((await call(down, '/probe', '203.0.113.9')).status).toBe(503);
});

test('in token mode a browser without a session gets the sign-in page, an API call gets JSON 401, and unlock opens the door', async () => {
  const gate = tokenProvider({ token: 'rly_t', cookieSecret: Buffer.alloc(32, 1), generation: 1, now: () => NOW });
  const run = async (method: string, url: string, headers: Record<string, string>, body = '') => {
    const out = { status: 0, body: '', headers: {} as Record<string, string> };
    const res = Object.assign(new EventEmitter(), {
      setHeader(name: string, value: string) { out.headers[name] = value; return res; },
      writeHead(status: number, h: Record<string, string> = {}) { out.status = status; Object.assign(out.headers, h); return res; },
      end(text?: string) { out.body = text ?? ''; return res; },
    });
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers: { host: 'relay.example.com', ...headers }, socket: { remoteAddress: '203.0.113.9' } });
    await guardedHandler({ db: openDatabase(':memory:'), auth: gate, authGate: () => gate, version: '3.0.0', bootId: 'b', serve })(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return out;
  };
  const page = await run('GET', '/', { accept: 'text/html' });
  expect(page.status).toBe(401);
  expect(page.headers).toMatchObject({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(page.body);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(page.body);
  expect(styleMatch).not.toBeNull();
  expect(scriptMatch).not.toBeNull();
  const sha = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
  const csp = page.headers['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain(`style-src ${sha(styleMatch![1]!)}`);
  expect(csp).toContain(`script-src ${sha(scriptMatch![1]!)}`);
  expect(page.body).toContain('Sign in to Relay');
  expect(page.body).toContain('<link rel="icon" href="/favicon.ico" />');
  expect(page.body).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
  for (const token of ['--background:#151515', '--card:#222222', '--foreground:#f0eff3', '--muted-foreground:#aaa9af', '--raised-edge:rgb(255 255 255 / 8%)', '--field-edge:rgb(255 255 255 / 9%)', '--hairline:#ffffff1f', '--primary:#9b85d0', '--destructive:#e48482', '--radius-lg:14px']) {
    expect(styleMatch![1]).toContain(token);
  }
  expect(styleMatch![1]).toMatch(/@media \(max-width:767px\),\(pointer:coarse\)\{\.tok\{height:44px;[^}]*\}\.tok input\{font-size:16px\}/);
  expect(page.body).toContain('aria-label="Relay"');
  expect(page.body).toContain('aria-label="Show token"');
  expect(scriptMatch![1]).toContain("'Hide token'");
  expect(page.body).toContain('role="alert"');
  expect(page.body).toContain('Settings → Server &amp; Updates → Access &amp; Network');
  expect(page.body).toContain('relay auth token');
  expect((await run('GET', '/api/projects', { accept: 'text/html' })).body).toBe('{"error":"Not signed in"}');
  expect(JSON.parse((await run('GET', '/x.js', { accept: '*/*' })).body)).toEqual({ error: 'Not signed in' });

  const json = { 'content-type': 'application/json' };
  const unlocked = await run('POST', '/api/auth/unlock', json, '{"token":"rly_t"}');
  expect(unlocked.status).toBe(200);
  const cookie = unlocked.headers['set-cookie']!.split(';')[0]!;
  expect((await run('GET', '/', { accept: 'text/html', cookie })).status).toBe(200);
  expect((await run('POST', '/api/auth/logout', { ...json, origin: 'https://evil.example' })).status).toBe(403);
  expect((await run('POST', '/api/auth/logout', { ...json, origin: 'https://relay.example.com', cookie })).headers['set-cookie']).toContain('Max-Age=0');
});

test('logging a session out cuts its preview sockets and leaves another session\'s open', async () => {
  const auth: AuthProvider = { authenticate: async (request) => ({ subject: 'token', sessionId: String(request.headers.cookie) }) };
  const upgrade = guardedUpgrade(auth, () => undefined, { match: () => true, handle: async () => undefined });
  const open = async (cookie: string) => {
    const socket = new PassThrough();
    await upgrade({ url: '/', headers: { cookie }, socket: {} } as unknown as IncomingMessage, socket, Buffer.alloc(0));
    return socket;
  };
  const [gone, kept] = [await open('a'), await open('b')];
  upgrade.endSession('a');
  expect([gone.destroyed, kept.destroyed]).toEqual([true, false]);
});

test('disconnecting remote sockets cuts remote preview sockets, one still signing in too, and leaves direct local ones', async () => {
  let signedIn = (): void => undefined;
  const auth: AuthProvider = {
    authenticate: async (request) => {
      if (request.headers.cookie === 'slow') await new Promise<void>((resolve) => (signedIn = resolve));
      return { subject: 'token' };
    },
  };
  let proxied = 0;
  const upgrade = guardedUpgrade(auth, () => undefined, { match: () => true, handle: async () => void proxied++ });
  const open = (remoteAddress: string, headers: Record<string, string> = {}) => {
    const socket = new PassThrough();
    const done = upgrade({ url: '/', headers, socket: { remoteAddress } } as unknown as IncomingMessage, socket, Buffer.alloc(0));
    return { socket, done };
  };
  const remote = open('203.0.113.9');
  const forwarded = open('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' });
  const local = open('127.0.0.1');
  await Promise.all([remote.done, forwarded.done, local.done]);
  const slow = open('203.0.113.9', { cookie: 'slow' });
  upgrade.disconnectRemote();
  signedIn();
  await slow.done;
  expect([remote, forwarded, local, slow].map(({ socket }) => socket.destroyed)).toEqual([true, true, false, true]);
  expect(proxied).toBe(3);
});

test('an /ws upgrade still signing in when access rules change or its session is logged out is never accepted', async () => {
  const signIns: (() => void)[] = [];
  const auth: AuthProvider = {
    authenticate: async () => {
      await new Promise<void>((resolve) => signIns.push(resolve));
      return { subject: 'token', sessionId: 's' };
    },
  };
  let accepted = 0;
  const upgrade = guardedUpgrade(auth, () => void accepted++);
  const open = () => {
    const socket = new PassThrough();
    const done = upgrade({ url: '/ws', headers: {}, socket: { remoteAddress: '203.0.113.9' } } as unknown as IncomingMessage, socket, Buffer.alloc(0));
    return { socket, done };
  };
  for (const cut of [() => upgrade.disconnectRemote(), () => upgrade.endSession('s')]) {
    const pending = open();
    cut();
    signIns.pop()?.();
    await pending.done;
    expect(pending.socket.destroyed).toBe(true);
  }
  expect(accepted).toBe(0);
});

test('guardedHandler serves exact public PWA manifest and icon paths unauthenticated from Relay\'s own files, never on a preview host', async () => {
  const PREVIEW = 'preview-app.relay.example.com';
  const reached: string[] = [];
  const run = async (method: string, url: string, host = 'relay.example.com'): Promise<number> => {
    let status = 0;
    const res = Object.assign(new EventEmitter(), {
      setHeader: () => res,
      writeHead(code: number) { status = code; return res; },
      end: () => res,
    });
    const req = { method, url, headers: { host }, socket: { remoteAddress: '203.0.113.9' } } as unknown as IncomingMessage;
    const publicAssets = { serve: (_req: IncomingMessage, out: ServerResponse) => { reached.push('public'); serve(_req, out); }, isPreviewHost: (h: string | undefined) => h === PREVIEW, isProjectIcon: (path: string) => path === '/icons/project/p-a-0123456789abcdef.png' };
    const proxied = (_req: IncomingMessage, out: ServerResponse) => { reached.push('serve'); serve(_req, out); };
    await guardedHandler({ db: openDatabase(':memory:'), auth: cloudflare, version: '3.0.0', bootId: 'b', serve: proxied, publicAssets })(req, res as unknown as ServerResponse);
    return status;
  };
  const publicPaths = [
    '/manifest.json',
    '/favicon.ico',
    '/favicon.svg',
    '/icons/favicon-32.png',
    '/icons/apple-touch-icon.png',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-512-maskable.png',
    '/icons/badge-96.png',
    '/icons/monogram/r-0.png',
    '/icons/monogram/7-7.png',
    '/icons/project/p-a-0123456789abcdef.png',
  ];
  for (const path of publicPaths) {
    expect(await run('GET', path), `GET ${path}`).toBe(200);
    expect(await run('HEAD', path), `HEAD ${path}`).toBe(200);
    expect(await run('GET', `${path}?v=1`), `GET ${path}?v=1`).toBe(200);
    expect(await run('POST', path), `POST ${path}`).toBe(401);
    expect(await run('GET', path, PREVIEW), `GET ${path} on a preview host`).toBe(401);
  }
  for (const blocked of ['/', '/sw.js', '/index.html', '/assets/app.js', '/icons/other.png', '/manifest.json/', '/icons/%2e%2e/secret', '/icons/monogram/r-8.png', '/icons/monogram/rr-0.png', '/icons/monogram/R-0.png', '/icons/monogram/r-0.png/', '/icons/monogram/../secret', '/api/projects']) {
    expect(await run('GET', blocked), `GET ${blocked}`).toBe(401);
  }
  // public files never pass through the preview layer in front of `serve`, and nothing unauthenticated reaches it
  expect(new Set(reached)).toEqual(new Set(['public']));
});

test('GitHub\'s webhook POST is served ahead of sign-in on Relay\'s host but never on a preview host or by another method', async () => {
  const PREVIEW = 'preview-app.relay.example.com';
  const reached: string[] = [];
  const run = async (method: string, url: string, host: string): Promise<number> => {
    let status = 0;
    const res = Object.assign(new EventEmitter(), { setHeader: () => res, writeHead(code: number) { status = code; return res; }, end: () => res });
    const req = { method, url, headers: { host }, socket: { remoteAddress: '203.0.113.9' } } as unknown as IncomingMessage;
    const publicAssets = { serve: (_req: IncomingMessage, out: ServerResponse) => { reached.push('public'); serve(_req, out); }, isPreviewHost: (h: string | undefined) => h === PREVIEW };
    await guardedHandler({ db: openDatabase(':memory:'), auth: cloudflare, version: '3.0.0', bootId: 'b', serve: () => void reached.push('serve'), publicAssets })(req, res as unknown as ServerResponse);
    return status;
  };
  expect(await run('POST', '/api/webhooks/github', 'relay.example.com')).toBe(200);
  expect(await run('POST', '/api/webhooks/github?x=1', 'relay.example.com')).toBe(200);
  expect(await run('POST', '/api/webhooks/github', PREVIEW)).toBe(401);
  expect(await run('GET', '/api/webhooks/github', 'relay.example.com')).toBe(401);
  expect(await run('POST', '/api/webhooks/github/', 'relay.example.com')).toBe(401);
  expect(reached).toEqual(['public', 'public']);
});
