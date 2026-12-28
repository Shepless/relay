// Release images built and pushed for the Relay server, which has no Docker socket: keyed, single-flight async jobs.
// A job is `build` (the project's Dockerfile, from its own checkout, tagged `<registry>/<image>:<tag>` for each of its
// tags, by default `<version>` and `latest`), `verify` (the owner's command run against the built image, never given
// registry credentials) or `push` (every tag to the registry, the pushed digest read back, older semver tags removed
// but the newest 3 unless the image has fixed tags). One release may have several images, each its own job by `imageId`.
// Its id is a hash of what it is for, so asking again attaches to it; images carry `relay.release.key` and
// `relay.release.commit` labels, so a build already done (even before this sidecar restarted) is not done again.
// Only `node:*` modules may be imported here.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerTrouble, TAIL_BYTES, tookTooLong, trimTailBytes, type RunCommand, type SpawnCommand, type SpawnedCommand } from './commands';
import { matchesRepoDigest, redactSecret, withDockerConfig, type RegistryAuth } from './registry';
import { checkoutOf, contextInsideCheckout, insideCheckout, isValidProjectId, Refusal, worktreeOf, type ProjectPath, type WorktreesRoot } from './workspace';

type Phase = 'build' | 'verify' | 'push';
type JobState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** A job as the server reads it. */
export interface ReleaseJobView {
  readonly id: string;
  readonly projectId: string;
  readonly phase: Phase;
  readonly state: JobState;
  readonly image: string;
  readonly version: string;
  readonly commitId: string;
  readonly idempotencyKey: string;
  /** True when a matching image was already there and nothing was built. */
  readonly skipped: boolean;
  /** `<registry>/<image>@sha256:…` once a push has succeeded. */
  readonly digest: string | null;
  readonly message: string | null;
  /** The last 8 KB of the job's command output. */
  readonly output: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
}

interface ReleaseRequest {
  readonly phase: Phase;
  readonly registry: string;
  readonly image: string;
  readonly version: string;
  readonly commitId: string;
  readonly idempotencyKey: string;
  readonly dockerfile: string;
  readonly context: string;
  /** A clean worktree at `commitId` to build from; null builds from a `git archive` of the commit. */
  readonly worktreePath: string | null;
  /** Which of the release's images this is; part of the job's identity and `RELAY_IMAGE_ID` to a verify command. */
  readonly imageId: string;
  /** The tags the image carries; the first is the one verified and whose digest is read. */
  readonly tags: readonly string[];
  /** Whether the build gets `RELAY_VERSION`: false for an image whose tags are fixed. */
  readonly includeVersionArg: boolean;
  readonly target: string | null;
  readonly platforms: readonly string[] | null;
  /** The command a `verify` job runs; null for every other phase. */
  readonly verifyCommand: string | null;
  /** Whether a push removes older semver tags of the image but the newest three. */
  readonly pruneOldTags: boolean;
}

interface Job {
  view: ReleaseJobView;
  readonly request: ReleaseRequest;
  readonly commands: JobCommands;
  cancelled: boolean;
  current: SpawnedCommand | null;
  log: string;
  /** Scrubs the request's credentials from text; the credentials themselves are never kept, and this is reset when the job ends. */
  scrub: (text: string) => string;
}

/** How a job's commands are run: held for its whole life, so every one of them reaches the same Docker daemon. */
export interface JobCommands {
  /** Short Docker queries (`image inspect`, `image ls`, `rmi`). */
  readonly run: RunCommand;
  /** The long, cancellable `build`, `verify` and `push`, each in its own process group. */
  readonly spawn: SpawnCommand;
}

export interface ReleaseJobDeps extends JobCommands {
  readonly projectPath: ProjectPath;
  readonly worktreesRoot: WorktreesRoot;
  readonly now?: () => number;
  /** Finished jobs kept before the least recently used is dropped; tests lower it to avoid starting `MAX_JOBS` jobs. */
  readonly maxJobs?: number;
}

/** One long command of a job: `label` says what it was doing and `failure` what to say when it exits non-zero. */
interface StepCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly label: string;
  readonly failure: (code: number) => string;
  readonly timeoutMs: number;
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly omitEnv?: readonly string[];
  readonly cwd?: string;
}

/** A start in preparation; `ready` settles once the job is launched or the prepared source is gone. */
interface Reservation {
  readonly id: string;
  readonly ready: Promise<ReleaseJobView>;
}

/** The tree a build reads, and how to drop it once the job is over. */
interface BuildSource {
  readonly dir: string;
  release(): Promise<void>;
}

const BUSY = 'Another image build for this project is still running. Wait for it to finish, then press Retry';
const NOT_COPIED = 'Relay could not prepare a clean copy of this release’s code. Press Retry; if it repeats, check free disk space';
const MAX_JOBS = 64;
const SOURCE_PREFIX = 'relay-release-';
const KEEP_VERSIONS = 3;
const BUILD_MS = 30 * 60_000;
const VERIFY_MS = 5 * 60_000;
const PUSH_MS = 15 * 60_000;
const QUERY_MS = 30_000;
const GIT_MS = 120_000;
const KEY_LABEL = 'relay.release.key';
const COMMIT_LABEL = 'relay.release.commit';
const RECIPE_LABEL = 'relay.release.recipe';
const DEFAULT_DOCKERFILE = 'Dockerfile';
const DEFAULT_CONTEXT = '.';
const DEFAULT_IMAGE_ID = 'primary';
const LATEST = 'latest';
const MAX_TAGS = 4;
/** The longest verify command. */
const MAX_COMMAND = 4096;

// Every value below ends up as a Docker argument: none may start with `-`, and none may hold a space or `=`.
const REGISTRY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::[1-9][0-9]{0,4})?$/;
const IMAGE_PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE = new RegExp(`^${IMAGE_PART}(?:/${IMAGE_PART})*$`);
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const JOB_ID = /^[0-9a-f]{24}$/;
const IMAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const OCI_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const STAGE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PLATFORM = /^[a-z0-9]+\/[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)?$/;
// a shell command may span lines and tabs but holds no NUL or other control character
const COMMAND = /^[^\0-\x08\x0b-\x1f\x7f]+$/;
/** What `{{image}}` may expand to: the characters of a registry host, repository and tag, never a quote, space or `$`. */
const IMAGE_REF = /^[A-Za-z0-9._:/-]+$/;
const PATH_ARG = /^[^\0-\x1f\x7f-][^\0-\x1f\x7f]{0,1023}$/;

function field(body: Record<string, unknown>, name: string, pattern: RegExp, max: number): string {
  const value = body[name];
  if (typeof value !== 'string' || value.length > max || !pattern.test(value)) throw new Refusal(400, `A valid ${name} is required`);
  return value;
}

function registryField(body: Record<string, unknown>): string {
  const value = field(body, 'registry', REGISTRY, 253);
  const colon = value.lastIndexOf(':');
  if (colon !== -1 && Number(value.slice(colon + 1)) > 65_535) throw new Refusal(400, 'A valid registry is required');
  return value;
}

function optionalPath(body: Record<string, unknown>, name: string, fallback: string): string {
  return body[name] === undefined ? fallback : field(body, name, PATH_ARG, 1024);
}

function optionalField(body: Record<string, unknown>, name: string, pattern: RegExp, max: number): string | null {
  return body[name] === undefined ? null : field(body, name, pattern, max);
}

function optionalFlag(body: Record<string, unknown>, name: string): boolean | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== 'boolean') throw new Refusal(400, `A valid ${name} is required`);
  return value;
}

/** 1 to `max` distinct strings each matching `pattern`, or null when `name` is absent. */
function optionalList(body: Record<string, unknown>, name: string, pattern: RegExp, max: number): readonly string[] | null {
  const value = body[name];
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > max || new Set(value).size !== value.length) throw new Refusal(400, `A valid ${name} is required`);
  return value.map((each) => field({ [name]: each }, name, pattern, 128));
}

/** The command only a `verify` job carries; any other phase naming one is refused rather than ignored. */
function verifyCommandOf(body: Record<string, unknown>, phase: Phase): string | null {
  const command = optionalField(body, 'verifyCommand', COMMAND, MAX_COMMAND);
  if (phase === 'verify' && command === null) throw new Refusal(400, 'A valid verifyCommand is required');
  if (phase !== 'verify' && command !== null) throw new Refusal(400, 'verifyCommand is only for the verify phase');
  return command;
}

/** The request, every field checked; any field that could be read as a Docker flag or is malformed is a 400. */
function releaseRequestOf(body: Record<string, unknown>): ReleaseRequest {
  const phase = body['phase'];
  if (phase !== 'build' && phase !== 'verify' && phase !== 'push') throw new Refusal(400, 'phase must be build, verify or push');
  const version = field(body, 'version', SEMVER, 128);
  const includeVersionArg = optionalFlag(body, 'includeVersionArg') ?? true;
  return {
    phase,
    registry: registryField(body),
    image: field(body, 'image', IMAGE, 200),
    version,
    commitId: field(body, 'commitId', COMMIT, 64),
    idempotencyKey: field(body, 'idempotencyKey', IDEMPOTENCY_KEY, 128),
    dockerfile: optionalPath(body, 'dockerfile', DEFAULT_DOCKERFILE),
    context: optionalPath(body, 'context', DEFAULT_CONTEXT),
    worktreePath: optionalField(body, 'worktreePath', PATH_ARG, 1024),
    imageId: optionalField(body, 'imageId', IMAGE_ID, 64) ?? DEFAULT_IMAGE_ID,
    tags: optionalList(body, 'tags', OCI_TAG, MAX_TAGS) ?? [version, LATEST],
    includeVersionArg,
    target: optionalField(body, 'target', STAGE, 128),
    platforms: optionalList(body, 'platforms', PLATFORM, MAX_TAGS),
    verifyCommand: verifyCommandOf(body, phase),
    pruneOldTags: optionalFlag(body, 'pruneOldTags') ?? includeVersionArg,
  };
}

/**
 * `command` with every `{{image}}` replaced by `imageRef`. The reference is checked here, whatever its caller did, so
 * the one value spliced into the owner's shell command can never carry a quote, space, `$` or `;`.
 */
export function expandVerifyCommand(command: string, imageRef: string): string {
  if (!IMAGE_REF.test(imageRef) || imageRef.startsWith('-')) throw new Refusal(400, 'The image reference is not safe to put in a command');
  return command.replaceAll('{{image}}', imageRef);
}

/**
 * Digest of what the build reads besides the commit: a retry that changes the Dockerfile or context path must not
 * reuse an image built from the old recipe, even at the same commit.
 */
export const recipeDigest = (
  dockerfile: string = DEFAULT_DOCKERFILE, context: string = DEFAULT_CONTEXT,
  { target = null, platforms = null, includeVersionArg = true }: Partial<Pick<ReleaseRequest, 'target' | 'platforms' | 'includeVersionArg'>> = {},
): string => {
  // only a recipe that uses them hashes them, so images built before they existed keep the digest they were labelled with
  const extras = target === null && platforms === null && includeVersionArg ? [] : [target, platforms, includeVersionArg];
  return createHash('sha256').update(JSON.stringify([dockerfile, context, ...extras])).digest('hex').slice(0, 24);
};

/**
 * The job id: the same project, key, phase, commit and build recipe (registry, image, version, Dockerfile, context,
 * stage, platforms, tags, image id and verify command) always name the same job, so a retry whose recipe changed builds afresh instead of attaching to a stale success.
 * A JSON array keeps the fields unambiguous whatever characters they hold.
 */
export const releaseJobId = (
  projectId: string,
  request: Pick<ReleaseRequest, 'idempotencyKey' | 'phase' | 'commitId' | 'registry' | 'image' | 'version'>
    & Partial<Pick<ReleaseRequest, 'dockerfile' | 'context' | 'imageId' | 'tags' | 'includeVersionArg' | 'target' | 'platforms' | 'verifyCommand' | 'pruneOldTags'>>,
): string =>
  createHash('sha256')
    .update(JSON.stringify([
      projectId, request.idempotencyKey, request.phase, request.commitId, request.registry, request.image, request.version,
      request.dockerfile ?? DEFAULT_DOCKERFILE, request.context ?? DEFAULT_CONTEXT,
      request.imageId ?? DEFAULT_IMAGE_ID, request.tags ?? [request.version, LATEST], request.includeVersionArg ?? true, request.target ?? null, request.platforms ?? null,
      request.verifyCommand ?? null, request.pruneOldTags ?? request.includeVersionArg ?? true,
    ]))
    .digest('hex')
    .slice(0, 24);

type Semver = readonly [number, number, number, readonly string[]];

function semverOf(tag: string): Semver | null {
  const m = SEMVER.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? m[4].split('.') : []] : null;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length; // a release outranks its prereleases
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? '', b[i] ?? ''];
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** Semver order of two parsed versions: negative when `a` is older. */
function compareSemver(a: Semver, b: Semver): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || comparePre(a[3], b[3]);
}

/** Of `tags`, the semver ones to remove so only the newest `keep` remain, `current` always among those kept. */
export function tagsToRemove(tags: readonly string[], current: string, keep: number = KEEP_VERSIONS): string[] {
  const versions = [...new Set(tags)].flatMap((tag) => {
    const parsed = semverOf(tag);
    return parsed ? [{ tag, parsed }] : [];
  });
  versions.sort((a, b) => compareSemver(b.parsed, a.parsed));
  const kept = new Set([current, ...versions.filter((v) => v.tag !== current).slice(0, keep - 1).map((v) => v.tag)]);
  return versions.filter((v) => !kept.has(v.tag)).map((v) => v.tag);
}

const changed = (ref: string): string => `${ref} is no longer the image built for this release. Press Retry to build it again`;

const baseOf = (request: ReleaseRequest): string => `${request.registry}/${request.image}`;

/** The image a verify and a digest read are about, and the one a skipped build is recognised by: the first tag. */
const primaryRefOf = (request: ReleaseRequest): string => `${baseOf(request)}:${request.tags[0]!}`;

/** The workspace a build or verify job reads: its source tree and, inside it, the vetted Dockerfile and context. */
interface Workspace {
  readonly dir: string;
  readonly dockerfile: string;
  readonly context: string;
}

/** The refusal for a source that could not be copied out; what git or tar said goes to the log. */
function notCopied(step: string, output: string): Refusal {
  console.error(`relay-docker: could not ${step} the release's source: ${output.trim().slice(-500)}`);
  return new Refusal(400, NOT_COPIED);
}

/** At start-up: removes the source folders a killed process could not clean up. Answers how many it removed. */
export async function sweepReleaseSources(dir: string = tmpdir()): Promise<number> {
  const stale = (await readdir(dir)).filter((name) => name.startsWith(SOURCE_PREFIX));
  await Promise.all(stale.map((name) => rm(join(dir, name), { recursive: true, force: true })));
  return stale.length;
}

export class ReleaseJobs {
  /** Jobs in least- to most-recently used order. */
  private readonly jobs = new Map<string, Job>();
  /** Running jobs' whole lives (command, source and credentials folder removal included), for `shutdown` to wait on. */
  private readonly lives = new Set<Promise<void>>();
  /** The release being prepared, by project: at most one, held from before its first await until its source is cleaned up. */
  private readonly reservations = new Map<string, Reservation>();
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly deps: ReleaseJobDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Starts the job `body` names, or attaches to it when it is already running, being prepared or has succeeded. A failed
   * or cancelled job with the same id runs again, and so does a succeeded build (see `admit`). Refused with 409 while another release job of the same project is
   * running or being prepared. `auth` is used by this run's Docker commands only, through a private `DOCKER_CONFIG`; the
   * job never holds it. A `verify` job runs the owner's own command, so it refuses `auth` outright rather than ignore it.
   * `commands` runs a newly started job instead of the service's own.
   */
  async start(projectId: string, body: Record<string, unknown>, auth?: RegistryAuth, commands: JobCommands = this.deps): Promise<{ status: 200 | 202; job: ReleaseJobView }> {
    if (this.stopped) throw new Refusal(409, 'The release service is shutting down');
    const request = releaseRequestOf(body);
    if (request.phase === 'verify' && auth !== undefined) throw new Refusal(400, 'A verify job never takes registry credentials');
    const checkout = checkoutOf(this.deps.projectPath, projectId);
    const id = releaseJobId(projectId, request);
    const pending = this.reservations.get(projectId);
    if (pending) {
      if (pending.id !== id) throw new Refusal(409, BUSY);
      return { status: 200, job: await pending.ready };
    }
    const attached = this.admit(projectId, id);
    if (attached) return attached;
    // Reserved before the first await, so a second start or a shutdown sees this preparation however long it takes.
    const reservation = { id, ready: this.prepare(projectId, id, request, checkout, auth, commands) };
    this.reservations.set(projectId, reservation);
    const clear = (): void => {
      if (this.reservations.get(projectId) === reservation) this.reservations.delete(projectId);
    };
    reservation.ready.then(clear, clear);
    return { status: 202, job: await reservation.ready };
  }

  /**
   * Prepares the source and launches the job. Settles only once a source that was not handed to the job is gone, which
   * is what `shutdown` waits on. A start that finds the service stopped meanwhile launches nothing.
   */
  private async prepare(projectId: string, id: string, request: ReleaseRequest, checkout: string, auth: RegistryAuth | undefined, commands: JobCommands): Promise<ReleaseJobView> {
    let source: BuildSource | null = null;
    try {
      if (request.phase !== 'push') source = await this.sourceOf(projectId, checkout, request);
      if (this.stopped) throw new Refusal(409, 'The release service is shutting down');
      const workspace = source && { dir: source.dir, dockerfile: insideCheckout(source.dir, request.dockerfile), context: contextInsideCheckout(source.dir, request.context) };
      const launched = this.launch(projectId, id, request, workspace, source, auth, commands);
      source = null; // the job's life releases it now
      return launched;
    } finally {
      await source?.release();
    }
  }

  /**
   * The running or succeeded job `id` to attach to, nothing when the job may start; 409 while another of the project's
   * jobs runs. A succeeded build is never attached to: another release may have moved its shared tags since, and running
   * it again re-points them, skipping the build itself while the image is still there.
   */
  private admit(projectId: string, id: string): { status: 200; job: ReleaseJobView } | undefined {
    const existing = this.jobs.get(id);
    const attachable = existing?.view.state === 'running' || (existing?.view.state === 'succeeded' && existing.view.phase !== 'build');
    if (existing && attachable && existing.view.projectId === projectId) {
      this.touch(id);
      return { status: 200, job: this.viewOf(existing) };
    }
    const busy = [...this.jobs.values()].find((job) => job.view.projectId === projectId && job.view.state === 'running');
    if (busy) throw new Refusal(409, BUSY);
    return undefined;
  }

  /**
   * The tree a build reads: the vetted worktree whose `HEAD` is the commit (400 otherwise), or, with none given, a temp
   * `git archive` of the commit, so uncommitted or untracked files in the project's own checkout never reach the build.
   * The mount of the projects folder is read-only, so the archive goes to the sidecar's own temp dir.
   */
  private async sourceOf(projectId: string, checkout: string, request: ReleaseRequest): Promise<BuildSource> {
    const { run, worktreesRoot, projectPath } = this.deps;
    if (request.worktreePath !== null) {
      const dir = await worktreeOf(projectPath, worktreesRoot, projectId, request.worktreePath, run);
      const head = await run('git', ['-C', dir, 'rev-parse', 'HEAD'], QUERY_MS);
      if (head.code !== 0 || !head.output.trim().startsWith(request.commitId)) throw new Refusal(400, 'The copy of the code prepared for this build no longer matches the release. Press Retry');
      return { dir, release: async () => undefined };
    }
    const parent = await mkdtemp(join(tmpdir(), SOURCE_PREFIX));
    const release = (): Promise<void> => rm(parent, { recursive: true, force: true });
    try {
      const dir = join(parent, 'src');
      const tar = join(parent, 'src.tar');
      const archived = await run('git', ['-C', checkout, 'archive', '--format=tar', '-o', tar, request.commitId], GIT_MS);
      if (archived.code !== 0) throw notCopied('archive', archived.output);
      await mkdir(dir);
      const unpacked = await run('tar', ['-xf', tar, '-C', dir], GIT_MS);
      if (unpacked.code !== 0) throw notCopied('unpack', unpacked.output);
      // the tree is all a build reads: the archive would otherwise hold a second copy of the repository until the job ends
      await rm(tar, { force: true });
      return { dir, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  private launch(
    projectId: string, id: string, request: ReleaseRequest, workspace: Workspace | null,
    source: BuildSource | null, auth: RegistryAuth | undefined, commands: JobCommands,
  ): ReleaseJobView {
    const job: Job = {
      view: {
        id, projectId, phase: request.phase, state: 'running', image: primaryRefOf(request), version: request.version,
        commitId: request.commitId, idempotencyKey: request.idempotencyKey, skipped: false, digest: null, message: null, output: '',
        startedAt: this.now(), finishedAt: null,
      },
      request, commands, cancelled: false, current: null, log: '', scrub: (text) => redactSecret(text, auth),
    };
    this.jobs.delete(id);
    this.jobs.set(id, job);
    this.evict();
    // the source is released out here, so it goes however `withDockerConfig` itself ends (its folder failing to be made too)
    const life = withDockerConfig(request.registry, auth, (extraEnv) => this.execute(job, workspace, extraEnv))
      .finally(() => source?.release())
      .then(
        (done) => this.finish(job, job.cancelled ? 'cancelled' : 'succeeded', done),
        (error: unknown) => this.finish(job, job.cancelled ? 'cancelled' : 'failed', { message: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => this.lives.delete(life));
    this.lives.add(life);
    return this.viewOf(job);
  }

  /** The project's job, refused when the id is malformed or names none of its jobs. */
  get(projectId: string, jobId: string): ReleaseJobView {
    return this.viewOf(this.own(projectId, jobId));
  }

  /** Stops a running job (`SIGTERM` to its command); a finished job is answered as it is. */
  cancel(projectId: string, jobId: string): ReleaseJobView {
    const job = this.own(projectId, jobId);
    if (job.view.state === 'running') {
      job.cancelled = true;
      job.current?.cancel();
    }
    return this.viewOf(job);
  }

  /** Refuses new jobs, cancels every running one and waits for preparations and jobs to have removed their sources and credentials. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const job of this.jobs.values()) {
      if (job.view.state !== 'running') continue;
      job.cancelled = true;
      job.current?.cancel();
    }
    // A preparation in flight launches nothing now (`prepare` rechecks `stopped`); it settles once its source is removed.
    const preparations = [...this.reservations.values()].map((reservation) => reservation.ready);
    await Promise.allSettled([...preparations, ...this.lives]);
  }

  private own(projectId: string, jobId: string): Job {
    if (!isValidProjectId(projectId)) throw new Refusal(400, 'Malformed project id');
    if (!JOB_ID.test(jobId)) throw new Refusal(400, 'Malformed job id');
    const job = this.jobs.get(jobId);
    if (!job || job.view.projectId !== projectId) throw new Refusal(404, `No release job ${jobId}`);
    this.touch(jobId);
    return job;
  }

  /** The job, marked most recently used. */
  private touch(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job) {
      this.jobs.delete(id);
      this.jobs.set(id, job);
    }
    return job;
  }

  /** Drops the least recently used finished jobs past the job cap (`maxJobs`, default `MAX_JOBS`); a running job is never dropped. */
  private evict(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= (this.deps.maxJobs ?? MAX_JOBS)) return;
      if (job.view.state !== 'running') this.jobs.delete(id);
    }
  }

  private viewOf(job: Job): ReleaseJobView {
    if (job.view.state !== 'running') return job.view;
    return { ...job.view, output: this.tailOf(job, job.current?.tail() ?? '') };
  }

  private tailOf(job: Job, more: string): string {
    return trimTailBytes(Buffer.from(job.scrub(`${job.log}${more}`), 'utf8'), TAIL_BYTES).toString('utf8');
  }

  private finish(job: Job, state: JobState, done: { skipped?: boolean; digest?: string | null; message?: string }): void {
    job.current = null;
    job.view = {
      ...job.view, state, skipped: done.skipped ?? false, digest: done.digest ?? null,
      message: state === 'cancelled' ? 'Cancelled' : (done.message === undefined ? null : job.scrub(done.message)),
      output: this.tailOf(job, ''), finishedAt: this.now(),
    };
    job.scrub = (text) => text;
    this.evict();
  }

  private async execute(job: Job, workspace: Workspace | null, env: Readonly<Record<string, string>>): Promise<{ skipped?: boolean; digest?: string | null }> {
    if (workspace === null) return this.push(job, env);
    return job.request.phase === 'verify' ? this.verify(job, workspace.dir) : this.build(job, workspace, env);
  }

  /** Runs one long command as the job's current step, failing the job on a non-zero exit. */
  private async step(job: Job, command: StepCommand): Promise<void> {
    if (job.cancelled) throw new Error('Cancelled');
    const { cmd, args, label, failure, ...options } = command;
    const running = job.commands.spawn(cmd, args, options);
    job.current = running;
    const result = await running.done;
    job.current = null;
    job.log = this.tailOf(job, result.output);
    if (result.cancelled || job.cancelled) throw new Error('Cancelled');
    if (result.timedOut) throw new Error(tookTooLong(label, options.timeoutMs));
    if (result.code !== 0) throw new Error(dockerTrouble(result.output)?.kind === 'unreachable' ? 'Docker isn’t running, or Relay can’t reach it' : failure(result.code));
  }

  private docker(args: readonly string[], timeoutMs: number, extraEnv: Readonly<Record<string, string>>): StepCommand {
    const [label, failure] = args[0] === 'push' ? ['Sending the image to the registry', 'Sending the image to the registry failed'] : ['Building the image', 'The image build failed'];
    return { cmd: 'docker', args, label, failure: () => failure, timeoutMs, extraEnv };
  }

  /** The local image's labels, or null when there is no such image. */
  private async labelsOf({ commands }: Job, image: string): Promise<Record<string, string> | null> {
    const { code, output } = await commands.run('docker', ['image', 'inspect', '--format', '{{json .Config.Labels}}', image], QUERY_MS);
    if (code !== 0) return null;
    try {
      const labels = JSON.parse(output.trim()) as unknown;
      return typeof labels === 'object' && labels !== null ? (labels as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  /** The local image's ID, or null when there is no such image. */
  private async idOf({ commands }: Job, image: string): Promise<string | null> {
    const { code, output } = await commands.run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], QUERY_MS);
    return code === 0 ? output.trim() || null : null;
  }

  private matches(labels: Record<string, string> | null, request: ReleaseRequest): boolean {
    return labels?.[KEY_LABEL] === request.idempotencyKey && labels[COMMIT_LABEL] === request.commitId && labels[RECIPE_LABEL] === recipeDigest(request.dockerfile, request.context, request);
  }

  private async build(job: Job, paths: Workspace, env: Readonly<Record<string, string>>): Promise<{ skipped: boolean }> {
    const { request } = job;
    const base = baseOf(request);
    const [primary = '', ...others] = request.tags;
    if (this.matches(await this.labelsOf(job, `${base}:${primary}`), request)) {
      // A later release may have moved the other tags (`latest`) since; re-point them at this image (cheap, idempotent).
      for (const tag of others) {
        const tagged = await job.commands.run('docker', ['tag', `${base}:${primary}`, `${base}:${tag}`], QUERY_MS);
        if (tagged.code !== 0) throw new Error('Docker couldn’t label the image it had already built');
      }
      return { skipped: true };
    }
    // a fixed-tag image has no `latest` to borrow layers from: its own first tag is the previous build
    const cacheTag = request.tags.includes(LATEST) ? LATEST : primary;
    await this.step(job, this.docker([
      'build', '-f', paths.dockerfile,
      ...(request.includeVersionArg ? ['--build-arg', `RELAY_VERSION=${request.version}`] : []),
      '--build-arg', 'BUILDKIT_INLINE_CACHE=1',
      '--cache-from', `${base}:${cacheTag}`,
      '--label', `${KEY_LABEL}=${request.idempotencyKey}`,
      '--label', `${COMMIT_LABEL}=${request.commitId}`,
      '--label', `${RECIPE_LABEL}=${recipeDigest(request.dockerfile, request.context, request)}`,
      ...(request.target === null ? [] : ['--target', request.target]),
      ...(request.platforms === null ? [] : ['--platform', request.platforms.join(',')]),
      ...request.tags.flatMap((tag) => ['-t', `${base}:${tag}`]),
      paths.context,
    ], BUILD_MS, { ...env, DOCKER_BUILDKIT: '1' }));
    return { skipped: false };
  }

  /**
   * Runs the owner's command against the built image, in the build's source tree. It holds no registry credential:
   * `DOCKER_CONFIG` is withheld even from an environment that carries one, and so is `NODE_ENV`, which would bend the
   * project's own tooling.
   */
  private async verify(job: Job, dir: string): Promise<Record<string, never>> {
    const { request } = job;
    const image = primaryRefOf(request);
    if (!this.matches(await this.labelsOf(job, image), request)) throw new Error(changed(image));
    await this.step(job, {
      cmd: 'sh', args: ['-c', expandVerifyCommand(request.verifyCommand!, image)], label: 'Your verify command', failure: (code) => `Your verify command failed (exit code ${code})`, timeoutMs: VERIFY_MS, cwd: dir,
      omitEnv: ['DOCKER_CONFIG', 'NODE_ENV'],
      extraEnv: {
        RELAY_BUILT_IMAGE: image, RELAY_RELEASE_VERSION: request.version, RELAY_RELEASE_COMMIT: request.commitId, RELAY_IMAGE_ID: request.imageId,
      },
    });
    return {};
  }

  private async push(job: Job, env: Readonly<Record<string, string>>): Promise<{ digest: string | null }> {
    const { request } = job;
    const base = baseOf(request);
    const image = primaryRefOf(request);
    if (!this.matches(await this.labelsOf(job, image), request)) throw new Error(changed(image));
    const id = await this.idOf(job, image);
    const requireSameImage = async (ref: string): Promise<void> => {
      if (id === null || (await this.idOf(job, ref)) !== id) throw new Error(changed(ref));
    };
    // Another build may have moved a shared tag (`latest`) since: every tag must still name the verified image before any
    // is pushed, and again right before its own push, as the pushes before it can take minutes.
    const refs = request.tags.map((tag) => `${base}:${tag}`);
    for (const ref of refs) await requireSameImage(ref);
    for (const ref of refs) {
      await requireSameImage(ref);
      await this.step(job, this.docker(['push', ref], PUSH_MS, env));
    }
    const digest = await this.digestOf(job, image);
    if (request.pruneOldTags) await this.cleanUp(job, base);
    return { digest };
  }

  private async digestOf({ commands, request: { registry, image: name } }: Job, image: string): Promise<string | null> {
    const { code, output } = await commands.run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', image], QUERY_MS);
    if (code !== 0) return null;
    try {
      const digests = JSON.parse(output.trim()) as unknown;
      return Array.isArray(digests) ? ((digests as unknown[]).find((d): d is string => typeof d === 'string' && matchesRepoDigest(d, registry, name)) ?? null) : null;
    } catch {
      return null;
    }
  }

  /**
   * Best effort: removes this repository's semver tags but the newest three (the one just pushed always kept). A tag built
   * for this release's own key stays too: a fixed-tag image of the same repository may be built and not yet pushed.
   */
  private async cleanUp(job: Job, base: string): Promise<void> {
    const { commands, request } = job;
    try {
      const { code, output } = await commands.run('docker', ['image', 'ls', '--format', '{{.Tag}}', base], QUERY_MS);
      if (code !== 0) return;
      for (const tag of tagsToRemove(output.split('\n').map((line) => line.trim()), request.tags[0]!)) {
        if ((await this.labelsOf(job, `${base}:${tag}`))?.[KEY_LABEL] === request.idempotencyKey) continue;
        await commands.run('docker', ['rmi', `${base}:${tag}`], QUERY_MS);
      }
    } catch {
      // Best-effort cleanup never fails a completed push.
    }
  }
}
