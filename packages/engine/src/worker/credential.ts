// The worker's home folder and the one secret it keeps there. The credential lives only in a private file: it is never
// an argument or an environment variable, so no job the worker runs can inherit it.
import { WORKER_HOME, workerIdentity, type WorkerIdentity } from '@relay-v3/contract';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { chmod, link, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hostSystem, SUPERVISED, type ProcessSystem } from './supervision';

const FILE = WORKER_HOME.pairing;
const NEXT = `${FILE}.next`;
/** Holds job files; emptied at every start. */
const JOBS = 'jobs';
/** Holds the AI tools Relay installed for this worker; kept between starts. */
export const TOOLS_FOLDER = 'tools';
/** A numbered claim on the home, off Linux. */
const CLAIM = /^claim\.(\d+)$/;
const CLAIM_ATTEMPTS = 5;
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
  if (!found.includes(FILE) && found.some((name) => name !== NEXT && name !== JOBS && name !== TOOLS_FOLDER && name !== SUPERVISED && !name.startsWith('claim.'))) {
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

/** Listens on `address`; null when something already holds it. */
function listenOn(address: string): Promise<Claim | null> {
  const claim = createServer((socket) => void socket.destroy());
  return new Promise((done, fail) => {
    claim.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? done(null) : fail(error)));
    claim.listen(address, () => done({ release: () => void claim.close() }));
    claim.unref();
  });
}

const claimNumbers = async (home: string): Promise<number[]> =>
  (await readdir(home)).flatMap((name) => CLAIM.exec(name)?.[1] ?? []).map(Number);

/** Whether the claim in `file` still has its owner running. Anything unclear counts as held. */
async function held(file: string, system: ProcessSystem): Promise<boolean> {
  try {
    const { pid, started, released } = JSON.parse(await readFile(file, 'utf8')) as { pid?: unknown; started?: unknown; released?: unknown };
    if (released === true) return false;
    if (typeof pid !== 'number' || typeof started !== 'string') return true;
    // the start time tells the owner from a later process given the same ID
    return system.started(pid) === started;
  } catch (error) {
    // removed by a newer claim, which the caller finds next
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Claims `home` with a file inside it naming this process. Claims are numbered and the highest is never removed, so
 * taking over from a dead owner means creating the next number, which only one process can.
 */
async function claimByFile(home: string, system: ProcessSystem): Promise<Claim | null> {
  const started = system.started(process.pid);
  if (started === null) throw new Error('Could not identify this process to claim the worker folder');
  const own = join(home, `claim.next-${randomUUID()}`);
  await writeFile(own, JSON.stringify({ pid: process.pid, started }), { mode: 0o600, flag: 'wx', flush: true });
  try {
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      const latest = Math.max(0, ...(await claimNumbers(home)));
      if (latest > 0 && (await held(join(home, `claim.${latest}`), system))) return null;
      const number = latest + 1;
      const file = join(home, `claim.${number}`);
      try {
        await link(own, file); // appears whole, and fails if the number is taken
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      const all = await claimNumbers(home);
      // a number can be free again because a newer claim removed it: that claim wins
      if (all.some((other) => other > number)) {
        await rm(file, { force: true });
        continue;
      }
      await Promise.all(all.filter((other) => other < number).map((other) => rm(join(home, `claim.${other}`), { force: true })));
      return { release: () => writeFileSync(file, '{"released":true}') };
    }
    return null;
  } finally {
    await rm(own, { force: true });
  }
}

/**
 * Claims `home` for this process; null when another worker is already running from it. On Linux the claim is an abstract
 * socket name, which the kernel frees when its process dies. Elsewhere it is a file in the home itself, so that nothing
 * about the environment a worker is started in (`TMPDIR`, a symlink to the home) can give it a claim of its own.
 */
export async function claimHome(home: string, platform: NodeJS.Platform = process.platform, system?: ProcessSystem): Promise<Claim | null> {
  if (platform === 'win32') return { release: () => undefined }; // workers do not run on Windows
  const real = await realpath(home);
  if (platform === 'linux') return listenOn(`\0relay-worker-${createHash('sha256').update(real).digest('hex')}`);
  return claimByFile(real, system ?? hostSystem());
}

/** Clears whatever an earlier run left behind: it belongs to a session that no longer exists. Needs {@link claimHome}. */
export async function resetJobs(home: string): Promise<void> {
  const jobs = join(home, JOBS);
  await rm(jobs, { recursive: true, force: true });
  await mkdir(jobs, { mode: 0o700 });
}
