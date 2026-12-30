// The engine's shared GitHub plumbing: which repository `origin` points at, and one GraphQL call through the host's own `gh`.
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
