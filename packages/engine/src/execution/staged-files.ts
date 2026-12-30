// The project Setup's local files on their way to a worker: packed into one file here, contents end to end, and
// laid out again there. Folders go whole. Only regular files inside the repository are ever read, within fixed bounds.
import type { WorkerCheckInput } from '@relay-v3/contract';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, posix, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

type Staged = WorkerCheckInput['staged'];

/** The most one transfer may be: what the server takes for one job file, and a list that stays quick to send. */
const MAX_BYTES = 1024 ** 3;
const MAX_ENTRIES = 20_000;
const READ_BYTES = 256 * 1024;

const within = (root: string, path: string): boolean => {
  const inside = relative(root, path);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
};

/** Refuses a list that is not repository-relative paths inside the repository. */
function checkPaths(value: unknown): void {
  if (!Array.isArray(value) || value.some((path) => typeof path !== 'string')) throw new Error('The setup files must be a list of repository-relative paths');
  for (const path of value as string[]) {
    const inside = normalize(path);
    if (isAbsolute(path) || inside === '.' || inside === '..' || inside.startsWith(`..${sep}`)) throw new Error(`${path} is not inside the repository`);
  }
}

/** Packs what `repoDir` has of the Setup's local files into `to`; throws when any of it cannot be sent as it is. */
export async function packFiles(repoDir: string, files: readonly string[], to: string, signal: AbortSignal): Promise<Staged> {
  checkPaths(files);
  const root = await realpath(repoDir);
  const output = await open(to, 'wx', 0o600);
  const staged = new Map<string, Staged[number]>();
  let bytes = 0;

  const add = async (path: string, real: string): Promise<void> => {
    signal.throwIfAborted();
    if (staged.has(path)) return; // a path listed on its own as well as in its folder
    if (staged.size >= MAX_ENTRIES) throw new Error(`The setup files are more than ${MAX_ENTRIES}`);
    if (!within(root, real)) throw new Error(`${path} leads outside the repository`);
    if ((await stat(real)).isDirectory()) return addFolder(path, real);
    const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error(`${path} is not a regular file`);
      bytes += info.size;
      if (bytes > MAX_BYTES) throw new Error('The setup files are larger than 1 GiB');
      await append(file, output, info.size, signal);
      staged.set(path, { path, kind: info.mode & 0o100 ? 'executable' : 'file', size: info.size });
    } finally {
      await file.close();
    }
  };
  const addFolder = async (path: string, real: string): Promise<void> => {
    staged.set(path, { path, kind: 'folder', size: 0 });
    for (const entry of await readdir(real, { withFileTypes: true })) {
      const source = join(real, entry.name);
      const target = entry.isSymbolicLink() ? await realpath(source) : source;
      // a link to a folder could lead back up to its own parent
      if (target !== source && (await stat(target)).isDirectory()) throw new Error(`${path}/${entry.name} is a link to a folder`);
      await add(`${path}/${entry.name}`, target);
    }
  };

  try {
    for (const path of files) {
      const real = await realpath(join(root, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined; // setup here skips it as well
        throw error;
      });
      if (real !== undefined) await add(posix.normalize(path).replace(/\/$/, ''), real);
    }
  } finally {
    await output.close();
  }
  return [...staged.values()];
}

/** Appends exactly the `size` bytes the file had when it was measured. */
async function append(file: FileHandle, output: FileHandle, size: number, signal: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, Math.max(1, size)));
  for (let position = 0; position < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (bytesRead === 0) throw new Error('A setup file changed while it was read');
    await output.writeFile(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
}

/** Lays the packed files out in `dir`, which must be new. */
export async function unpackFiles(from: string, staged: Staged, dir: string, signal: AbortSignal): Promise<void> {
  await mkdir(dir, { mode: 0o700 });
  let start = 0;
  for (const { path, kind, size } of staged) {
    signal.throwIfAborted();
    const target = resolve(dir, path);
    if (!target.startsWith(`${dir}${sep}`)) throw new Error('A setup file is outside its folder');
    await mkdir(kind === 'folder' ? target : dirname(target), { recursive: true });
    if (kind === 'folder') continue;
    const output = createWriteStream(target, { flags: 'wx', mode: kind === 'executable' ? 0o700 : 0o600 });
    if (size === 0) await pipeline([], output, { signal });
    else await pipeline(createReadStream(from, { start, end: start + size - 1 }), output, { signal });
    if (output.bytesWritten !== size) throw new Error('The setup files arrived incomplete');
    start += size;
  }
}
