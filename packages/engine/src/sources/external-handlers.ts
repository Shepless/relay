// Pull requests and webhook administration remain available regardless of the selected backlog.
import type { RpcHandlerMap, RpcInput, RpcOutput } from '@relay-v3/contract';
import type { HostInput, HostOutput } from '../tools/preview';

type Handlers = Pick<RpcHandlerMap, 'external.items' | 'external.react'>;

const webhookAnswer = async (status: Promise<HostOutput<'host.github.webhook'>>) => ({ op: 'webhook' as const, webhook: await status });

type Items = RpcInput<'external.items'>;
type WebhookOp = Extract<Items, { op: 'webhook_get' | 'webhook_register' | 'webhook_remove' }>;
const isWebhookOp = (input: Items): input is WebhookOp => input.op.startsWith('webhook_');
const webhookCall = (input: WebhookOp): HostInput<'host.github.webhook'> =>
  input.op === 'webhook_get' ? { op: 'get', ...(input.refresh === undefined ? {} : { refresh: input.refresh }) } : { op: input.op === 'webhook_register' ? 'register' : 'remove' };

type Result = RpcOutput<'external.items'>;
type Settings = Extract<Result, { op: 'settings' }>['settings'];

export function externalHandlers(
  issues: {
    settings(): Settings;
    setSettings(input: Extract<Items, { op: 'settings_set' }>): Settings;
    list(input: Extract<Items, { op: 'list' }>): Promise<Result>;
    inspect(remoteId: string): Promise<Result>;
    importIssue(input: Extract<Items, { op: 'import' }>): Promise<Result>;
    linksFor(input: Extract<Items, { op: 'links' }>): Result;
    unlink(linkId: string): Result;
  },
  pulls: {
    list(input: Extract<Items, { op: 'pulls' | 'pull_status' }>): Promise<Result>;
    own(prNumber: number): Promise<Result>;
    react: Handlers['external.react'];
  },
  webhook: (input: HostInput<'host.github.webhook'>) => Promise<HostOutput<'host.github.webhook'>>,
): Handlers {
  return {
    'external.items': async (input) => {
      if (isWebhookOp(input)) return webhookAnswer(webhook(webhookCall(input)));
      switch (input.op) {
        case 'settings_get': return { op: 'settings', settings: issues.settings() };
        case 'settings_set': return { op: 'settings', settings: issues.setSettings(input) };
        case 'list': return issues.list(input);
        case 'pull_status':
        case 'pulls': return pulls.list(input);
        case 'own': return pulls.own(input.prNumber);
        case 'inspect': return issues.inspect(input.remoteId);
        case 'import': return issues.importIssue(input);
        case 'links': return issues.linksFor(input);
        case 'unlink': return issues.unlink(input.linkId);
      }
    },
    'external.react': (input) => pulls.react(input),
  };
}
