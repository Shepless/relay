// Clones made to be inspected before they are added. Only these may be discarded, and ones nobody added or discarded
// are removed after a day. The list is kept in `<home>/staged-clones.json`, so a restart forgets none.
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_STAGED = 16;
const ABANDONED_AFTER_MS = 24 * 60 * 60_000;

interface StagedClone {
  readonly path: string;
  /** Which folder was cloned: one removed and made again at the same path is someone else's, never deleted. */
  readonly dev: number;
  readonly ino: number;
  readonly at: number;
}

export interface StagedClones {
  /** Tracks a fresh clone, removing abandoned ones and, past the cap, the oldest. */
  stage(path: string): Promise<void>;
  /** Deletes a tracked clone; refuses any other path, and a clone since added as a project. */
  discard(path: string): Promise<void>;
  /** Stops tracking a clone that is now a project. */
  adopt(path: string): Promise<void>;
  /** Removes clones abandoned for a day. */
  sweep(): Promise<void>;
}

export function stagedClones(home: string, isProject: (path: string) => boolean, now: () => number = Date.now): StagedClones {
  const file = join(home, 'staged-clones.json');
  let queue: Promise<unknown> = Promise.resolve();

  const read = async (): Promise<StagedClone[]> => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as StagedClone[]) : [];
    } catch (error) {
      // none yet, or a damaged list: nothing is known to be ours, so nothing is deleted
      if ((error as { code?: unknown }).code === 'ENOENT' || error instanceof SyntaxError) return [];
      throw error;
    }
  };
  const write = async (clones: readonly StagedClone[]): Promise<void> => {
    await writeFile(`${file}.tmp`, JSON.stringify(clones), 'utf8');
    await rename(`${file}.tmp`, file);
  };
  /** Deletes the clone, unless it is a project now or its folder is no longer the one cloned. */
  const remove = async (clone: StagedClone): Promise<void> => {
    if (isProject(clone.path)) return;
    const found = await lstat(clone.path).catch(() => null);
    if (found?.isDirectory() === true && found.dev === clone.dev && found.ino === clone.ino) await rm(clone.path, { recursive: true, force: true });
  };
  /** One change to the list at a time; `change` answers what stays tracked and what to delete. */
  const update = (change: (clones: StagedClone[]) => { keep: StagedClone[]; drop: StagedClone[] }): Promise<void> => {
    const next = queue.then(async () => {
      const clones = await read();
      const { keep, drop } = change(clones);
      for (const clone of drop) await remove(clone);
      if (keep.length !== clones.length || keep.some((clone, index) => clone !== clones[index])) await write(keep);
    });
    queue = next.catch(() => undefined);
    return next;
  };
  const expired = (clones: StagedClone[]): { keep: StagedClone[]; drop: StagedClone[] } => ({
    keep: clones.filter((clone) => now() - clone.at < ABANDONED_AFTER_MS),
    drop: clones.filter((clone) => now() - clone.at >= ABANDONED_AFTER_MS),
  });

  return {
    stage: async (path) => {
      const { dev, ino } = await lstat(path);
      await update((clones) => {
        const { keep, drop } = expired(clones.filter((clone) => clone.path !== path));
        const all = [...keep, { path, dev, ino, at: now() }];
        return { keep: all.slice(-MAX_STAGED), drop: [...drop, ...all.slice(0, -MAX_STAGED)] };
      });
    },
    discard: (path) => update((clones) => {
      const found = clones.find((clone) => clone.path === path);
      if (!found) throw new Error(`${path} is not a clone waiting to be added, so it is not deleted`);
      if (isProject(path)) throw new Error(`${path} is a project now: remove the project instead`);
      return { keep: clones.filter((clone) => clone !== found), drop: [found] };
    }),
    adopt: (path) => update((clones) => ({ keep: clones.filter((clone) => clone.path !== path), drop: [] })),
    sweep: () => update(expired),
  };
}
