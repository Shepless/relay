// The GitHub probe beside `runGit`: whether the repository's `origin` is on GitHub, the GitHub CLI is signed in, and
// which pull requests are open. Every call goes out through one injectable `RunCommand`, so tests replay captured output.
import { RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
import { progressDeadline } from '@relay-v3/storage/progress-deadline';
import { collectProcess, runGitWhileProgressing, type ProgressLimits } from './git';

type PullRequests = RpcOutput<'release.pullRequests'>;

/** How many open pull requests the probe lists unless asked for more. */
const OPEN_LIMIT = 50;
/** How many recent pull requests a sync reads, in any state. */
const SYNC_LIMIT = 100;
/** `git` and `gh` go to the network, which may never answer: silence stops them, a large push or listing does not. */
const NETWORK_LIMITS: ProgressLimits = { idleMs: 120_000, ceilingMs: 60 * 60_000 };

/** What one command printed, or why it failed in words the owner can act on. */
type CommandResult = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly reason: string };
/**
 * Runs `command args` in `cwd`: the one way out to `git` and `gh`, injectable for tests. `input` is written to `gh`'s stdin
 * (a pull request body goes in this way, never through the arguments); `git` takes none.
 */
export type RunCommand = (command: 'git' | 'gh', args: readonly string[], cwd: string, input?: string) => Promise<CommandResult>;

/** Runs `gh args` in `cwd`, never through a shell, never prompting, and stopped only once it goes silent. */
const runGh = async (args: readonly string[], cwd: string, input: string, limits: ProgressLimits): Promise<CommandResult> => {
  const deadline = progressDeadline(limits.idleMs, limits.ceilingMs);
  const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
  try {
    const { code, stdout, stderr } = await collectProcess('gh', args, { cwd, env, input, signal: deadline.signal, heard: deadline.heard });
    if (code === 0) return { ok: true, stdout: stdout.toString('utf8') };
    return { ok: false, reason: stderr.trim() || `gh ${args[0]} exited ${code}` };
  } catch (error) {
    if (deadline.signal.aborted) return { ok: false, reason: `gh ${args[0]} was stopped: ${(deadline.signal.reason as Error).message}` };
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: 'gh is not installed' };
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    deadline.end();
  }
};

/** Without a terminal git reports no progress unless asked, and a long transfer would look silent. */
const withProgress = (args: readonly string[]): readonly string[] =>
  args[0] === 'push' || args[0] === 'fetch' ? [args[0], '--progress', ...args.slice(1)] : args;

/** `git args` through the engine's one git runner, its failure as a reason rather than a throw. */
const runGitCommand = (args: readonly string[], cwd: string, limits: ProgressLimits): Promise<CommandResult> =>
  runGitWhileProgressing(cwd, withProgress(args), limits).then(
    (stdout): CommandResult => ({ ok: true, stdout }),
    (error: unknown): CommandResult => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
  );

/** A `RunCommand` that runs `git` and `gh` for real, each stopped by `limits`. */
export const commandRunner = (limits: ProgressLimits): RunCommand => (command, args, cwd, input = '') =>
  command === 'git' ? runGitCommand(args, cwd, limits) : runGh(args, cwd, input, limits);

export const runCommand: RunCommand = commandRunner(NETWORK_LIMITS);

const NO_REMOTE = 'The repository has no GitHub remote named origin';

export const refused = (reason: string): PullRequests => ({ canOpen: false, reason, open: [] });
const pullRequestsSchema = RPC_CATALOG['release.pullRequests'].output;

/** Whether `remote` is a GitHub URL, over HTTPS or SSH. */
const onGitHub = (remote: string): boolean => /^(https:\/\/|ssh:\/\/git@|git@)github\.com[/:]/.test(remote.trim());

/** The repository's `origin` on GitHub, the GitHub CLI signed in, and its open pull requests. */
export async function probeGitHub(repoDir: string, run: RunCommand, limit = OPEN_LIMIT): Promise<PullRequests> {
  const remote = await run('git', ['remote', 'get-url', 'origin'], repoDir);
  if (!remote.ok || !onGitHub(remote.stdout)) return refused(NO_REMOTE);
  const auth = await run('gh', ['auth', 'status'], repoDir);
  if (!auth.ok) return refused(auth.reason);
  const list = await run('gh', ['pr', 'list', '--state', 'open', '--json', 'number,title,url', '--limit', String(limit)], repoDir);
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

/** What a GitHub write reports: its value, or the reason it failed. */
type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const failed = (reason: string): { readonly ok: false; readonly reason: string } => ({ ok: false, reason });
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The repository's `owner/repo` on GitHub, and whether the repository allows auto-merge. */
export async function repoOf(repoDir: string, run: RunCommand): Promise<Outcome<{ readonly repo: string; readonly autoMergeAllowed: boolean }>> {
  const remote = await run('git', ['remote', 'get-url', 'origin'], repoDir);
  if (!remote.ok || !onGitHub(remote.stdout)) return failed(NO_REMOTE);
  const view = await run('gh', ['repo', 'view', '--json', 'nameWithOwner,autoMergeAllowed'], repoDir);
  if (!view.ok) return view;
  const data = parseJson(view.stdout);
  if (!isRecord(data) || typeof data.nameWithOwner !== 'string') return failed('The GitHub CLI described the repository in a form Relay cannot read');
  return { ok: true, value: { repo: data.nameWithOwner, autoMergeAllowed: data.autoMergeAllowed === true } };
}

/**
 * What `origin`'s branch must be for a push to move it: exactly the commit Relay last pushed (`expect`), not there at all
 * (`create`), or, when Relay never recorded what it pushed, anything the new commit builds on (`fast-forward`).
 */
type PushLease = { readonly expect: string } | 'create' | 'fast-forward';

/** The lease for a branch Relay last pushed at `pushedSha`; a pull request older than that record is never forced. */
export const pushLeaseFor = (pushedSha: string | null, prNumber: number | null): PushLease => {
  if (pushedSha !== null) return { expect: pushedSha };
  return prNumber === null ? 'create' : 'fast-forward';
};

/** The push flag for `lease`: always an explicit expected commit, as a bare `--force-with-lease` trusts whatever was last fetched. */
const leaseArgs = (ref: string, lease: PushLease): readonly string[] => {
  if (lease === 'fast-forward') return [];
  return [`--force-with-lease=${ref}:${lease === 'create' ? '' : lease.expect}`];
};

/**
 * Pushes `commit` to `branch` on `origin`, never over commits Relay did not push. A branch deleted on `origin` (GitHub
 * does so after a merge) holds nothing to overwrite, so it is created again.
 */
export async function pushBranch(repoDir: string, run: RunCommand, branch: string, commit: string, lease: PushLease): Promise<Outcome<null>> {
  const ref = `refs/heads/${branch}`;
  const push = (using: PushLease): Promise<CommandResult> => run('git', ['push', '--porcelain', ...leaseArgs(ref, using), 'origin', `${commit}:${ref}`], repoDir);
  const pushed = await push(lease);
  if (pushed.ok) return { ok: true, value: null };
  // Ask `origin` what it holds, rather than reading git's wording, to tell a moved branch from any other failure.
  const listed = await run('git', ['ls-remote', 'origin', ref], repoDir);
  if (!listed.ok) return pushed;
  const at = listed.stdout.split('\n').map((line) => line.split('\t')).find(([, name]) => name === ref)?.[0];
  if (at === undefined) {
    if (typeof lease !== 'object') return pushed;
    const created = await push('create');
    return created.ok ? { ok: true, value: null } : created;
  }
  if (typeof lease === 'object' && at === lease.expect) return pushed;
  if (lease === 'fast-forward' && (await run('git', ['merge-base', '--is-ancestor', at, commit], repoDir)).ok) return pushed;
  return failed(`${branch} on origin is at ${at.slice(0, 12)}, which holds changes Relay did not push, so nothing was overwritten. Save any commits you want to keep, delete the branch on GitHub, then retry.`);
}

/** A pull request as Relay tracks it. */
export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

/** The pull request number a `.../pull/<n>` URL names. */
const numberOfUrl = (url: string): number | null => {
  const match = /\/pull\/(\d+)\s*$/.exec(url.trim());
  return match ? Number(match[1]) : null;
};

/** Opens a pull request from `head` into `base`, or edits the open one from `head` into `base`; its body goes in on stdin. */
export async function upsertPullRequest(
  repoDir: string,
  run: RunCommand,
  pr: { readonly head: string; readonly base: string; readonly title: string; readonly body: string },
): Promise<Outcome<PullRequestRef>> {
  const open = await run('gh', ['pr', 'list', '--head', pr.head, '--base', pr.base, '--state', 'open', '--author', '@me', '--json', 'number,url,isCrossRepository'], repoDir);
  if (!open.ok) return open;
  const existing = parseJson(open.stdout);
  if (!Array.isArray(existing)) return failed('The GitHub CLI listed open pull requests in a form Relay cannot read');
  // A fork's pull request can share this branch name; only our own same-repository one may be adopted.
  const found = existing.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.isCrossRepository === false) ?? null;
  if (found) {
    if (typeof found.number !== 'number' || typeof found.url !== 'string') return failed('The GitHub CLI listed a pull request in a form Relay cannot read');
    const edited = await run('gh', ['pr', 'edit', String(found.number), '--title', pr.title, '--body-file', '-'], repoDir, pr.body);
    return edited.ok ? { ok: true, value: { number: found.number, url: found.url } } : edited;
  }
  const created = await run('gh', ['pr', 'create', '--head', pr.head, '--base', pr.base, '--title', pr.title, '--body-file', '-'], repoDir, pr.body);
  if (!created.ok) return created;
  const url = created.stdout.trim().split('\n').pop() ?? '';
  const number = numberOfUrl(url);
  return number === null ? failed('The GitHub CLI created a pull request but printed no pull request URL') : { ok: true, value: { number, url } };
}

/** `auto`: GitHub merges once its checks pass; `merged`: nothing was left to wait for; `unavailable`: the repository does not allow auto-merge. */
type AutoMerge = { readonly kind: 'auto' | 'merged' } | { readonly kind: 'unavailable'; readonly reason: string };

/**
 * Asks GitHub to squash-merge pull request `number` when it is ready. A repository with auto-merge off is a result, not
 * a failure (the pull request stays open for the owner); a pull request with nothing to wait for is merged straight away.
 */
export async function enableAutoMerge(repoDir: string, run: RunCommand, number: number): Promise<Outcome<AutoMerge>> {
  const auto = await run('gh', ['pr', 'merge', String(number), '--auto', '--squash', '--delete-branch'], repoDir);
  if (auto.ok) return { ok: true, value: { kind: 'auto' } };
  if (/auto.?merge is not allowed/i.test(auto.reason)) return { ok: true, value: { kind: 'unavailable', reason: auto.reason } };
  if (!/is in clean status/i.test(auto.reason)) return auto;
  const merged = await run('gh', ['pr', 'merge', String(number), '--squash', '--delete-branch'], repoDir);
  return merged.ok ? { ok: true, value: { kind: 'merged' } } : merged;
}

/** A pull request's place in a sync: still `open`, `merged` into its base, or `closed` unmerged. */
interface SyncedPullRequest extends PullRequestRef {
  readonly head: string;
  readonly base: string;
  readonly state: 'open' | 'merged' | 'closed';
  /** The commit a merged pull request left on its base (`gh`'s `mergeCommit.oid`); null while not merged. */
  readonly mergeCommit: string | null;
  /** The last commit of its head branch on GitHub: for a merged one, the tip that was merged; null when `gh` names none. */
  readonly headCommit: string | null;
}

const STATES: Record<string, SyncedPullRequest['state']> = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };

/** One `gh pr list`/`gh pr view` `--json` row as a synced pull request, or null when any field is missing or unknown. */
function syncedPullRequestOf(row: unknown): SyncedPullRequest | null {
  if (!isRecord(row)) return null;
  const state = typeof row.state === 'string' ? STATES[row.state] : undefined;
  if (!state || typeof row.number !== 'number' || typeof row.url !== 'string') return null;
  if (typeof row.headRefName !== 'string' || typeof row.baseRefName !== 'string') return null;
  const mergeCommit = isRecord(row.mergeCommit) && typeof row.mergeCommit.oid === 'string' ? row.mergeCommit.oid : null;
  const headCommit = typeof row.headRefOid === 'string' ? row.headRefOid : null;
  return { number: row.number, url: row.url, head: row.headRefName, base: row.baseRefName, state, mergeCommit, headCommit };
}

const SYNC_FIELDS = 'number,url,state,headRefName,baseRefName,mergeCommit,headRefOid';
const UNREADABLE_PULL = 'The GitHub CLI described the pull request in a form Relay cannot read';

/** One pull request by number, in any state, as `gh` reports it. */
export async function readPullRequest(repoDir: string, run: RunCommand, number: number): Promise<Outcome<SyncedPullRequest>> {
  const view = await run('gh', ['pr', 'view', String(number), '--json', SYNC_FIELDS], repoDir);
  if (!view.ok) return view;
  const pull = syncedPullRequestOf(parseJson(view.stdout));
  return pull?.number === number ? { ok: true, value: pull } : failed(UNREADABLE_PULL);
}

/** The pull requests a sync read, and the tracked ones it could not look up, each with why. */
interface PullRequestsForSync {
  readonly pulls: readonly SyncedPullRequest[];
  readonly unresolved: readonly { readonly number: number; readonly reason: string }[];
}

/**
 * The most recent pull requests in any state, for settling which of Relay's open ones have merged, plus each `tracked`
 * one too old to be among them, read by number. A tracked one that cannot be read comes back in `unresolved`, so it
 * neither goes unnoticed nor holds back the others.
 */
export async function listPullRequestsForSync(repoDir: string, run: RunCommand, tracked: readonly number[]): Promise<Outcome<PullRequestsForSync>> {
  const list = await run('gh', ['pr', 'list', '--state', 'all', '--json', SYNC_FIELDS, '--limit', String(SYNC_LIMIT)], repoDir);
  if (!list.ok) return list;
  const rows = parseJson(list.stdout);
  const listed = Array.isArray(rows) ? rows.map(syncedPullRequestOf) : [null];
  if (!listed.every((pull) => pull !== null)) return failed('The GitHub CLI listed pull requests in a form Relay cannot read');
  const pulls = [...listed];
  const unresolved: { number: number; reason: string }[] = [];
  const seen = new Set(listed.map((pull) => pull.number));
  // One at a time: only tracked pull requests older than the list get here, and each call is bounded by the timeout.
  for (const number of new Set(tracked)) {
    if (seen.has(number)) continue;
    const view = await run('gh', ['pr', 'view', String(number), '--json', SYNC_FIELDS], repoDir);
    const pull = view.ok ? syncedPullRequestOf(parseJson(view.stdout)) : null;
    if (pull?.number === number) pulls.push(pull);
    else unresolved.push({ number, reason: view.ok ? UNREADABLE_PULL : view.reason });
  }
  return { ok: true, value: { pulls, unresolved } };
}
