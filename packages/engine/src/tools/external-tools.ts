// Lead's `external_read` and `external` tools: the project's GitHub Issues, Work Source settings and pull-request alerts
// through the `external.items` and `external.react` procedures, as the owner's window calls them. Each call is checked
// against the procedure's own input schema, so a tool and a screen accept exactly the same thing; nothing here reaches a
// remote worker (the registry gives both tools to Lead alone).
import { RPC_CATALOG, type RpcHandlerMap, type RpcInput } from '@relay-v3/contract';
import type { ToolParts } from './actions';
import type { Args } from './pipeline-tools';

type Procedures = Pick<RpcHandlerMap, 'external.items' | 'external.react'>;

/** The fields of `args` named in `keys` that were given, for the procedure to check. */
const given = (args: Args, ...keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));

/** `args` as an `external.items` call of `op`; the procedure refuses anything it does not take. */
const items = (procedures: Procedures, op: RpcInput<'external.items'>['op'], args: Args, ...keys: readonly string[]) =>
  procedures['external.items'](RPC_CATALOG['external.items'].input.parse({ ...(keys.length ? given(args, ...keys) : args), op }));

export function externalTools(procedures: Procedures): ToolParts {
  return {
    external_read: {
      settings: () => items(procedures, 'settings_get', {}),
      list: (args) => items(procedures, 'list', args, 'search', 'filter', 'cursor', 'limit'),
      pulls: (args) => items(procedures, 'pulls', args, 'cursor', 'limit'),
      pull_status: async (args) => {
        const result = await items(procedures, 'pull_status', args, 'prNumber');
        if (result.op !== 'pull_status' || !result.status?.detail) return result;
        // Saved titles have no author role. Keep thread positions without quoting untrusted messages.
        const { title: _title, items: messages, ...detail } = result.status.detail;
        const safe = messages.map(message => message.author.role === 'team' || message.author.role === 'bot'
          ? message : { id: message.id, g: message.g, withheld: true });
        return { ...result, status: { ...result.status, detail: { ...detail, items: safe } } };
      },
      webhook: (args) => items(procedures, 'webhook_get', args, 'refresh'),
      inspect: (args) => items(procedures, 'inspect', args, 'remoteId'),
      links: (args) => items(procedures, 'links', args, 'sliceId', 'milestoneId', 'sessionId'),
    },
    external: {
      // Keep source and GitHub changes in the same transaction, including recovery from an unavailable binding.
      set_settings: (args) => items(procedures, 'settings_set', args),
      import: (args) => items(procedures, 'import', { includeOutsiderCommentIds: [], ...args }, 'requestId', 'remoteId', 'destination', 'includeOutsiderCommentIds'),
      own: (args) => items(procedures, 'own', args, 'prNumber'),
      webhook_register: () => items(procedures, 'webhook_register', {}),
      webhook_remove: () => items(procedures, 'webhook_remove', {}),
      unlink: (args) => items(procedures, 'unlink', args, 'linkId'),
      // the tool's `action` names what it does, so the alert's own choice travels as `reaction`
      react: (args) => procedures['external.react'](RPC_CATALOG['external.react'].input.parse({
        ...given({ includeOutsiderCommentIds: [], ...args }, 'requestId', 'prNumber', 'alertKind', 'fingerprint', 'includeOutsiderCommentIds'),
        action: args.reaction,
      })),
    },
  };
}
