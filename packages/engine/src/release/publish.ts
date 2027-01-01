// The swappable ways a release is published. Each one is idempotent by the release's `idempotency_key`: run again
// after a crash mid-publish, it finds its own earlier publish and answers with it instead of publishing twice.
import { describeProblem, withDetails, type CompanionImage, type ReleaseJobOutput } from '@relay-v3/contract';
import { gitTest, revParse, runGit, type GitProject } from '../git/git';
import { runCommand, type RunCommand } from '../git/github';
import type { Worktree, Worktrees } from '../git/worktrees';
import { withCleanTree } from './clean-tree';
import { tagsOf, type PublishedImage, type PublishPlan } from './publish-plan';
import type { HostInput } from '../tools/preview';

/** A publisher's plain explanation and, when available, the output before detail clipping. */
export class PublishFailure extends Error {
  constructor(message: string, readonly output?: string) { super(message); }
}

/** Where a registry release's publish stands: building the images, verifying them, tagging and pushing in git, or pushing the images. */
export type PublishPhase = 'build' | 'verify' | 'git' | 'push';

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
  /** Called as the publish enters each phase, and as it moves to each image, with a line saying what it is doing. */
  readonly onPhase?: (phase: PublishPhase, detail?: string | null) => void;
  /** Which images a release with companions pushes; null or absent, only the primary image. */
  readonly publishPlan?: PublishPlan | null;
  /** The images an earlier attempt of this publish already recorded; the ones it pushed are not pushed again. */
  readonly publishedImages?: readonly PublishedImage[];
  /** Told as each image is pushed (or left out), so its digest is kept before the next push can fail. */
  readonly onImagePublished?: (image: PublishedImage) => void;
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

/**
 * Creates the GitHub Release of the already pushed tag `version`, unless it has one: a retried publish finds its own.
 * `--verify-tag` stops `gh` from making a tag of its own when the repository it picked never received ours.
 */
async function ensureGitHubRelease(repoDir: string, run: RunCommand, version: string, notes: string): Promise<void> {
  if ((await run('gh', ['release', 'view', version], repoDir)).ok) return;
  const created = await run('gh', ['release', 'create', version, '--verify-tag', '--title', version, '--notes-file', '-'], repoDir, notes.trim() || version);
  if (!created.ok) throw new PublishFailure(withDetails(`Tag ${version} is pushed, but its GitHub Release could not be created`, created.reason));
}

/** The commit a publish is pinned to: the one the release pinned, else the main branch's head now. */
const pinned = async (project: TagProject, commitId: string | null | undefined): Promise<string> =>
  commitId ?? revParse(project.repoDir, `refs/heads/${project.mainBranch}`);

/** Tags (and pushes) the release's pinned commit, through `gitTagAndPush`, then makes its GitHub Release when asked to. */
export function gitTagPublisher(project: TagProject, githubRelease = false, run: RunCommand = runCommand): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, notes, signal, commitId, onPhase }) {
      onPhase?.('git');
      const tagged = await gitTagAndPush(project, { idempotencyKey, version, notes, commitId: await pinned(project, commitId), signal });
      if (githubRelease) await ensureGitHubRelease(project.repoDir, run, version, notes);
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
  /** The stored registry connection whose credentials the host resolves for the build and push jobs; absent for the local registry. */
  readonly connectionId?: string;
  /** The companion images the recipe pushes beside the primary one; the release's publish plan says which of them it pushes. */
  readonly companions?: readonly CompanionImage[];
  /** Also create a GitHub Release once the tag is pushed. */
  readonly githubRelease?: boolean;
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

/** Output kept on a failed job's message: the runner keeps and scrubs 8 KB; the last lines are what says why Docker failed. */
const FAILURE_TAIL_CHARS = 2_000;

/** The last lines of `output`, cut at a line start when it is cut at all. */
function lastLines(output: string): string {
  const trimmed = output.trim();
  let tail = trimmed.slice(-FAILURE_TAIL_CHARS);
  if (tail.length < trimmed.length) {
    const newline = tail.indexOf('\n');
    if (newline !== -1) tail = tail.slice(newline + 1);
  }
  return tail;
}

/** A plain sentence naming the image, then the job's (already scrubbed) output as technical details. */
function jobFailure(subject: string, job: ReleaseJobOutput): string {
  const cause = job.error?.replace(/\.$/, '') ?? (job.status === 'cancelled' ? 'the job was cancelled' : 'Docker reported a problem');
  const { body } = describeProblem('release_image_failed', { image: subject, cause });
  return withDetails(body, lastLines(job.outputTail));
}

type StartJob = Extract<HostInput<'host.release.job'>, { op: 'start' }>;

/**
 * Starts one sidecar job (a repeated start attaches to the same job: it is named by the project, key, phase, image and commit)
 * and polls it to its end, beating `heartbeat` on each tick. An abort cancels the job on the sidecar. A failure names
 * `subject` (the image it was about).
 */
async function runJob(jobs: ReleaseJobs, start: StartJob, signal: AbortSignal, heartbeat: () => void, pollMs: number, subject: string): Promise<ReleaseJobOutput> {
  signal.throwIfAborted();
  let job = await jobs(start);
  try {
    for (;;) {
      if (job.status === 'succeeded') return job;
      if (job.status === 'failed' || job.status === 'cancelled') {
        throw new PublishFailure(jobFailure(subject, job), job.outputTail);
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

/** One image a registry release builds, verifies and pushes: the primary one, or a companion the release's plan includes. */
interface ImageSpec {
  readonly id: string;
  readonly label: string;
  readonly image: string;
  readonly dockerfile?: string;
  readonly context?: string;
  readonly target?: string;
  readonly platforms?: readonly string[];
  readonly tags: readonly string[];
  /** False for an image with a fixed tag, which is not built from the release's version. */
  readonly includeVersionArg: boolean;
  readonly verifyCommand?: string;
  readonly reason: PublishedImage['reason'];
}

const PRIMARY_ID = 'primary';

function companionSpec(companion: CompanionImage, version: string, reason: PublishedImage['reason']): ImageSpec {
  const { id, label, image, dockerfile, context, target, platforms, verifyCommand } = companion;
  return {
    id, label, image, tags: tagsOf(companion, version), includeVersionArg: companion.tagMode !== 'fixed', reason,
    ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}), ...(target ? { target } : {}), ...(platforms ? { platforms } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
  };
}

/**
 * A recipe with companions is published only from a plan: its plan is dropped when the recipe changes, and publishing the
 * primary image alone would silently leave every companion out.
 */
function requirePlanForCompanions(target: RegistryTarget, plan: PublishPlan | null | undefined): void {
  if (!plan && (target.companions?.length ?? 0) > 0) throw new Error('The release has companion images but no publish plan: probe the registry again before publishing');
}

/**
 * The images a publish pushes (the primary one, then each companion its plan includes, in plan order) and the companions
 * it leaves out. Without a plan, the primary image alone (refused when the recipe has companions). A plan naming a companion the recipe no longer has is refused
 * rather than published without it.
 */
function selectImages(target: RegistryTarget, version: string, plan: PublishPlan | null | undefined): { selected: readonly ImageSpec[]; skipped: readonly PublishedImage[] } {
  const { image, dockerfile, context } = target;
  const primary: ImageSpec = {
    id: PRIMARY_ID, label: 'Primary image', image, tags: [version, 'latest'], includeVersionArg: true, reason: 'primary',
    ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}),
  };
  requirePlanForCompanions(target, plan);
  const selected = [primary];
  const skipped: PublishedImage[] = [];
  for (const item of plan?.items ?? []) {
    if (item.id === PRIMARY_ID) continue;
    if (!item.included) {
      skipped.push({ id: item.id, label: item.label, image: item.image, tags: item.tags, status: 'skipped', reason: item.reason, digest: null, verified: false });
      continue;
    }
    const companion = target.companions?.find(({ id }) => id === item.id);
    if (!companion) throw new Error(`The release's plan includes image ${JSON.stringify(item.id)}, which the recipe no longer has`);
    selected.push(companionSpec(companion, version, item.reason));
  }
  return { selected, skipped };
}

/** The release's own facts every one of its sidecar jobs carries. */
type JobFacts = Pick<StartJob, 'idempotencyKey' | 'version' | 'commitId'>;

/** The sidecar job of `phase` for `spec`: what to build, and (the primary image apart) which of the release's images it is. */
function startOf(facts: JobFacts, target: RegistryTarget, spec: ImageSpec, phase: StartJob['phase'], worktreePath: string | undefined): StartJob {
  return {
    op: 'start', ...facts, phase, registry: target.registry, image: spec.image,
    ...(spec.dockerfile ? { dockerfile: spec.dockerfile } : {}), ...(spec.context ? { context: spec.context } : {}),
    ...(spec.id === PRIMARY_ID ? {} : { imageId: spec.id, tags: spec.tags }),
    ...(spec.includeVersionArg ? {} : { includeVersionArg: false }),
    ...(spec.target ? { target: spec.target } : {}), ...(spec.platforms ? { platforms: spec.platforms } : {}),
    // The owner's verify command never meets registry credentials; the other jobs carry the connection.
    ...(phase === 'verify' ? (spec.verifyCommand ? { verifyCommand: spec.verifyCommand } : {}) : target.connectionId ? { connectionId: target.connectionId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  };
}

/** Runs one phase's sidecar job for one image, in the shared clean checkout when there is one. */
type RunImage = (spec: ImageSpec, phase: StartJob['phase'], worktreePath?: string) => Promise<ReleaseJobOutput>;

/**
 * Builds each of the `pending` images (one an earlier attempt already pushed is not built again), then verifies each that has
 * a verify command, all against the same checkout so a verify command runs in the very source its image was built from. Any
 * failure ends the publish here: nothing has reached git or the registry.
 */
async function buildAndVerify(run: RunImage, pending: readonly ImageSpec[], onPhase: PublishRequest['onPhase'], tree?: Worktree): Promise<void> {
  for (const [index, spec] of pending.entries()) {
    onPhase?.('build', progress('Building', spec, index, pending));
    await run(spec, 'build', tree?.path);
  }
  const verifying = pending.filter((spec) => spec.verifyCommand !== undefined);
  for (const [index, spec] of verifying.entries()) {
    onPhase?.('verify', progress('Verifying', spec, index, verifying));
    await run(spec, 'verify', tree?.path);
  }
}

/** Which image a phase is on, of how many. */
const progress = (verb: string, spec: ImageSpec, index: number, of: readonly ImageSpec[]): string => `${verb} ${spec.label} (${index + 1} of ${of.length})…`;

/**
 * Records the companions left out, then pushes each `pending` image in turn, recording its digest the moment it is
 * pushed: a failure in a later image leaves the earlier ones recorded, and a retry pushes only what is not.
 */
async function pushImages(run: RunImage, pending: readonly ImageSpec[], skipped: readonly PublishedImage[], { onPhase, onImagePublished }: { readonly onPhase: PublishRequest['onPhase']; readonly onImagePublished: PublishRequest['onImagePublished'] }): Promise<void> {
  for (const image of skipped) onImagePublished?.(image);
  for (const [index, spec] of pending.entries()) {
    onPhase?.('push', progress('Pushing', spec, index, pending));
    const { digest } = await run(spec, 'push');
    onImagePublished?.({
      id: spec.id, label: spec.label, image: spec.image, tags: spec.tags, status: 'pushed', reason: spec.reason, digest, verified: spec.verifyCommand !== undefined,
    });
  }
}

/**
 * Publishes to a registry in four phases, the engine itself never running Docker: (1) `build`, every selected image built
 * by the sidecar from one clean checkout of the pinned commit; (2) `verify`, each image's own verify command run against
 * its build in that same checkout; (3) `git`, the annotated tag made and pushed with the main branch (`gitTagAndPush`),
 * with its GitHub Release when the target asks for one;
 * (4) `push`, each image pushed in turn. A failure before `git` leaves git and the registry untouched. Each phase is
 * idempotent by the release's key and commit, and images the release already recorded as pushed are not pushed again, so a
 * resume after a crash in any phase repeats nothing already done.
 */
export function registryPublisher(
  jobs: ReleaseJobs, project: TagProject & { readonly worktrees?: Pick<Worktrees, 'createReplay' | 'remove'> }, target: RegistryTarget, pollMs = RELEASE_POLL_MS,
  run: RunCommand = runCommand,
): PublishAdapter {
  return {
    async publish({ idempotencyKey, version, notes, signal, commitId, heartbeat, onPhase, runId, publishPlan, publishedImages, onImagePublished }) {
      signal.throwIfAborted();
      const commit = await pinned(project, commitId);
      const beat = heartbeat ?? ((): void => undefined);
      const { selected, skipped } = selectImages(target, version, publishPlan);
      const pushed = new Set((publishedImages ?? []).filter(({ status }) => status === 'pushed').map(({ id }) => id));
      const pending = selected.filter(({ id }) => !pushed.has(id));
      const runImage: RunImage = (spec, phase, worktreePath) => runJob(
        jobs, startOf({ idempotencyKey, version, commitId: commit }, target, spec, phase, worktreePath), signal, beat, pollMs,
        publishPlan ? `The image "${spec.label}" (${spec.image})` : 'The image',
      );
      onPhase?.('build');
      // The images are built from a clean checkout of the pinned commit, never from the repository folder's working tree;
      // without worktrees to make one, the sidecar builds from a `git archive` of the commit, which is as clean.
      await (project.worktrees
        ? withCleanTree(project.worktrees, runId ?? null, commit, false, (tree) => buildAndVerify(runImage, pending, onPhase, tree))
        : buildAndVerify(runImage, pending, onPhase));
      signal.throwIfAborted();
      onPhase?.('git', 'Tagging & pushing git…');
      const tagged = await gitTagAndPush(project, { idempotencyKey, version, notes, commitId: commit, signal });
      if (target.githubRelease) await ensureGitHubRelease(project.repoDir, run, version, notes);
      signal.throwIfAborted();
      onPhase?.('push');
      await pushImages(runImage, pending, skipped, { onPhase, onImagePublished });
      return { version, commitId: tagged };
    },
  };
}

/** Runs one shell command for the project and reports how it exited; `output` keeps the failures of a long log, not only its end. */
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
      if (exitCode !== 0) throw new PublishFailure(withDetails(describeProblem('release_command_failed', { code: exitCode }).body, output.trim()), output);
      return { version, commitId: null };
    },
  };
}
