// The server's own operations for System and Project Settings. `UpdaterClient` asks the `relay-docker` sidecar (the
// only holder of the Docker socket) to back up, prune, update or restart, over its token-authenticated HTTP API.
// `ProjectBackups` keeps up to 20 single-file snapshots of each project's `project.db` under
// `<home>/project-backups/<projectId>/`, taken and checked by SQLite on a worker thread so the server's loop never blocks.
import type { ReleaseJobOutput } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { TRANSCRIBER_COMMANDS } from '../http/media';
import type { RegistryScheme } from '../updater/registry';
import { CodedError } from '../ws/project-served';

/** What the server needs of the sidecar's `/status`. */
export interface UpdaterStatus {
  readonly image: string;
  readonly latestDigest: string | null;
  /** The release the registry's newest image was built as (`RELAY_VERSION`), when it says. */
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly busy: boolean;
}

export interface UpdaterOptions {
  /** The sidecar's base URL (`RELAY_DOCKER_URL`). */
  readonly baseUrl: string;
  /** Its `X-Docker-Token` (`RELAY_DOCKER_TOKEN`); empty when Relay runs without the sidecar. */
  readonly token: string;
  readonly now: () => number;
  /** How long a status answer is reused (ms); defaults to 10 s. */
  readonly statusTtlMs?: number;
}

/** A registry credential, sent to the sidecar for one request and never kept here. */
export interface RegistryCredentials {
  readonly username: string;
  readonly password: string;
}

/** A registry connection's credentials and the scheme it was saved and tested with (absent: `auto`). */
export interface RegistryAccess {
  readonly auth: RegistryCredentials;
  readonly scheme?: RegistryScheme;
}

/** Where Relay's own image is read and pulled from (`host[:port]`), with the credential that reaches it. */
export interface UpdateSource {
  readonly registry: string;
  readonly auth: RegistryCredentials;
  /** How the registry is reached, as the connection was saved and tested with; the sidecar defaults to `auto`. */
  readonly scheme?: RegistryScheme;
}

const STATUS_TTL_MS = 10_000;
const BUSY_STATUS_TTL_MS = 2_000;
const STATUS_MS = 5_000;
const BACKUP_MS = 60_000;
const PRUNE_MS = 120_000;
const START_MS = 10_000;
const RELEASE_JOB_MS = 15_000;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Most distinct sources whose status is remembered at once; a host normally has one update connection. */
const STATUS_KEYS_MAX = 4;

/** A cache key for `source` (registry, scheme and credential) that never holds the plaintext credential: '' without one, else a SHA-256 of it. */
const statusKeyOf = (source?: UpdateSource): string =>
  source === undefined ? '' : createHash('sha256').update(`${source.registry}\0${source.scheme ?? ''}\0${source.auth.username}\0${source.auth.password}`).digest('hex');

/**
 * The `relay-docker` sidecar, asked over HTTP. Its status is read at most once per `statusTtlMs` (default 10 s) per
 * credential, however many ask; concurrent askers with the same credential share one request. A `busy` answer is
 * reused for at most 2 s, since it ends by itself (and may be read just before the sidecar finishes). Only answers are kept:
 * a failed read (null) is never cached, so one transient sidecar or network error does not hide updates for a whole TTL.
 */
export class UpdaterClient {
  private readonly baseUrl: string;
  private readonly cached = new Map<string, { readonly at: number; readonly value: UpdaterStatus }>();
  private readonly pending = new Map<string, Promise<UpdaterStatus | null>>();
  /** Bumped by `invalidateStatusCache`, so a read begun before it never writes its stale answer back. */
  private generation = 0;
  private readonly statusTtlMs: number;

  constructor(private readonly options: UpdaterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.statusTtlMs = options.statusTtlMs ?? STATUS_TTL_MS;
  }

  /**
   * The sidecar's status, or null when it is not configured, cannot be reached or refuses: Relay runs without it.
   * Answers read through a `source` (another or private registry) are cached apart from those read without one.
   * `fresh` skips the cache and any read in flight, for a decision that must not act on an old answer; its answer is
   * still kept for later askers.
   */
  status(source?: UpdateSource, { fresh = false }: { readonly fresh?: boolean } = {}): Promise<UpdaterStatus | null> {
    const key = statusKeyOf(source);
    if (!fresh) {
      const hit = this.cached.get(key);
      const ttl = hit?.value.busy ? Math.min(this.statusTtlMs, BUSY_STATUS_TTL_MS) : this.statusTtlMs;
      if (hit && this.options.now() - hit.at < ttl) return Promise.resolve(hit.value);
      const inFlight = this.pending.get(key);
      if (inFlight) return inFlight;
    }
    const generation = this.generation;
    const read = this.readStatus(source)
      .then((value) => {
        if (value !== null && generation === this.generation) this.remember(key, value);
        return value;
      })
      .finally(() => {
        if (this.pending.get(key) === read) this.pending.delete(key);
      });
    this.pending.set(key, read);
    return read;
  }

  /** Forgets every cached status and in-flight read, e.g. once the registry connection it was read through changed. */
  invalidateStatusCache(): void {
    this.generation++;
    this.cached.clear();
    this.pending.clear();
  }

  private remember(key: string, value: UpdaterStatus): void {
    this.cached.delete(key);
    this.cached.set(key, { at: this.options.now(), value });
    // Map keeps insertion order, so the first key is the least recently read
    if (this.cached.size > STATUS_KEYS_MAX) this.cached.delete(this.cached.keys().next().value as string);
  }

  async backup(): Promise<void> {
    await this.act('/backup', BACKUP_MS);
  }

  async dockerPrune(): Promise<void> {
    await this.act('/docker-prune', PRUNE_MS);
  }

  /** Starts an update from `source`; the sidecar answers 202 at once and replaces this container shortly after. */
  async apply(source?: UpdateSource): Promise<void> {
    await this.act('/apply', START_MS, source);
  }

  async restart(): Promise<void> {
    await this.call('POST', '/restart', START_MS);
  }

  /**
   * Starts (or, for the same `idempotencyKey`, phase and commit, attaches to) a release job building or pushing
   * `projectId`'s image. The project is a path segment the caller pins; nothing in `request` names one.
   */
  async startReleaseJob(projectId: string, request: ReleaseJobRequest): Promise<ReleaseJobOutput> {
    return releaseJobOf(await this.call('POST', `/releases/${safeSegment(projectId, 'project id')}/jobs`, RELEASE_JOB_MS, request));
  }

  async pollReleaseJob(projectId: string, jobId: string): Promise<ReleaseJobOutput> {
    return releaseJobOf(await this.call('GET', releaseJobPath(projectId, jobId), RELEASE_JOB_MS));
  }

  async cancelReleaseJob(projectId: string, jobId: string): Promise<ReleaseJobOutput> {
    return releaseJobOf(await this.call('POST', `${releaseJobPath(projectId, jobId)}/cancel`, RELEASE_JOB_MS));
  }

  /** A job that changes what `/status` says: cached answers are dropped once it ends, however it ends. */
  private async act(path: string, timeoutMs: number, json?: object): Promise<void> {
    try {
      await this.call('POST', path, timeoutMs, json);
    } finally {
      this.invalidateStatusCache();
    }
  }

  private async readStatus(source?: UpdateSource): Promise<UpdaterStatus | null> {
    if (this.options.token === '') return null;
    try {
      // credentials travel in a POST body, never a URL
      const body = (await (source === undefined ? this.call('GET', '/status', STATUS_MS) : this.call('POST', '/status', STATUS_MS, source))) as Record<string, unknown>;
      return {
        image: typeof body['image'] === 'string' ? body['image'] : '',
        latestDigest: typeof body['latestDigest'] === 'string' ? body['latestDigest'] : null,
        latestVersion: typeof body['latestVersion'] === 'string' ? body['latestVersion'] : null,
        updateAvailable: body['updateAvailable'] === true,
        busy: body['busy'] === true,
      };
    } catch {
      return null;
    }
  }

  /** One request; throws the sidecar's own message for any answer but 2xx, and a plain one when it cannot be reached. */
  private async call(method: 'GET' | 'POST', path: string, timeoutMs: number, json?: object): Promise<unknown> {
    if (this.options.token === '') throw new CodedError('failed', 'relay-docker is not configured: RELAY_DOCKER_TOKEN is not set.');
    const headers: Record<string, string> = { 'x-docker-token': this.options.token };
    if (json !== undefined) headers['content-type'] = 'application/json';
    let answer: Response;
    try {
      answer = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CodedError('failed', `relay-docker could not be reached: ${describe(error)}`);
    }
    const body = (await answer.json().catch(() => null)) as { message?: unknown } | null;
    if (answer.ok) return body ?? {};
    const message = typeof body?.message === 'string' ? body.message : `relay-docker answered ${answer.status}`;
    const code = answer.status === 409 ? 'conflict' : answer.status === 404 ? 'notFound' : answer.status === 400 ? 'invalid' : 'failed';
    throw new CodedError(code, message);
  }
}

/** What a release job is started with: the sidecar's `POST /releases/:id/jobs` body, never naming a project. */
export interface ReleaseJobRequest {
  readonly idempotencyKey: string;
  readonly phase: 'build' | 'verify' | 'push';
  readonly registry: string;
  readonly image: string;
  readonly version: string;
  readonly commitId: string;
  readonly dockerfile?: string;
  readonly context?: string;
  /** A clean worktree of the project at `commitId`; the sidecar vets it and builds from it. */
  readonly worktreePath?: string;
  /** Which of the release's images this job is for; the sidecar reads `primary` when omitted. */
  readonly imageId?: string;
  readonly tags?: readonly string[];
  readonly includeVersionArg?: boolean;
  readonly target?: string;
  readonly platforms?: readonly string[];
  /** Only for `verify`, which never carries `auth`. */
  readonly verifyCommand?: string;
  readonly pruneOldTags?: boolean;
  /** The registry's credentials, when it needs them (never on `verify`); used for this run only. */
  readonly auth?: RegistryCredentials;
}

const safeSegment = (value: string, label: string): string => {
  if (value === '' || value === '.' || value === '..') throw new CodedError('invalid', `Invalid ${label}`);
  return encodeURIComponent(value);
};

const releaseJobPath = (projectId: string, jobId: string): string =>
  `/releases/${safeSegment(projectId, 'project id')}/jobs/${safeSegment(jobId, 'release job id')}`;

const JOB_STATES = new Set<ReleaseJobOutput['status']>(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
const JOB_PHASES = new Set<ReleaseJobOutput['phase']>(['build', 'verify', 'push']);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The sidecar's `{ job }` answer as the IPC contract's `ReleaseJobOutput`; a malformed one is refused, not guessed at. */
export function releaseJobOf(body: unknown): ReleaseJobOutput {
  const job = ((body as { job?: unknown } | null)?.job ?? {}) as Record<string, unknown>;
  const { phase, state: status } = job as { phase: ReleaseJobOutput['phase']; state: ReleaseJobOutput['status'] };
  if (text(job['id']) === '' || text(job['image']) === '' || !JOB_PHASES.has(phase) || !JOB_STATES.has(status)) {
    throw new CodedError('failed', 'relay-docker answered a release job it could not describe');
  }
  const ended = status === 'failed' || status === 'cancelled';
  return {
    jobId: text(job['id']),
    phase,
    status,
    image: text(job['image']),
    digest: text(job['digest']) || null,
    outputTail: text(job['output']),
    error: ended ? text(job['message']) || null : null,
    durationMs: durationOf(job['startedAt'], job['finishedAt']),
  };
}

const durationOf = (startedAt: unknown, finishedAt: unknown): number | null =>
  typeof startedAt === 'number' && typeof finishedAt === 'number' ? Math.max(0, Math.round(finishedAt - startedAt)) : null;

/** One snapshot of a project's `project.db`. */
export interface ProjectBackup {
  readonly id: string;
  readonly at: number;
  readonly bytes: number;
}

export interface ProjectBackupsOptions {
  /** Relay's home: `projects/<id>/project.db` live, `project-backups/<id>/` the snapshots. */
  readonly home: string;
  readonly now: () => number;
}

/**
 * Swaps the restored database in: stops the project's engine (and keeps it from waking) while `install` runs, then lets
 * it wake again. The engine never opens a half-swapped database.
 */
export type SwapBarrier = (install: () => Promise<void>) => Promise<void>;

const KEEP = 20;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const STAMP = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/;
const SUFFIX = '.sqlite';
const PARTIAL = '.partial-';

const stampOf = (at: number): string => new Date(at).toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d{3})Z$/, '-$1');

function atOf(id: string): number {
  const [, y, mo, d, h, mi, s, ms] = (STAMP.exec(id) ?? []).map(Number);
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d, h, mi, s, ms);
}

type SqliteJob = { readonly op: 'snapshot'; readonly source: string; readonly target: string } | { readonly op: 'check'; readonly path: string };

/**
 * The SQLite work, on a worker thread. A snapshot opens the live database read-write (a read-only open cannot recover a
 * WAL), and `VACUUM INTO` copies it in one read transaction, so an active engine's commits are whole in it. A check
 * answers what is wrong with a database: `integrity_check` not `ok`, or any `foreign_key_check` row; null when sound.
 */
const SQLITE_WORKER = `
const { parentPort, workerData: job } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let problem = null;
try {
  const db = job.op === 'snapshot' ? new DatabaseSync(job.source) : new DatabaseSync(job.path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (job.op === 'snapshot') db.prepare('VACUUM INTO ?').run(job.target);
    else {
      const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
      if (integrity.length !== 1 || integrity[0] !== 'ok') problem = 'integrity_check: ' + integrity.join('; ');
      else {
        const orphans = db.prepare('PRAGMA foreign_key_check').all().length;
        if (orphans > 0) problem = 'foreign_key_check: ' + orphans + ' rows';
      }
    }
  } finally {
    db.close();
  }
} catch (error) {
  problem = String(error && error.message || error);
}
parentPort.postMessage(problem);
`;

function onWorker(job: SqliteJob): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQLITE_WORKER, { eval: true, workerData: job });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`SQLite worker exited with code ${code}`)));
  });
}

/** Snapshots of each project's `project.db`: newest 20 kept, one operation per project at a time. */
export class ProjectBackups {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: ProjectBackupsOptions) {}

  /** The project's snapshots, newest first. */
  async list(projectId: string): Promise<ProjectBackup[]> {
    return this.listIn(this.dirOf(projectId));
  }

  /** Takes a checked snapshot now; answers the list. */
  async create(projectId: string): Promise<ProjectBackup[]> {
    const dir = this.dirOf(projectId);
    return this.locked(projectId, async () => {
      await this.snapshot(projectId, dir);
      await this.prune(dir);
      return this.listIn(dir);
    });
  }

  /**
   * Puts snapshot `backupId` back as the project's database. A snapshot that fails its checks is refused before the
   * engine is touched; the database as it was is snapshotted once
   * the engine has stopped, so a restore can itself be undone.
   */
  async restore(projectId: string, backupId: string, swap: SwapBarrier): Promise<ProjectBackup[]> {
    const dir = this.dirOf(projectId);
    if (!STAMP.test(backupId)) throw new CodedError('invalid', `"${backupId}" is not a backup of this project.`);
    const source = join(dir, `${backupId}${SUFFIX}`);
    return this.locked(projectId, async () => {
      if (!(await stat(source).catch(() => null))?.isFile()) throw new CodedError('notFound', `Backup ${backupId} was not found.`);
      const problem = await onWorker({ op: 'check', path: source });
      if (problem !== null) throw new CodedError('invalid', `Backup ${backupId} is damaged (${problem}); nothing was restored.`);
      const live = this.dbOf(projectId);
      const staged = `${live}.restore.tmp`;
      await swap(async () => {
        // taken with the engine stopped, so nothing it wrote on the way down is lost
        await this.snapshot(projectId, dir);
        try {
          await copyFile(source, staged);
          // the live WAL goes only once the replacement is fully copied, so a failed copy loses nothing
          await Promise.all([rm(`${live}-wal`, { force: true }), rm(`${live}-shm`, { force: true })]);
          await rename(staged, live);
        } finally {
          await rm(staged, { force: true });
        }
      });
      // pruned only once the restore is in, so the safety snapshot never pushes out the backup being restored
      await this.prune(dir);
      return this.listIn(dir);
    });
  }

  private dirOf(projectId: string): string {
    if (!PROJECT_ID.test(projectId)) throw new CodedError('invalid', `"${projectId}" is not a project id.`);
    return join(this.options.home, 'project-backups', projectId);
  }

  private dbOf(projectId: string): string {
    return join(this.options.home, 'projects', projectId, 'project.db');
  }

  /** Writes a checked snapshot under a partial name and renames it into place whole; a stale partial is cleared first. */
  private async snapshot(projectId: string, dir: string): Promise<void> {
    // a missing database is refused, never created empty by opening it
    if (!(await stat(this.dbOf(projectId)).catch(() => null))?.isFile()) throw new CodedError('notFound', `Project ${projectId} has no database to back up.`);
    await mkdir(dir, { recursive: true });
    const names = await readdir(dir);
    await Promise.all(names.filter((name) => name.startsWith(PARTIAL)).map((name) => rm(join(dir, name), { force: true })));
    let at = this.options.now();
    while (names.includes(`${stampOf(at)}${SUFFIX}`)) at += 1;
    const id = stampOf(at);
    const partial = join(dir, `${PARTIAL}${id}${SUFFIX}`);
    try {
      const problem = (await onWorker({ op: 'snapshot', source: this.dbOf(projectId), target: partial })) ?? (await onWorker({ op: 'check', path: partial }));
      if (problem !== null) throw new CodedError('failed', `The backup could not be taken: ${problem}`);
      await rename(partial, join(dir, `${id}${SUFFIX}`));
    } finally {
      await rm(partial, { force: true });
    }
  }

  private async prune(dir: string): Promise<void> {
    const stale = (await this.idsIn(dir)).slice(KEEP);
    await Promise.all(stale.map((id) => rm(join(dir, `${id}${SUFFIX}`), { force: true })));
  }

  /** The snapshot ids in `dir`, newest first (stamps sort as text). */
  private async idsIn(dir: string): Promise<string[]> {
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names
      .filter((name) => name.endsWith(SUFFIX))
      .map((name) => name.slice(0, -SUFFIX.length))
      .filter((id) => STAMP.test(id))
      .sort()
      .reverse();
  }

  private async listIn(dir: string): Promise<ProjectBackup[]> {
    const ids = await this.idsIn(dir);
    // a snapshot a concurrent create or restore has just pruned is skipped, not an error
    const found = await Promise.all(
      ids.map(async (id) => {
        const size = await stat(join(dir, `${id}${SUFFIX}`)).then(
          (file) => file.size,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          },
        );
        return size === null ? null : { id, at: atOf(id), bytes: size };
      }),
    );
    return found.filter((backup): backup is ProjectBackup => backup !== null);
  }

  /** Runs `job` once every earlier operation on the project has finished. */
  private locked<T>(projectId: string, job: () => Promise<T>): Promise<T> {
    const done = (this.locks.get(projectId) ?? Promise.resolve()).then(job);
    const tail = done.catch(() => undefined);
    this.locks.set(projectId, tail);
    void tail.then(() => {
      if (this.locks.get(projectId) === tail) this.locks.delete(projectId);
    });
    return done;
  }
}

const MEDIA_TOOLS_TTL_MS = 60_000;

/** Host media-inspection CLI availability: video keyframes (`ffmpeg`/`ffprobe`) and local audio transcription. */
export interface MediaToolsStatus {
  readonly ffmpeg: boolean;
  readonly ffprobe: boolean;
  readonly transcriber: string | null;
}

interface MediaToolProbeOptions {
  readonly check?: (command: string) => Promise<boolean>;
  readonly pathEnv?: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

/** Whether `command` resolves to an executable file on `pathEnv`, never throwing. */
async function commandOnPath(command: string, pathEnv: string): Promise<boolean> {
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      // Missing or not executable in this PATH entry; keep checking remaining entries.
    }
  }
  return false;
}

/**
 * Probes `ffmpeg`, `ffprobe`, and local audio transcribers (`whisper` / `whisper-cli`) without blocking or throwing.
 * Caches the result for `ttlMs` (default 60 s) and coalesces concurrent callers, matching `UpdaterClient`.
 */
export class MediaToolProbe {
  private readonly check: (command: string) => Promise<boolean>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private cached: { readonly at: number; readonly value: MediaToolsStatus } | null = null;
  private pending: Promise<MediaToolsStatus> | null = null;

  constructor(options: MediaToolProbeOptions = {}) {
    this.check = options.check ?? ((cmd) => commandOnPath(cmd, options.pathEnv ?? process.env['PATH'] ?? ''));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? MEDIA_TOOLS_TTL_MS;
  }

  status(): Promise<MediaToolsStatus> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return Promise.resolve(this.cached.value);
    this.pending ??= this.probe()
      .then((value) => {
        this.cached = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async probe(): Promise<MediaToolsStatus> {
    const safeCheck = (cmd: string): Promise<boolean> => this.check(cmd).catch(() => false);
    const [ffmpeg, ffprobe, ...transcriberHits] = await Promise.all([
      safeCheck('ffmpeg'),
      safeCheck('ffprobe'),
      ...TRANSCRIBER_COMMANDS.map(safeCheck),
    ]);
    const transcriber = TRANSCRIBER_COMMANDS.find((_name, index) => transcriberHits[index] === true) ?? null;
    return { ffmpeg, ffprobe, transcriber };
  }
}
