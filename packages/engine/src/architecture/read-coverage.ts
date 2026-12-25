// How much of the code an AI review actually opened, from its ACP tool calls. Both claude-agent-acp and codex-acp report a
// file read as `kind: 'read'` with the file in `locations`; searches and listings are not reads.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isTestPath } from './polyglot';

/** The files audit coverage is measured against: all but tests, or everything in a project that is only tests. */
export function eligiblePaths(files: readonly { readonly path: string }[]): ReadonlySet<string> {
  const product = files.filter((file) => !isTestPath(file.path));
  return new Set((product.length > 0 ? product : files).map((file) => file.path));
}

/** The paths one stored tool call read; none for any other kind of call, or a failed one. */
export function toolCallReads(payload: unknown): string[] {
  const call = (payload ?? {}) as { kind?: unknown; status?: unknown; locations?: unknown };
  if (call.kind !== 'read' || call.status === 'failed' || !Array.isArray(call.locations)) return [];
  return call.locations.flatMap((location) => {
    const path = (location as { path?: unknown } | null)?.path;
    return typeof path === 'string' ? [path] : [];
  });
}

/**
 * Adds the scanned files among `reads` to `covered` as repo paths, so passes that read from different checkouts `root`
 * count a file once. Docs, directories and anything outside the checkout do not count.
 */
export function addReadPaths(covered: Set<string>, reads: readonly string[], root: string, scanned: ReadonlySet<string>): void {
  for (const read of reads) {
    const path = relative(root, isAbsolute(read) ? read : resolve(root, read)).split(sep).join('/');
    if (scanned.has(path)) covered.add(path);
  }
}

/** The last-read times that still hold: files now gone, or changed since they were read, drop out. */
export function stillAudited(
  prior: Readonly<Record<string, number>> | undefined, scanned: ReadonlySet<string>, changed: readonly string[],
): Record<string, number> {
  const stale = new Set(changed);
  return Object.fromEntries(Object.entries(prior ?? {}).filter(([path]) => scanned.has(path) && !stale.has(path)));
}

/**
 * Adds what accepted Readers were each given, stamped `at`, to the reads that still hold. `changed` only voids earlier
 * reads: a manifest is of the current revision. Every path has one Reader, so a repeat means the plan is wrong.
 */
export function unionReceipts(
  prior: Readonly<Record<string, number>> | undefined, manifests: readonly (readonly string[])[], at: number,
  scanned: ReadonlySet<string>, changed: readonly string[],
): Record<string, number> {
  const audited = stillAudited(prior, scanned, changed);
  const owned = new Set<string>();
  for (const path of manifests.flat()) {
    if (owned.has(path)) throw new Error(`Two Readers were given the same file: ${path}`);
    owned.add(path);
    if (scanned.has(path)) audited[path] = at;
  }
  return audited;
}
