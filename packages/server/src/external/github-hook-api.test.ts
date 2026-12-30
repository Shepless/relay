import { expect, test, vi } from 'vitest';
import { createHook, deleteHook, listHooks, patchHook, pingHook, type HookApiOptions, type RunHookGh } from './github-hook-api';

const SECRET = 'whsec-super-secret-value';
const CONFIG = { url: 'https://relay.example.com/api/webhooks/github', secret: SECRET };
const NOW = 1_000_000;

/** What `gh api --include` prints: status line, headers, blank line, body. */
const answer = (status: number, body: unknown, headers: string[] = [], code = status < 300 ? 0 : 1) =>
  ({ code, stdout: `HTTP/2.0 ${status} X\r\n${headers.join('\r\n')}\r\n\r\n${JSON.stringify(body)}`, stderr: '' });
const HOOK = { id: 7, active: true, events: ['push'], config: { url: CONFIG.url, content_type: 'json', insecure_ssl: '0' }, last_response: { code: 200, status: 'active', message: 'OK' } };

const client = (run: RunHookGh): HookApiOptions => ({ run, now: () => NOW });
const failing = async (status: number, body: unknown, headers: string[] = []) =>
  patchHook(client(async () => answer(status, body, headers)), 'o/r', 7, CONFIG);

test('hook-client-secret-safety: every call sends JSON on stdin, clears debug logging and keeps the secret out of arguments', async () => {
  const run = vi.fn<RunHookGh>(async (args) => (args.includes('GET') ? answer(200, [HOOK]) : answer(args.some((a) => a.endsWith('/pings')) ? 204 : 200, HOOK)));
  const o = client(run);
  expect((await listHooks(o, 'o/r'))).toMatchObject({ ok: true, value: [{ id: 7 }] });
  expect(await createHook(o, 'o/r', CONFIG)).toMatchObject({ ok: true });
  expect(await patchHook(o, 'o/r', 7, CONFIG)).toMatchObject({ ok: true });
  expect(await pingHook(o, 'o/r', 7)).toMatchObject({ ok: true });
  expect(await deleteHook(o, 'o/r', 7)).toMatchObject({ ok: true });
  expect(run).toHaveBeenCalledTimes(5);
  for (const [args, stdin, env] of run.mock.calls) {
    expect(args).toContain('--input');
    expect(args[args.indexOf('--input') + 1]).toBe('-');
    expect(env).toEqual({ GH_DEBUG: '' });
    expect(args.join(' ')).not.toContain(SECRET);
    expect(() => JSON.parse(stdin)).not.toThrow();
  }
  const [create, patch] = [run.mock.calls[1]!, run.mock.calls[2]!];
  expect(JSON.parse(create[1]).config.secret).toBe(SECRET);
  expect(JSON.parse(patch[1]).config.secret).toBe(SECRET);
  expect(run.mock.calls[3]![0]).toContain('repos/o/r/hooks/7/pings');
});

test('hook-client-secret-safety: failures never echo the secret and unsafe repository names never reach gh', async () => {
  const run = vi.fn<RunHookGh>(async () => answer(422, { message: 'Validation Failed' }));
  const result = await createHook(client(run), 'o/r', CONFIG);
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(await listHooks(client(run), '--paginate/x')).toMatchObject({ ok: false, problem: 'rejected' });
  expect(run).toHaveBeenCalledTimes(1);
});

test('hook-client-error-mapping: permission errors keep GitHub reason; 422, 401, spawn failure and rate limits map clearly', async () => {
  expect(await failing(404, { message: 'Not Found' })).toMatchObject({ problem: 'no_admin', message: 'Not Found' });
  expect(await failing(403, { message: 'Must have admin rights to Repository.'.padEnd(300, '.') })).toMatchObject({ problem: 'no_admin' });
  expect(((await failing(403, { message: 'x'.repeat(500) })) as { message: string }).message).toHaveLength(200);
  expect(await failing(422, { message: 'Validation Failed', errors: [{ message: 'Hook already exists on this repository' }] })).toMatchObject({ problem: 'rejected', message: 'Validation Failed: Hook already exists on this repository' });
  expect(await failing(422, { message: 'Validation Failed', errors: [{ message: 'Maximum number of webhooks exceeded' }] })).toMatchObject({ problem: 'hook_limit' });
  expect(await failing(401, { message: 'Bad credentials' })).toMatchObject({ problem: 'gh_signed_out' });
  expect(await failing(502, {})).toMatchObject({ problem: 'github_error' });
  expect(await patchHook(client(async () => { throw new Error('spawn gh ENOENT'); }), 'o/r', 7, CONFIG)).toMatchObject({ problem: 'gh_missing' });
  expect(await failing(403, { message: 'API rate limit exceeded' }, ['x-ratelimit-remaining: 0', 'x-ratelimit-reset: 1700000000'])).toMatchObject({ problem: 'rate_limited', resetAt: 1_700_000_000_000 });
  expect(await failing(429, {}, ['retry-after: 60'])).toMatchObject({ problem: 'rate_limited', resetAt: NOW + 60_000 });
});

test('hook-client-error-mapping: deleting a hook that is already gone counts as deleted', async () => {
  expect(await deleteHook(client(async () => answer(404, { message: 'Not Found' })), 'o/r', 7)).toEqual({ ok: true, value: null });
  expect(await deleteHook(client(async () => answer(403, { message: 'Nope' })), 'o/r', 7)).toMatchObject({ problem: 'no_admin' });
});
