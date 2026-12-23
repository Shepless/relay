// How much of the code an AI review actually opened, from its ACP tool calls. Both claude-agent-acp and codex-acp report a
// file read as `kind: 'read'` with the file in `locations`; searches and listings are not reads.
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** The paths one stored tool call read; none for any other kind of call, or a failed one. */
export function toolCallReads(payload: unknown): string[] {
  const call = (payload ?? {}) as { kind?: unknown; status?: unknown; locations?: unknown };
  if (call.kind !== 'read' || call.status === 'failed' || !Array.isArray(call.locations)) return [];
  return call.locations.flatMap((location) => {
    const path = (location as { path?: unknown } | null)?.path;
    return typeof path === 'string' ? [path] : [];
  });
}

/** Unique scanned files among `reads`, as repo paths; docs, directories and anything outside the repo do not count. */
export function readPaths(reads: readonly string[], repoDir: string, scanned: ReadonlySet<string>): string[] {
  const covered = new Set<string>();
  for (const read of reads) {
    const path = relative(repoDir, isAbsolute(read) ? read : resolve(repoDir, read)).split(sep).join('/');
    if (scanned.has(path)) covered.add(path);
  }
  return [...covered];
}

/** The last-read times after a review: files now gone or changed since they were read drop out, and this run's reads are stamped. */
export function auditedAfter(
  prior: Readonly<Record<string, number>> | undefined, read: readonly string[], scanned: ReadonlySet<string>,
  changed: readonly string[], at: number,
): Record<string, number> {
  const stale = new Set(changed);
  const kept = Object.entries(prior ?? {}).filter(([path]) => scanned.has(path) && !stale.has(path));
  return Object.fromEntries([...kept, ...read.map((path) => [path, at] as const)]);
}
