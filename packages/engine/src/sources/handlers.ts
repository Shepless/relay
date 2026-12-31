// The `work.get` and `work.act` procedures: the one way the web app and Lead browse, edit and start work from the project's
// backlog. Every answer comes from `WorkService` (so no source is named here) and a source's failure is an answer, not a throw.
import type { Detail, RpcHandlerMap, RpcInput, RpcOutput, WorkResult } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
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

const DONE_STATES = new Set(['completed', 'released']);
type Progress = Detail['row']['progress'];

/**
 * The state of every slice behind each attached link, one query for a whole page. A link to a quick task or plan names its
 * slice, a pairing chat reaches its slice once handed off, a milestone link covers all of the milestone's slices.
 */
export function attachedProgress(conn: SqlConnection, source: string, namespace: string, ids: readonly string[]): (id: string) => Progress {
  if (!ids.length) return () => 'not_started';
  const rows = conn
    .prepare(
      `SELECT l.remote_id AS itemId, COALESCE(s.state, ps.state, ms.state) AS state
       FROM work_links l
       LEFT JOIN slices s ON s.id = l.slice_id
       LEFT JOIN worktree_sessions ws ON ws.session_id = l.session_id
       LEFT JOIN slices ps ON ps.id = ws.slice_id
       LEFT JOIN slices ms ON ms.milestone_id = l.milestone_id
       WHERE l.source = ? AND l.namespace = ? AND l.ended_at IS NULL AND l.remote_id IN (${ids.map(() => '?').join(',')})`,
    )
    .all(source, namespace, ...ids) as { itemId: string; state: string | null }[];
  const byItem = new Map<string, Progress>();
  for (const { itemId, state } of rows) {
    // All attached work must finish, including links that have no slice yet.
    if (byItem.get(itemId) !== 'in_progress') {
      byItem.set(itemId, state !== null && DONE_STATES.has(state) ? 'done' : 'in_progress');
    }
  }
  return (id) => byItem.get(id) ?? 'not_started';
}
