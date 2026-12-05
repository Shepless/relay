import { stepTitle } from '../../shared/steps';
import type { LoopStory, WorkState } from '../../shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Check, Dispatch, Loop, Review, Task } from '../../shared/contracts/orchestration';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';

export const firstLine = (text: unknown, max = 90): string => {
  const line = String(text ?? '').split('\n').find((candidate) => candidate.trim()) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim();
};

/**
 * What an agent is doing right now, in one plain line, from the latest items of its chat. Nothing
 * extra is recorded for this: it is read from the same journal the chat is drawn from. `items` need hold no more
 * than the chat's open questions and the last thing done in its running reply (`nowItems`).
 */
export function activityOf(session: Session, turns: Turn[], items: Item[]): { activity: string; since: number | null } {
  const open = items.find((item) => item.kind === 'question' && item.payload.state === 'open');
  if (open) {
    return { activity: `Waiting for you: ${firstLine(open.payload.title, 70)}`, since: null };
  }
  const running = turns.find((turn) => turn.state === 'running');
  if (running) {
    const last = items.filter((item) => item.turnId === running.id && !item.hidden && item.kind !== 'user_message').at(-1);
    const doing =
      last?.kind === 'tool_call' && (last.payload.state === 'running' || last.payload.state === 'pending')
        ? firstLine(stepTitle(last), 70)
        : last?.kind === 'reasoning'
          ? 'Thinking'
          : last?.kind === 'assistant_message'
            ? 'Writing'
            : last?.kind === 'tool_call'
              ? 'Thinking'
              : 'Starting';
    return { activity: doing, since: running.startedAt };
  }
  const queued = turns.filter((turn) => turn.state === 'queued').length;
  switch (session.state) {
    case 'starting':
      return { activity: 'Starting', since: null };
    case 'interrupted':
      return { activity: 'Cut off when the window closed', since: null };
    case 'failed':
      return { activity: 'Stopped with a problem', since: null };
    case 'stopped':
      return { activity: queued ? `Closed, with ${queued} message${queued === 1 ? '' : 's'} waiting to send` : 'Closed', since: null };
    default: {
      if (queued) {
        return { activity: `${queued} message${queued === 1 ? '' : 's'} waiting to send`, since: null };
      }
      const last = turns.filter((turn) => turn.state !== 'queued').at(-1);
      return { activity: last?.state === 'stopped' ? 'Stopped by you' : last?.state === 'failed' ? 'Its last reply failed' : last ? 'Finished its reply' : 'Ready', since: null };
    }
  }
}

/** The few items `activityOf` reads, found by index: a chat's open questions, and the last thing done in the reply it is in. Never the chat. */
export function nowItems(journal: Pick<JournalStore, 'openQuestions' | 'lastDoneInTurn'>, sessionId: string, turns: Turn[]): Item[] {
  const running = turns.find((turn) => turn.state === 'running');
  const last = running && journal.lastDoneInTurn(running.id);
  return [...journal.openQuestions(sessionId), ...(last ? [last] : [])];
}

export function stateOf(session: Session, dispatch: Dispatch | undefined, openQuestions: number): WorkState {
  if (openQuestions > 0 || session.state === 'needs_user') {
    return 'waiting';
  }
  if (dispatch?.state === 'start_unknown' || dispatch?.state === 'stop_unknown') {
    return 'unknown';
  }
  if (session.state === 'working') {
    return 'working';
  }
  if (session.state === 'starting') {
    return 'starting';
  }
  if (session.state === 'interrupted' || dispatch?.state === 'abandoned') {
    return 'cut_off';
  }
  if (session.state === 'failed' || dispatch?.state === 'failed') {
    return 'failed';
  }
  if (dispatch?.state === 'succeeded') {
    return 'done';
  }
  if (dispatch?.state === 'stopped' || dispatch?.state === 'stopping') {
    return 'stopped';
  }
  if (dispatch?.state === 'ready' || dispatch?.state === 'starting') {
    return 'working';
  }
  return session.state === 'stopped' ? 'stopped' : 'idle';
}


/**
 * Whether a chat that stopped with a problem or was cut off has been left as it is (`Runtime.settleChat`: the owner or
 * Lead dismissed it, or it was a helper whose job ended). Kept on the chat as when (`runner.settledAt`); anything
 * that moves the chat on after that (a resume, a new failure) is later, and it counts again.
 */
export function settledChat(session: Pick<Session, 'runner' | 'updatedAt'>): boolean {
  const at = session.runner?.settledAt;
  return typeof at === 'number' && at >= session.updatedAt;
}

/**
 * THE rule for whether a helper's job has ended (a chat with a parent or a dispatch): its job's run is over
 * (completed, failed or stopped), or the chat it helps was marked done, or, for a helper of no job, that chat was
 * closed. A slice stopped, merged, put back or deleted ends it too: that is told by the engine as it happens
 * (`Runtime.endSliceQuestions`) and swept at start. A failed or cut-off helper whose job ended is never asked about.
 */
export function helperJobEnded(session: Pick<Session, 'parentSessionId' | 'dispatchId'>, sessionOf: (id: string) => Pick<Session, 'doneAt' | 'state'> | undefined, store: Pick<OrchestrationStore, 'getDispatch' | 'getTask' | 'getRun'>): boolean {
  if (!session.parentSessionId && !session.dispatchId) {
    return false;
  }
  const dispatch = session.dispatchId ? store.getDispatch(session.dispatchId) : undefined;
  const task = dispatch && store.getTask(dispatch.taskId);
  const run = task && store.getRun(task.runId);
  if (run && run.state !== 'active') {
    return true;
  }
  const parent = session.parentSessionId ? sessionOf(session.parentSessionId) : run ? sessionOf(run.coordinatorSessionId) : undefined;
  // (a job still under way is not over because the chat in charge of it was closed to save memory: only done ends it)
  return !!parent && (parent.doneAt !== null || (!run && parent.state === 'stopped'));
}

/** The last thing an agent said, when it ended on a question: what it is waiting to hear. */
export function lastQuestion(text: string): string | undefined {
  const line = text
    .trim()
    .split('\n')
    .map((candidate) => candidate.replace(/^[#>*\s_-]+|[*_`]+$/g, '').trim())
    .filter(Boolean)
    .at(-1);
  if (!line || !line.endsWith('?')) {
    return undefined;
  }
  // (the question itself, not the sentence before it)
  const question = line.split(/(?<=[.!])\s+/).at(-1) ?? line;
  return question.length > 140 ? `${question.slice(0, 139)}…` : question;
}

const VERDICT: Record<string, string> = { approved: 'approved', changes_needed: 'asked for changes', failed: 'gave no answer' };

/** A build, check and review told try by try, from the rows it left: attempts, tests, and what each reviewer said. */
export function loopStory(loop: Loop, store: OrchestrationStore, tasks: Task[], prefetched?: { dispatches?: Dispatch[]; checks?: Check[]; reviews?: Review[] }): LoopStory {
  const config = loop.config as { tasks?: string[]; builder?: string };
  const mine = new Set(config.tasks ?? []);
  const dispatches = (prefetched?.dispatches ?? store.listRunDispatches(loop.runId)).filter((dispatch) => mine.has(dispatch.taskId));
  const builds = dispatches.filter((dispatch) => tasks.find((task) => task.id === dispatch.taskId)?.role === 'build');
  // One check per try at most: a try's tests either fail (next try) or pass (on to review)
  const checks = (prefetched?.checks ?? store.listChecks(loop.runId)).filter((check) => check.startedAt >= loop.createdAt && (loop.endedAt === null || check.startedAt <= loop.endedAt));
  const reviews = (prefetched?.reviews ?? store.listReviews(loop.runId)).filter((review) => review.createdAt >= loop.createdAt && (loop.endedAt === null || review.createdAt <= loop.endedAt));
  const lines: LoopStory['lines'] = [];
  for (let attempt = 1; attempt <= loop.round; attempt++) {
    const build = builds[attempt - 1];
    const check = checks[attempt - 1];
    const said = reviews.filter((review) => review.round === attempt);
    const parts = [
      build ? `${build.agentName} ${build.state === 'succeeded' ? (attempt === 1 ? 'built it' : 'fixed it') : build.state === 'ready' || build.state === 'starting' ? (attempt === 1 ? 'is building' : 'is fixing') : `did not finish (${build.state.replace('_', ' ')})`}` : '',
      check ? (check.state === 'passed' ? `tests passed${check.passCount !== null ? ` (${check.passCount})` : ''}` : check.state === 'running' ? 'tests are running' : `tests failed${check.failCount ? ` (${check.failCount})` : ''}${said.length ? '' : ' → sent back'}`) : '',
      ...said.map((review) => `${review.reviewerAgent}${review.shard ? ` (${review.shard})` : ''} ${VERDICT[review.verdict] ?? review.verdict}`),
    ].filter(Boolean);
    if (attempt === loop.round && loop.endedReason === 'not_reviewed') {
      parts.push('not reviewed');
    }
    if (parts.length) {
      lines.push({ attempt, text: parts.join(' · ') });
    }
  }
  return {
    loopId: loop.id,
    runId: loop.runId,
    title: loop.title,
    state: loop.state,
    tries: loop.round,
    maxTries: loop.maxRounds,
    lines,
    dispatchIds: dispatches.map((dispatch) => dispatch.id),
    endedReason: loop.endedReason,
    reportPath: loop.receiptPath,
    startedAt: loop.createdAt,
    endedAt: loop.endedAt,
  };
}
