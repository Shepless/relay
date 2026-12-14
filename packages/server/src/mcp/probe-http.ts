import { BodyTooLargeError, boundedFetch, redactSecrets, type BoundedResponse } from './bounded-fetch.js';

const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROTOCOL = '2025-06-18';
const MAX_PAGES = 10;
const MAX_TOOLS = 500;
const FALLBACK_STATUSES = [400, 404, 405];

interface ProbeResult {
  ok: boolean;
  message: string;
  toolCount: number | null;
  toolNames: string[];
  httpKind: 'http' | 'sse';
  authRequired: boolean;
  wwwAuthenticate: string | null;
}

interface ProbeHttpDeps {
  fetch: typeof fetch;
  version: string;
  /** Overall deadline for the whole probe; defaults to 10 s. */
  signal?: AbortSignal | undefined;
}

interface RpcMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

class ProbeFailure extends Error {
  constructor(
    message: string,
    readonly authRequired = false,
    readonly wwwAuthenticate: string | null = null,
  ) {
    super(message);
  }
}

class LegacyFallback extends Error {}

interface Transport {
  request(method: string, params: Record<string, unknown>): Promise<RpcMessage>;
  notify(method: string): Promise<void>;
  close(): Promise<void>;
}

interface Session {
  id?: string | undefined;
  protocolVersion?: string | undefined;
}

interface SseEvent {
  event: string;
  data: string;
}

function parseEvents(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  const blocks = text.split(/\r?\n\r?\n/);
  blocks.pop(); // the last block is not terminated yet
  for (const block of blocks) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') });
  }
  return events;
}

function parseMessage(data: string): RpcMessage | null {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null ? (value as RpcMessage) : null;
  } catch {
    return null;
  }
}

function findReply(text: string, id: number): RpcMessage | undefined {
  for (const { event, data } of parseEvents(text)) {
    if (event !== 'message') continue;
    const message = parseMessage(data);
    if (message?.id === id) return message;
  }
  return undefined;
}

function findEndpoint(text: string): string | undefined {
  return parseEvents(text).find((e) => e.event === 'endpoint')?.data.trim();
}

function replyOf(message: RpcMessage | null | undefined, method: string): RpcMessage {
  if (!message) throw new ProbeFailure(`No answer to ${method}`);
  if (message.error) throw new ProbeFailure(`${method} failed: ${message.error.message ?? 'error'}`);
  return message;
}

async function failFromStatus(res: BoundedResponse): Promise<never> {
  // A 401 body is irrelevant and may be huge or never end; OAuth discovery needs only the header.
  if (res.status === 401) {
    res.close();
    throw new ProbeFailure('Authentication required', true, res.headers.get('www-authenticate'));
  }
  try {
    const body = await res.read();
    throw new ProbeFailure(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
  } finally {
    res.close();
  }
}

function requestHeaders(base: Record<string, string>, session: Session, extra: Record<string, string>): Record<string, string> {
  const headers = { ...base, ...extra };
  if (session.id !== undefined) headers['Mcp-Session-Id'] = session.id;
  if (session.protocolVersion) headers['MCP-Protocol-Version'] = session.protocolVersion;
  return headers;
}

function rpcBody(id: number | null, method: string, params: Record<string, unknown> | undefined): string {
  return JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
}

function initParams(version: string): Record<string, unknown> {
  return { protocolVersion: DEFAULT_PROTOCOL, clientInfo: { name: 'relay', version }, capabilities: {} };
}

function noteInitialize(session: Session, message: RpcMessage): void {
  const negotiated = message.result?.protocolVersion;
  session.protocolVersion = typeof negotiated === 'string' ? negotiated : DEFAULT_PROTOCOL;
}

function streamableTransport(url: string, headers: Record<string, string>, deps: ProbeHttpDeps, signal: AbortSignal): Transport {
  const session: Session = {};
  let nextId = 1;
  const post = (body: string) =>
    boundedFetch(
      deps.fetch,
      url,
      {
        method: 'POST',
        headers: requestHeaders(headers, session, { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }),
        body,
      },
      { signal },
    );
  return {
    async request(method, params) {
      const id = nextId++;
      const res = await post(rpcBody(id, method, params));
      if (method === 'initialize' && FALLBACK_STATUSES.includes(res.status)) {
        res.close();
        throw new LegacyFallback();
      }
      if (res.status < 200 || res.status >= 300) return failFromStatus(res);
      if (method === 'initialize') session.id = res.headers.get('mcp-session-id') ?? undefined;
      const streamed = (res.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
      const text = await res.read(streamed ? (t) => findReply(t, id) !== undefined : undefined);
      res.close();
      const message = streamed ? findReply(text, id) : parseMessage(text);
      const reply = replyOf(message, method);
      if (method === 'initialize') noteInitialize(session, reply);
      return reply;
    },
    async notify(method) {
      const res = await post(rpcBody(null, method, undefined));
      if (res.status < 200 || res.status >= 300) await failFromStatus(res);
      res.close();
    },
    async close() {
      if (!session.id) return;
      try {
        const res = await boundedFetch(deps.fetch, url, { method: 'DELETE', headers: requestHeaders(headers, session, {}) }, { signal });
        res.close();
      } catch {
        // best-effort session teardown
      }
    },
  };
}

async function legacySseTransport(url: string, headers: Record<string, string>, deps: ProbeHttpDeps, signal: AbortSignal): Promise<Transport> {
  const stream = await boundedFetch(deps.fetch, url, { method: 'GET', headers: { ...headers, Accept: 'text/event-stream' } }, { signal });
  if (stream.status !== 200) return failFromStatus(stream);
  let endpoint: URL;
  try {
    const announced = findEndpoint(await stream.read((t) => findEndpoint(t) !== undefined));
    if (!announced) throw new ProbeFailure('SSE server sent no endpoint event');
    endpoint = new URL(announced, url);
    if (endpoint.origin !== new URL(url).origin) throw new ProbeFailure('SSE endpoint points to a different origin');
  } catch (error) {
    // connect() only closes a transport it received, so a failed setup must release the stream here.
    stream.close();
    throw error;
  }
  const session: Session = {};
  let nextId = 1;
  const post = async (body: string) => {
    const res = await boundedFetch(
      deps.fetch,
      endpoint.href,
      { method: 'POST', headers: requestHeaders(headers, session, { 'Content-Type': 'application/json' }), body },
      { signal },
    );
    if (res.status < 200 || res.status >= 300) await failFromStatus(res);
    res.close();
  };
  return {
    async request(method, params) {
      const id = nextId++;
      await post(rpcBody(id, method, params));
      const reply = replyOf(findReply(await stream.read((t) => findReply(t, id) !== undefined), id), method);
      if (method === 'initialize') noteInitialize(session, reply);
      return reply;
    },
    notify: (method) => post(rpcBody(null, method, undefined)),
    close: async () => stream.close(),
  };
}

function appendToolNames(result: Record<string, unknown> | undefined, into: string[]): void {
  if (!Array.isArray(result?.tools)) return;
  for (const tool of result.tools as unknown[]) {
    if (typeof tool === 'object' && tool !== null) {
      const name = (tool as { name?: unknown }).name;
      if (typeof name === 'string') into.push(name);
    }
  }
}

async function listTools(transport: Transport): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && names.length < MAX_TOOLS; page++) {
    const { result } = await transport.request('tools/list', cursor ? { cursor } : {});
    appendToolNames(result, names);
    const next = result?.nextCursor;
    if (typeof next !== 'string' || next === '') break;
    cursor = next;
  }
  return names;
}

async function handshake(transport: Transport, version: string): Promise<string[]> {
  await transport.request('initialize', initParams(version));
  await transport.notify('notifications/initialized');
  return listTools(transport);
}

async function connect(url: string, headers: Record<string, string>, deps: ProbeHttpDeps, signal: AbortSignal): Promise<{ names: string[]; kind: 'http' | 'sse' }> {
  const streamable = streamableTransport(url, headers, deps, signal);
  try {
    return { names: await handshake(streamable, deps.version), kind: 'http' };
  } catch (error) {
    if (!(error instanceof LegacyFallback)) throw error;
  } finally {
    await streamable.close();
  }
  const legacy = await legacySseTransport(url, headers, deps, signal);
  try {
    return { names: await handshake(legacy, deps.version), kind: 'sse' };
  } finally {
    await legacy.close();
  }
}

function describeFailure(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return 'Timed out waiting for the server';
  if (error instanceof BodyTooLargeError) return error.message;
  if (error instanceof ProbeFailure) return error.message;
  return error instanceof Error ? `Connection failed: ${error.message}` : 'Connection failed';
}

export async function probeHttp(config: { url: string; headers: Record<string, string> }, deps: ProbeHttpDeps): Promise<ProbeResult> {
  const signal = deps.signal ?? AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const secrets = Object.values(config.headers);
  try {
    const { names, kind } = await connect(config.url, config.headers, deps, signal);
    return {
      ok: true,
      message: `Connected, ${names.length} tools`,
      toolCount: names.length,
      toolNames: names.slice(0, MAX_TOOLS),
      httpKind: kind,
      authRequired: false,
      wwwAuthenticate: null,
    };
  } catch (error) {
    const auth = error instanceof ProbeFailure && error.authRequired;
    return {
      ok: false,
      toolCount: null,
      toolNames: [],
      httpKind: 'http',
      message: redactSecrets(describeFailure(error, signal), secrets),
      authRequired: auth,
      wwwAuthenticate: error instanceof ProbeFailure && error.wwwAuthenticate ? error.wwwAuthenticate : null,
    };
  }
}
