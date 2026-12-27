// Matching a path someone typed against a trusted list of folders, whichever spelling of a symlinked folder they used
// (macOS's `/var` is `/private/var`).
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const canonical = (path: string): Promise<string | null> => (isAbsolute(path) ? realpath(path).catch(() => null) : Promise.resolve(null));

/**
 * The member of `listed` that `asked` names: the one with that very path, else the one that is the same folder once
 * symlinks are followed. Only ever a member of the list; undefined for a relative, missing or unlisted path.
 */
export async function findListedPath<T extends { readonly path: string }>(listed: readonly T[], asked: string): Promise<T | undefined> {
  const exact = listed.find((each) => each.path === asked);
  if (exact !== undefined) return exact;
  const wanted = await canonical(asked);
  if (wanted === null) return undefined;
  const real = await Promise.all(listed.map((each) => canonical(each.path)));
  return listed.find((_, index) => real[index] === wanted);
}
