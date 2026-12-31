// The `work.get` and `work.act` procedures: the one way the web app and Lead browse, edit and start work from the project's
// backlog. Every answer comes from `WorkService` (so no source is named here) and a source's failure is an answer, not a throw.
import type { Detail, RpcHandlerMap, RpcInput, RpcOutput, WorkResult } from '@relay-v3/contract';
import type { WorkService } from './work';
import type { Started, WorkStarter } from './start';

type Handlers = Pick<RpcHandlerMap, 'work.get' | 'work.act'>;
type Fault = Extract<RpcOutput<'work.act'>, { op: 'fault' }>;

const LIST_LIMIT = 30;

const faultOf = <T>(result: Extract<WorkResult<T>, { ok: false }>): Fault => ({ op: 'fault', fault: result.fault });

const startedOf = ({ link, repeated }: Started): Extract<RpcOutput<'work.act'>, { op: 'started' }> => ({
  op: 'started',
  started: { linkId: link.id, kind: link.kind, sliceId: link.sliceId, sessionId: link.sessionId, milestoneId: link.milestoneId, repeated },
});

type Act = RpcInput<'work.act'>;
type Start = Exclude<Act, { op: 'create' | 'edit' }>;

/** A source can bind the only safe start to the exact item it read. Only the data crosses RPC. */
export class ProtectedDetail implements Detail {
  constructor(readonly row: Detail['row'], readonly body: string, readonly rev: string,
    readonly start: (input: Start) => Promise<RpcOutput<'work.act'>>) {}
}

/** Starts the work an item's `start` request names, once the item is known to exist. */
async function startWork(starter: WorkStarter, input: Start): Promise<Started> {
  const common = { key: input.key, requestId: input.requestId, ...(input.previewDigest === undefined ? {} : { previewDigest: input.previewDigest }) };
  if (input.op === 'pair') return starter.startPair({ ...common, sessionId: input.sessionId });
  if (input.op === 'quick') {
    return starter.start({
      ...common, how: 'quick', intent: input.intent,
      ...(input.title === undefined ? {} : { title: input.title }), ...(input.fileHints === undefined ? {} : { fileHints: input.fileHints }),
    });
  }
  return starter.start({ ...common, how: 'plan', milestoneTitle: input.milestoneTitle, ...(input.goal === undefined ? {} : { goal: input.goal }), slices: input.slices });
}

export function workHandlers(service: WorkService, starter: WorkStarter): Handlers {
  return {
    'work.get': async (input) => {
      if (input.op === 'read') {
        const found = await service.read(input.key);
        if (!found.ok) return faultOf(found);
        const { row, body, rev } = found.value;
        return { op: 'read', detail: { row, body, rev } };
      }
      const capabilities = service.capabilities();
      if (!capabilities.ok) return faultOf(capabilities);
      const page = await service.list({ cursor: input.cursor ?? null, limit: input.limit ?? LIST_LIMIT });
      return page.ok ? { op: 'list', canEdit: capabilities.value.edit, rows: page.value.rows, next: page.value.next } : faultOf(page);
    },
    'work.act': async (input) => {
      if (input.op === 'create' || input.op === 'edit') {
        const saved = input.op === 'create'
          ? await service.create({ title: input.title, body: input.body ?? '' })
          : await service.edit(input.key, { title: input.title, body: input.body, rev: input.rev });
        return saved.ok ? { op: 'saved', detail: saved.value } : faultOf(saved);
      }
      // Work is only started from an item the backlog still has.
      const item = await service.read(input.key);
      if (!item.ok) return faultOf(item);
      if (item.value instanceof ProtectedDetail) return item.value.start(input);
      return startedOf(await startWork(starter, input));
    },
  };
}
