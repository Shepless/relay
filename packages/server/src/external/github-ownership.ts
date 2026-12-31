import { RPC_CATALOG, type EngineToServer, type ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

type PullsCall = Extract<Extract<EngineToServer, { type: 'host.call' }>['call'], { name: 'host.github.pulls' }>;
type PullsAnswer = Extract<Extract<ServerToEngine, { type: 'host.answer' }>['answer'], { name: 'host.github.pulls' }>;

export interface GithubOwnershipOptions {
  readonly store: Pick<GlobalStore, 'githubPulls'>;
  /** Looks at the pull requests that are due now, so an adopted one shows its status at once. */
  readonly watcher: { tick(): Promise<void> };
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The host-side half of "Pull requests": which project watches each open pull request of a repository, and the owner's
 * one-click Own. Every decision is about the calling project only, and ownership is never given back.
 */
export class GithubOwnership {
  constructor(private readonly options: GithubOwnershipOptions) {}

  async handle(projectId: string, call: PullsCall['input']): Promise<PullsAnswer['output']> {
    const { githubPulls } = this.options.store;
    if (call.op === 'pull_status') {
      const { op, prNumber } = call;
      const row = githubPulls.pullStatus(projectId, call.repo, prNumber);
      const missing = { op, prNumber, status: null };
      if (!row) return missing;
      const saved = readSummary(row.summaryJson, row.headSha, `https://github.com/${row.repo}/pull/${prNumber}`);
      if (!saved) return missing;
      // Only versioned evidence carries author roles.
      const { state, draft, checks, review, conflicting, conflictCertain, checksPartial, activityPartial, detail } = saved;
      const parsed = RPC_CATALOG['external.items'].output.safeParse({
        op, prNumber, status: {
          repo: row.repo, headSha: row.headSha, stale: row.stale, state, draft, checks, review, conflicting,
          conflictCertain, checksPartial, activityPartial, detail: saved['v'] === 1 ? detail ?? null : null,
        },
      });
      return parsed.ok && parsed.value.op === op ? parsed.value : missing;
    }
    const watching = githubPulls.watchedRepos().some((w) => w.projectId === projectId && sameRepo(w.repo, call.repo));
    if (call.op === 'observe') {
      // The signed-in user's own pull requests (forks included) go to the earliest project watching the repository, but only when this project is that watcher.
      if (watching) githubPulls.claimAuthored(call.pulls.filter((p) => p.mine).map((p) => ({ ...p, repo: call.repo })));
      return { op: 'observed', watching, owners: githubPulls.ownersOf(call.repo, call.pulls.map((p) => p.prNumber)) };
    }
    if (!watching) return { op: 'refused', block: 'alerts_off' };
    const adopted = githubPulls.adopt(projectId, { ...call.pull, repo: call.repo });
    if (!adopted.ok) return { op: 'refused', block: 'owned_elsewhere' };
    await this.options.watcher.tick();
    return { op: 'owned' };
  }
}

function readSummary(json: string, headSha: string | null, prUrl: string): Record<string, unknown> | null {
  if (Buffer.byteLength(json) > 4096) return null;
  const saved = JSON.parse(json) as Record<string, unknown> | null;
  if (!saved || (saved['v'] !== undefined && saved['v'] !== 1)) return null;
  if (saved['headOid'] !== undefined && saved['headOid'] !== headSha) return null;
  if (saved['prUrl'] !== undefined && saved['prUrl'] !== prUrl) return null;
  return saved;
}
