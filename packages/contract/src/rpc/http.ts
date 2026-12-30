import { array, boolean, nullable, object, oneOf, optional, string, type Schema } from '../schema';
import { WORKER_PATHS, workerIdentity, workerJoinAnswer, workerJoinRequest, workerPairRequest } from '../worker';
import { count, done, name, none } from './common';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';

interface JsonRoute<B, R> {
  readonly kind: 'json';
  readonly methods: readonly HttpMethod[];
  readonly body: Schema<B>;
  readonly response: Schema<R>;
}

/**
 * One plain HTTP route. A JSON route checks its body (its query, for a GET) and answer with schemas; the rest carry bytes (uploads,
 * downloads, file ranges, static assets), pass through to another server (`proxy`) or become the WebSocket (`upgrade`).
 */
export type HttpRoute = JsonRoute<unknown, unknown> | { readonly kind: 'bytes' | 'static' | 'proxy' | 'upgrade'; readonly methods: readonly HttpMethod[] };

const json = <B, R>(method: HttpMethod, body: Schema<B>, response: Schema<R>): JsonRoute<B, R> => ({ kind: 'json', methods: [method], body, response });
const raw = <K extends 'bytes' | 'static' | 'proxy' | 'upgrade'>(kind: K, ...methods: HttpMethod[]) => ({ kind, methods }) as const;

/** A job file request names its worker (its credential rides `authorization: Bearer`) and the content's SHA-256 in hex. */
export const WORKER_FILE_HEADERS = { worker: 'x-relay-worker', sha256: 'x-relay-sha256' } as const;

const upload = object({ uploadId: name, received: count, bytes: count });

/**
 * The canonical HTTP routes, by path (`:id` one segment, `/*` the rest of the path). Everything else is RPC over `/ws`:
 * plain HTTP is kept only for health, uploads, file ranges, handover, Web Push, previews, a remote worker's job files and
 * the app shell.
 */
export const HTTP_ROUTES = {
  '/api/health': json('GET', none, object({ ok: boolean(), version: name, bootId: name })),
  '/api/auth/unlock': json('POST', object({ token: name }), done),
  '/api/auth/logout': json('POST', none, done),
  '/api/uploads': json('GET', object({ projectId: name }), object({ uploads: array(upload) })),
  '/api/uploads/init': json('POST', object({ projectId: name, name, bytes: count }), upload),
  '/api/uploads/:id/chunk': raw('bytes', 'PUT'),
  '/api/uploads/:id/complete': json('POST', none, object({ uploadId: name, path: name })),
  '/api/uploads/:id': json('DELETE', none, done),
  /** A file of one job, `:id`, streamed by the worker running it, which signs in with its own credential. */
  '/api/worker/jobs/:id/files/*': raw('bytes', 'GET', 'PUT'),
  '/api/handover/export': raw('bytes', 'GET'),
  '/api/handover/import': json('POST', object({ name, bytes: count }), object({ importId: name })),
  '/api/handover/import-chunk': raw('bytes', 'POST'),
  '/api/handover/import-status': json(
    'GET',
    object({ importId: name }),
    object({ state: oneOf(['idle', 'receiving', 'importing', 'done', 'failed']), projectId: optional(name), error: nullable(string()) }),
  ),
  '/api/push/key': json('GET', none, object({ publicKey: name, subjectWarning: optional(boolean()) })),
  '/api/push/subscribe': json('POST', object({ endpoint: name, keys: object({ p256dh: name, auth: name }) }), done),
  '/api/push/unsubscribe': json('POST', object({ endpoint: name }), done),
  '/api/push/test': json('POST', none, done),
  '/api/mcp/oauth/callback': raw('bytes', 'GET'),
  /** GitHub's signed deliveries: served ahead of sign-in, authenticated by the hook's own HMAC signature. */
  '/api/webhooks/github': raw('bytes', 'POST'),
  /** A worker machine trades its single-use pairing code for its identity; it has no user sign-in. */
  [WORKER_PATHS.pair]: json('POST', workerPairRequest, workerIdentity),
  /** A machine asks to join and waits for the owner's approval; it has no user sign-in either. */
  [WORKER_PATHS.join]: json('POST', workerJoinRequest, workerJoinAnswer),
  '/api/projects/:id/icon': raw('bytes', 'GET', 'HEAD'),
  /** A project's PNG icon as `<projectId>-<version>.png`: public, as a push notification's picture is fetched without sign-in. */
  '/icons/project/:id': raw('bytes', 'GET', 'HEAD'),
  '/api/page/*': raw('bytes', 'GET'),
  '/api/file/*': raw('bytes', 'GET', 'HEAD'),
  '/preview/:id/*': raw('proxy', 'GET', 'POST', 'PUT', 'DELETE'),
  '/terminal': raw('proxy', 'GET'),
  '/terminal/health': raw('proxy', 'GET'),
  '/terminal/*': raw('proxy', 'GET', 'POST'),
  '/ws': raw('upgrade', 'GET'),
  '/assets/*': raw('static', 'GET'),
  '/sw.js': raw('static', 'GET'),
  '/manifest.json': raw('static', 'GET'),
  '<spa-shell>': raw('static', 'GET'),
} as const satisfies Readonly<Record<string, HttpRoute>>;
