import { HTTP_ROUTES, SchemaError } from '@relay-v3/contract';
import type { IncomingMessage, ServerResponse } from 'node:http';

type Routes = typeof HTTP_ROUTES;
type Path = Exclude<keyof Routes, '<spa-shell>'>;
type JsonPath = { [P in Path]: Routes[P] extends { kind: 'json' } ? P : never }[Path];
type RawPath = Exclude<Path, JsonPath>;
type JsonRoute<P extends JsonPath> = Extract<Routes[P], { kind: 'json' }>;
type BodyOf<P extends JsonPath> = ReturnType<JsonRoute<P>['body']['parse']>;
type ResponseOf<P extends JsonPath> = ReturnType<JsonRoute<P>['response']['parse']>;

/** What a handler is given: the request, its `:id` and `/*` parts (decoded), and its query. */
export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly id: string;
  readonly rest: string;
  readonly query: URLSearchParams;
}

/** A JSON route's handler: its checked body (its query, for a GET) in, its answer out (checked before it is sent). */
type JsonHandler<P extends JsonPath> = (body: BodyOf<P>, ctx: RouteContext) => Promise<ResponseOf<P>>;
/** A bytes route's handler writes the response itself. */
type RawHandler = (ctx: RouteContext) => Promise<void>;

export type RouteHandlers = { readonly [P in JsonPath]?: JsonHandler<P> } & { readonly [P in RawPath]?: RawHandler };

/** A refusal with its HTTP status; any other throw is a 500. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The largest JSON body a route takes: none of them carries more than a few names. */
const MAX_JSON_BYTES = 64 * 1024;

interface Compiled {
  readonly path: Path;
  readonly pattern: RegExp;
}

/** Each canonical path as a pattern, in catalog order, so `/api/uploads/init` is tried before `/api/uploads/:id`. */
const COMPILED: readonly Compiled[] = (Object.keys(HTTP_ROUTES) as (keyof Routes)[])
  .filter((path): path is Path => path !== '<spa-shell>')
  .map((path) => ({ path, pattern: new RegExp(`^${path.replace(/\/\*$/, '/(?<rest>.*)').replace(':id', '(?<id>[^/]+)')}$`) }));

export const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/**
 * Serves the canonical HTTP routes that have a handler; a path no route has goes to `fallback`. A known path with a
 * method it does not take is 405, a route not served yet 404.
 */
export function router(handlers: RouteHandlers, fallback: Fallback) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await route(handlers, fallback, req, res);
    } catch (error) {
      fail(res, error);
    }
  };
}

type Fallback = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** Whether the route takes the method; a static file's GET takes HEAD too (its headers, no body). */
const takes = (spec: Routes[Path], method = 'GET'): boolean => {
  const methods = spec.methods as readonly string[];
  return methods.includes(method) || (method === 'HEAD' && spec.kind === 'static' && methods.includes('GET'));
};

async function route(handlers: RouteHandlers, fallback: Fallback, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://relay');
  let known = false;
  for (const { path, pattern } of COMPILED) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    known = true;
    const spec = HTTP_ROUTES[path];
    if (!takes(spec, req.method)) continue;
    const handler = handlers[path] as ((...args: never[]) => Promise<unknown>) | undefined;
    if (!handler) return json(res, 404, { error: `${path} is not served yet` });
    const ctx = { req, res, id: decode(match.groups?.['id']), rest: decode(match.groups?.['rest']), query: url.searchParams };
    return serve(spec, handler as never, ctx);
  }
  if (known) return json(res, 405, { error: `${req.method} is not allowed here` });
  return fallback(req, res);
}

async function serve(route: Routes[Path], handler: JsonHandler<JsonPath> & RawHandler, ctx: RouteContext): Promise<void> {
  if (route.kind !== 'json') return handler(ctx);
  const raw = ctx.req.method === 'GET' ? Object.fromEntries(ctx.query) : await readJson(ctx.req);
  const answer = await (handler as (body: unknown, ctx: RouteContext) => Promise<unknown>)(route.body.parse(raw), ctx);
  let checked: unknown;
  try {
    checked = route.response.parse(answer);
  } catch (error) {
    // the server's own answer breaks the contract: a server fault (500), never the caller's (400)
    throw new Error(`The answer is outside the contract: ${error instanceof Error ? error.message : String(error)}`);
  }
  json(ctx.res, 200, checked);
}

function fail(res: ServerResponse, error: unknown): void {
  const status = error instanceof HttpError ? error.status : error instanceof SchemaError ? 400 : 500;
  if (status === 500) console.error('relay-server: a request failed:', error);
  const message = error instanceof Error ? error.message : String(error);
  if (res.headersSent) res.destroy();
  else json(res, status, { error: message });
}

const decode = (part: string | undefined): string => {
  if (part === undefined) return '';
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, 'The path is not valid');
  }
};

/** The request's body, at most `limit` bytes; a longer one is refused with 413. */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `The body is over ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * A JSON body, sent as `application/json`. A page on another site can only send a form or plain text without asking
 * first (a CORS preflight, which this server never grants), so the content type keeps such a POST out.
 */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'The body must be sent as application/json');
  const body = await readBody(req, MAX_JSON_BYTES);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'The body is not JSON');
  }
}
