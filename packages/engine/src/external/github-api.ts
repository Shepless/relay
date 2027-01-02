// The engine's shared GitHub plumbing: which repository `origin` points at, and one GraphQL call through the host's own `gh`.
import type { GithubPageFetch, GithubResult, RpcOutput } from '@relay-v3/contract';
import type { RunCommand } from '../git/github';

const GITHUB_REMOTE = /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;

/**
 * `owner/name` of a GitHub remote URL exactly as written; undefined when it is not on GitHub. Case is kept because saved
 * issue links (`external_links.scope_id`) and their work keys were stored with it, and are matched case-sensitively.
 */
export const githubRemoteRepo = (remoteUrl: string): string | undefined => GITHUB_REMOTE.exec(remoteUrl.trim())?.[1];

/** The project's GitHub repository, lowercased as the host keys it (GitHub names are case-insensitive): `null` when `origin` is definitely not on GitHub, `undefined` when it could not be read. */
export async function readGithubRepo(run: RunCommand, repoDir: string): Promise<string | null | undefined> {
  const remote = await run('git', ['remote', 'get-url', 'origin'], repoDir);
  if (!remote.ok) return undefined;
  return githubRemoteRepo(remote.stdout)?.toLowerCase() ?? null;
}

/** One GraphQL call through `gh`: strings go as `-f`, numbers as `-F`, never through a shell. */
export async function ghGraphql(
  run: RunCommand, repoDir: string, query: string, strings: readonly (readonly [string, string])[], numbers: Record<string, string | number> = {},
): Promise<{ readonly raw: unknown } | { readonly failed: string }> {
  const args = ['api', '--hostname', 'github.com', 'graphql', '-f', `query=${query}`, ...strings.flatMap(([k, v]) => ['-f', `${k}=${v}`]),
    ...Object.entries(numbers).flatMap(([k, v]) => (typeof v === 'number' ? ['-F', `${k}=${v}`] : ['-f', `${k}=${v}`]))];
  const ran = await run('gh', args, repoDir);
  if (!ran.ok) return { failed: ran.reason };
  try {
    return { raw: JSON.parse(ran.stdout) as unknown };
  } catch {
    return { failed: '' };
  }
}

/** Further pages of a GitHub list, read through the same `gh`. */
export const githubPages = (run: RunCommand, repoDir: string): GithubPageFetch => async (query, { id, cursor }) => {
  const reply = await ghGraphql(run, repoDir, query, [['id', id], ['cursor', cursor]]);
  if ('raw' in reply) return { ok: true, value: reply.raw };
  const limited = /rate limit/i.test(reply.failed);
  return { ok: false, code: limited ? 'rate_limited' : 'invalid_response', message: limited ? 'GitHub is rate limiting this sign-in.' : 'GitHub could not be reached for the rest of this list.' };
};

export type Fault = Extract<RpcOutput<'external.react'>, { op: 'fault' }>;
export const fault = (code: Fault['fault']['code'], message: string): Fault => ({ op: 'fault', fault: { code, message } });
export const isFault = (value: unknown): value is Fault => (value as { op?: string }).op === 'fault';

/** What `gh` said when it failed, as the reason the owner can act on. */
export function failure(reason: string): Fault {
  if (/not logged|auth login|authentication|credentials|HTTP 401|bad credentials/i.test(reason)) return fault('signed_out', 'Sign in to GitHub on this computer (gh auth login) to use GitHub Issues.');
  if (/rate limit/i.test(reason)) return fault('rate_limited', 'GitHub is rate limiting this sign-in. Try again in a few minutes.');
  return fault('offline', `GitHub could not be reached: ${reason.slice(0, 200)}`);
}

export const parseFailure = (result: Extract<GithubResult<unknown>, { ok: false }>): Fault =>
  fault(result.code === 'rate_limited' ? 'rate_limited' : result.code === 'github_error' ? 'not_found' : 'offline', result.message);
