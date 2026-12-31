import { constants } from 'node:fs';
import { type FileHandle, lstat, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function openBackup(path: string) {
  try {
    const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    return { file, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return { file: await open(path, readFlags), created: false };
  }
}

// Bound memory even for a hand-edited rules file. Positional reads let verification
// start at zero on both handles without reopening either path.
async function readChunk(file: FileHandle, buffer: Buffer, offset: number, size: number) {
  const length = Math.min(buffer.length, size - offset);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, offset + filled);
    if (!bytesRead) throw new Error('Unexpected end of file');
    filled += bytesRead;
  }
  return buffer.subarray(0, length);
}

async function copyAndVerify(source: FileHandle, size: number, backupPath: string) {
  const { file, created } = await openBackup(backupPath);
  await using backup = file;
  const input = Buffer.allocUnsafe(64 * 1024);
  if (created) {
    for (let offset = 0; offset < size; offset += input.length) {
      await backup.writeFile(await readChunk(source, input, offset, size));
    }
  }
  const saved = await backup.stat();
  if (!saved.isFile() || saved.nlink !== 1 || (saved.mode & 0o077) || saved.size !== size) {
    throw new Error('Unsafe or incomplete backup');
  }
  await backup.sync();
  const output = Buffer.allocUnsafe(input.length);
  for (let offset = 0; offset < size; offset += input.length) {
    const chunk = await readChunk(source, input, offset, size);
    if (!chunk.equals(await readChunk(backup, output, offset, saved.size))) throw new Error('Backup differs');
  }
  return saved;
}

/** Run once at startup in the private host home, after all prose writers are retired. */
export async function backupHostRules(home: string): Promise<void> {
  const sourcePath = join(home, 'rules.md');
  const backupPath = join(home, 'rules.md.bak');
  try {
    await using directory = await open(home, readFlags | constants.O_DIRECTORY);
    await using source = await open(sourcePath, readFlags).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!source) return;
    const original = await source.stat();
    if (!original.isFile() || original.nlink !== 1) throw new Error('Unsafe source');

    const saved = await copyAndVerify(source, original.size, backupPath);
    await directory.sync();

    // A replacement since open must never be mistaken for the verified file.
    for (const [path, before] of [[backupPath, saved], [sourcePath, original]] as const) {
      const now = await lstat(path);
      if (now.dev !== before.dev || now.ino !== before.ino || now.ctimeMs !== before.ctimeMs) {
        throw new Error('File changed during backup');
      }
    }
    await unlink(sourcePath);
  } catch (cause) {
    throw new Error(`Cannot archive ${sourcePath}. Check permissions and resolve any differences with ${backupPath} before restarting.`, { cause });
  }
}
