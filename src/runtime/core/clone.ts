import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * How one folder becomes another's copy, fastest first (docs/plans/relay-core.md, rule 4: a copy is ready at once):
 *
 * - `clone`: a copy-on-write clone (`cp -c -R` on macOS's APFS, `cp --reflink=always` elsewhere). The files share
 *   their blocks until one side changes them, so a folder of a hundred thousand files is there in a second or two
 *   and takes no room;
 * - `links`: a tree of hard links, where the volume cannot clone. As fast, but a file changed in place on one side
 *   is changed on the other, so it is used only for what is replaced whole (installed packages);
 * - `copy`: byte by byte, where neither can be done (another volume).
 */
export type CloneHow = 'clone' | 'links' | 'copy';

/** What worked last between two folders' volumes, so it is tried once and not at every copy. */
const works = new Map<string, CloneHow>();
const volumeOf = (folder: string): string => {
  try {
    return String(fs.statSync(folder).dev);
  } catch {
    return '?';
  }
};

const run = (command: string, args: string[]): Promise<boolean> => new Promise((resolve) => execFile(command, args, { timeout: 10 * 60_000 }, (error) => resolve(!error)));

/**
 * Takes a folder out, whole. By one `rm -rf` where there is one: Node's own removal comes back to the engine for
 * every folder inside, thousands of times for installed packages, and each of those waits its turn behind whatever
 * else the engine is doing (wan-editor, 2026-11-30: packages that clone in 4 s were logged at 235 s). Nothing is done
 * for a folder that is not there.
 */
export async function removeTree(folder: string): Promise<void> {
  try {
    await fs.promises.lstat(folder);
  } catch {
    return;
  }
  if (process.platform === 'win32' || !(await run('rm', ['-rf', folder]))) {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}

async function linkTree(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await linkTree(source, target);
    } else if (entry.isSymbolicLink()) {
      await fs.promises.symlink(await fs.promises.readlink(source), target);
    } else {
      await fs.promises.link(source, target);
    }
  }
}

/**
 * Makes `to` a copy of the folder (or file) `from`, by the fastest way that works between their volumes, and says
 * which it was. `to` must not exist. `only` limits the ways tried (tests, and data: never hard links for something
 * that is changed in place).
 */
export async function cloneTree(from: string, to: string, only: readonly CloneHow[] = ['clone', 'links', 'copy']): Promise<CloneHow> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const between = `${volumeOf(from)}>${volumeOf(path.dirname(to))}`;
  const known = works.get(between);
  const ways = (['clone', 'links', 'copy'] as const).filter((way) => only.includes(way));
  // (what worked last between these volumes first; anything slower is still there to fall back on)
  const order = known && ways.includes(known) ? [known, ...ways.filter((way) => way !== known && ways.indexOf(way) > ways.indexOf(known))] : ways;
  for (const way of order) {
    let done = false;
    try {
      if (way === 'clone') {
        done = await run('cp', process.platform === 'darwin' ? ['-c', '-R', from, to] : ['-R', '--reflink=always', from, to]);
      } else if (way === 'links') {
        if ((await fs.promises.lstat(from)).isDirectory()) {
          await linkTree(from, to);
        } else {
          await fs.promises.link(from, to);
        }
        done = true;
      } else {
        await fs.promises.cp(from, to, { recursive: true, verbatimSymlinks: true });
        done = true;
      }
    } catch {
      done = false;
    }
    if (done) {
      if (only.length === 3) {
        works.set(between, way);
      }
      return way;
    }
    await fs.promises.rm(to, { recursive: true, force: true }).catch(() => undefined);
  }
  throw new Error(`could not copy ${from}`);
}
