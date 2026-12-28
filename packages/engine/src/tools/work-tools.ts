// Lead's `work` tool: the project's backlog through the `work.get` and `work.act` procedures, as the owner's Work screen
// calls them. Browsing, editing and starting work run at once; nothing here reaches a remote worker (the registry gives the
// tool to Lead alone).
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { ToolParts } from './actions';
import { idOf, optionalText, text, type Args } from './pipeline-tools';

type Procedures = Pick<RpcHandlerMap, 'work.get' | 'work.act'>;

const keyOf = (args: Args): { source: string; namespace: string; remoteId: string } => ({
  source: text(args, 'source'), namespace: typeof args.namespace === 'string' ? args.namespace : '', remoteId: text(args, 'remoteId'),
});

/** The request every start carries: which item, and the one id that makes a repeated call start the work once. */
const startOf = (args: Args): { key: ReturnType<typeof keyOf>; requestId: string; previewDigest?: string } => {
  const previewDigest = optionalText(args, 'previewDigest');
  return { key: keyOf(args), requestId: text(args, 'requestId'), ...(previewDigest === undefined ? {} : { previewDigest }) };
};

export function workTools(procedures: Procedures): ToolParts {
  return {
    work: {
      list: (args) => procedures['work.get']({
        op: 'list',
        ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}), ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }),
      read: (args) => procedures['work.get']({ op: 'read', key: keyOf(args) }),
      create: (args) => procedures['work.act']({ op: 'create', title: text(args, 'title'), ...(typeof args.body === 'string' ? { body: args.body } : {}) }),
      edit: (args) => procedures['work.act']({
        op: 'edit', key: keyOf(args), title: text(args, 'title'), body: typeof args.body === 'string' ? args.body : '', rev: text(args, 'rev'),
      }),
      quick: (args) => {
        const title = optionalText(args, 'title');
        return procedures['work.act']({
          op: 'quick', ...startOf(args), intent: text(args, 'intent'),
          ...(title === undefined ? {} : { title }), ...(Array.isArray(args.fileHints) ? { fileHints: args.fileHints.map(String) } : {}),
        });
      },
      plan: (args) => procedures['work.act']({
        op: 'plan', ...startOf(args), milestoneTitle: text(args, 'milestoneTitle'),
        ...(typeof args.goal === 'string' ? { goal: args.goal } : {}), slices: Array.isArray(args.slices) ? args.slices : [],
      }),
      pair: (args) => procedures['work.act']({ op: 'pair', ...startOf(args), sessionId: idOf(args, 'sessionId', 'session') }),
    },
  };
}
