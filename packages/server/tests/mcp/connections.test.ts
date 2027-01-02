import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync, readFileSync, watch, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { acpMcpEntries, resolvedMcpServer } from '@relay-v3/contract';
import { guardedFetch, BodyTooLargeError, boundedFetch, redactSecrets } from '../../src/mcp/bounded-fetch.js';
import { probeHttp } from '../../src/mcp/probe-http.js';
import { probeStdio } from '../../src/mcp/probe-stdio.js';
import { controlStore } from '../control/fixture';
import { SecretBox } from '../../src/control/secret-box';
import { resolveForProject, sessionMinTtlMs } from '../../src/mcp/resolve';

describe('bounded-fetch', () => {
  const resolveTo = (address: string, family = 4) => async () => [{ address, family }];

  describe('guardedFetch', () => {
    let server: Server | undefined;
    afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

    async function listen(): Promise<number> {
      server = createServer((req, res) => {
        if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
        if (req.url === '/empty') return void res.writeHead(204).end();
        res.writeHead(200, { 'content-type': 'text/plain', 'x-method': req.method ?? '' });
        req.pipe(res);
      });
      await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
      return (server.address() as AddressInfo).port;
    }

    it.each([
      ['link-local IMDS', '169.254.169.254', 4],
      ['AWS IPv6 IMDS', 'fd00:ec2::254', 6],
      ['unspecified', '0.0.0.0', 4],
      ['IPv4-mapped link-local', '::ffff:169.254.169.254', 6],
    ] as const)('refuses a hostname that resolves to %s before connecting', async (_label, address, family) => {
      const guarded = guardedFetch({ allowLoopback: true, resolve: resolveTo(address, family) });
      await expect(guarded('http://rebind.example.test/')).rejects.toThrow('Connection refused');
    });

    it('refuses when any one of several resolved addresses is blocked, and when none resolve', async () => {
      const mixed = guardedFetch({ allowLoopback: false, resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }] });
      await expect(mixed('https://mixed.example.test/')).rejects.toThrow('link-local');
      const none = guardedFetch({ allowLoopback: false, resolve: async () => [] });
      await expect(none('https://none.example.test/')).rejects.toThrow('did not resolve');
    });

    it('checks literal IP hosts, which skip name resolution', async () => {
      const guarded = guardedFetch({ allowLoopback: false, resolve: async () => { throw new Error('unreachable'); } });
      for (const url of ['http://169.254.169.254/', 'http://[fd00:ec2::254]/', 'http://127.0.0.1:9/', 'http://[::]/']) {
        await expect(guarded(url), url).rejects.toThrow('Connection refused');
      }
    });

    it('refuses a hostname resolving to loopback unless loopback is allowed', async () => {
      const port = await listen();
      await expect(guardedFetch({ allowLoopback: false, resolve: resolveTo('127.0.0.1') })(`http://local.example.test:${port}/`)).rejects.toThrow('loopback');
      const allowed = guardedFetch({ allowLoopback: true, resolve: resolveTo('127.0.0.1') });
      const response = await allowed(`http://local.example.test:${port}/`, { method: 'POST', body: 'hello', headers: { 'x-a': 'b' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-method')).toBe('POST');
      expect(await response.text()).toBe('hello');
    });

    it('connects to a literal loopback address when allowed, returns bodyless statuses and rejects redirects', async () => {
      const port = await listen();
      const guarded = guardedFetch({ allowLoopback: true });
      expect((await guarded(`http://127.0.0.1:${port}/empty`)).status).toBe(204);
      await expect(guarded(`http://127.0.0.1:${port}/redirect`, { redirect: 'error' })).rejects.toMatchObject({ name: 'TypeError', status: 302, location: 'http://169.254.169.254/' });
    });
  });
});

describe('probe-http', () => {
  interface Call {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: { id?: number; method?: string; params?: { cursor?: string } } | null;
  }

  const INIT_RESULT = { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } } };
  const tools = (names: string[], nextCursor?: string) => ({ tools: names.map((name) => ({ name })), ...(nextCursor ? { nextCursor } : {}) });
  const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  const sse = (...events: string[]) => new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
  const msg = (body: unknown) => `event: message\ndata: ${JSON.stringify(body)}\n\n`;

  function script(handler: (call: Call) => Response | Promise<Response>) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const call: Call = {
        method: init.method ?? 'GET',
        url,
        headers: init.headers as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  const URL_ = 'https://mcp.example.com/mcp';
  const probe = (fetchImpl: typeof fetch, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    probeHttp({ url: URL_, headers }, { fetch: fetchImpl, version: '1.0.0', signal });

  describe('probeHttp streamable', () => {
    it('reads JSON answers and echoes session id and protocol version on later requests', async () => {
      const { calls, fetchImpl } = script((c) => {
        if (c.method === 'DELETE') return new Response(null, { status: 204 });
        if (c.body?.method === 'initialize') return json(INIT_RESULT, { headers: { 'mcp-session-id': 'sess-1' } });
        if (c.body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
        return json({ jsonrpc: '2.0', id: c.body?.id, result: { tools: [{ name: 'a' }, null, 7, { name: 'b' }] } });
      });
      const result = await probe(fetchImpl, { 'X-Api-Key': 'k' });
      expect(result).toMatchObject({ ok: true, toolCount: 2, toolNames: ['a', 'b'], httpKind: 'http', authRequired: false });
      expect(calls[0]?.headers).toMatchObject({ Accept: 'application/json, text/event-stream', 'X-Api-Key': 'k' });
      expect(calls[0]?.headers['Mcp-Session-Id']).toBeUndefined();
      for (const later of calls.slice(1)) {
        expect(later.headers).toMatchObject({ 'Mcp-Session-Id': 'sess-1', 'MCP-Protocol-Version': '2025-03-26' });
      }
      expect(calls.at(-1)?.method).toBe('DELETE');
    });

    it('reads event-stream answers, skipping unrelated events', async () => {
      const { fetchImpl } = script((c) => {
        if (c.body?.method === 'initialize') return sse(': ping\n\n', msg(INIT_RESULT));
        if (c.body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
        return sse(msg({ jsonrpc: '2.0', method: 'notifications/message' }), msg({ jsonrpc: '2.0', id: c.body?.id, result: tools(['x']) }));
      });
      expect(await probe(fetchImpl)).toMatchObject({ ok: true, toolNames: ['x'], httpKind: 'http' });
    });

    it('stops paging at 10 pages and reports the true count seen', async () => {
      let pages = 0;
      const { fetchImpl } = script((c) => {
        if (c.body?.method === 'initialize') return json(INIT_RESULT);
        if (c.body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
        pages++;
        return json({ jsonrpc: '2.0', id: c.body?.id, result: tools(['t'], `c${pages}`) });
      });
      expect(await probe(fetchImpl)).toMatchObject({ ok: true, toolCount: 10 });
      expect(pages).toBe(10);
    });

    it('stops paging at 500 tools and caps the names', async () => {
      let pages = 0;
      const { fetchImpl } = script((c) => {
        if (c.body?.method === 'initialize') return json(INIT_RESULT);
        if (c.body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
        pages++;
        const names = Array.from({ length: 300 }, (_, i) => `t${pages}-${i}`);
        return json({ jsonrpc: '2.0', id: c.body?.id, result: tools(names, 'more') });
      });
      const result = await probe(fetchImpl);
      expect(pages).toBe(2);
      expect(result.toolCount).toBe(600);
      expect(result.toolNames).toHaveLength(500);
    });

    it('keeps WWW-Authenticate on 401 without reading a never-ending body', async () => {
      const www = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
      const { fetchImpl } = script(() => new Response(new ReadableStream(), { status: 401, headers: { 'www-authenticate': www } }));
      expect(await probe(fetchImpl)).toMatchObject({ ok: false, authRequired: true, wwwAuthenticate: expect.stringContaining('resource_metadata=') });
    });

    it('redacts header values that an upstream error echoes', async () => {
      const { fetchImpl } = script(() => new Response('bad key sk-secret-123 / Bearer abc.def', { status: 500 }));
      const result = await probe(fetchImpl, { 'X-Api-Key': 'sk-secret-123' });
      expect(result.ok).toBe(false);
      expect(result.message).toContain('HTTP 500');
      expect(result.message).not.toContain('sk-secret-123');
      expect(result.message).not.toContain('abc.def');
    });

    it('refuses an oversized body', async () => {
      const { fetchImpl } = script(() => new Response('x'.repeat(1_100_000), { status: 200, headers: { 'content-type': 'application/json' } }));
      expect(await probe(fetchImpl)).toMatchObject({ ok: false, message: expect.stringContaining('larger than') });
    });

    it('answers a timeout when the deadline fires', async () => {
      const controller = new AbortController();
      const { fetchImpl } = script(
        (c) => new Promise<Response>((_, reject) => (c.headers ? controller.signal.addEventListener('abort', () => reject(new Error('aborted'))) : undefined)),
      );
      const pending = probe(fetchImpl, {}, controller.signal);
      controller.abort();
      expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining('Timed out') });
    });
  });

  describe('probeHttp legacy SSE', () => {
    const legacy = (endpoint: string) =>
      script((c) => {
        if (c.method === 'POST' && c.url === URL_) return new Response('Method Not Allowed', { status: 405 });
        if (c.method === 'GET') {
          legacyCancelled = false;
          const encoder = new TextEncoder();
          let controller!: ReadableStreamDefaultController<Uint8Array>;
          const body = new ReadableStream<Uint8Array>({ start: (ctrl) => (controller = ctrl), cancel: () => void (legacyCancelled = true) });
          legacyPush = (text) => controller.enqueue(encoder.encode(text));
          legacyPush(`event: endpoint\ndata: ${endpoint}\n\n`);
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        }
        const id = c.body?.id;
        if (id !== undefined) legacyPush(msg(c.body?.method === 'initialize' ? { ...INIT_RESULT, id } : { jsonrpc: '2.0', id, result: tools(['s1']) }));
        return new Response('Accepted', { status: 202 });
      });
    let legacyPush: (text: string) => void = () => undefined;
    let legacyCancelled = false;

    it('falls back on 405 and reads replies from the stream', async () => {
      const { calls, fetchImpl } = legacy('/messages?sessionId=1');
      expect(await probe(fetchImpl)).toMatchObject({ ok: true, httpKind: 'sse', toolNames: ['s1'] });
      expect(calls.filter((c) => c.url === 'https://mcp.example.com/messages?sessionId=1')).toHaveLength(3);
    });

    it('rejects an endpoint on another origin', async () => {
      const { calls, fetchImpl } = legacy('https://evil.example.net/messages');
      expect(await probe(fetchImpl)).toMatchObject({ ok: false, message: expect.stringContaining('different origin') });
      expect(calls.some((c) => c.url.includes('evil.example.net'))).toBe(false);
      expect(legacyCancelled).toBe(true);
    });
  });

  describe('boundedFetch and redactSecrets', () => {
    it('refuses a declared oversize and an undeclared overflow', async () => {
      const declared = (async () => new Response('x', { headers: { 'content-length': '50' } })) as typeof fetch;
      await expect(boundedFetch(declared, URL_, {}, { maxBytes: 10 })).rejects.toBeInstanceOf(BodyTooLargeError);
      const streamed = (async () => new Response('x'.repeat(50))) as typeof fetch;
      const res = await boundedFetch(streamed, URL_, {}, { maxBytes: 10 });
      await expect(res.read()).rejects.toBeInstanceOf(BodyTooLargeError);
    });

    it('masks values and bearer runs and cuts to 300 characters', () => {
      expect(redactSecrets('key=abc Authorization: Bearer tok.en/1 end', ['abc'])).toBe('key=•••• Authorization: •••• end');
      expect(redactSecrets('a'.repeat(400), [''])).toHaveLength(300);
    });
  });
});

describe('probe-stdio', () => {
  // Tiny MCP server: answers initialize and tools/list; FIXTURE_* env vars tune its behaviour.
  const SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin });
if (process.env.BANNER) console.log('starting up...');
if (process.env.ECHO_SECRET) console.error('token=' + process.env.ECHO_SECRET);
if (process.argv[1]) process.exit(Number(process.argv[1]));
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') reply(m.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } });
  if (m.method === 'tools/list') {
    if (process.env.PID_FILE) {
      require('node:fs').writeFileSync(process.env.PID_FILE + '.tmp', String(process.pid));
      require('node:fs').renameSync(process.env.PID_FILE + '.tmp', process.env.PID_FILE);
      return;
    }
    reply(m.id, { tools: [{ name: 'echo' }, { name: process.env.TOOL_NAME || 'second' }] });
  }
});
function reply(id, result) { console.log(JSON.stringify({ jsonrpc: '2.0', id, result })); }
`;

  const run = (env: Record<string, string> = {}, signal?: AbortSignal, exitCode?: string) =>
    probeStdio({ command: process.execPath, args: ['-e', SERVER, ...(exitCode ? [exitCode] : [])], env }, { version: '1.0.0', signal });
  const probeDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith('relay-mcp-probe-'));

  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  describe('probeStdio', () => {
    it('discovers tools, forwards env and ignores non-JSON stdout lines', async () => {
      const result = await run({ BANNER: '1', TOOL_NAME: 'from-env' });
      expect(result).toMatchObject({ ok: true, toolCount: 2, toolNames: ['echo', 'from-env'] });
    });

    it('reports a non-zero exit code', async () => {
      const result = await run({}, undefined, '127');
      expect(result).toMatchObject({ ok: false, toolCount: null });
      expect(result.message).toContain('command exited with code 127');
    });

    it('redacts env secrets echoed to stderr', async () => {
      const result = await run({ ECHO_SECRET: 'sk-live-12345' }, undefined, '1');
      expect(result.message).toContain('command exited with code 1');
      expect(result.message).not.toContain('sk-live-12345');
    });

    it('kills a hung process group and removes its temp folder at the deadline', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'probe-stdio-test-'));
      scratch.push(dir);
      const pidFile = join(dir, 'pid');
      const before = probeDirs().length;
      const deadline = new AbortController();
      // The fixture never answers tools/list; the deadline fires once it has proven it is stuck there.
      const watcher = watch(dir, () => existsSync(pidFile) && deadline.abort());
      const result = await run({ PID_FILE: pidFile }, deadline.signal);
      watcher.close();
      expect(result.ok).toBe(false);
      expect(result.message).toContain('Timed out');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(probeDirs().length).toBe(before);
    });
  });
});

describe('resolve', () => {
  const MIN = 60_000;

  function setup() {
    const store = controlStore({ now: 1_000_000 });
    const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
    const asked: [string, number][] = [];
    let token: string | null = 'tok';
    const ensureFresh = async (id: string, ttl: number) => {
      asked.push([id, ttl]);
      return token;
    };
    const add = (id: string, input: Record<string, unknown>, entries: { kind: 'header' | 'env'; key: string; value: string }[] = []) => {
      store.mcpServers.save({
        id, name: id, slug: id, transport: 'http', url: 'https://m.example.com/mcp', authMode: 'headers', command: null, args: [], defaultScope: 'all_agents',
        entries: entries.map((e) => ({ kind: e.kind, key: e.key, sealed: true, secret: box.seal(`${id}:${e.kind}:${e.key}`, e.value) })),
        ...input,
      } as Parameters<typeof store.mcpServers.save>[0]);
      store.mcpServers.setBinding('p-a', id, 'all_agents');
    };
    const resolve = (ids: string[], project = 'p-a') => resolveForProject({ store, box, ensureFresh }, project, ids);
    return { store, add, resolve, asked, setToken: (value: string | null) => (token = value) };
  }

  describe('resolveForProject', () => {
    it('answers each transport with its unsealed values and the stored http kind', async () => {
      const { add, resolve, store } = setup();
      add('h', {}, [{ kind: 'header', key: 'X-Key', value: 'k1' }]);
      add('sse', {});
      store.mcpServers.recordTest('sse', { status: 'connected', toolCount: 1, toolNames: ['t'], httpKind: 'sse', error: null });
      add('s', { transport: 'stdio', authMode: 'none', url: null, command: 'npx', args: ['-y', 'x'] }, [{ kind: 'env', key: 'API', value: 'e1' }]);
      expect(await resolve(['h', 'sse', 's'])).toEqual([
        { transport: 'http', id: 'h', slug: 'h', url: 'https://m.example.com/mcp', headers: [{ name: 'X-Key', value: 'k1' }] },
        { transport: 'stdio', id: 's', slug: 's', command: 'npx', args: ['-y', 'x'], env: [{ name: 'API', value: 'e1' }] },
        { transport: 'sse', id: 'sse', slug: 'sse', url: 'https://m.example.com/mcp', headers: [] },
      ]);
    });

    it('omits servers not enabled for the project or no longer attachable', async () => {
      const { add, resolve, store } = setup();
      add('ok', {});
      add('bad', {});
      store.mcpServers.recordTest('bad', { status: 'error', toolCount: null, toolNames: [], httpKind: null, error: 'down' });
      expect((await resolve(['ok', 'bad'])).map((s) => s.id)).toEqual(['ok']);
      expect(await resolve(['ok'], 'p-b')).toEqual([]);
    });

    it('drops a server whose value cannot be opened and marks it error', async () => {
      const { add, resolve, store } = setup();
      add('x', {}, []);
      store.mcpServers.save({
        id: 'x', name: 'x', slug: 'x', transport: 'http', url: 'https://m.example.com/mcp', authMode: 'headers', command: null, args: [], defaultScope: 'all_agents',
        entries: [{ kind: 'header', key: 'K', sealed: true, secret: new SecretBox(randomBytes(32), 1, 'mcp_secret').seal('x:header:K', 'v') }],
      });
      expect(await resolve(['x'])).toEqual([]);
      expect(store.mcpServers.get('x')!.status).toBe('error');
    });

    it('adds the bearer token and oauth metadata for OAuth, omits oauth otherwise, and drops only a server whose token is null', async () => {
      const { add, resolve, asked, setToken, store } = setup();
      add('o', { authMode: 'oauth' });
      add('p', {}, [{ kind: 'header', key: 'X-Key', value: 'k' }]);
      const meta = { status: 'connected', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: null, clientRegistration: 'dynamic', redirectUri: null, scope: null, grantedAt: 0, obtainedAt: 0, expiresAt: 60 * MIN, lastError: null } as const;
      store.mcpServers.saveOauth('o', meta, []);
      const [o, p] = await resolve(['o', 'p']);
      expect(o).toEqual({ transport: 'http', id: 'o', slug: 'o', url: 'https://m.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }], oauth: { grantedAt: 0, expiresAt: 60 * MIN } });
      expect(p).toEqual({ transport: 'http', id: 'p', slug: 'p', url: 'https://m.example.com/mcp', headers: [{ name: 'X-Key', value: 'k' }] });
      expect('oauth' in p!).toBe(false);
      expect(resolvedMcpServer.safeParse(o).ok).toBe(true);
      expect(resolvedMcpServer.safeParse(p).ok).toBe(true);
      expect(acpMcpEntries([o!, p!], { http: true, sse: true }).entries).toEqual([
        { type: 'http', name: 'o', url: 'https://m.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
        { type: 'http', name: 'p', url: 'https://m.example.com/mcp', headers: [{ name: 'X-Key', value: 'k' }] },
      ]);
      expect(asked).toEqual([['o', 15 * MIN]]);

      // Re-reads expiresAt after ensureFresh rotates the token while preserving grantedAt, and handles sse + null grantedAt.
      store.mcpServers.recordTest('o', { status: 'connected', toolCount: 1, toolNames: ['t'], httpKind: 'sse', error: null });
      const refreshed = await resolveForProject({
        store,
        box: new SecretBox(randomBytes(32), 1, 'mcp_secret'),
        ensureFresh: async (id) => {
          store.mcpServers.saveOauth(id, { ...meta, obtainedAt: 30 * MIN, expiresAt: 90 * MIN }, []);
          return 'tok-2';
        },
      }, 'p-a', ['o']);
      expect(refreshed).toEqual([{ transport: 'sse', id: 'o', slug: 'o', url: 'https://m.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok-2' }], oauth: { grantedAt: 0, expiresAt: 90 * MIN } }]);

      store.mcpServers.saveOauth('o', { ...meta, grantedAt: null }, []);
      const [withoutGrant] = await resolve(['o']);
      expect('oauth' in withoutGrant!).toBe(false);
      expect(resolvedMcpServer.safeParse(withoutGrant).ok).toBe(true);

      setToken(null);
      expect((await resolve(['o', 'p'])).map((s) => s.id)).toEqual(['p']);
    });
  });

  describe('sessionMinTtlMs', () => {
    it.each([
      [{ obtainedAt: 0, expiresAt: 60 * MIN }, 15 * MIN],
      [{ obtainedAt: 0, expiresAt: 9 * MIN }, 3 * MIN],
      [{ obtainedAt: 0, expiresAt: 30 * MIN }, 10 * MIN],
      [{ obtainedAt: 0, expiresAt: null }, 5 * MIN],
    ])('%j → %d', (meta, expected) => {
      expect(sessionMinTtlMs(meta)).toBe(expected);
    });
  });
});
