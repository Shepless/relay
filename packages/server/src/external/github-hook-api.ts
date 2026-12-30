import { GITHUB_WEBHOOK_EVENTS, parseHook, parseHookList, type GithubHook, type GithubWebhookProblem } from '@relay-v3/contract';
import { resetTime, splitResponse } from './gh-reply';

/** What one `gh` call gave back: exit code and output (status line and headers first, because of `--include`). */
interface GhOutput { readonly code: number | null; readonly stdout: string; readonly stderr?: string }
/** Runs `gh` with fixed `args`, the request JSON on `stdin` and `env` laid over the host's. Rejects when `gh` cannot start. */
export type RunHookGh = (args: readonly string[], stdin: string, env: Readonly<Record<string, string>>) => Promise<GhOutput>;

type HookFailure = {
  readonly ok: false;
  /** `rate_limited` is a pause, not a durable problem: `resetAt` says when GitHub lets calls through again. */
  readonly problem: GithubWebhookProblem | 'rate_limited';
  readonly message: string;
  readonly resetAt: number | null;
};
export type HookResult<T> = { readonly ok: true; readonly value: T } | HookFailure;

export interface HookApiOptions { readonly run: RunHookGh; readonly now: () => number }
export interface HookConfig { readonly url: string; readonly secret: string }

const MESSAGE_MAX = 200;
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** `gh` prints its debug trace (request bodies included) to stderr when `GH_DEBUG` is set; an empty value switches it off. */
const GH_ENV = { GH_DEBUG: '' } as const;

const fail = (problem: HookFailure['problem'], message: string, resetAt: number | null = null): HookFailure => ({ ok: false, problem, message: message.slice(0, MESSAGE_MAX), resetAt });

/** GitHub's own words for what went wrong: its `message` plus any validation error messages. */
function reason(body: unknown): string {
  if (typeof body !== 'object' || body === null) return '';
  const { message, errors } = body as { message?: unknown; errors?: unknown };
  const parts = [typeof message === 'string' ? message : ''];
  if (Array.isArray(errors)) for (const e of errors) parts.push(typeof e === 'string' ? e : typeof (e as { message?: unknown })?.message === 'string' ? (e as { message: string }).message : '');
  return parts.filter(Boolean).join(': ');
}

/** The per-repository secret never reaches this layer's logs: only GitHub's own reason text is ever returned. */
async function call(options: HookApiOptions, method: string, path: string, payload: unknown, goneIsOk = false): Promise<HookResult<{ status: number; body: unknown }>> {
  const args = ['api', '--hostname', 'github.com', '--include', '-X', method, '--input', '-', path];
  let out: GhOutput;
  try {
    out = await options.run(args, JSON.stringify(payload ?? {}), GH_ENV);
  } catch {
    return fail('gh_missing', 'The GitHub command line tool could not be started.');
  }
  const { status, headers, body } = splitResponse(out.stdout);
  if (status !== null && ((status >= 200 && status < 300) || (goneIsOk && status === 404))) return { ok: true, value: { status, body } };
  return classify(status, headers, reason(body), out.stderr ?? '', options.now());
}

const isRateLimited = (status: number | null, headers: ReadonlyMap<string, string>, why: string): boolean =>
  (status === 403 || status === 429) && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after') || /rate limit/i.test(why));

const isSignedOut = (status: number | null, stderr: string): boolean => status === 401 || (status === null && /gh auth login|not logged in|authentication/i.test(stderr));

/** Maps GitHub's refusal onto the one problem the owner can act on; a rate limit is checked first because it also arrives as 403. */
function classify(status: number | null, headers: ReadonlyMap<string, string>, why: string, stderr: string, now: number): HookFailure {
  if (isRateLimited(status, headers, why)) return fail('rate_limited', why || 'GitHub rate limit reached.', resetTime(headers, now));
  if (isSignedOut(status, stderr)) return fail('gh_signed_out', why || 'The GitHub command line tool is not signed in.');
  if (status === 403 || status === 404) return fail('no_admin', why || 'Admin access to the repository is needed.');
  if (status === 422) return fail(/maximum|too many|limit|exceed/i.test(why) ? 'hook_limit' : 'rejected', why);
  return fail('github_error', why);
}

function checked<T>(repo: string, id: number | null, then: () => Promise<HookResult<T>>): Promise<HookResult<T>> {
  if (!REPO.test(repo) || (id !== null && !Number.isSafeInteger(id))) return Promise.resolve(fail('rejected', 'Not a valid repository or webhook.'));
  return then();
}

function parsed(result: HookResult<{ body: unknown }>): HookResult<GithubHook> {
  if (!result.ok) return result;
  const hook = parseHook(result.value.body);
  return hook ? { ok: true, value: hook } : fail('github_error', 'GitHub sent an unreadable webhook.');
}

const config = (c: HookConfig) => ({ url: c.url, content_type: 'json', secret: c.secret, insecure_ssl: '0' });

export const listHooks = (o: HookApiOptions, repo: string): Promise<HookResult<GithubHook[]>> =>
  checked(repo, null, async () => {
    const r = await call(o, 'GET', `repos/${repo}/hooks?per_page=100`, {});
    return r.ok ? { ok: true, value: parseHookList(r.value.body) } : r;
  });

export const createHook = (o: HookApiOptions, repo: string, c: HookConfig): Promise<HookResult<GithubHook>> =>
  checked(repo, null, async () => parsed(await call(o, 'POST', `repos/${repo}/hooks`, { name: 'web', active: true, events: GITHUB_WEBHOOK_EVENTS, config: config(c) })));

/** Always carries the secret: GitHub drops a hook's secret when a patch's config omits it. */
export const patchHook = (o: HookApiOptions, repo: string, id: number, c: HookConfig): Promise<HookResult<GithubHook>> =>
  checked(repo, id, async () => parsed(await call(o, 'PATCH', `repos/${repo}/hooks/${id}`, { active: true, events: GITHUB_WEBHOOK_EVENTS, config: config(c) })));

export const pingHook = (o: HookApiOptions, repo: string, id: number): Promise<HookResult<null>> =>
  checked(repo, id, async () => {
    const r = await call(o, 'POST', `repos/${repo}/hooks/${id}/pings`, {});
    return r.ok ? { ok: true, value: null } : r;
  });

/** A webhook already gone (404) counts as deleted. */
export const deleteHook = (o: HookApiOptions, repo: string, id: number): Promise<HookResult<null>> =>
  checked(repo, id, async () => {
    const r = await call(o, 'DELETE', `repos/${repo}/hooks/${id}`, {}, true);
    return r.ok ? { ok: true, value: null } : r;
  });
