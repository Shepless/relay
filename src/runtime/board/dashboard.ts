import { nodeSays } from './says';
import { ownQuestion } from '../../shared/questions';
import { stepTitle } from '../../shared/steps';
import { chatTitle } from '../../shared/title';
import type { Dashboard, LoopStory, NeedsYou, Work, WorkNode, WorkState } from '../../shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Check, Dispatch, Loop, Review, Task } from '../../shared/contracts/orchestration';
import type { UsageRow } from '../../shared/contracts/usage';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';

const firstLine = (text: unknown, max = 90): string => {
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

const ACTIVE: ReadonlySet<WorkState> = new Set(['starting', 'working', 'waiting', 'unknown']);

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

/**
 * Builds the trees and the "needs you" list. One pass over the store; no git, no processes. No chat is read: of a
 * chat's items it takes its open questions, its summary, what was first asked and what its running reply is doing,
 * each found by an index (docs/plans/performance.md, item 14). What a chat that is the owner's turn last said is read
 * only for that chat.
 */
export function buildDashboard(journal: JournalStore, store: OrchestrationStore, usage: UsageRow[], limits: { recent: number; doneAfterMs?: number; now?: number; /** Only these chats (one chat and its helpers): the rest are not read at all. */ only?: ReadonlySet<string>; /** Chats a usage limit stopped: that is one thing for the owner (`stoppedByLimit`), so none is also listed as cut off or having a problem. */ limited?: ReadonlySet<string> } = { recent: 12 }): Dashboard {
  /** What a chat's agent last said, for "Asked you: ...": its last summary or reply that can be seen (never what Relay keeps unseen: a hand-over note is the agent's to its next session, not its answer). */
  const saidLast = (sessionId: string): string => {
    const [summary, reply] = [journal.lastOfKind(sessionId, 'summary', true), journal.lastOfKind(sessionId, 'assistant_message', true)];
    return String((summary && reply ? (summary.ordinal > reply.ordinal ? summary : reply) : (summary ?? reply))?.payload.text ?? '');
  };
  const only = limits.only;
  // Of the chats marked done, only the most recent are read (they are all the list shows), and any that asks something
  // again: the rest, with their helpers, are not read at all (wan-editor: 542 chats, read at every build)
  const every = journal.listSessions();
  const older = only
    ? []
    : every
        .filter((session) => !session.parentSessionId && session.doneAt !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(Math.max(0, limits.recent))
        .map((session) => session.id);
  const asking = journal.asking(older);
  const skipped = new Set(older.filter((id) => !asking.has(id)));
  const ofEvery = new Map(every.map((session) => [session.id, session]));
  const rootOf = (session: Session): string => {
    let current = session;
    for (let depth = 0; current.parentSessionId && depth < 20; depth++) {
      current = ofEvery.get(current.parentSessionId) ?? current;
      if (!current.parentSessionId) {
        break;
      }
    }
    return current.id;
  };
  const sessions = only ? every.filter((session) => only.has(session.id)) : every.filter((session) => !skipped.has(rootOf(session)));
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const runs = store.listRuns().filter((run) => byId.has(run.coordinatorSessionId));
  // Who helps whom: every attempt of every job, under the chat in charge of that job
  const helpers = new Map<string, { dispatch: Dispatch; task: Task }[]>();
  const tasksOfRun = new Map<string, Task[]>();
  const dispatchesOfRun = new Map<string, Dispatch[]>();
  for (const run of runs) {
    const tasks = store.listTasks(run.id);
    tasksOfRun.set(run.id, tasks);
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const runDispatches = store.listRunDispatches(run.id);
    dispatchesOfRun.set(run.id, runDispatches);
    for (const dispatch of runDispatches) {
      const task = taskById.get(dispatch.taskId);
      if (task && dispatch.sessionId) {
        const list = helpers.get(run.coordinatorSessionId);
        if (list) {
          list.push({ dispatch, task });
        } else {
          helpers.set(run.coordinatorSessionId, [{ dispatch, task }]);
        }
      }
    }
  }
  const checksCache = new Map<string, Check[]>();
  const checksOf = (runId: string) => {
    let list = checksCache.get(runId);
    if (!list) {
      list = store.listChecks(runId);
      checksCache.set(runId, list);
    }
    return list;
  };
  const reviewsListCache = new Map<string, Review[]>();
  const reviewsListOf = (runId: string) => {
    let list = reviewsListCache.get(runId);
    if (!list) {
      list = store.listReviews(runId);
      reviewsListCache.set(runId, list);
    }
    return list;
  };
  const reviews = new Map<string, Map<string, 'approved' | 'changes_needed' | 'failed'>>();
  const reviewsOf = (runId: string) => {
    if (!reviews.has(runId)) {
      reviews.set(runId, new Map(reviewsListOf(runId).filter((review) => review.dispatchId).map((review) => [review.dispatchId as string, review.verdict])));
    }
    return reviews.get(runId) as Map<string, 'approved' | 'changes_needed' | 'failed'>;
  };
  const needsYou: NeedsYou[] = [];
  /** When each thing was asked: what is asked after a chat was marked done is not dismissed with it. */
  const askedAt = new Map<NeedsYou, number>();
  const ask = (need: NeedsYou, at: number) => {
    need.at = at;
    needsYou.push(need);
    askedAt.set(need, at);
  };

  const node = (session: Session, attempt: { dispatch: Dispatch; task: Task } | undefined, seen: Set<string>, prefetchedTurns?: Turn[]): WorkNode => {
    const turns = prefetchedTurns ?? journal.listTurns(session.id);
    const items = nowItems(journal, session.id, turns);
    // (a card that shows another chat's question, `linkedTo`, is that question: listed once, where it was asked)
    const questions = items.filter((item) => item.kind === 'question' && item.payload.state === 'open' && !item.payload.linkedTo);
    const state = stateOf(session, attempt?.dispatch, questions.length);
    const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as { category: string; current: string | null }[];
    const current = (category: string) => options.find((option) => option.category === category)?.current ?? undefined;
    const summary = journal.lastOfKind(session.id, 'summary');
    const reported = attempt && typeof attempt.task.result?.summary === 'string' && attempt.task.result.dispatchId === attempt.dispatch.id ? attempt.task.result.summary : undefined;
    // (what it was first asked, as kept on the chat: never its first message itself, which may be a pasted picture)
    const firstAsked = session.firstAt ? { text: session.firstLine ?? '', createdAt: session.firstAt } : undefined;
    // What this go ruled: its review as recorded, else what it reported (the same reading as the job's graph)
    const said = attempt && attempt.task.result?.dispatchId === attempt.dispatch.id ? attempt.task.result.verdict : undefined;
    const ruled = attempt ? (reviewsOf(attempt.task.runId).get(attempt.dispatch.id) ?? (said === 'approved' || said === 'changes_needed' ? said : undefined)) : undefined;
    for (const question of questions) {
      ask({
        chatId: session.id,
        kind: 'answer',
        text: firstLine(question.payload.title, 140),
        agent: session.agentName,
        sessionId: session.id,
        runId: attempt?.task.runId ?? null,
        questionId: question.itemId,
        gateId: null,
        options: (Array.isArray(question.payload.options) ? (question.payload.options as { id: string; label: string; description?: unknown }[]) : []).map((option) => ({ id: option.id, label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) })),
        // (the question whole, for its card; and whether it is the agent's own: answered in words too, and several are one deck)
        question: String(question.payload.title ?? '').slice(0, 4000),
        ...(ownQuestion(question) ? { own: true } : {}),
        ...(question.payload.upload && typeof question.payload.upload === 'object' ? { upload: question.payload.upload as { label?: string; accept?: string; multiple?: boolean; hint?: string } } : {}),
      }, question.createdAt);
    }
    // (an agent that is shown as waiting for the owner is always listed as needing them, even when the question it
    // waits on cannot be found: no screen may say "waiting for you" about something this list leaves out)
    if (!questions.length && state === 'waiting') {
      ask({ chatId: session.id, kind: 'answer', text: 'It is waiting for you. Open its chat to see what it asks.', agent: session.agentName, sessionId: session.id, runId: attempt?.task.runId ?? null, questionId: null, gateId: null, options: [] }, session.updatedAt);
    }
    // (a chat left as it is, dismissed or a helper whose job ended, is never asked about: `settledChat`, `helperJobEnded`)
    const leftAsIs = () => settledChat(session) || helperJobEnded(session, (id) => ofEvery.get(id), store);
    if (!questions.length && !limits.limited?.has(session.id) && (state === 'cut_off' || state === 'failed') && (session.state === 'interrupted' || session.state === 'failed') && !leftAsIs()) {
      ask({ chatId: session.id, kind: state === 'cut_off' ? 'cut_off' : 'failed', text: state === 'cut_off' ? 'Was cut off when the window closed and could not be continued.' : 'Stopped with a problem.', agent: session.agentName, sessionId: session.id, runId: attempt?.task.runId ?? null, questionId: null, gateId: null, options: [] }, session.updatedAt);
    }
    // The latest attempt per helper chat: an agent given follow-ups is one row, on its latest task
    const mine = new Map<string, { dispatch: Dispatch; task: Task }>();
    for (const helper of helpers.get(session.id) ?? []) {
      mine.set(helper.dispatch.sessionId as string, helper);
    }
    const children: WorkNode[] = [];
    for (const helper of mine.values()) {
      const child = byId.get(helper.dispatch.sessionId as string);
      if (child && !seen.has(child.id)) {
        children.push(node(child, helper, new Set([...seen, child.id])));
      }
    }
    return {
      sessionId: session.id,
      agent: session.agentName,
      headline: attempt ? attempt.task.title : firstAsked ? firstLine(firstAsked.text) : null,
      state,
      ...activityOf(session, turns, items),
      reasons: [
        [current('model'), current('effort')].filter(Boolean).join(' · '),
        attempt && attempt.dispatch.attempt > 1 ? `attempt ${attempt.dispatch.attempt}` : '',
        session.runner?.readOnly ? 'read only' : '',
        // What it was given to know, and why
        ...(Array.isArray(session.runner?.knowledge) && session.runner.knowledge.length ? [`Knowledge: ${(session.runner.knowledge as { name: string; reason: string }[]).map((entry) => `${entry.name} (${entry.reason})`).join(', ')}`] : []),
        typeof (session.runner?.route as { tag?: unknown } | undefined)?.tag === 'string' ? String((session.runner?.route as { tag: string }).tag) : '',
      ].filter(Boolean),
      result: typeof summary?.payload.text === 'string' ? summary.payload.text : (reported ?? null),
      dispatchId: attempt?.dispatch.id ?? null,
      startedAt: attempt ? attempt.dispatch.createdAt : (firstAsked?.createdAt ?? session.createdAt),
      endedAt: attempt ? attempt.dispatch.endedAt : null,
      verdict: ruled === 'approved' || ruled === 'changes_needed' ? ruled : null,
      ...(attempt ? nodeSays(state, ruled, attempt.task.role, attempt.dispatch.attempt) : {}),
      children,
    };
  };

  const dismissed = new Set<NeedsYou>();
  const anyActive = (tree: WorkNode): boolean => ACTIVE.has(tree.state) || tree.children.some(anyActive);
  const anyWorking = (tree: WorkNode): boolean => tree.state === 'working' || tree.state === 'starting' || tree.children.some(anyWorking);
  const nowMs = limits.now ?? Date.now();
  /**
   * The one place a chat's stage is decided. Working while any agent in it works. Otherwise it is
   * the user's turn, until they mark it done, or it has sat untouched for long enough with nothing
   * asked of them. A stage is never guessed from what an agent wrote; only the line shown is.
   */
  const stageOf = (session: Session, root: WorkNode, all: NeedsYou[], touched: number): { stage: Work['stage']; why: string; asks: boolean; asking: string[] } => {
    for (const need of all) {
      need.chatId = session.id;
    }
    // Marking a chat done dismisses what it asked up to then. Something asked after that (work went on in it: a
    // slice sent back, say) means it is not done: it is the owner's turn again, and all it asks is listed again,
    // what was asked since first
    const doneAt = session.doneAt;
    const since = doneAt ? all.filter((need) => (askedAt.get(need) ?? 0) > doneAt) : all;
    const askedSince = since.some((need) => need.kind === 'answer' || need.kind === 'decision');
    const needs = doneAt && !askedSince ? [] : [...since, ...all.filter((need) => !since.includes(need))];
    for (const need of all.filter((candidate) => !needs.includes(candidate))) {
      dismissed.add(need);
    }
    // (who in it asks, and whether anything is asked, are read off what is listed as needing the owner: never a second way)
    const asking = [...new Set(needs.map((need) => need.sessionId))];
    if (anyWorking(root)) {
      return { stage: 'working', why: '', asks: needs.length > 0, asking };
    }
    const first = needs[0];
    const asked = first ? undefined : lastQuestion(saidLast(session.id));
    const why = first
      ? first.kind === 'answer'
        ? `${first.agent} asked you: ${first.text}`
        : first.kind === 'decision'
          ? `${first.agent} needs a decision: ${first.text}`
          : first.kind === 'cut_off'
            ? `${first.agent} was cut off and could not carry on by itself.`
            : `${first.agent} stopped with a problem.`
      : asked
        ? `${session.agentName} asked you: ${asked}`
        : `${session.agentName} finished. It is waiting for your next message.`;
    const idleTooLong = !needs.length && limits.doneAfterMs !== undefined && limits.doneAfterMs > 0 && nowMs - touched > limits.doneAfterMs;
    return { stage: (doneAt && !askedSince) || idleTooLong ? 'done' : 'your_turn', why, asks: needs.length > 0, asking };
  };
  const works: Work[] = sessions
    .filter((session) => !session.parentSessionId)
    .map((session) => {
      const mineRuns = runs.filter((run) => run.coordinatorSessionId === session.id);
      const latest = mineRuns.at(-1);
      const before = needsYou.length;
      const rootTurns = journal.listTurns(session.id);
      const lastCompletedTurnId = rootTurns.filter((turn) => turn.state === 'ended').at(-1)?.id ?? null;
      const root = node(session, undefined, new Set([session.id]), rootTurns);
      for (const run of mineRuns) {
        for (const gate of store.listRunGates(run.id).filter((candidate) => candidate.state === 'open')) {
          ask({ chatId: session.id, kind: 'decision', text: firstLine(gate.question, 160), agent: session.agentName, sessionId: session.id, runId: run.id, questionId: null, gateId: gate.id, options: gate.options.map((option) => ({ id: option, label: option })) }, gate.createdAt);
        }
      }
      // (a chat that builds a slice: what is asked in it, by it or by its helpers, is that slice's)
      const builds = [...mineRuns].reverse().find((run) => !!run.specPath)?.specPath;
      if (builds) {
        for (const need of needsYou.slice(before)) {
          need.specPath = builds.replace(/\\/g, '/');
        }
      }
      return {
        sessionId: session.id,
        // The chat's own name: what the user called it, else what they first asked. Its jobs are steps under it.
        title: chatTitle(session) ?? root.headline ?? (latest?.objective ? firstLine(latest.objective) : `${session.agentName}'s chat`),
        runId: latest?.id ?? null,
        slice: mineRuns.some((run) => !!run.specPath),
        active: anyActive(root),
        root,
        loops: mineRuns.flatMap((run) => store.listLoops(run.id).map((loop) => loopStory(loop, store, tasksOfRun.get(run.id) ?? [], { dispatches: dispatchesOfRun.get(run.id), checks: checksOf(run.id), reviews: reviewsListOf(run.id) }))),
        updatedAt: Math.max(session.updatedAt, ...mineRuns.map((run) => run.updatedAt)),
        startedAt: root.startedAt ?? session.createdAt,
        endedAt: anyActive(root) ? null : Math.max(session.updatedAt, ...mineRuns.map((run) => run.updatedAt)),
        lastCompletedTurnId,
        ...stageOf(session, root, needsYou.slice(before), Math.max(session.updatedAt, ...mineRuns.map((run) => run.updatedAt))),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // (a chat that is done asks nothing: what it left open went with it)
  const open = new Set(works.filter((work) => work.stage !== 'done').map((work) => work.sessionId));
  return {
    needsYou: needsYou.filter((need) => open.has(need.chatId) && !dismissed.has(need)),
    // Those that ask something of the user first, then by how recently they moved
    yourTurn: works.filter((work) => work.stage === 'your_turn').sort((a, b) => Number(b.asks) - Number(a.asks) || b.updatedAt - a.updatedAt),
    now: works.filter((work) => work.stage === 'working'),
    recent: works.filter((work) => work.stage === 'done').slice(0, limits.recent),
    usage,
  };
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
