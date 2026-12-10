import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test, vi } from 'vitest';
import { openDatabase } from '@relay-v3/storage';
import { bearerProvider, cloudflareAccessProvider, guardedHandler, localProvider, type AuthProvider } from '../index';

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

  const oidc = bearerProvider(async (token) => (token === 'good' ? { subject: 'oidc-user' } : null));
  expect((await call(oidc, '/probe', '203.0.113.9', { authorization: 'Bearer good' })).status).toBe(200);
  expect((await call(oidc, '/probe', '203.0.113.9', { authorization: 'Bearer bad' })).status).toBe(401);

  const down: AuthProvider = { authenticate: () => Promise.reject(new Error('certs unreachable')) };
  expect((await call(down, '/probe', '203.0.113.9')).status).toBe(503);
});
