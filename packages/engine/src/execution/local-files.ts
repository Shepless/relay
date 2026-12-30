// Copies the project's listed local files (for example an untracked `.env`) from the source folder into a working copy.
// Safe by construction: a file tracked at HEAD is never overwritten, a missing source is skipped, and nothing may leave
// either folder once links are followed. Files placed earlier that are no longer listed are removed.
import { copyFile, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { runGit } from '../git/git';
import { SetupError } from './setup-command';

export interface LocalFilesInput {
  /** Where listed files come from; may be absent only when nothing is listed (stale files are still removed). */
  readonly source?: string | undefined;
  readonly target: string;
  /** Relative paths to place now. */
  readonly files: readonly string[];
  /** Relative paths a previous run placed. */
  readonly previouslyPlaced: readonly string[];
}

const fail = (path: string, why: string): SetupError => new SetupError('local_files_failed', `${path} could not be copied: ${why}.`);

const escapes = (root: string, path: string): boolean => {
  const inside = relative(root, path);
  return inside === '' || inside.startsWith('..') || isAbsolute(inside);
};

/** Where a write to `path` really lands: its folder's real path (nearest existing ancestor) plus its own name, never followed. */
async function landing(path: string): Promise<string> {
  const parent = dirname(path);
  if (parent === path) return path;
  const realParent = await realpath(parent).catch(() => null);
  return join(realParent ?? (await landing(parent)), relative(parent, path));
}

async function trackedAtHead(target: string): Promise<ReadonlySet<string>> {
  return new Set((await runGit(target, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])).split('\0').filter(Boolean));
}

async function removeStale({ target, files, previouslyPlaced }: LocalFilesInput, tracked: ReadonlySet<string>, realTarget: string): Promise<void> {
  const listed = new Set(files);
  for (const old of previouslyPlaced) {
    if (listed.has(old) || tracked.has(old)) continue;
    const where = await landing(join(target, old));
    if (!escapes(realTarget, where)) await rm(where, { force: true });
  }
}

/** Copies one file; false when its source is missing. */
async function placeOne(path: string, source: string, target: string, realSource: string, realTarget: string): Promise<boolean> {
  const from = await realpath(join(source, path)).catch(() => null);
  if (from === null) return false;
  if (escapes(realSource, from)) throw fail(path, 'it points outside the project');
  const to = await landing(join(target, path));
  if (escapes(realTarget, to)) throw fail(path, 'its destination is outside the working copy');
  try {
    await mkdir(dirname(to), { recursive: true });
    if ((await lstat(to).catch(() => null))?.isSymbolicLink()) await rm(to);
    await copyFile(from, to);
  } catch (error) {
    throw fail(path, error instanceof Error ? error.message : String(error));
  }
  return true;
}

/** Returns the paths now placed (listed files that were copied). */
export async function placeLocalFiles(input: LocalFilesInput): Promise<string[]> {
  const { source, target, files } = input;
  const tracked = await trackedAtHead(target);
  const realTarget = await realpath(target);
  await removeStale(input, tracked, realTarget);
  if (files.length === 0) return [];
  if (source === undefined) throw new SetupError('local_files_failed', 'Local files are listed but there is no folder to copy them from.');
  const realSource = await realpath(source);
  const placed: string[] = [];
  for (const path of files) {
    if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw fail(path, 'it points outside the project');
    if (!tracked.has(path) && (await placeOne(path, source, target, realSource, realTarget))) placed.push(path);
  }
  return placed;
}
