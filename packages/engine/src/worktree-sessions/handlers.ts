// The `git.workspace` procedure and the `worktrees` view: pairing workspaces listed from `project.db`, their live diff read
// from the checkout, and start, hand-off and discard answered by `WorktreeSessionService`, which holds every safety rule.
import { isId, type RpcHandlerMap, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { linkedKeyColumn, linkedKeyOf, type SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { readPairDiff, type DiffPlaces } from '../git/diff';
import type { ViewSource } from '../views/hub';
import type { WorktreeSessionService } from './service';

type Workspaces = Extract<RpcOutput<'git.workspace'>, { op: 'list' }>['workspaces'];
type StartInput = Extract<RpcInput<'git.workspace'>, { op: 'start' }>;
type StartOutput = Extract<RpcOutput<'git.workspace'>, { op: 'start' }>;
type Listing = { readonly workspaces: Workspaces };
type Row = Omit<Workspaces[number], 'state' | 'ticket' | 'lockedForLeadAt' | 'unread'> & { readonly ticketJson: string | null; readonly unread: number };

/** Finished workspaces listed beside the ones being worked in. */
const FINISHED_LISTED = 20;
const COLUMNS = `SELECT w.session_id AS sessionId, coalesce(s.title, '') AS title, w.milestone_id AS milestoneId, w.slice_id AS sliceId,
  coalesce(x.branch, 'pair/' || w.session_id) AS branch, w.created_at AS createdAt, w.handed_off_at AS handedOffAt, w.discarded_at AS discardedAt,
  s.last_notify_ordinal > s.last_read_ordinal AS unread,
  coalesce(${linkedKeyColumn('session_id', 'w.session_id')}, ${linkedKeyColumn('slice_id', 'w.slice_id')}) AS ticketJson
  FROM worktree_sessions AS w JOIN sessions AS s ON s.id = w.session_id
  LEFT JOIN worktrees AS x ON x.id = 'pair-' || w.session_id`;
const WORKING = `${COLUMNS} WHERE w.handed_off_at IS NULL AND w.discarded_at IS NULL ORDER BY w.created_at DESC, w.session_id`;
const FINISHED = `${COLUMNS} WHERE w.handed_off_at IS NOT NULL OR w.discarded_at IS NOT NULL ORDER BY w.created_at DESC, w.session_id LIMIT ${FINISHED_LISTED}`;

const stateOf = ({ discardedAt, handedOffAt }: Pick<Row, 'discardedAt' | 'handedOffAt'>): Workspaces[number]['state'] => (discardedAt !== null ? 'discarded' : handedOffAt !== null ? 'handed_off' : 'working');

function listWorkspaces(conn: Pick<SqlConnection, 'prepare'>): Listing {
  const rows = [...conn.prepare(WORKING).all(), ...conn.prepare(FINISHED).all()] as unknown as Row[];
  return {
    workspaces: rows.map(({ ticketJson, unread, ...row }) => {
      const ticket = linkedKeyOf(ticketJson);
      return { ...row, lockedForLeadAt: null, state: stateOf(row), unread: unread === 1, ...(ticket === undefined ? {} : { ticket }) };
    }),
  };
}

/** The `worktrees` view: re-read only when a workspace row or link, or a conversation it lists (its title or read cursor), changed. */
export function worktreesSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<Listing> {
  return {
    tables: new Set(['worktree_sessions', 'sessions', 'work_links', 'worktrees']),
    load: () => listWorkspaces(conn),
    update(current, changes) {
      const chats = [...(changes.get('sessions') ?? [])].map(String);
      if (!changes.has('worktree_sessions') && !changes.has('work_links') && !changes.has('worktrees') && !current.workspaces.some((each) => chats.includes(each.sessionId))) return current;
      const next = listWorkspaces(conn);
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

async function startWorkspace(service: WorktreeSessionService, input: StartInput): Promise<StartOutput> {
  const { sessionId, title, prompt, milestoneId, sliceId } = input;
  if (sessionId === undefined || title !== undefined || prompt !== undefined) throw new Error('Starting a new prototype with a title or prompt is not available yet');
  const { path, branch } = await service.start(sessionId, {
    ...(milestoneId === undefined ? {} : { milestoneId }),
    ...(sliceId === undefined ? {} : { sliceId }),
  });
  return { op: 'start', sessionId, path, branch };
}

export function worktreeHandlers(conn: Pick<SqlConnection, 'prepare'>, service: WorktreeSessionService, places: DiffPlaces): Pick<RpcHandlerMap, 'git.workspace'> {
  return {
    'git.workspace': async (input) => {
      switch (input.op) {
        case 'list':
          return { op: 'list', ...listWorkspaces(conn) };
        case 'start':
          return startWorkspace(service, input);
        case 'diff':
          return { op: 'diff', diff: await readPairDiff(places, service.liveWorkspace(input.sessionId), input.path, input.fullFile) };
        case 'handOff': {
          const { sliceId, alreadyHandedOff } = await service.handOff(input.sessionId, {
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.intent === undefined ? {} : { intent: input.intent }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
          });
          if (!isId('slice', sliceId)) throw new Error('The hand-off made no valid slice', { cause: sliceId });
          return { op: 'handOff', sliceId, alreadyHandedOff };
        }
        case 'discard':
          await service.discard(input.sessionId);
          return { op: 'discard' };
        case 'handToLead':
        case 'unlock':
          throw new Error('Locking a prototype for Lead is not available yet');
      }
    },
  };
}
