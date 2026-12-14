import { describe, expect, it } from 'vitest';
import { BodyTooLargeError, boundedFetch, redactSecrets } from './bounded-fetch.js';
import { probeHttp } from './probe-http.js';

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
