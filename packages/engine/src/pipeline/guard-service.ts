import type { SubsystemOwner } from '@relay-v3/contract';
import { OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { progressDeadline } from '../git/deadline';
import { visitGuardChanges } from '../git/guard-input';
import { createGuardrailEvaluator } from '../guardrails/evaluate';
import { pinnedOwnerModes } from '../guardrails/lookup';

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

async function ownerModes(repoDir: string, candidate: Candidate, owners: readonly SubsystemOwner[], stop: AbortSignal) {
  const pinned = await pinnedOwnerModes(repoDir, candidate.to, owners, stop);
  if (!candidate.materialized) return pinned;
  const modes = new Map<string, string>();
  // Git lists parents first. Never walk through a missing or substituted directory.
  for (const [path, mode] of pinned) {
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && modes.get(path.slice(0, slash)) !== '040000') continue;
    stop.throwIfAborted();
    if (await matchesCheckout(join(repoDir, path), mode)) modes.set(path, mode);
  }
  return modes;
}

/** Pin the policy and UTC day before any Git waits. The publisher must revalidate this basis. */
export async function checkGuardrails(conn: SqlConnection, repoDir: string, candidate: Candidate) {
  const { from, to, signal, now = Date.now } = candidate;
  signal.throwIfAborted();
  const deadline = progressDeadline(signal);
  const stop = deadline.signal;
  try {
    const at = now();
    const { rows, rev } = new OwnersStore(conn).read();
    const basis = { from, to, ownerRev: rev, utcDay: new Date(at).toISOString().slice(0, 10) };
    const modes = await ownerModes(repoDir, candidate, rows, stop);
    stop.throwIfAborted();
    deadline.progress();
    const { checkChange, findings, omitted } = createGuardrailEvaluator(rows, modes, at, deadline.progress);
    // Keep each file's token context intact and service queued stops even after the last file.
    const input = await visitGuardChanges(repoDir, from, to, stop, async change => {
      await checkChange(change);
      deadline.progress();
      await scheduler.yield();
      stop.throwIfAborted();
    });
    if (!input.complete) throw new Error(input.reason);
    const first = findings[0];
    if (!first) return { passed: true, basis } as const;
    const more = findings.length - 1 + omitted();
    return {
      passed: false, failureKind: 'tests_failed', basis, findings, omitted: omitted(),
      summary: describe(first) + (more ? ` (+${more} more)` : ''),
    } as const;
  } catch (error) {
    signal.throwIfAborted();
    const reason = deadline.expired.aborted ? 'Timed out' : String(error).slice(0, 512);
    return { passed: false, failureKind: 'did_not_run', summary: `Guardrail inspection incomplete. ${reason}` } as const;
  } finally {
    deadline.done();
  }
}
