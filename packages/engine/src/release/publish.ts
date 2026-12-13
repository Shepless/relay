// The swappable ways a release is published. Each one is idempotent by the release's `idempotency_key`: run again
// after a crash mid-publish, it finds its own earlier publish and answers with it instead of publishing twice.
import type { ReleaseJobOutput } from '@relay-v3/contract';
import { gitTest, revParse, runGit, type GitProject } from '../git/git';
import type { Worktrees } from '../git/worktrees';
import { withCleanTree } from './clean-tree';
import type { HostInput } from '../tools/preview';

/** Where a registry release's publish stands: building the image, tagging and pushing in git, or pushing the image. */
export type PublishPhase = 'build' | 'git' | 'push';

/** One publish of one release; `version` and `notes` were stored before the publish began, so a resume repeats them. */
export interface PublishRequest {
  readonly idempotencyKey: string;
  readonly version: string;
  readonly notes: string;
  readonly signal: AbortSignal;
  /** The commit the release was pinned to; without one, the main branch's head as the publish starts. */
  readonly commitId?: string | null;
  /** The release being published. */
  readonly releaseId?: string;
  /** The release's run, which owns the clean worktree its build is made in; without one, the idempotency key names it. */
  readonly runId?: string;
  /** A sign of life, beaten while a long publish waits, so the idle watchdog leaves it be. */
  readonly heartbeat?: () => void;
  /** Called as the publish enters each phase. */
  readonly onPhase?: (phase: PublishPhase) => void;
}

/** What was published: the version and the commit it was published from (null when the target has no commit). */
interface Published {
  readonly version: string;
  readonly commitId: string | null;
}

export interface PublishAdapter {
  publish(request: PublishRequest): Promise<Published>;
}

/** The trailer an annotated release tag carries, so a resumed publish knows the tag is its own. */
const keyTrailer = (key: string): string => `Relay-Release: ${key}`;
/** A whole line, so key `m1:1` never claims the tag of `m1:10`. */
const carriesKey = (message: string, key: string): boolean => message.split(/\r?\n/).some((line) => line.trim() === keyTrailer(key));

type TagProject = Pick<GitProject, 'repoDir' | 'mainBranch'>;

/** The remote releases are pushed to: the main branch's own, else `origin`, else the only one; null when there is none. */
async function releaseRemote(project: TagProject, signal?: AbortSignal): Promise<string | null> {
  const remotes = (await runGit(project.repoDir, ['remote'], signal)).split('\n').map((line) => line.trim()).filter(Boolean);
  if (remotes.length === 0) return null;
  const tracked = (await runGit(project.repoDir, ['config', '--default', '', '--get', `branch.${project.mainBranch}.remote`], signal)).trim();
  if (remotes.includes(tracked)) return tracked;
  return remotes.includes('origin') ? 'origin' : remotes[0]!;
}

/** The object id `ref` names on `remote`, or null when it has none. */
async function remoteRef(repoDir: string, remote: string, ref: string, signal?: AbortSignal): Promise<string | null> {
  const out = await runGit(repoDir, ['ls-remote', '--tags', remote, ref], signal);
  // `sha<TAB>ref` per line; an annotated tag's peeled `ref^{}` line is skipped.
  const match = out.split('\n').map((line) => line.trim().split(/\s+/)).find(([, name]) => name === ref);
  return match?.[0] ?? null;
}

/** What `gitTagAndPush` is given. */
export interface TagRequest {
  readonly idempotencyKey: string;
  readonly version: string;
  readonly notes: string;
  /** The pinned commit the tag names. */
  readonly commitId: string;
  readonly signal: AbortSignal;
}

/** Whether `ref` is an annotated tag carrying this release's `Relay-Release` trailer (a lightweight tag never qualifies). */
async function isOwnTag(repoDir: string, ref: string, idempotencyKey: string, signal?: AbortSignal): Promise<boolean> {
  const out = await runGit(repoDir, ['for-each-ref', '--format=%(objecttype)%0a%(contents)', ref], signal);
  const split = out.indexOf('\n');
  const kind = (split === -1 ? out : out.slice(0, split)).trim();
  const message = split === -1 ? '' : out.slice(split + 1);
  return kind === 'tag' && carriesKey(message, idempotencyKey);
}

/**
 * Tags `commitId` with an annotated tag named `version` carrying the release's `Relay-Release` trailer, then pushes the
 * main branch and the tag to the release remote (when the repository has one). A tag of that name with this release's
 * trailer, here or on the remote, is this release's own earlier publish and is kept as it is; one without it belongs to
 * something else and is refused, never moved or overwritten. Answers the commit the tag names.
 */
export async function gitTagAndPush(project: TagProject, request: TagRequest): Promise<string> {
  const { repoDir } = project;
  const { idempotencyKey, version, notes, commitId, signal } = request;
  const ref = `refs/tags/${version}`;
  const remote = await releaseRemote(project, signal);
  const remoteTag = remote === null ? null : await remoteRef(repoDir, remote, ref, signal);
  let local = await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', ref], signal);
  if (!local && remote !== null && remoteTag !== null) {
    // Only on the remote (an earlier publish whose local tag is gone, or someone else's): fetched to read its trailer.
    await runGit(repoDir, ['fetch', '--no-tags', remote, `${ref}:${ref}`], signal);
    local = true;
  }
  if (local) {
    if (!(await isOwnTag(repoDir, ref, idempotencyKey, signal))) throw new Error(`Tag ${version} already exists and is not this release's`);
  } else {
    const message = `${notes.trim() || version}\n\n${keyTrailer(idempotencyKey)}`;
    await runGit(repoDir, ['tag', '--annotate', version, commitId, '--message', message], signal);
  }
  const tagged = await revParse(repoDir, ref);
  if (remote === null) return tagged;
  const localTag = (await runGit(repoDir, ['rev-parse', '--verify', ref], signal)).trim();
  if (remoteTag !== null && remoteTag !== localTag) throw new Error(`Tag ${version} on ${remote} is not this release's`);
  await runGit(repoDir, ['push', '--porcelain', remote, `refs/heads/${project.mainBranch}:refs/heads/${project.mainBranch}`, `${ref}:${ref}`], signal);
  return tagged;
}

/** The commit a publish is pinned to: the one the release pinned, else the main branch's head now. */
const pinned = async (project: TagProject, commitId: string | null | undefined): Promise<string> =>
  commitId ?? revParse(project.repoDir, `refs/heads/${project.mainBranch}`);

/** Tags (and pushes) the release's pinned commit, through `gitTagAndPush`. */
export function gitTagPublisher(project: TagProject): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, notes, signal, commitId, onPhase }) {
      onPhase?.('git');
      const tagged = await gitTagAndPush(project, { idempotencyKey, version, notes, commitId: await pinned(project, commitId), signal });
      return { version, commitId: tagged };
    },
  };
}

/** One call to the sidecar's release jobs, over the engine's `host.release.job`. */
export type ReleaseJobs = (input: HostInput<'host.release.job'>) => Promise<ReleaseJobOutput>;

/** The registry and image a registry release builds, as its recipe names them. */
export interface RegistryTarget {
  readonly registry: string;
  readonly image: string;
  readonly dockerfile?: string;
  readonly context?: string;
  /** The stored registry connection whose credentials the host resolves for both jobs; absent for the local registry. */
  readonly connectionId?: string;
}

/** How often a sidecar job is polled (and the dispatch's heartbeat beaten). */
const RELEASE_POLL_MS = 2_000;

/** Waits `ms`, or rejects at once with the abort's reason. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Sidecar job statuses that have already settled and need no cancel call on abort. */
const TERMINAL_JOB_STATUS = new Set<ReleaseJobOutput['status']>(['succeeded', 'failed', 'cancelled']);

/**
 * Starts one sidecar job (a repeated start attaches to the same job: it is named by the project, key, phase and commit)
 * and polls it to its end, beating `heartbeat` on each tick. An abort cancels the job on the sidecar.
 */
async function runJob(jobs: ReleaseJobs, start: Extract<HostInput<'host.release.job'>, { op: 'start' }>, signal: AbortSignal, heartbeat: () => void, pollMs: number): Promise<ReleaseJobOutput> {
  signal.throwIfAborted();
  let job = await jobs(start);
  try {
    for (;;) {
      if (job.status === 'succeeded') return job;
      if (job.status === 'failed' || job.status === 'cancelled') {
        throw new Error(`The image ${start.phase} ${job.status}: ${job.error ?? job.outputTail.trim().slice(-500)}`);
      }
      await pause(pollMs, signal);
      heartbeat();
      signal.throwIfAborted();
      job = await jobs({ op: 'poll', jobId: job.jobId });
    }
  } catch (error) {
    if (signal.aborted && !TERMINAL_JOB_STATUS.has(job.status)) await jobs({ op: 'cancel', jobId: job.jobId }).catch(() => undefined);
    throw error;
  }
}

/**
 * Publishes to the local registry in three phases, the engine itself never running Docker: (1) `build`, the image built
 * by `relay-docker` from the pinned commit (a failure leaves git untouched); (2) `git`, the annotated tag made and
 * pushed with the main branch (`gitTagAndPush`); (3) `push`, the image pushed to the registry. Each phase is idempotent
 * by the release's key and commit, so a resume after a crash in any phase repeats nothing already done.
 */
export function registryPublisher(
  jobs: ReleaseJobs, project: TagProject & { readonly worktrees?: Pick<Worktrees, 'createReplay' | 'remove'> }, target: RegistryTarget, pollMs = RELEASE_POLL_MS,
): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, notes, signal, commitId, heartbeat, onPhase, runId }) {
      signal.throwIfAborted();
      const commit = await pinned(project, commitId);
      const beat = heartbeat ?? ((): void => undefined);
      const job = (phase: 'build' | 'push', worktreePath?: string) => ({
        op: 'start' as const, idempotencyKey, phase, registry: target.registry, image: target.image, version, commitId: commit,
        ...(target.dockerfile ? { dockerfile: target.dockerfile } : {}), ...(target.context ? { context: target.context } : {}),
        ...(target.connectionId ? { connectionId: target.connectionId } : {}),
        ...(worktreePath ? { worktreePath } : {}),
      });
      onPhase?.('build');
      // The image is built from a clean checkout of the pinned commit, never from the repository folder's working tree;
      // without worktrees to make one, the sidecar builds from a `git archive` of the commit, which is as clean.
      await (project.worktrees
        ? withCleanTree(project.worktrees, runId ?? idempotencyKey, commit, false, (tree) => runJob(jobs, job('build', tree.path), signal, beat, pollMs))
        : runJob(jobs, job('build'), signal, beat, pollMs));
      signal.throwIfAborted();
      onPhase?.('git');
      const tagged = await gitTagAndPush(project, { idempotencyKey, version, notes, commitId: commit, signal });
      signal.throwIfAborted();
      onPhase?.('push');
      await runJob(jobs, job('push'), signal, beat, pollMs);
      return { version, commitId: tagged };
    },
  };
}

/** Runs one shell command for the project and reports how it exited. */
type CommandRunner = (
  command: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
  request: PublishRequest,
) => Promise<{ readonly exitCode: number; readonly output: string }>;

/**
 * Runs the project's own release command, given the key in `RELAY_RELEASE_KEY` and the version in
 * `RELAY_RELEASE_VERSION`; the command must treat a key it has already published as done.
 */
export function commandPublisher(run: CommandRunner, command: string): PublishAdapter {
  return {
    async publish(request) {
      const { idempotencyKey, version, signal } = request;
      const { exitCode, output } = await run(command, { RELAY_RELEASE_KEY: idempotencyKey, RELAY_RELEASE_VERSION: version }, signal, request);
      if (exitCode !== 0) throw new Error(`Release command exited ${exitCode}: ${output.trim().slice(-500)}`);
      return { version, commitId: null };
    },
  };
}
