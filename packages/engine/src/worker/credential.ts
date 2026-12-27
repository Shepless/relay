// The worker's home folder and the one secret it keeps there. The credential lives only in a private file: it is never
// an argument or an environment variable, so no job the worker runs can inherit it.
import { WORKER_HOME, workerIdentity, type WorkerIdentity } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const FILE = WORKER_HOME.pairing;
const NEXT = `${FILE}.next`;
/** Holds job files; emptied at every start. */
const JOBS = 'jobs';
/** Permission bits that would let another user of the machine read or change the file. */
const OTHERS = 0o077;

/** The server this worker is paired with and who it is there. */
export interface PairedWorker extends WorkerIdentity {
  readonly server: string;
}

export function workerHome(env: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): string {
  return env[WORKER_HOME.variable] || join(home, WORKER_HOME.folder);
}

/** The saved pairing, or null when this machine was never paired. Refuses a file other users can reach. */
export async function readPairing(home: string): Promise<PairedWorker | null> {
  const file = join(home, FILE);
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if ((info.mode & OTHERS) !== 0) throw new Error(`${file} can be read by other users; run \`chmod 600\` on it, or pair again`);
  let saved: { server?: unknown; workerId?: unknown; credential?: unknown };
  try {
    saved = JSON.parse(await readFile(file, 'utf8')) as typeof saved;
    const identity = workerIdentity.parse({ workerId: saved.workerId, credential: saved.credential });
    if (typeof saved.server === 'string') return { ...identity, server: saved.server };
  } catch {
    // the parse error could quote the credential, so it is replaced below
  }
  throw new Error(`${file} is damaged; pair this machine again`);
}

/** Makes the home folder, private. Refuses one already used for something else, since `jobs` in it is emptied at every start. */
export async function prepareHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const found = await readdir(home);
  if (!found.includes(FILE) && found.some((name) => name !== NEXT && name !== JOBS)) {
    throw new Error(`${home} already holds other files; set ${WORKER_HOME.variable} to a new folder`);
  }
  await chmod(home, 0o700);
}

/** Saves the pairing owner-only and atomically: a crash leaves the old file or the new one, never half of either. */
export async function savePairing(home: string, pairing: PairedWorker): Promise<void> {
  await prepareHome(home);
  const file = join(home, FILE);
  const next = join(home, NEXT);
  await rm(next, { force: true });
  await writeFile(next, `${JSON.stringify(pairing)}\n`, { mode: 0o600, flag: 'wx', flush: true });
  await rename(next, file);
}

interface Claim {
  release(): void;
}

/** Listens on `address`; null when something already holds it. Closing a socket file's server also removes the file. */
function listenOn(address: string): Promise<Claim | null> {
  const claim = createServer((socket) => void socket.destroy());
  return new Promise((done, fail) => {
    claim.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? done(null) : fail(error)));
    claim.listen(address, () => done({ release: () => void claim.close() }));
    claim.unref();
  });
}

/** Whether a process is listening on the socket file; false for one a crash left behind, or none. */
function answers(path: string): Promise<boolean> {
  return new Promise((done, fail) => {
    const probe = createConnection(path);
    probe.once('connect', () => {
      probe.destroy();
      done(true);
    });
    probe.once('error', (error: NodeJS.ErrnoException) => (error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? done(false) : fail(error)));
  });
}

/**
 * Claims `home` for this process; null when another worker is already running from it. On Linux the claim is an abstract
 * socket name, which the kernel frees when its process dies. Elsewhere it is a socket file, so one that no longer answers
 * is removed and claimed again; its name is short because macOS limits socket paths to 103 bytes.
 */
export async function claimHome(home: string, platform: NodeJS.Platform = process.platform): Promise<Claim | null> {
  if (platform === 'win32') return { release: () => undefined }; // workers do not run on Windows
  const name = createHash('sha256').update(await realpath(home)).digest('hex');
  if (platform === 'linux') return listenOn(`\0relay-worker-${name}`);
  const path = join(tmpdir(), `relay-worker-${name.slice(0, 24)}.sock`);
  const claim = await listenOn(path);
  if (claim || (await answers(path))) return claim;
  await rm(path, { force: true });
  return listenOn(path);
}

/** Clears whatever an earlier run left behind: it belongs to a session that no longer exists. Needs {@link claimHome}. */
export async function resetJobs(home: string): Promise<void> {
  const jobs = join(home, JOBS);
  await rm(jobs, { recursive: true, force: true });
  await mkdir(jobs, { mode: 0o700 });
}
