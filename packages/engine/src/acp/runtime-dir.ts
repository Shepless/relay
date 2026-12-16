// Where a session's credential files live: per-session directories (an MCP config file, a `relay-tool` shim and session
// file carry the tool token and owner-configured MCP secrets) under one private directory in the project's own folder,
// not the world-listable system temp one, so an engine that is killed leaves them where the next start sweeps them.
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUNTIME_FOLDER = 'runtime';

/** The private runtime directory of the project whose folder is `projectDir`. */
export const sessionRuntimeRoot = (projectDir: string): string => join(projectDir, RUNTIME_FOLDER);

/** Creates `root` owner-only (`0700`; the umask may have narrowed the mode, never widened it). */
function ensurePrivate(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
}

/** A new owner-only directory named from `prefix` inside `root`; the system temp directory when no `root` is given (a unit test's session). */
export function makeSessionDir(root: string | undefined, prefix: string): string {
  if (root === undefined) return mkdtempSync(join(tmpdir(), prefix));
  ensurePrivate(root);
  return mkdtempSync(join(root, prefix));
}

/**
 * Empties `root` of whatever sessions an earlier engine left behind and leaves it ready, owner-only. Safe only once the
 * project lock is held: then no other engine of this project has a session whose files these are.
 */
export function sweepSessionRuntime(root: string): void {
  rmSync(root, { recursive: true, force: true });
  ensurePrivate(root);
}
