import { openGlobalStore } from '@relay-v3/storage';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { tokenProvider } from './token';

const TOKEN = 'rly_secret-token';
let clock = 1_800_000_000_000;
const make = (generation = 1, secret = Buffer.alloc(32, 7)) => tokenProvider({ token: TOKEN, cookieSecret: secret, generation, now: () => clock });

interface Out { status: number; headers: Record<string, string>; body: string }

function res(out: Out): ServerResponse {
  const r = Object.assign(new EventEmitter(), {
    writeHead(status: number, headers: Record<string, string>) { out.status = status; out.headers = headers; return r; },
    end(body: string) { out.body = body; return r; },
  });
  return r as unknown as ServerResponse;
}

function req(from: string, headers: Record<string, string> = {}, body = ''): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), { headers: { 'content-type': 'application/json', ...headers }, socket: { remoteAddress: from } }) as unknown as IncomingMessage;
}

async function unlock(gate: ReturnType<typeof make>, token: string, from = '203.0.113.9'): Promise<Out> {
  const out: Out = { status: 0, headers: {}, body: '' };
  await gate.unlock(req(from, {}, JSON.stringify({ token })), res(out));
  return out;
}

const cookieFrom = (out: Out): string => out.headers['set-cookie']!.split(';')[0]!;
const ask = (gate: ReturnType<typeof make>, from: string, headers: Record<string, string> = {}) => gate.authenticate({ headers, remoteAddress: from });

test('this machine is let in directly, but a proxied request through loopback must carry a session', async () => {
  const gate = make();
  expect(await ask(gate, '127.0.0.1')).toEqual({ subject: 'local' });
  for (const name of ['x-forwarded-for', 'forwarded', 'cf-connecting-ip']) expect(await ask(gate, '127.0.0.1', { [name]: '198.51.100.1' })).toBeNull();
  expect(await ask(gate, '203.0.113.9')).toBeNull();
});

test('the right token earns a signed session cookie; a wrong, expired, rotated or forged one does not', async () => {
  const gate = make();
  expect((await unlock(gate, 'rly_wrong')).status).toBe(401);
  const ok = await unlock(gate, TOKEN);
  expect(ok.status).toBe(200);
  expect(ok.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000/);
  const cookie = cookieFrom(ok);
  expect(await ask(gate, '203.0.113.9', { cookie })).toMatchObject({ subject: 'token' });
  expect(gate.activeSessionCount()).toBe(1);

  const forged = `${cookie.slice(0, -2)}AA`;
  expect(await ask(gate, '203.0.113.9', { cookie: forged })).toBeNull();
  expect(await ask(make(2), '203.0.113.9', { cookie })).toBeNull();
  expect(await ask(make(1, randomBytes(32)), '203.0.113.9', { cookie })).toBeNull();
  clock += 31 * 24 * 3600 * 1000;
  expect(await ask(gate, '203.0.113.9', { cookie })).toBeNull();
  expect(gate.activeSessionCount()).toBe(0);
});

test('a logout outlives a restart, is reported once, and is forgotten when the cookie would have expired', async () => {
  const { store } = openGlobalStore(':memory:');
  const onLogout = vi.fn();
  const boot = () => tokenProvider({ token: TOKEN, cookieSecret: Buffer.alloc(32, 7), generation: 1, now: () => clock, revocations: store.revokedSessions, onLogout });
  const gate = boot();
  const cookie = cookieFrom(await unlock(gate, TOKEN));
  const kept = cookieFrom(await unlock(gate, TOKEN));
  gate.logout(req('203.0.113.9', { cookie }), res({ status: 0, headers: {}, body: '' }));
  const sessionId = cookie.split('.')[2]!;
  expect(onLogout.mock.calls).toEqual([[sessionId]]);

  const restarted = boot();
  expect(await ask(restarted, '203.0.113.9', { cookie })).toBeNull();
  expect(await ask(restarted, '203.0.113.9', { cookie: kept })).toMatchObject({ subject: 'token' });
  expect(store.revokedSessions.load(clock / 1000 + 31 * 24 * 3600).revoked).toEqual([]);
});

test('a dropped revocation raises a stored floor in place of its row', () => {
  const { store } = openGlobalStore(':memory:');
  const first = { sessionId: 'a', expiresAt: 100 };
  store.revokedSessions.save(first, 0);
  store.revokedSessions.save({ sessionId: 'b', expiresAt: 200 }, 0, first);
  expect(store.revokedSessions.load(0)).toEqual({ revoked: [{ sessionId: 'b', expiresAt: 200 }], refusedThrough: 100 });
});

test('logout clears the cookie and the same signed cookie is never re-admitted', async () => {
  const gate = make();
  const cookie = cookieFrom(await unlock(gate, TOKEN));
  const out: Out = { status: 0, headers: {}, body: '' };
  gate.logout(req('203.0.113.9', { cookie }), res(out));
  expect(out.headers['set-cookie']).toContain('Max-Age=0');
  expect(await ask(gate, '203.0.113.9', { cookie })).toBeNull();
  expect(gate.activeSessionCount()).toBe(0);
});

test('an address gets 10 unlock attempts a minute, then 429 with Retry-After until the window passes', async () => {
  const gate = make();
  for (let i = 0; i < 10; i++) expect((await unlock(gate, 'rly_wrong', '198.51.100.7')).status).toBe(401);
  const blocked = await unlock(gate, TOKEN, '198.51.100.7');
  expect(blocked.status).toBe(429);
  expect(blocked.headers['retry-after']).toBe('60');
  expect((await unlock(gate, TOKEN, '198.51.100.8')).status).toBe(200);
  clock += 61_000;
  expect((await unlock(gate, TOKEN, '198.51.100.7')).status).toBe(200);
});

test('a client that aborts mid-body gets no reply and no unhandled rejection', async () => {
  const gate = make();
  const aborted = Object.assign(new Readable({ read() { this.destroy(new Error('aborted')); } }), { headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '203.0.113.50' } }) as unknown as IncomingMessage;
  const out: Out = { status: 0, headers: {}, body: '' };
  const response = Object.assign(res(out), { destroyed: true }) as ServerResponse;
  await expect(gate.unlock(aborted, response)).resolves.toBeUndefined();
  expect(out.status).toBe(0);
});

test('Secure is set from the first, case-insensitive x-forwarded-proto hop', async () => {
  const gate = make();
  const out: Out = { status: 0, headers: {}, body: '' };
  await gate.unlock(req('203.0.113.51', { 'x-forwarded-proto': 'HTTPS, http' }, JSON.stringify({ token: TOKEN })), res(out));
  expect(out.headers['set-cookie']).toContain('; Secure');
});
