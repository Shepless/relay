import { nodeSays } from './says';
import type { JobEdge, JobNode, JobView } from '../../shared/contracts/jobView';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Check, Dispatch, Review, Task } from '../../shared/contracts/orchestration';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { activityOf, nowItems, stateOf } from './dashboard';

const firstLine = (text: unknown, max = 90): string => {
  const line = String(text ?? '').split('\n').find((candidate) => candidate.trim()) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim();
};

/** What an agent did, by the kind of tool, in words a reader knows. */
const TOOL_WORDS: Record<string, string> = { read: 'Read files', edit: 'Edited files', delete: 'Deleted files', move: 'Moved files', search: 'Searched', execute: 'Ran commands', think: 'Thought it through', fetch: 'Looked things up online', other: 'Used other tools' };
const WRITES = /^(edit|delete|move)$/;

type Tone = JobNode['tone'];
const TONE: Record<JobNode['state'], Tone> = { starting: 'working', working: 'working', waiting: 'waiting', done: 'done', idle: 'idle', failed: 'failed', stopped: 'idle', cut_off: 'failed', unknown: 'waiting' };

/** What one go at a task did: its tools as counts, and the files it wrote to. Only the items of that go. */
function didIn(items: Item[], from: number, until: number | null, cwd: string | null): { tools: JobNode['detail']['tools']; files: string[] } {
  const counts = new Map<string, number>();
  const files = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'tool_call' || item.createdAt < from || (until !== null && item.createdAt > until)) {
      continue;
    }
    const kind = typeof item.payload.toolKind === 'string' ? item.payload.toolKind.toLowerCase() : 'other';
    const name = TOOL_WORDS[kind] ?? TOOL_WORDS.other;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (WRITES.test(kind) && Array.isArray(item.payload.locations)) {
      for (const location of item.payload.locations as { path?: unknown }[]) {
        if (typeof location.path === 'string') {
          files.add(cwd && location.path.startsWith(`${cwd}/`) ? location.path.slice(cwd.length + 1) : location.path);
        }
      }
    }
  }
  return { tools: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count), files: [...files].sort() };
}

/** Why a session runs as it does: its model and effort, its route, read only. */
function whyOf(session: Session | undefined): { why: string[]; knowledge: { name: string; reason: string }[] } {
  const options = (Array.isArray(session?.runner?.options) ? session.runner.options : []) as { category: string; current: string | null }[];
  const current = (category: string) => options.find((option) => option.category === category)?.current ?? undefined;
  const route = session?.runner?.route as { tag?: unknown } | undefined;
  return {
    why: [[current('model'), current('effort')].filter(Boolean).join(' · '), typeof route?.tag === 'string' ? route.tag : '', session?.runner?.readOnly ? 'read only' : ''].filter(Boolean),
    knowledge: (Array.isArray(session?.runner?.knowledge) ? (session.runner.knowledge as { name?: unknown; reason?: unknown }[]) : []).filter((entry) => typeof entry.name === 'string').map((entry) => ({ name: String(entry.name), reason: String(entry.reason ?? '') })),
  };
}


/**
 * One job as a graph. The agent in charge is the first node. Every go at a task is a node, and so
 * is every run of the tests. Inside a "build, check and review" the nodes follow each other in the
 * order they happened: build, tests, the reviewers side by side, and back to the builder when
 * changes were asked for. Anything else hangs off the agent in charge, or off the task it waits on.
 */
export function buildJobView(journal: JournalStore, store: OrchestrationStore, runId: string): JobView | undefined {
  const run = store.getRun(runId);
  if (!run) {
    return undefined;
  }
  const tasks = store.listTasks(runId);
  const taskOf = new Map(tasks.map((task) => [task.id, task]));
  const dispatches = store.listRunDispatches(runId).filter((dispatch) => taskOf.has(dispatch.taskId));
  const checks = store.listChecks(runId);
  const reviews = store.listReviews(runId);
  const loops = store.listLoops(runId);
  const lead = journal.getSession(run.coordinatorSessionId);
  const questionsOf = new Map<string, Item[]>();
  const openQuestions = (sessionId: string) => questionsOf.get(sessionId) ?? (questionsOf.set(sessionId, journal.openQuestions(sessionId)), questionsOf.get(sessionId) as Item[]);
  const toolCallsOf = new Map<string, Item[]>();
  const toolCalls = (sessionId: string) => toolCallsOf.get(sessionId) ?? (toolCallsOf.set(sessionId, journal.listOfKind(sessionId, 'tool_call')), toolCallsOf.get(sessionId) as Item[]);
  const summariesOf = new Map<string, Item[]>();
  const summaries = (sessionId: string) => summariesOf.get(sessionId) ?? (summariesOf.set(sessionId, journal.listOfKind(sessionId, 'summary')), summariesOf.get(sessionId) as Item[]);
  const turnsOf = new Map<string, Turn[]>();
  const turns = (sessionId: string) => turnsOf.get(sessionId) ?? (turnsOf.set(sessionId, journal.listTurns(sessionId)), turnsOf.get(sessionId) as Turn[]);
  const reviewOf = new Map(reviews.filter((review) => review.dispatchId).map((review) => [review.dispatchId as string, review]));
  const loopOf = (taskId: string) => loops.find((loop) => ((loop.config as { tasks?: string[] }).tasks ?? []).includes(taskId));
  // (a session given follow-up tasks is one chat: only its latest go is "live")
  const latestOfSession = new Map<string, string>();
  for (const dispatch of dispatches) {
    if (dispatch.sessionId) {
      latestOfSession.set(dispatch.sessionId, dispatch.id);
    }
  }

  const nodes: JobNode[] = [];
  const edges: JobEdge[] = [];
  const timeline: JobView['timeline'] = [];
  const said = (at: number, text: string, nodeId: string | null, tone: Tone = 'idle') => timeline.push({ at, text, nodeId, tone });

  const leadName = lead?.agentName ?? 'Lead';
  const leadState = lead ? stateOf(lead, undefined, openQuestions(lead.id).length) : 'idle';
  const leadWhy = whyOf(lead);
  nodes.push({
    id: 'lead',
    kind: 'lead',
    agent: leadName,
    title: firstLine(run.objective),
    role: 'lead',
    state: run.state === 'active' ? leadState : 'done',
    word: run.state === 'active' ? (leadState === 'working' || leadState === 'starting' ? 'In charge, working' : leadState === 'waiting' ? 'Waiting for you' : 'In charge') : run.state === 'failed' ? 'Job failed' : run.state === 'stopped' ? 'Job stopped' : 'Job finished',
    tone: run.state === 'active' ? (leadState === 'waiting' ? 'waiting' : 'working') : run.state === 'failed' ? 'failed' : run.state === 'stopped' ? 'idle' : 'done',
    attempt: 1,
    loopId: null,
    sessionId: lead?.id ?? null,
    startedAt: run.createdAt,
    endedAt: run.endedAt,
    activity: lead ? activityOf(lead, turns(lead.id), nowItems(journal, lead.id, turns(lead.id))).activity : '',
    detail: { task: run.objective, ...leadWhy, tools: [], files: [], result: null, tests: null, problem: null },
  });
  said(run.createdAt, `${leadName} took charge of the job`, 'lead');

  const nodeOfDispatch = (dispatch: Dispatch): JobNode => {
    const task = taskOf.get(dispatch.taskId) as Task;
    const session = dispatch.sessionId ? journal.getSession(dispatch.sessionId) : undefined;
    const live = !!session && latestOfSession.get(session.id) === dispatch.id;
    const state = live && session ? stateOf(session, dispatch, openQuestions(session.id).length) : dispatch.state === 'succeeded' ? 'done' : dispatch.state === 'failed' ? 'failed' : dispatch.state === 'abandoned' ? 'cut_off' : dispatch.state === 'stopped' || dispatch.state === 'stopping' ? 'stopped' : 'working';
    const review = reviewOf.get(dispatch.id);
    const reported = task.result?.dispatchId === dispatch.id ? task.result : undefined;
    const verdict = review?.verdict ?? (reported?.verdict === 'approved' || reported?.verdict === 'changes_needed' ? (reported.verdict as Review['verdict']) : undefined);
    // (how it stands is said one way, here and on its line in the chat: says.ts)
    const { word, tone } = nodeSays(state, verdict, task.role, dispatch.attempt);
    const summary = session ? summaries(session.id).filter((item) => item.createdAt >= dispatch.createdAt && (dispatch.endedAt === null || item.createdAt <= dispatch.endedAt + 5000)).at(-1) : undefined;
    return {
      id: `d:${dispatch.id}`,
      kind: 'agent',
      agent: dispatch.agentName,
      title: task.title,
      role: task.role,
      state,
      word,
      tone,
      attempt: dispatch.attempt,
      loopId: loopOf(task.id)?.id ?? null,
      sessionId: dispatch.sessionId,
      startedAt: dispatch.createdAt,
      endedAt: dispatch.endedAt,
      activity: live && session && (state === 'working' || state === 'starting' || state === 'waiting') ? activityOf(session, turns(session.id), nowItems(journal, session.id, turns(session.id))).activity : '',
      detail: {
        task: task.spec || task.title,
        ...whyOf(session),
        ...(session ? didIn(toolCalls(session.id), dispatch.createdAt, dispatch.endedAt, session.cwd) : { tools: [], files: [] }),
        result: typeof summary?.payload.text === 'string' ? summary.payload.text : typeof reported?.summary === 'string' ? reported.summary : null,
        tests: null,
        problem: dispatch.lastError,
      },
    };
  };

  const nodeOfCheck = (check: Check): JobNode => {
    const state = check.state === 'running' ? 'working' : check.state === 'passed' ? 'done' : check.state === 'interrupted' ? 'cut_off' : check.state === 'not_started' ? 'stopped' : 'failed';
    return {
      id: `c:${check.id}`,
      kind: 'tests',
      agent: 'Tests',
      title: check.command,
      role: 'check',
      state,
      word: check.state === 'running' ? 'Running' : check.state === 'passed' ? `Passed${check.passCount !== null ? ` (${check.passCount})` : ''}` : check.state === 'failed' ? `Failed${check.failCount ? ` (${check.failCount})` : ''}` : check.state === 'interrupted' ? 'Cut off' : check.state === 'not_started' ? 'Could not start' : 'Could not run',
      tone: TONE[state],
      attempt: 1,
      loopId: null,
      sessionId: null,
      startedAt: check.startedAt,
      endedAt: check.endedAt,
      activity: '',
      detail: { task: `Runs the project's tests: ${check.command}`, why: [], knowledge: [], tools: [], files: [], result: null, tests: { command: check.command, passed: check.passCount, failed: check.failCount }, problem: check.state === 'errored' ? 'The tests could not be run.' : check.state === 'not_started' ? 'Its program is not on this computer, so no tests ran. Relay looked for the way this project runs its tests here instead.' : null },
    };
  };

  const dispatchNodes = dispatches.map((dispatch) => ({ dispatch, task: taskOf.get(dispatch.taskId) as Task, node: nodeOfDispatch(dispatch) }));
  const checkNodes = checks.map((check) => ({ check, node: nodeOfCheck(check) }));
  const placed = new Set<string>();

  // Each "build, check and review": its steps in the order they happened, one stage after another
  for (const loop of loops) {
    const mine = new Set((loop.config as { tasks?: string[] }).tasks ?? []);
    const events = [
      ...dispatchNodes.filter((entry) => mine.has(entry.task.id)).map((entry) => ({ at: entry.dispatch.createdAt, node: entry.node, stage: entry.task.role === 'review' ? `review:${reviewOf.get(entry.dispatch.id)?.round ?? entry.dispatch.attempt}` : `${entry.task.role}:${entry.dispatch.id}`, build: entry.task.role === 'build' })),
      ...checkNodes.filter((entry) => entry.check.startedAt >= loop.createdAt && (loop.endedAt === null || entry.check.startedAt <= loop.endedAt)).map((entry) => ({ at: entry.check.startedAt, node: entry.node, stage: `tests:${entry.check.id}`, build: false })),
    ].sort((a, b) => a.at - b.at);
    let before: string[] = [];
    let now: string[] = [];
    let stage = '';
    let builds = 0;
    for (const event of events) {
      if (event.stage !== stage) {
        before = now.length ? now : before;
        now = [];
        stage = event.stage;
      }
      event.node.loopId = loop.id;
      builds += event.build ? 1 : 0;
      // (each try is its own task in the store; to the reader it is the same work, tried again)
      event.node.attempt = Math.max(1, builds);
      if (event.build && builds > 1) {
        event.node.word = event.node.word === 'Built' ? 'Fixed' : event.node.word === 'Building' ? 'Fixing' : event.node.word;
      }
      placed.add(event.node.id);
      now.push(event.node.id);
      if (before.length) {
        edges.push(...before.map((from) => ({ from, to: event.node.id, kind: event.build && builds > 1 ? ('back' as const) : ('then' as const) })));
      } else {
        edges.push({ from: 'lead', to: event.node.id, kind: 'gave' });
      }
    }
    if (loop.endedAt !== null) {
      said(loop.endedAt, loop.state === 'approved' ? `"${loop.title}" was approved${loop.round > 1 ? ` after ${loop.round} tries` : ''}` : loop.state === 'changes_needed' ? `"${loop.title}" still needed changes after ${loop.round} ${loop.round === 1 ? 'try' : 'tries'}` : `"${loop.title}" ended: ${loop.state.replace('_', ' ')}`, null, loop.state === 'approved' ? 'done' : 'failed');
    }
  }
  // Everything else: after the task it waits on, or straight from the agent in charge
  const latestOfTask = new Map(dispatchNodes.map((entry) => [entry.task.id, entry.node.id]));
  const firstOfTask = new Map<string, string>();
  for (const entry of dispatchNodes) {
    if (placed.has(entry.node.id)) {
      continue;
    }
    const earlier = firstOfTask.get(entry.task.id);
    const needs = entry.task.dependsOn.map((id) => latestOfTask.get(id)).filter((id): id is string => !!id);
    if (earlier) {
      // (a second go at the same task follows the first)
      edges.push({ from: [...dispatchNodes].reverse().find((other) => other.task.id === entry.task.id && other.dispatch.attempt < entry.dispatch.attempt)?.node.id ?? earlier, to: entry.node.id, kind: 'back' });
    } else if (needs.length) {
      edges.push(...needs.map((from) => ({ from, to: entry.node.id, kind: 'then' as const })));
    } else {
      edges.push({ from: 'lead', to: entry.node.id, kind: 'gave' });
    }
    firstOfTask.set(entry.task.id, earlier ?? entry.node.id);
  }
  for (const entry of checkNodes) {
    if (!placed.has(entry.node.id)) {
      edges.push({ from: 'lead', to: entry.node.id, kind: 'gave' });
    }
  }
  nodes.push(...[...dispatchNodes.map((entry) => entry.node), ...checkNodes.map((entry) => entry.node)].sort((a, b) => a.startedAt - b.startedAt));

  // The story, from the same rows
  for (const { dispatch, task, node } of dispatchNodes) {
    said(dispatch.createdAt, node.attempt > 1 && task.role === 'build' ? `It went back to ${dispatch.agentName} to fix (try ${node.attempt})` : dispatch.attempt > 1 ? `${dispatch.agentName} was given "${task.title}" again (try ${dispatch.attempt})` : `${leadName} gave "${task.title}" to ${dispatch.agentName}`, node.id, 'working');
    const review = reviewOf.get(dispatch.id);
    if (review) {
      said(review.createdAt, `${review.reviewerAgent} ${review.verdict === 'approved' ? 'approved it' : review.verdict === 'changes_needed' ? 'asked for changes' : 'gave no answer'}${review.shard ? ` (${review.shard})` : ''}`, node.id, review.verdict === 'approved' ? 'done' : 'failed');
    } else if (dispatch.endedAt !== null) {
      said(dispatch.endedAt, dispatch.state === 'succeeded' ? `${dispatch.agentName} finished "${task.title}"` : dispatch.state === 'failed' ? `${dispatch.agentName} could not finish "${task.title}"` : dispatch.state === 'abandoned' ? `${dispatch.agentName} was cut off` : `${dispatch.agentName} was stopped`, node.id, dispatch.state === 'succeeded' ? 'done' : dispatch.state === 'failed' || dispatch.state === 'abandoned' ? 'failed' : 'idle');
    }
  }
  for (const { check, node } of checkNodes) {
    if (check.endedAt !== null) {
      said(check.endedAt, check.state === 'passed' ? `Tests passed${check.passCount !== null ? `: ${check.passCount} passing` : ''}` : check.state === 'failed' ? `Tests failed${check.failCount ? `: ${check.failCount} failing` : ''}` : 'The tests could not be run', node.id, check.state === 'passed' ? 'done' : 'failed');
    } else {
      said(check.startedAt, 'Tests are running', node.id, 'working');
    }
  }
  for (const gate of store.listRunGates(runId)) {
    said(gate.createdAt, `${leadName} needs your decision: ${firstLine(gate.question, 120)}`, 'lead', 'waiting');
    if (gate.resolvedAt !== null) {
      said(gate.resolvedAt, `Decided: ${gate.resolution ?? ''}`, 'lead', 'done');
    }
  }
  if (run.endedAt !== null) {
    said(run.endedAt, run.state === 'failed' ? 'The job failed' : run.state === 'stopped' ? 'The job was stopped' : 'The job finished', 'lead', run.state === 'failed' ? 'failed' : 'done');
  }
  return { runId, title: firstLine(run.objective, 140), nodes, edges, timeline: timeline.sort((a, b) => a.at - b.at) };
}
