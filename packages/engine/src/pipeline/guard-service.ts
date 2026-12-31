import { DIFF_LIMITS, type SubsystemOwner } from '@relay-v3/contract';
import { OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { runGitBytes } from '../git/git';
import { readGuardInput } from '../git/guard-input';
import { createGuardrailEvaluator } from '../guardrails/evaluate';

interface Candidate {
  readonly from: string;
  readonly to: string;
  /** Only the final member of a batch has a checkout in repoDir. */
  readonly materialized: boolean;
  readonly signal: AbortSignal;
  readonly now?: () => number;
}

type Finding = ReturnType<typeof createGuardrailEvaluator>['findings'][number];

function describe(finding: Finding): string {
  const path = JSON.stringify(finding.path).slice(1, -1);
  switch (finding.rule) {
    case 'migration': return `migration: ${path} is an existing migration. Add a new migration instead.`;
    case 'owner': return `owner: ${finding.job} requires a file or folder at ${path}.`;
    case 'shim': return `shim: ${path}:${finding.line} needs a future UTC date on ${finding.marker}.`;
    case 'pure':
    case 'outside':
      return `${finding.rule}: ${path}:${finding.line} uses ${finding.pattern} (${finding.job}). Owner paths: ${finding.paths.join(', ')}`;
  }
}

async function matchesCheckout(path: string, mode: string) {
  try {
    const stat = await lstat(path);
    return mode === '040000' ? stat.isDirectory() : stat.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// A single literal tree query includes ancestors (-t), even for unchanged owner files.
async function ownerModes(repoDir: string, candidate: Candidate, owners: readonly SubsystemOwner[], stop: AbortSignal) {
  const modes = new Map<string, string>();
  const paths = new Set(owners.flatMap(owner => [...owner.paths, ...owner.pureRoots.map(root => root.path)])
    .map(path => path.replace(/\/$/, '')));
  if (!paths.size) return modes;
  const raw = await runGitBytes(repoDir, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '--full-tree',
    '-t', '-z', candidate.to, '--', ...paths], stop, DIFF_LIMITS.maxTotalBytes);
  // Overlapping pathspecs can also list siblings. Only inspect declared paths and their parents.
  for (const path of paths) {
    const slash = path.lastIndexOf('/');
    if (slash >= 0) paths.add(path.slice(0, slash));
  }
  const entries = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0');
  if (entries.pop() !== '') throw new Error('Incomplete owner tree');
  for (const entry of entries) {
    const match = /^(\d{6}) (?:blob|tree|commit) [a-f0-9]+\t(.+)$/s.exec(entry);
    if (!match) throw new Error('Invalid owner tree entry');
    const mode = match[1]!;
    const path = match[2]!;
    if (!paths.has(path)) continue;
    if (candidate.materialized) {
      // Git lists parents first. Never walk through a missing or substituted directory.
      const slash = path.lastIndexOf('/');
      if (slash >= 0 && modes.get(path.slice(0, slash)) !== '040000') continue;
      stop.throwIfAborted();
      if (!await matchesCheckout(join(repoDir, path), mode)) continue;
    }
    modes.set(path, mode);
  }
  return modes;
}

/** Pin the policy and UTC day before any Git waits. The publisher must revalidate this basis. */
export async function checkGuardrails(conn: SqlConnection, repoDir: string, candidate: Candidate) {
  const { from, to, signal, now = Date.now } = candidate;
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
  const end = performance.now() + DIFF_LIMITS.gitTimeoutMs;
  const stop = AbortSignal.any([signal, deadline]);
  try {
    const at = now();
    const { rows, rev } = new OwnersStore(conn).read();
    const basis = { from, to, ownerRev: rev, utcDay: new Date(at).toISOString().slice(0, 10) };
    const input = await readGuardInput(repoDir, from, to, stop);
    if (!input.complete) throw new Error(input.reason);
    const modes = await ownerModes(repoDir, candidate, rows, stop);
    function checkDeadline() {
      stop.throwIfAborted();
      if (performance.now() >= end) throw new Error('Guardrail inspection timed out');
    }
    stop.throwIfAborted();
    const { checkChange, findings } = createGuardrailEvaluator(rows, modes, at);
    checkDeadline();
    // Keep each file's token context intact and service queued stops even after the last file.
    for (const change of input.changes) {
      checkChange(change);
      await scheduler.yield();
      checkDeadline();
    }
    const first = findings[0];
    if (!first) return { passed: true, basis } as const;
    return {
      passed: false, failureKind: 'tests_failed', basis, findings,
      summary: describe(first) + (findings.length > 1 ? ` (+${findings.length - 1} more)` : ''),
    } as const;
  } catch (error) {
    signal.throwIfAborted();
    const reason = deadline.aborted ? 'Timed out' : String(error).slice(0, 512);
    return { passed: false, failureKind: 'did_not_run', summary: `Guardrail inspection incomplete. ${reason}` } as const;
  }
}
