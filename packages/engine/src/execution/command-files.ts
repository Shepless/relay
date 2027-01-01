// Which repository files a shell command names: the input of the machine tool cache key, so editing the install script it
// runs rebuilds the tools while editing a check or any unnamed file never does. Pure: `tracked` is the checkout's file list.
import { posix } from 'node:path';

/** Quotes, whitespace and shell operators; `=` is included so `VAR=scripts/x.sh` names the file. */
const SEPARATORS = /[\s'"`;&|()<>=]+/;

/** A token as a normalized path inside the repository, or null when it is not a relative path. */
function normalized(token: string): string | null {
  if (token === '' || token.startsWith('/') || token.includes('\0')) return null;
  const path = posix.normalize(token);
  return path === '.' || path === '..' || path.startsWith('../') ? null : path;
}

/** The sorted, distinct tracked files `command` names. */
export function namedFiles(command: string, tracked: ReadonlySet<string>): readonly string[] {
  const found = new Set<string>();
  for (const token of command.split(SEPARATORS)) {
    const path = normalized(token);
    if (path !== null && tracked.has(path)) found.add(path);
  }
  return [...found].sort();
}
