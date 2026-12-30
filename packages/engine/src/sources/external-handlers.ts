// The `external.items` and `external.react` procedures: the one way the web app and Lead reach the project's GitHub Issues,
// Work Source settings and pull-request alerts. Each op is one call to `GithubActions`; a failure of GitHub is an answer
// (`fault`), never a throw.
import type { RpcHandlerMap, RpcInput } from '@relay-v3/contract';
import type { GithubActions } from '../external/github-actions';
import type { GithubPullList } from '../external/github-pull-list';
import type { HostInput, HostOutput } from '../tools/preview';

type Handlers = Pick<RpcHandlerMap, 'external.items' | 'external.react'>;

const webhookAnswer = async (status: Promise<HostOutput<'host.github.webhook'>>) => ({ op: 'webhook' as const, webhook: await status });

type WebhookOp = Extract<RpcInput<'external.items'>, { op: 'webhook_get' | 'webhook_register' | 'webhook_remove' }>;
const isWebhookOp = (input: RpcInput<'external.items'>): input is WebhookOp => input.op.startsWith('webhook_');
const webhookCall = (input: WebhookOp): HostInput<'host.github.webhook'> =>
  input.op === 'webhook_get' ? { op: 'get', ...(input.refresh === undefined ? {} : { refresh: input.refresh }) } : { op: input.op === 'webhook_register' ? 'register' : 'remove' };

export function externalHandlers(github: GithubActions, pulls: GithubPullList, webhook: (input: HostInput<'host.github.webhook'>) => Promise<HostOutput<'host.github.webhook'>>): Handlers {
  return {
    'external.items': async (input) => {
      if (isWebhookOp(input)) return webhookAnswer(webhook(webhookCall(input)));
      switch (input.op) {
        case 'settings_get': return { op: 'settings', settings: github.settings() };
        case 'settings_set': return { op: 'settings', settings: github.setSettings(input) };
        case 'list': return github.list(input);
        case 'pulls': return pulls.list(input);
        case 'own': return pulls.own(input.prNumber);
        case 'inspect': return github.inspect(input.remoteId);
        case 'import': return github.importIssue(input);
        case 'links': return github.linksFor(input);
        case 'unlink': return github.unlink(input.linkId);
      }
    },
    'external.react': (input) => github.reactToPullAlert(input),
  };
}
