// The pid file `relay serve` and `_apply-update` share: one server pid, cleared only by whoever recorded it.
import { link, readFile, rename, rm } from 'node:fs/promises';

/**
 * Removes `file` only while it still records `pid`. A read-then-delete could erase the pid an update recorded for the
 * server replacing this one, so the file is first claimed by an atomic rename: a newer pid written afterwards is a new
 * file this never touches, and one claimed by mistake is linked back unless an even newer one already took its place.
 */
export async function releasePidFile(file: string, pid: number): Promise<void> {
  const claimed = `${file}.${process.pid}.release`;
  try {
    await rename(file, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    if ((await readFile(claimed, 'utf8')).trim() !== String(pid)) {
      await link(claimed, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  } finally {
    await rm(claimed, { force: true });
  }
}
