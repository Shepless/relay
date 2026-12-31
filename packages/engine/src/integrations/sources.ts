import { ExternalLinksStore, type SqlConnection } from '@relay-v3/storage';
import type { Worktrees } from '../git/worktrees';
import type { ProjectIntegrationsStore } from './registry';
import { GithubActions, type GithubActionsDeps } from '../external/github-actions';
import { GithubPullList, type GithubPullListDeps } from '../external/github-pull-list';
import { readGithubRepo } from '../external/github-api';
import { runCommand as runGitCommand } from '../git/github';
import { fetchRemoteBranch } from '../git/merge-queue';
import { LocalWorkSource } from '../sources/local-work';
import { WorkService } from '../sources/work';
import { externalHandlers } from '../sources/external-handlers';
import type { HostBridge, HostInput } from '../tools/preview';

type SourceDeps = Pick<GithubActionsDeps, 'recordsDir' | 'repoDir' | 'now' | 'starter' | 'chats' | 'kick' | 'projectId' | 'mainBranch'> & {
  readonly bridge: Pick<HostBridge, 'host'>;
  readonly worktrees: Worktrees;
  readonly run?: GithubActionsDeps['run'];
};

function githubServices(conn: SqlConnection, { bridge, worktrees, run = runGitCommand, ...deps }: SourceDeps) {
  const pulls: GithubPullListDeps['pulls'] = (input) => bridge.host('host.github.pulls', input);
  const shared = { run, pulls, repoDir: deps.repoDir, projectId: deps.projectId, mainBranch: deps.mainBranch };
  const actions = new GithubActions({
    ...deps, ...shared, conn, fetchBranch: (branch) => fetchRemoteBranch(worktrees, run, branch),
  });
  const links = new ExternalLinksStore(conn, deps.now);
  const list = new GithubPullList({ ...shared, alertsOn: () => links.readGithub().prAlerts });
  return {
    actions,
    hosting: {
      list: list.list.bind(list),
      own: list.own.bind(list),
      react: actions.reactToPullAlert.bind(actions),
    },
    webhook: (input: HostInput<'host.github.webhook'>) => bridge.host('host.github.webhook', input),
    alerts: () => pulls({ op: 'alerts' }),
    repo: () => readGithubRepo(run, deps.repoDir),
  };
}

export const CODE_HOSTING_FACTORIES = { github: githubServices };
type ExternalServices = ReturnType<typeof githubServices>;

export const WORK_FACTORIES = {
  'relay-local': ({ conn, now }: { conn: SqlConnection; now: () => number }) => new LocalWorkSource(conn, now),
  github: ({ github }: { github: ExternalServices }) => github.actions.work,
};

export function projectSources(conn: SqlConnection, bindings: ProjectIntegrationsStore, deps: SourceDeps) {
  // Share issue snapshots and in-flight starts across both entry points. Only Work follows the saved binding.
  const github = CODE_HOSTING_FACTORIES.github(conn, deps);
  const context = { conn, now: deps.now, github };
  const factories = Object.fromEntries(Object.entries(WORK_FACTORIES).map(([key, factory]) =>
    [key, () => factory(context)]));
  return {
    work: new WorkService(bindings, factories),
    external: externalHandlers(github.actions, github.hosting, github.webhook),
    alerts: github.alerts,
    repo: github.repo,
  };
}
