// The files of remote jobs (Git bundles, artifacts): a worker streams them to and from one flat folder per job on the disk
// the server shares with the engine, so no file is ever held in memory or relayed over a socket. Only a job's own worker
// reaches its folder, and only between `open` and `end`.
import { isId, WORKER_FILE_HEADERS, type JobId, type WorkerId } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, mkdirSync, renameSync } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { workerTransportAllowed } from '../worker/link';
import { HttpError, type RouteHandlers } from './router';

/** A file name with no folder part; it cannot start with a dot, so it is never `..` or a half-received file. */
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}';
const FILE_NAME = new RegExp(`^${NAME}$`);
/**
 * Exactly a job file's path, as sent. It is what skips user sign-in, so it admits nothing a URL parser would rewrite
 * (dot segments, escapes) into another route.
 */
export const WORKER_FILE_PATH = new RegExp(`^/api/worker/jobs/[0-9a-f-]{36}/files/${NAME}$`);

const GIB = 1024 ** 3;
/** The most one file, and all a job's uploads together, may be. */
const LIMITS = { file: GIB, job: 2 * GIB };
const READ_BYTES = 256 * 1024;

interface Job {
  readonly workerId: WorkerId;
  readonly dir: string;
  readonly ended: AbortController;
  /** Bytes its uploads have taken of the job's limit, those still arriving included. */
  uploaded: number;
  /** The size of each file it uploaded, given back when another upload replaces it. */
  readonly sizes: Map<string, number>;
  /** What its worker last signed in with, to notice when that stops being valid. */
  credential?: string;
}

interface WorkerFilesOptions {
  readonly workers: Pick<GlobalStore['workers'], 'authenticate'>;
  readonly limits?: typeof LIMITS;
}

export function createWorkerFiles({ workers, limits = LIMITS }: WorkerFilesOptions) {
  const jobs = new Map<string, Job>();

  const admit = (req: IncomingMessage, jobId: string): Job => {
    if (!workerTransportAllowed(req.headers, req.socket.remoteAddress)) throw new HttpError(403, 'This connection is not safe for a worker');
    const workerId = req.headers[WORKER_FILE_HEADERS.worker];
    const credential = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (typeof workerId !== 'string' || !isId('worker', workerId) || credential === undefined || !workers.authenticate(workerId, credential)) {
      throw new HttpError(401, 'Not authorized');
    }
    const job = jobs.get(jobId);
    if (job?.workerId !== workerId) throw new HttpError(404, 'No such job');
    job.credential = credential;
    return job;
  };

  const routes: RouteHandlers = {
    '/api/worker/jobs/:id/files/*': async ({ req, res, id, rest }) => {
      const job = admit(req, id);
      if (!FILE_NAME.test(rest)) throw new HttpError(400, 'Not a job file name');
      try {
        await (req.method === 'PUT' ? receive(job, rest, req, res, limits) : send(job, rest, res, limits));
      } catch (error) {
        if (job.ended.signal.aborted) throw new HttpError(410, 'The job has ended');
        throw error;
      }
    },
  };

  /** Refuses every later request for the job and cuts those under way; the folder is left to its owner. */
  const end = (jobId: string): void => {
    jobs.get(jobId)?.ended.abort();
    jobs.delete(jobId);
  };

  return {
    routes,
    end,
    /** Lets `workerId` transfer files in `dir` (made if missing) until the job ends. */
    open({ jobId, workerId, dir }: { jobId: JobId; workerId: WorkerId; dir: string }): void {
      if (jobs.has(jobId)) throw new Error(`Job ${jobId} is already open`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      jobs.set(jobId, { workerId, dir, ended: new AbortController(), uploaded: 0, sizes: new Map() });
    },
    /** Called when a worker's row changes: the jobs of one revoked or removed end at once. */
    recheck(workerId: string): void {
      for (const [jobId, job] of jobs) {
        if (job.workerId === workerId && job.credential !== undefined && !workers.authenticate(job.workerId, job.credential)) end(jobId);
      }
    },
  };
}

/** Streams the body beside its destination and moves it there only if it is whole, matches its hash and the job still runs. */
async function receive(job: Job, name: string, req: IncomingMessage, res: ServerResponse, limits: typeof LIMITS): Promise<void> {
  const length = req.headers['content-length'];
  if (length === undefined) throw new HttpError(411, 'The file’s length must be sent');
  const expected = req.headers[WORKER_FILE_HEADERS.sha256];
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) throw new HttpError(400, 'The file’s SHA-256 must be sent');
  // Node never reads past the declared length, so checking it bounds what reaches the disk
  const bytes = Number(length);
  if (bytes > limits.file || job.uploaded + bytes > limits.job) throw new HttpError(413, 'The file is over the job’s size limit');
  job.uploaded += bytes;
  const part = join(job.dir, `.${randomUUID()}.part`);
  const hash = createHash('sha256');
  try {
    await pipeline(
      req,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(part, { flags: 'wx', mode: 0o600 }),
      { signal: job.ended.signal },
    );
    if (hash.digest('hex') !== expected) throw new HttpError(422, 'The file does not match its SHA-256');
    job.ended.signal.throwIfAborted();
    renameSync(part, join(job.dir, name)); // in the same turn as the check, so an ended job's folder never changes
  } catch (error) {
    job.uploaded -= bytes;
    await rm(part, { force: true });
    throw error;
  }
  job.uploaded -= job.sizes.get(name) ?? 0;
  job.sizes.set(name, bytes);
  res.writeHead(204).end();
}

async function send(job: Job, name: string, res: ServerResponse, limits: typeof LIMITS): Promise<void> {
  const { signal } = job.ended;
  // never through a link, and never blocking on a pipe
  const file = await open(join(job.dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ENOENT' || error.code === 'ELOOP' ? new HttpError(404, 'No such file') : error;
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new HttpError(404, 'No such file');
    if (info.size > limits.file) throw new HttpError(413, 'The file is over the size limit');
    const hash = createHash('sha256');
    for await (const chunk of contents(file, info.size, signal)) hash.update(chunk);
    signal.throwIfAborted();
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': info.size, [WORKER_FILE_HEADERS.sha256]: hash.digest('hex') });
    await pipeline(contents(file, info.size, signal), res, { signal });
  } finally {
    await file.close();
  }
}

/** The open file's first `size` bytes, a piece at a time; the handle stays open, so it can be read again. */
async function* contents(file: FileHandle, size: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  for (let position = 0; position < size; ) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, size - position));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) throw new Error('The file shrank while it was read');
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}
