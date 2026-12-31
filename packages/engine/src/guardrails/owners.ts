import { DIFF_LIMITS, subsystemOwners, type SubsystemOwner } from '@relay-v3/contract';
import type { OwnersStore } from '@relay-v3/storage';
import { runGit, type GitProject } from '../git/git';
import { draftOwners } from './draft';
import { evaluateGuardrails } from './evaluate';
import { pinnedOwnerModes, scanOutside, sitePage } from './lookup';
import { ownsPath } from './paths';

type Proposal = { expectedRev: number; base: string; rows: readonly SubsystemOwner[] };
type Impact = { id: string; pattern: string; path: string; line: number; column: number };

function missingPaths(rows: readonly SubsystemOwner[], modes: ReadonlyMap<string, string>) {
  return evaluateGuardrails({ complete: true, changes: [] }, rows, modes, 0)
    .filter(item => item.rule === 'owner').map(({ job, path }) => ({ job, path }));
}

export async function inspectOwnerPaths(repo: string, base: string, rows: readonly SubsystemOwner[], signal?: AbortSignal) {
  return missingPaths(rows, await pinnedOwnerModes(repo, base, rows, signal));
}

export class OwnerService {
  constructor(private readonly project: Pick<GitProject, 'repoDir' | 'mainBranch'>, private readonly store: OwnersStore) {}

  private async checkTarget(base: string, signal: AbortSignal) {
    const branch = this.project.mainBranch;
    const target = await runGit(this.project.repoDir,
      ['--no-replace-objects', 'rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}'], signal);
    signal.throwIfAborted();
    if (branch !== this.project.mainBranch || target.trim() !== base) throw new Error('Module target changed. Reload before saving.');
  }

  private async inspect({ expectedRev, base, rows: input }: Proposal, signal?: AbortSignal, cursor?: string, limit?: number) {
    const rows = subsystemOwners.parse(input);
    const current = this.store.read();
    if (current.rev !== expectedRev || (current.configured && current.base !== base)) {
      throw new Error('Modules or target changed. Reload before saving.');
    }
    const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const repo = this.project.repoDir;
    await this.checkTarget(base, stop);
    if (!current.configured) {
      if (!rows.length) throw new Error('Approve at least one initial module');
      const draft = await draftOwners(repo, base, stop);
      if (draft.hasCode === null) throw new Error(draft.error);
      if (!draft.hasCode) throw new Error('Approval requires committed code');
    }
    const previous = new Map(current.rows.map(row => [row.id, row]));
    const counts = new Map(rows.map(row => [row.id, new Map(row.protectedPatterns.map(pattern => [pattern, 0]))]));
    const impact = sitePage<Impact>(cursor, limit);
    const { modes, snapshot } = await scanOutside(repo, base, rows, (row, site) => {
      const rules = counts.get(row.id)!;
      rules.set(site.pattern, rules.get(site.pattern)! + 1);
      const old = previous.get(row.id);
      if (!old?.protectedPatterns.includes(site.pattern) || ownsPath(old, site.path)) impact.add({ id: row.id, ...site });
    }, stop);
    const missing = missingPaths(rows, modes);
    const preview = { expectedRev, base, rows: rows.map(row => ({
      ...row, counts: [...counts.get(row.id)!].map(([pattern, current]) => ({ pattern, current })),
    })), missing, impacted: impact.finish(expectedRev, 'impact:' + snapshot) };
    await this.checkTarget(base, stop);
    return { preview, counts, rows };
  }

  async preview(proposal: Proposal, options: { signal?: AbortSignal; cursor?: string; limit?: number } = {}) {
    return (await this.inspect(proposal, options.signal, options.cursor, options.limit)).preview;
  }

  /** Recompute from the approved proposal. Never accept observations from the preview client. */
  async saveApproved(proposal: Proposal, signal?: AbortSignal) {
    const { preview, counts, rows } = await this.inspect(proposal, signal);
    signal?.throwIfAborted();
    if (preview.missing.length) throw new Error('Missing or invalid module path');
    return this.store.saveApproved(preview.expectedRev, preview.base, rows, counts);
  }
}
