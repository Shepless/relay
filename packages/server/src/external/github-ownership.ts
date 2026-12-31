import type { EngineToServer, ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { describePullAlert } from '../control/host-inbox';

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
    if (call.op === 'alerts') return { op: 'alerts', alerts: githubPulls.listActiveAlerts(projectId).map(describePullAlert) };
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
