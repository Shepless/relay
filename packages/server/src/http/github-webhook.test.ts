import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { githubWebhookRoutes } from './github-webhook';

afterEach(() => vi.useRealTimers());

const SECRET = 'It\'s a Secret to Everybody';
// GitHub's documented example: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
const GITHUB_VECTOR = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
const sign = (secret: string, body: string): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function setup(secrets: string[] = [SECRET], deadlineMs?: number) {
  const nudge = vi.fn();
  const delivered = vi.fn(() => true);
  const handler = githubWebhookRoutes({
    webhooks: { secretForHook: (id) => (id === 7 ? secrets : []), delivered },
    store: { githubWebhooks: { getByHookId: (id: number) => (id === 7 ? { repo: 'old/name' } : undefined) } } as never,
    watcher: { nudge },
    now: () => 5,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  })['/api/webhooks/github']!;
  /** Sends one delivery; `body` null leaves the request open for the caller to feed. */
  const send = (headers: Record<string, string>, body: string | null) => {
    const req = Object.assign(new PassThrough(), { headers }) as unknown as IncomingMessage & PassThrough;
    const out = { status: 0, headers: {} as Record<string, string>, body: '' };
    const res = {
      setHeader: (k: string, v: string) => void (out.headers[k] = v),
      writeHead: (status: number) => ((out.status = status), res),
      end: (text?: string) => void (out.body = text ?? ''),
    };
    const done = handler({ req, res: res as unknown as ServerResponse, id: '', rest: '', query: new URLSearchParams() });
    if (body !== null) req.end(body);
    return { req, out, done };
  };
  return { send, nudge, delivered };
}

const headers = (body: string, extra: Record<string, string> = {}): Record<string, string> => ({
  'x-github-hook-id': '7', 'x-github-event': 'status', 'x-hub-signature-256': sign(SECRET, body), 'content-length': String(Buffer.byteLength(body)), ...extra,
});
const status = JSON.stringify({ sha: 'abc', repository: { full_name: 'new/name' } });

test('the signature check matches GitHub\'s documented HMAC vector', () => {
  expect(sign(SECRET, 'Hello, World!')).toBe(GITHUB_VECTOR);
});

test('a signed event nudges the watcher by the hook\'s stored repository, not the body\'s, and marks the hook delivered', async () => {
  const { send, nudge, delivered } = setup();
  const { out, done } = send(headers(status), status);
  await done;
  expect(out.status).toBe(202);
  expect(JSON.parse(out.body)).toEqual({ ok: true });
  expect(delivered).toHaveBeenCalledWith(7, 5);
  expect(nudge).toHaveBeenCalledWith(expect.objectContaining({ repo: 'old/name', headSha: 'abc' }));
});

test('a ping verifies the hook and an event Relay ignores answers 204, neither nudging', async () => {
  const { send, nudge, delivered } = setup();
  const ping = '{"zen":"x","hook_id":7}';
  const first = send(headers(ping, { 'x-github-event': 'ping' }), ping);
  await first.done;
  const other = send(headers(ping, { 'x-github-event': 'fork' }), ping);
  await other.done;
  expect([first.out.status, other.out.status]).toEqual([204, 204]);
  expect(delivered).toHaveBeenCalledTimes(2);
  expect(nudge).not.toHaveBeenCalled();
});

test('the previous secret still verifies during its grace period', async () => {
  const { send } = setup(['new-secret', SECRET]);
  const { out, done } = send(headers(status), status);
  await done;
  expect(out.status).toBe(202);
});

test('an unknown or malformed hook id is 404 and closes without reading the body', async () => {
  const { send, nudge } = setup();
  for (const id of ['8', '0', '-1', '7.5', '07', 'abc', '']) {
    const { out, done, req } = send(headers(status, { 'x-github-hook-id': id }), null);
    await done;
    expect([id, out.status, out.headers.connection, req.readableFlowing]).toEqual([id, 404, 'close', null]);
  }
  expect(nudge).not.toHaveBeenCalled();
});

test('a malformed signature is 401, a missing length 411, an oversized one 413, all before reading', async () => {
  const { send } = setup();
  const bad = [
    [headers(status, { 'x-hub-signature-256': 'sha1=abc' }), 401],
    [headers(status, { 'x-hub-signature-256': sign(SECRET, status).toUpperCase() }), 401],
    [headers(status, { 'content-length': 'x' }), 411],
    [headers(status, { 'content-length': '1048577' }), 413],
  ] as const;
  for (const [h, want] of bad) {
    const { out, done, req } = send(h, null);
    await done;
    expect([out.status, out.headers.connection, req.readableFlowing]).toEqual([want, 'close', null]);
  }
});

test('a wrong signature or a body that streams past the limit is refused before any JSON is parsed', async () => {
  const { send, delivered, nudge } = setup();
  const parse = vi.spyOn(JSON, 'parse');
  const wrong = send(headers(status, { 'x-hub-signature-256': sign('other', status) }), status);
  await wrong.done;
  const big = send(headers(status, { 'content-length': '10' }), 'x'.repeat(1_048_577));
  await big.done;
  expect([wrong.out.status, big.out.status]).toEqual([401, 413]);
  expect(parse).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
  expect(nudge).not.toHaveBeenCalled();
  parse.mockRestore();
});

test('a signed body that is not JSON is 400', async () => {
  const { send } = setup();
  const { out, done } = send(headers('nope'), 'nope');
  await done;
  expect(out.status).toBe(400);
});

test('a body that stays open past the deadline is 408', async () => {
  vi.useFakeTimers();
  const { send } = setup([SECRET], 10_000);
  const { out, done } = send(headers(status), null);
  await vi.advanceTimersByTimeAsync(10_000);
  await done;
  expect([out.status, out.headers.connection]).toEqual([408, 'close']);
});

test('a ninth body in flight is 503 and a slot frees when one finishes', async () => {
  const { send } = setup();
  const open = Array.from({ length: 8 }, () => send(headers(status), null));
  const ninth = send(headers(status), status);
  await ninth.done;
  expect(ninth.out.status).toBe(503);
  for (const o of open) o.req.end(status);
  await Promise.all(open.map((o) => o.done));
  expect(open.map((o) => o.out.status)).toEqual(Array(8).fill(202));
  const after = send(headers(status), status);
  await after.done;
  expect(after.out.status).toBe(202);
});
