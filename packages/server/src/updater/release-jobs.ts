// Release images built and pushed for the Relay server, which has no Docker socket: keyed, single-flight async jobs.
// A job is `build` (the project's Dockerfile, from its own checkout, tagged `<registry>/<image>:<version>` and `:latest`)
// or `push` (both tags to the local registry, the pushed digest read back, older semver tags removed but the newest 3).
// Its id is a hash of what it is for, so asking again attaches to it; images carry `relay.release.key` and
// `relay.release.commit` labels, so a build already done (even before this sidecar restarted) is not done again.
// Only `node:*` modules may be imported here.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TAIL_BYTES, trimTailBytes, type RunCommand, type SpawnCommand, type SpawnedCommand } from './commands';
import { matchesRepoDigest, redactSecret, withDockerConfig, type RegistryAuth } from './registry';
import { checkoutOf, contextInsideCheckout, insideCheckout, isValidProjectId, Refusal, worktreeOf, type ProjectPath, type WorktreesRoot } from './workspace';

type Phase = 'build' | 'push';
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
}

interface Job {
  view: ReleaseJobView;
  readonly request: ReleaseRequest;
  cancelled: boolean;
  current: SpawnedCommand | null;
  log: string;
  /** Scrubs the request's credentials from text; the credentials themselves are never kept, and this is reset when the job ends. */
  scrub: (text: string) => string;
}

export interface ReleaseJobDeps {
  /** Short Docker queries (`image inspect`, `image ls`, `rmi`). */
  readonly run: RunCommand;
  /** The long, cancellable `build` and `push`. */
  readonly spawn: SpawnCommand;
  readonly projectPath: ProjectPath;
  readonly worktreesRoot: WorktreesRoot;
  readonly now?: () => number;
}

/** The tree a build reads, and how to drop it once the job is over. */
interface BuildSource {
  readonly dir: string;
  release(): Promise<void>;
}

export const MAX_JOBS = 64;
const KEEP_VERSIONS = 3;
const BUILD_MS = 30 * 60_000;
const PUSH_MS = 15 * 60_000;
const QUERY_MS = 30_000;
const GIT_MS = 120_000;
const KEY_LABEL = 'relay.release.key';
const COMMIT_LABEL = 'relay.release.commit';
const RECIPE_LABEL = 'relay.release.recipe';
const DEFAULT_DOCKERFILE = 'Dockerfile';
const DEFAULT_CONTEXT = '.';

// Every value below ends up as a Docker argument: none may start with `-`, and none may hold a space or `=`.
const REGISTRY = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::[1-9][0-9]{0,4})?$/;
const IMAGE_PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE = new RegExp(`^${IMAGE_PART}(?:/${IMAGE_PART})*$`);
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const JOB_ID = /^[0-9a-f]{24}$/;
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

/** The request, every field checked; any field that could be read as a Docker flag or is malformed is a 400. */
function releaseRequestOf(body: Record<string, unknown>): ReleaseRequest {
  const phase = body['phase'];
  if (phase !== 'build' && phase !== 'push') throw new Refusal(400, 'phase must be build or push');
  return {
    phase,
    registry: registryField(body),
    image: field(body, 'image', IMAGE, 200),
    version: field(body, 'version', SEMVER, 128),
    commitId: field(body, 'commitId', COMMIT, 64),
    idempotencyKey: field(body, 'idempotencyKey', IDEMPOTENCY_KEY, 128),
    dockerfile: optionalPath(body, 'dockerfile', DEFAULT_DOCKERFILE),
    context: optionalPath(body, 'context', DEFAULT_CONTEXT),
    worktreePath: body['worktreePath'] === undefined ? null : field(body, 'worktreePath', PATH_ARG, 1024),
  };
}

/**
 * Digest of what the build reads besides the commit: a retry that changes the Dockerfile or context path must not
 * reuse an image built from the old recipe, even at the same commit.
 */
export const recipeDigest = (dockerfile: string = DEFAULT_DOCKERFILE, context: string = DEFAULT_CONTEXT): string =>
  createHash('sha256').update(JSON.stringify([dockerfile, context])).digest('hex').slice(0, 24);

/**
 * The job id: the same project, key, phase, commit and build recipe (registry, image, version, Dockerfile, context)
 * always name the same job, so a retry whose recipe changed builds afresh instead of attaching to a stale success.
 * A JSON array keeps the fields unambiguous whatever characters they hold.
 */
export const releaseJobId = (
  projectId: string,
  request: Pick<ReleaseRequest, 'idempotencyKey' | 'phase' | 'commitId' | 'registry' | 'image' | 'version'> & Partial<Pick<ReleaseRequest, 'dockerfile' | 'context'>>,
): string =>
  createHash('sha256')
    .update(JSON.stringify([
      projectId, request.idempotencyKey, request.phase, request.commitId, request.registry, request.image, request.version,
      request.dockerfile ?? DEFAULT_DOCKERFILE, request.context ?? DEFAULT_CONTEXT,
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

const baseOf = (request: ReleaseRequest): string => `${request.registry}/${request.image}`;

export class ReleaseJobs {
  /** Jobs in least- to most-recently used order. */
  private readonly jobs = new Map<string, Job>();
  private readonly now: () => number;

  constructor(private readonly deps: ReleaseJobDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Starts the job `body` names, or attaches to it when it is already running or has succeeded. A failed or cancelled
   * job with the same id runs again. Refused with 409 while another release job of the same project is running.
   * `auth` is used by this run's Docker commands only, through a private `DOCKER_CONFIG`; the job never holds it.
   */
  async start(projectId: string, body: Record<string, unknown>, auth?: RegistryAuth): Promise<{ status: 200 | 202; job: ReleaseJobView }> {
    const request = releaseRequestOf(body);
    const checkout = checkoutOf(this.deps.projectPath, projectId);
    const id = releaseJobId(projectId, request);
    const attached = this.admit(projectId, id);
    if (attached) return attached;
    const source = request.phase === 'build' ? await this.sourceOf(projectId, checkout, request) : null;
    let launched = false;
    try {
      // The source took awaits to prepare: another start may have got in meanwhile.
      const raced = this.admit(projectId, id);
      if (raced) return raced;
      const paths = source && { dockerfile: insideCheckout(source.dir, request.dockerfile), context: contextInsideCheckout(source.dir, request.context) };
      const started = this.launch(projectId, id, request, paths, source, auth);
      launched = true;
      return started;
    } finally {
      if (!launched) await source?.release();
    }
  }

  /** The running or succeeded job `id` to attach to, nothing when the job may start; 409 while another of the project's jobs runs. */
  private admit(projectId: string, id: string): { status: 200; job: ReleaseJobView } | undefined {
    const existing = this.jobs.get(id);
    if (existing && existing.view.projectId === projectId && existing.view.state !== 'failed' && existing.view.state !== 'cancelled') {
      this.touch(id);
      return { status: 200, job: this.viewOf(existing) };
    }
    const busy = [...this.jobs.values()].find((job) => job.view.projectId === projectId && job.view.state === 'running');
    if (busy) throw new Refusal(409, `Release job ${busy.view.id} (${busy.view.phase} ${busy.view.version}) is already running for this project`);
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
      if (head.code !== 0 || !head.output.trim().startsWith(request.commitId)) throw new Refusal(400, `The worktree is not at commit ${request.commitId}`);
      return { dir, release: async () => undefined };
    }
    const parent = await mkdtemp(join(tmpdir(), 'relay-release-'));
    const release = (): Promise<void> => rm(parent, { recursive: true, force: true });
    try {
      const dir = join(parent, 'src');
      const tar = join(parent, 'src.tar');
      const archived = await run('git', ['-C', checkout, 'archive', '--format=tar', '-o', tar, request.commitId], GIT_MS);
      if (archived.code !== 0) throw new Refusal(400, `Commit ${request.commitId} could not be archived`);
      await mkdir(dir);
      const unpacked = await run('tar', ['-xf', tar, '-C', dir], GIT_MS);
      if (unpacked.code !== 0) throw new Refusal(400, `Commit ${request.commitId} could not be unpacked`);
      return { dir, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  private launch(
    projectId: string, id: string, request: ReleaseRequest, paths: { dockerfile: string; context: string } | null,
    source: BuildSource | null, auth: RegistryAuth | undefined,
  ): { status: 202; job: ReleaseJobView } {
    const job: Job = {
      view: {
        id, projectId, phase: request.phase, state: 'running', image: `${baseOf(request)}:${request.version}`, version: request.version,
        commitId: request.commitId, idempotencyKey: request.idempotencyKey, skipped: false, digest: null, message: null, output: '',
        startedAt: this.now(), finishedAt: null,
      },
      request, cancelled: false, current: null, log: '', scrub: (text) => redactSecret(text, auth),
    };
    this.jobs.delete(id);
    this.jobs.set(id, job);
    this.evict();
    void withDockerConfig(request.registry, auth, async (extraEnv) => {
      try {
        return await this.execute(job, paths, extraEnv);
      } finally {
        await source?.release();
      }
    }).then(
      (done) => this.finish(job, job.cancelled ? 'cancelled' : 'succeeded', done),
      (error: unknown) => this.finish(job, job.cancelled ? 'cancelled' : 'failed', { message: error instanceof Error ? error.message : String(error) }),
    );
    return { status: 202, job: this.viewOf(job) };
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

  /** Drops the least recently used finished jobs past `MAX_JOBS`; a running job is never dropped. */
  private evict(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_JOBS) return;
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

  private async execute(job: Job, paths: { dockerfile: string; context: string } | null, env: Readonly<Record<string, string>>): Promise<{ skipped?: boolean; digest?: string | null }> {
    return paths ? this.build(job, paths, env) : this.push(job, env);
  }

  /** Runs one long command as the job's current step, failing the job on a non-zero exit. */
  private async step(job: Job, args: readonly string[], timeoutMs: number, extraEnv: Readonly<Record<string, string>>): Promise<void> {
    if (job.cancelled) throw new Error('Cancelled');
    const command = this.deps.spawn('docker', args, { timeoutMs, extraEnv });
    job.current = command;
    const result = await command.done;
    job.current = null;
    job.log = this.tailOf(job, result.output);
    if (result.cancelled || job.cancelled) throw new Error('Cancelled');
    if (result.timedOut) throw new Error(`docker ${args[0]} timed out`);
    if (result.code !== 0) throw new Error(`docker ${args[0]} failed (${result.code})`);
  }

  /** The local image's labels, or null when there is no such image. */
  private async labelsOf(image: string): Promise<Record<string, string> | null> {
    const { code, output } = await this.deps.run('docker', ['image', 'inspect', '--format', '{{json .Config.Labels}}', image], QUERY_MS);
    if (code !== 0) return null;
    try {
      const labels = JSON.parse(output.trim()) as unknown;
      return typeof labels === 'object' && labels !== null ? (labels as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private matches(labels: Record<string, string> | null, request: ReleaseRequest): boolean {
    return labels?.[KEY_LABEL] === request.idempotencyKey && labels[COMMIT_LABEL] === request.commitId && labels[RECIPE_LABEL] === recipeDigest(request.dockerfile, request.context);
  }

  private async build(job: Job, paths: { dockerfile: string; context: string }, env: Readonly<Record<string, string>>): Promise<{ skipped: boolean }> {
    const { request } = job;
    const base = baseOf(request);
    if (this.matches(await this.labelsOf(`${base}:${request.version}`), request)) {
      // A later release may have moved :latest since; re-point it at this version (cheap, idempotent).
      const tagged = await this.deps.run('docker', ['tag', `${base}:${request.version}`, `${base}:latest`], QUERY_MS);
      if (tagged.code !== 0) throw new Error(`docker tag failed (${tagged.code})`);
      return { skipped: true };
    }
    await this.step(job, [
      'build', '-f', paths.dockerfile,
      '--build-arg', `RELAY_VERSION=${request.version}`,
      '--build-arg', 'BUILDKIT_INLINE_CACHE=1',
      '--cache-from', `${base}:latest`,
      '--label', `${KEY_LABEL}=${request.idempotencyKey}`,
      '--label', `${COMMIT_LABEL}=${request.commitId}`,
      '--label', `${RECIPE_LABEL}=${recipeDigest(request.dockerfile, request.context)}`,
      '-t', `${base}:${request.version}`,
      '-t', `${base}:latest`,
      paths.context,
    ], BUILD_MS, { ...env, DOCKER_BUILDKIT: '1' });
    return { skipped: false };
  }

  private async push(job: Job, env: Readonly<Record<string, string>>): Promise<{ digest: string | null }> {
    const { request } = job;
    const base = baseOf(request);
    const image = `${base}:${request.version}`;
    if (!this.matches(await this.labelsOf(image), request)) throw new Error(`${image} is not the image built for this release; build it first`);
    await this.step(job, ['push', image], PUSH_MS, env);
    await this.step(job, ['push', `${base}:latest`], PUSH_MS, env);
    const digest = await this.digestOf(image, request);
    await this.cleanUp(base, request.version);
    return { digest };
  }

  private async digestOf(image: string, { registry, image: name }: ReleaseRequest): Promise<string | null> {
    const { code, output } = await this.deps.run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', image], QUERY_MS);
    if (code !== 0) return null;
    try {
      const digests = JSON.parse(output.trim()) as unknown;
      return Array.isArray(digests) ? ((digests as unknown[]).find((d): d is string => typeof d === 'string' && matchesRepoDigest(d, registry, name)) ?? null) : null;
    } catch {
      return null;
    }
  }

  /** Best effort: removes this repository's semver tags but the newest three (the one just pushed always kept). */
  private async cleanUp(base: string, current: string): Promise<void> {
    try {
      const { code, output } = await this.deps.run('docker', ['image', 'ls', '--format', '{{.Tag}}', base], QUERY_MS);
      if (code !== 0) return;
      for (const tag of tagsToRemove(output.split('\n').map((line) => line.trim()), current)) {
        await this.deps.run('docker', ['rmi', `${base}:${tag}`], QUERY_MS);
      }
    } catch {
      // Best-effort cleanup never fails a completed push.
    }
  }
}
