import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, test } from 'vitest';
import { openDatabase } from '@relay-v3/storage';
import { guardedHandler, localProvider } from '../index';
import { RedirectError, type Resolve } from '../mcp/bounded-fetch';
import { PreviewRouteProber } from './route-probe';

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

test('a probe that reaches this server through the front door is verified by its proof', async () => {
  expect(await prober((self) => routeTo(self)).test(' Example.com ')).toEqual({ ok: true, url: URL_OF, status: 200 });
});

test('the probe route answers only an active, unused challenge on its own host; anything else is an ordinary unauthenticated request', async () => {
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
});

test('a foreign server that answers 200, with another proof or no JSON, is not this server', async () => {
  for (const body of [JSON.stringify({ ok: true, proof: 'guess' }), JSON.stringify({ ok: true }), '<html>welcome</html>', 'x'.repeat(5_000)]) {
    const result = await prober(() => routeTo(() => { throw new Error('unused'); }, () => new Response(body, { status: 200 }))).test('example.com');
    expect(result).toEqual({ ok: false, url: URL_OF, status: 200, error: 'Another service answered at preview-relay-check.example.com instead of this Relay server.' });
  }
});

test('a non-200 answer, a transport failure and a missing DNS record each say what to fix', async () => {
  const answer = (status: number) => prober(() => routeTo(() => { throw new Error('unused'); }, () => new Response('', { status }))).test('example.com');
  expect(await answer(404)).toEqual({ ok: false, url: URL_OF, status: 404, error: 'Wildcard route answered HTTP 404. Check that *.example.com routes to Relay.' });
  const refused = await prober(() => async () => { throw new Error('connect ECONNREFUSED'); }).test('example.com');
  expect(refused).toEqual({ ok: false, url: URL_OF, error: 'connect ECONNREFUSED' });
  const missing = await prober(() => async () => new Response(''), async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); }).test('example.com');
  expect(missing.error).toBe('No DNS record for preview-relay-check.example.com. Add a wildcard DNS record (*.example.com).');
});

test('a redirect is never followed: Cloudflare Access is named, any other redirect is reported', async () => {
  const redirect = (location: string | null) => prober(() => async () => { throw new RedirectError(302, location); }).test('example.com');
  expect(await redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login/x')).toMatchObject({ ok: false, status: 302, error: expect.stringContaining('Cloudflare Access intercepted the probe (HTTP 302)') });
  expect(await redirect('https://elsewhere.example.net/')).toMatchObject({ ok: false, status: 302, error: expect.stringContaining('previews must route directly to Relay without redirects') });
  expect(await redirect(null)).toMatchObject({ error: expect.stringContaining('redirected (HTTP 302)') });
});

test.each(['203.0.113.7', '192.168.1.5', 'localhost', 'box.local', 'box.internal', 'mybox', 'https://example.com/path', ''])('%j is not a public domain and is never resolved or fetched', async (domain) => {
  let called = false;
  const p = new PreviewRouteProber({ resolve: async () => ((called = true), []), fetchImpl: async () => ((called = true), new Response('')) });
  expect(await p.test(domain)).toMatchObject({ ok: false, error: 'Enter a public domain such as example.com' });
  expect(called).toBe(false);
});

test.each(['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.0.2', '100.64.0.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:7f00:1'])('a DNS answer of %s is refused before any request', async (address) => {
  const p = new PreviewRouteProber({ resolve: async () => [{ address: '203.0.113.7', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }], fetchImpl: async () => { throw new Error('fetched'); } });
  expect(await p.test('example.com')).toEqual({ ok: false, url: URL_OF, error: 'preview-relay-check.example.com resolves to a private or local address' });
  expect(await new PreviewRouteProber({ resolve: async () => [], fetchImpl: async () => { throw new Error('fetched'); } }).test('example.com')).toMatchObject({ error: expect.stringContaining('private or local') });
});

test('a name that turns private between the DNS check and the connection is refused at connect time', async () => {
  const answers = ['203.0.113.7', '127.0.0.1'];
  const p = new PreviewRouteProber({ resolve: async () => [{ address: answers.shift() ?? '127.0.0.1', family: 4 }] });
  expect(await p.test('example.com')).toEqual({ ok: false, url: URL_OF, error: 'Connection refused: 127.0.0.1 is a private or local address' });
});

test('at most four checks run at once, an expired challenge frees its slot, and a finished check leaves nothing active', async () => {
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
});

test('a name too long for a wildcard subdomain is refused', async () => {
  const label = 'a'.repeat(63);
  const domain = `${label}.${label}.${label}.${label}.com`;
  expect(await new PreviewRouteProber({ resolve: PUBLIC }).test(domain)).toMatchObject({ ok: false, error: 'The preview domain is too long for a wildcard subdomain' });
});

const flush = (): Promise<void> => new Promise((done) => setImmediate(done));
