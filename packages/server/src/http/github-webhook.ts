// GitHub's signed webhook deliveries. This route is served ahead of sign-in (GitHub has no Relay credential), so it
// trusts nothing until the body's HMAC checks out: an unknown hook id is refused without reading the body, and the
// body is read only within a size, time and concurrency bound and parsed only after its signature verified.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { GITHUB_WEBHOOK_MAX_BYTES, githubWebhookTarget } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GithubWebhooks } from '../external/github-webhooks';
import type { GithubWatcher } from '../external/github-watcher';
import { json, type RouteHandlers } from './router';

const MAX_IN_FLIGHT = 8;
const BODY_DEADLINE_MS = 10_000;
const HOOK_ID = /^[1-9]\d{0,15}$/;
const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

export interface GithubWebhookRouteOptions {
  readonly webhooks: Pick<GithubWebhooks, 'secretForHook' | 'delivered'>;
  readonly store: Pick<GlobalStore, 'githubWebhooks'>;
  readonly watcher: Pick<GithubWatcher, 'nudge'>;
  readonly now: () => number;
  readonly deadlineMs?: number;
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
};

/** Refuses and closes the connection, so a refused sender cannot keep it open or push a body after it. */
function refuse(res: ServerResponse, status: number, error: string): void {
  res.setHeader('connection', 'close');
  json(res, status, { error });
}

type Body = { ok: true; bytes: Buffer } | { ok: false; status: 408 | 413 };

/** The raw bytes, at most `limit` of them, within `deadlineMs` overall. */
function readRaw(req: IncomingMessage, limit: number, deadlineMs: number): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: Body): void => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('error', onError);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) return finish({ ok: false, status: 413 });
      chunks.push(chunk);
    };
    const onEnd = (): void => finish({ ok: true, bytes: Buffer.concat(chunks) });
    const onError = (): void => finish({ ok: false, status: 408 });
    const timer = setTimeout(() => finish({ ok: false, status: 408 }), deadlineMs);
    req.on('data', onData).on('end', onEnd).on('error', onError);
  });
}

const signedBy = (secret: string, bytes: Buffer, given: Buffer): boolean => timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), given);

const BODY_REFUSALS = { 408: 'Body too slow', 413: 'Body too large' } as const;

type Refusal = { status: number; error: string };
type Admitted = { hookId: number; secrets: string[]; signature: Buffer };

/** Everything decidable from the headers alone, so nothing is read for a delivery that cannot be genuine. */
function checkHeaders(req: IncomingMessage, secretForHook: (hookId: number) => string[]): Admitted | Refusal {
  const rawHook = header(req, 'x-github-hook-id');
  const hookId = rawHook !== undefined && HOOK_ID.test(rawHook) ? Number(rawHook) : null;
  const secrets = hookId === null ? [] : secretForHook(hookId);
  if (hookId === null || secrets.length === 0) return { status: 404, error: 'Unknown webhook' };
  const signature = SIGNATURE.exec(header(req, 'x-hub-signature-256') ?? '')?.[1];
  if (signature === undefined) return { status: 401, error: 'Bad signature' };
  const length = header(req, 'content-length');
  if (length === undefined || !/^\d{1,15}$/.test(length)) return { status: 411, error: 'Content-Length required' };
  if (Number(length) > GITHUB_WEBHOOK_MAX_BYTES) return { status: 413, error: 'Body too large' };
  return { hookId, secrets, signature: Buffer.from(signature, 'hex') };
}

function parseJson(bytes: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(bytes.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

/** `POST /api/webhooks/github`: 204 for a ping or an event Relay ignores, 202 once the watcher was nudged. */
export function githubWebhookRoutes({ webhooks, store, watcher, now, deadlineMs = BODY_DEADLINE_MS }: GithubWebhookRouteOptions): RouteHandlers {
  let inFlight = 0;
  return {
    '/api/webhooks/github': async ({ req, res }) => {
      const admitted = checkHeaders(req, (id) => webhooks.secretForHook(id));
      if ('status' in admitted) return refuse(res, admitted.status, admitted.error);
      if (inFlight >= MAX_IN_FLIGHT) return refuse(res, 503, 'Too many deliveries in progress');
      inFlight += 1;
      let body: Body;
      try {
        body = await readRaw(req, GITHUB_WEBHOOK_MAX_BYTES, deadlineMs);
      } finally {
        inFlight -= 1;
      }
      if (!body.ok) return refuse(res, body.status, BODY_REFUSALS[body.status]);
      const { bytes } = body;
      if (!admitted.secrets.some((secret) => signedBy(secret, bytes, admitted.signature))) return refuse(res, 401, 'Bad signature');
      const parsed = parseJson(bytes);
      if (!parsed.ok) return refuse(res, 400, 'Body is not JSON');
      // The repository is the hook's stored one, never the body's: a renamed repository keeps working and a body cannot redirect a nudge.
      const repo = store.githubWebhooks.getByHookId(admitted.hookId)?.repo;
      if (repo === undefined || !webhooks.delivered(admitted.hookId, now())) return refuse(res, 404, 'Unknown webhook');
      const target = githubWebhookTarget(header(req, 'x-github-event') ?? '', parsed.value);
      if (target === null || target.ping) return void res.writeHead(204).end();
      watcher.nudge({ ...target, repo });
      json(res, 202, { ok: true });
    },
  };
}
