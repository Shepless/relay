// `relay-updater`'s HTTP API. Every route, `/status` included, first passes the timing-safe `X-Docker-Token` check;
// only the `GET /healthz` liveness probe, which says nothing about the host, is answered without it.
// Only `node:*` modules may be imported here.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Updater } from './apply';
import { tokenMatches } from './auth';
import { buildImage } from './builds';
import { must, type RunCommand } from './commands';
import type { Previews } from './previews';
import { parseAuthBody, parseRegistryBody, parseSchemeBody } from './registry';
import type { ReleaseJobs } from './release-jobs';
import { Refusal, type ProjectPath } from './workspace';

export interface ApiDeps {
  readonly token: string;
  readonly updater: Updater;
  readonly previews: Previews;
  readonly run: RunCommand;
  readonly projectPath: ProjectPath;
  readonly releases: ReleaseJobs;
}

/** What a handler is given: the `:id` of a project route, the `:jobId` of a release job, the query and the JSON body. */
interface Call {
  readonly id: string;
  readonly jobId: string;
  readonly query: URLSearchParams;
  readonly body: Record<string, unknown>;
}

/** A handler's answer: a status and a JSON body. */
type Answer = readonly [number, unknown];
type Handler = (call: Call) => Promise<Answer> | Answer;

const MAX_BODY = 64 * 1024;
const PRUNE_MS = 120_000;

const ok = (body: unknown): Answer => [200, body];

/** `METHOD path` → handler; `:id` is a project, `:jobId` one of its release jobs. */
function routes({ updater, previews, run, projectPath, releases }: ApiDeps): Record<string, Handler> {
  return {
    'GET /status': async () => ok(await updater.status()),
    // the server sends a private registry's credentials in the body, so they never sit in a URL or a log line
    'POST /status': async ({ body }) => ok(await updater.status(parseAuthBody(body), parseRegistryBody(body), parseSchemeBody(body))),
    'POST /backup': async () => {
      const done = await updater.backupNow();
      return done === null ? [409, { ok: false, message: 'An update, restart or backup is already running.' }] : ok({ ok: true, ...done });
    },
    // `scheme` is validated like `/status` so one source body serves both; `docker pull` picks its own transport
    'POST /apply': ({ body }) => (parseSchemeBody(body), started(updater.startApply(parseAuthBody(body), parseRegistryBody(body)))),
    'POST /restart': () => started(updater.startRestart()),
    'POST /docker-prune': async () => ok({ ok: true, output: await must(run, 'docker', ['system', 'prune', '-f'], PRUNE_MS) }),
    'POST /builds/:id': async ({ id, body }) => ok(await buildImage(run, projectPath, id, body)),
    'GET /previews/:id': async ({ id }) => ok(await previews.status(id)),
    'POST /previews/:id/start': async ({ id, body }) => ok(await previews.start(id, body)),
    'POST /previews/:id/restart-service': async ({ id, body }) => ok(await previews.restartService(id, body['service'])),
    'POST /previews/:id/stop': async ({ id }) => ok(await previews.stop(id)),
    'POST /previews/:id/refresh': async ({ id }) => ok(await previews.refresh(id)),
    'GET /previews/:id/logs': async ({ id, query }) => ok(await previews.logs(id, query.get('service'), Number(query.get('lines') ?? 200))),
    'POST /previews/:id/exec': async ({ id, body }) => ok(await previews.exec(id, body['containerId'], body['command'])),
    'POST /releases/:id/jobs': async ({ id, body }) => {
      const { status, job } = await releases.start(id, body, parseAuthBody(body));
      return [status, { ok: true, job }];
    },
    'GET /releases/:id/jobs/:jobId': ({ id, jobId }) => ok({ ok: true, job: releases.get(id, jobId) }),
    'POST /releases/:id/jobs/:jobId/cancel': ({ id, jobId }) => ok({ ok: true, job: releases.cancel(id, jobId) }),
  };
}

const started = ({ status, message }: { status: number; message: string }): Answer => [status, { ok: status === 202, message }];

const PROJECT_ROUTES = new Set(['previews', 'builds', 'releases']);

/**
 * The route key and parameters for a request path: `/previews/p-1/exec` → `/previews/:id/exec`, `p-1`;
 * `/releases/p-1/jobs/abc/cancel` → `/releases/:id/jobs/:jobId/cancel`, `p-1`, `abc`.
 */
function match(path: string): { key: string; id: string; jobId: string } {
  const parts = path.split('/');
  if (parts.length < 3 || !PROJECT_ROUTES.has(parts[1] ?? '')) return { key: path, id: '', jobId: '' };
  const rest = parts.slice(3);
  const hasJob = parts[1] === 'releases' && rest[0] === 'jobs' && rest.length > 1;
  const tail = hasJob ? ['jobs', ':jobId', ...rest.slice(2)] : rest;
  return { key: ['', parts[1], ':id', ...tail].join('/'), id: decoded(parts[2] ?? ''), jobId: hasJob ? decoded(rest[1] ?? '') : '' };
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new Refusal(400, 'Malformed path');
  }
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method !== 'POST') return {};
  // decoded as one stream, so a character split across two chunks stays whole
  req.setEncoding('utf8');
  let text = '';
  for await (const chunk of req as AsyncIterable<string>) {
    text += chunk;
    if (text.length > MAX_BODY) throw new Refusal(400, 'Request body too large');
  }
  if (text === '') return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Refusal(400, 'The body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, [status, body]: Answer): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function failure(error: unknown): Answer {
  if (error instanceof Refusal) return [error.status, { ok: false, message: error.message }];
  if (error instanceof SyntaxError) return [400, { ok: false, message: 'The body is not JSON' }];
  return [500, { ok: false, message: error instanceof Error ? error.message : String(error) }];
}

/** The API as a Node request handler. */
function updaterApi(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const table = routes(deps);
  const answer = async (req: IncomingMessage): Promise<Answer> => {
    const url = parseUrl(req.url);
    const { key, id, jobId } = match(url.pathname);
    const handler = table[`${req.method ?? 'GET'} ${key}`];
    if (!handler) return [404, { ok: false, message: 'Not found' }];
    return handler({ id, jobId, query: url.searchParams, body: await bodyOf(req) });
  };
  return (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, ok({ ok: true }));
    if (!tokenMatches(req.headers, deps.token)) return send(res, [401, { ok: false, message: 'A valid X-Docker-Token is required.' }]);
    // everything after the token check runs inside the promise, so a malformed request is answered, never thrown
    void answer(req).then(
      (done) => send(res, done),
      (error: unknown) => send(res, failure(error)),
    );
  };
}

function parseUrl(target: string | undefined): URL {
  try {
    return new URL(target ?? '/', 'http://relay-docker');
  } catch {
    throw new Refusal(400, 'Malformed request target');
  }
}

/** Serves the API on `host:port`; resolves once it listens. */
export function listenApi(deps: ApiDeps, host: string, port: number): Promise<Server> {
  const server = createServer(updaterApi(deps));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
