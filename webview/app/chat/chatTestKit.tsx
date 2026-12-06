import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { ItemActions } from './Items';

// Shared fixtures for the chat screen tests (chat*.test.tsx): the journal items, turns and session the runtime
// would hand the chat. A plain module, imported, never copied.


/** Fixed journal fixtures: what the runtime would hand the chat. */
export let ordinal = 0;
export const item = (kind: Item['kind'], turnId: string | null, payload: Record<string, unknown>, more: Partial<Item> = {}): Item => ({
  sessionId: 's1',
  itemId: `i${++ordinal}`,
  turnId,
  ordinal,
  revision: 1,
  kind,
  payload,
  hidden: false,
  createdAt: 0,
  updatedAt: 0,
  ...more,
});
export const turn = (id: string, n: number, source: Turn['source'], state: Turn['state']): Turn => ({
  id,
  sessionId: 's1',
  ordinal: n,
  source,
  state,
  stopReason: null,
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  treeBefore: null,
  treeAfter: null,
});
export const session = (state: Session['state']): Session => ({
  id: 's1',
  agentName: 'Lead',
  runnerKind: 'generic',
  runnerSessionId: 'r1',
  worktreeId: null,
  parentSessionId: null,
  dispatchId: null,
  state,
  cwd: '/work/project',
  runner: null,
  baseTree: null,
  createdAt: 0,
  updatedAt: 0,
  doneAt: null,
});
export const actions: ItemActions = { cwd: '/work/project', openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined };
export const count = (html: string, piece: string) => html.split(piece).length - 1;
export const resetOrdinal = () => {
  ordinal = 0;
};
