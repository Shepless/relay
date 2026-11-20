import { columnOf, type Board, type BoardCard, type BoardRun } from '../../shared/contracts/board';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { DISPATCH_TRANSITIONS, isTerminal } from '../store/transitions';

/**
 * The board, read from the same rows as the chat, the run view and the receipt (brief, sections 6
 * and 11.4): no screen keeps a truth of its own, so none can show a failed round as succeeded.
 */
export function buildBoard(journal: JournalStore, store: OrchestrationStore): Board {
  const runs = store.listRuns();
  const sessions = journal.listSessions();
  const runOfCoordinator = new Map(runs.map((run) => [run.coordinatorSessionId, run]));
  const dispatchOfSession = new Map<string, { runId: string; task: string }>();
  const boardRuns: BoardRun[] = runs.map((run) => {
    const tasks = store.listTasks(run.id);
    const dispatches = store.listRunDispatches(run.id);
    for (const dispatch of dispatches) {
      if (dispatch.sessionId) {
        dispatchOfSession.set(dispatch.sessionId, { runId: run.id, task: tasks.find((task) => task.id === dispatch.taskId)?.title ?? '' });
      }
    }
    const members = [run.coordinatorSessionId, ...dispatches.flatMap((dispatch) => (dispatch.sessionId ? [dispatch.sessionId] : []))];
    return {
      runId: run.id,
      objective: run.objective,
      state: run.state,
      coordinatorSessionId: run.coordinatorSessionId,
      worktreeId: run.worktreeId,
      tasks: tasks.length,
      tasksDone: tasks.filter((task) => task.state === 'completed').length,
      tasksFailed: tasks.filter((task) => task.state === 'failed').length,
      dispatches: dispatches.length,
      workersRunning: dispatches.filter((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state)).length,
      turns: [...new Set(members)].reduce((count, sessionId) => count + journal.listTurns(sessionId).length, 0),
      openGates: store.listRunGates(run.id).filter((gate) => gate.state === 'open').length,
    };
  });
  const cards: BoardCard[] = sessions.map((session) => {
    const items = journal.listItems(session.id);
    const open = items.filter((item) => item.kind === 'question' && item.payload.state === 'open');
    const summary = items.filter((item) => item.kind === 'summary').at(-1);
    const worker = dispatchOfSession.get(session.id);
    const column = columnOf(session.state, open.length);
    const needs =
      column !== 'needs_you'
        ? null
        : open.length
          ? String(open[0].payload.title ?? 'A question is waiting').split('\n')[0]
          : session.state === 'failed'
            ? 'It failed. Resume it or close it.'
            : session.state === 'interrupted'
              ? 'It was interrupted when the window closed. Resume it to continue.'
              : 'It is waiting for you.';
    return {
      sessionId: session.id,
      agent: session.agentName,
      state: session.state,
      column,
      parentSessionId: session.parentSessionId,
      runId: worker?.runId ?? runOfCoordinator.get(session.id)?.id ?? null,
      task: worker?.task ?? null,
      needs,
      lastResult: typeof summary?.payload.text === 'string' ? summary.payload.text : null,
      queued: journal.queuedTurns(session.id).length,
      updatedAt: session.updatedAt,
    };
  });
  return { cards, runs: boardRuns };
}
