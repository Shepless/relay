// The GitHub probe beside `runGit`: whether the repository's `origin` is on GitHub, the GitHub CLI is signed in, and
// which pull requests are open. Every call goes out through one injectable `RunCommand`, so tests replay captured output.
import { RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { runGit } from './git';

type PullRequests = RpcOutput<'release.pullRequests'>;

/** How many open pull requests the probe lists. */
const OPEN_LIMIT = 50;
/** How long one `git` or `gh` call may take: `gh` goes to the network, which may never answer. */
const COMMAND_TIMEOUT_MS = 20_000;

/** What one command printed, or why it failed in words the owner can act on. */
type CommandResult = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly reason: string };
/** Runs `command args` in `cwd`: the GitHub probe's one way out to `git` and `gh`, injectable for tests. */
export type RunCommand = (command: 'git' | 'gh', args: readonly string[], cwd: string) => Promise<CommandResult>;

/** Runs `gh args` in `cwd`, never through a shell, never prompting, and never for longer than the timeout. */
const runGh = (args: readonly string[], cwd: string): Promise<CommandResult> => new Promise((done) => {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
  execFile('gh', [...args], { cwd, env, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS }, (error, stdout, stderr) => {
    if (!error) return done({ ok: true, stdout });
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return done({ ok: false, reason: 'gh is not installed' });
    if (error.killed) return done({ ok: false, reason: `gh ${args[0]} did not answer within ${COMMAND_TIMEOUT_MS / 1000} seconds` });
    done({ ok: false, reason: stderr.trim() || error.message });
  });
});

/** `git args` through the engine's one git runner, its failure as a reason rather than a throw. */
const runGitCommand = (args: readonly string[], cwd: string): Promise<CommandResult> =>
  runGit(cwd, args, AbortSignal.timeout(COMMAND_TIMEOUT_MS)).then(
    (stdout): CommandResult => ({ ok: true, stdout }),
    (error: unknown): CommandResult => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
  );

/** Runs `command args` in `cwd`: `git` through `runGit`, `gh` on its own. */
export const runCommand: RunCommand = (command, args, cwd) => (command === 'git' ? runGitCommand(args, cwd) : runGh(args, cwd));

export const refused = (reason: string): PullRequests => ({ canOpen: false, reason, open: [] });
const pullRequestsSchema = RPC_CATALOG['release.pullRequests'].output;

/** Whether `remote` is a GitHub URL, over HTTPS or SSH. */
const onGitHub = (remote: string): boolean => /^(https:\/\/|ssh:\/\/git@|git@)github\.com[/:]/.test(remote.trim());

/** The repository's `origin` on GitHub, the GitHub CLI signed in, and its open pull requests. */
export async function probeGitHub(repoDir: string, run: RunCommand): Promise<PullRequests> {
  const remote = await run('git', ['remote', 'get-url', 'origin'], repoDir);
  if (!remote.ok || !onGitHub(remote.stdout)) return refused('The repository has no GitHub remote named origin');
  const auth = await run('gh', ['auth', 'status'], repoDir);
  if (!auth.ok) return refused(auth.reason);
  const list = await run('gh', ['pr', 'list', '--state', 'open', '--json', 'number,title,url', '--limit', String(OPEN_LIMIT)], repoDir);
  if (!list.ok) return refused(list.reason);
  const unreadable = refused('The GitHub CLI listed pull requests in a form Relay cannot read');
  let open: unknown;
  try {
    open = JSON.parse(list.stdout);
  } catch {
    return unreadable;
  }
  const parsed = pullRequestsSchema.safeParse({ canOpen: true, reason: null, open });
  return parsed.ok ? parsed.value : unreadable;
}
