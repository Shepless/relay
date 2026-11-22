import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Dashboard, Work } from '../../../src/shared/contracts/dashboard';
import type { Worktree } from '../../../src/shared/contracts/worktrees';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';

export interface Pending {
  chats: { work: Work; files: FileChange[] }[];
  copies: { worktree: Worktree; files: FileChange[] }[];
  /** Reads the lists again, after something was kept or undone. */
  refresh(): void;
}


/**
 * The files agents changed that have not been kept or undone, by chat, and each job's separate
 * copy of the project. Read here, not in the tab, so the tab's badge is right while another tab shows.
 */
export function usePending(bridge: Bridge, dashboard: Dashboard | undefined): Pending {
  const works = dashboard ? [...dashboard.now, ...dashboard.yourTurn, ...dashboard.recent] : [];
  // (read again when a chat moves: a change made, kept or undone)
  const key = works.map((work) => `${work.sessionId}:${work.updatedAt}`).join(',');
  const busy = new Set((dashboard?.now ?? []).map((work) => work.runId).filter(Boolean));
  const read = useQuery(
    bridge,
    async () => {
      const [chats, [answer, runs]] = await Promise.all([
        Promise.all(
          works.map(async (work) => {
            const changed = await bridge.request('session.changes', { sessionId: work.sessionId });
            return { work, files: changed.ok ? changed.value.files : [] };
          }),
        ),
        Promise.all([bridge.request('worktrees.list', {}), bridge.request('runs.list', {})]),
      ]);
      // A job's copy waits here only when nothing else deals with it: not a slice's (the Plan adds those and says
      // when it cannot), and not one whose job is still at work
      const slices = new Set(runs.ok ? runs.value.filter((run) => run.specPath).map((run) => run.id) : []);
      const ready = answer.ok ? answer.value.filter((worktree) => worktree.state === 'ready' && worktree.kind !== 'milestone' && !(worktree.runId && (slices.has(worktree.runId) || busy.has(worktree.runId)))) : [];
      const copies = await Promise.all(
        ready.map(async (worktree) => {
          const changed = await bridge.request('worktree.changes', { worktreeId: worktree.id });
          return { worktree, files: changed.ok ? changed.value.files : [] };
        }),
      );
      return { chats: chats.filter((entry) => entry.files.length), copies };
    },
    { key: [key] },
  );
  return { chats: read.value?.chats ?? [], copies: read.value?.copies ?? [], refresh: read.reload };
}
