// Lead's coordination tools: runs it coordinates itself (no slice), their tasks and decision gates, workers started on
// tasks (each its own ACP session and step dispatch), consults, project checks run on a run's copy, and the mail that
// carries every report, question and answer between them. Everything a restart needs lives in `project.db`: the run
// and its tasks and gates (`runs.pipeline_json`), each worker's dispatch and session, check runs and mail. Only the
// runners and checks running now live here, each aborted by `drain()`.
import type { StepSlotConfig } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import type { Worktrees } from '../git/worktrees';
import { ChatReads } from '../views/chat-reads';
import type { Snapshots } from '../views/session';
import { recordCheck, runCheck } from '../pipeline/project-check';
import { idOf, optionalText, text, toolCheckCommand, type Args } from './pipeline-tools';
import type { ToolCaller, ToolHandler } from './server';

interface CoordToolPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly repoDir: string;
  /** A run's shared copy, made the first time a worker of it needs one. */
  readonly worktrees: Pick<Worktrees, 'createBuild'>;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: AcpSessionOptions['tools'];
  /** The host's subscriptions (how a runner starts) and agents (their instructions). */
  readonly snapshots: () => Pick<Snapshots, 'quota' | 'agents'>;
  /** Told once mail for `sessionId` is kept, so its wake is queued (`WakeScheduler.notify`). */
  readonly onMail: (sessionId: string) => void;
  readonly now?: () => number;
}

/** The coordination tools, and the drain that ends every worker, consult and check they started. */
interface CoordTools { readonly handlers: Record<string, ToolHandler>; drain(): Promise<void> }
type TaskState = 'ready' | 'running' | 'completed' | 'failed' | 'stopped';
interface Task { readonly id: string; readonly title: string; readonly spec: string; readonly role: string; readonly dependsOn: readonly string[]; state: TaskState; dispatchId: string | null }
interface Gate { readonly id: string; readonly taskId: string; readonly question: string; readonly options: readonly string[]; readonly raisedBy: string; resolution: string | null }
interface Plan { readonly coordinated: true; readonly specPath: string | null; readonly tasks: Task[]; readonly gates: Gate[]; summary?: string }
/** One agent turn to run: whose session, for which dispatch (none for a consult), on what route, where, and what it is asked. */
interface AgentTurn {
  readonly sessionId: string; readonly dispatchId: string | null; readonly agent: string; readonly route: StepSlotConfig;
  readonly readOnly: boolean; readonly cwd: string; readonly prompt: string; readonly resume: string | null;
}
const MAIL_PAGE = 50;
/** A task or gate id names its run: `<runId>/t<n>`, `<runId>/g<n>`, so finding one is one primary-key read. */
const CHILD_ID = /^([0-9a-f-]{36})\/([tg])\d+$/;

const ADD_RUN = "INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)";
const RUN = 'SELECT lead_session_id AS lead, pipeline_json AS plan, ended_at AS endedAt FROM runs WHERE id = ? AND slice_id IS NULL';
const SAVE_PLAN = 'UPDATE runs SET pipeline_json = ?, updated_at = ? WHERE id = ?';
const FINISH_RUN = 'UPDATE runs SET state = ?1, pipeline_json = ?2, updated_at = ?3, ended_at = ?3 WHERE id = ?4 AND ended_at IS NULL';
const RUN_BUSY = 'SELECT 1 FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL LIMIT 1';
const ROUTE = 'SELECT runner_kind AS runner, model_id AS model, effort FROM sessions WHERE id = ?';
const NEXT_ATTEMPT = 'SELECT coalesce(max(attempt), 0) + 1 AS n FROM step_dispatches WHERE run_id = ? AND step_name = ?';
const ADD_DISPATCH = `INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at, last_heartbeat_at)
  VALUES (?, ?, ?, 'agent', ?, ?, ?, ?, ?, 'running', ?, ?, ?)`;
const END_DISPATCH = `UPDATE step_dispatches SET state = 'ended', outcome = ?1, last_error = ?2, updated_at = ?3, ended_at = ?3 WHERE id = ?4 AND ended_at IS NULL`;
const DISPATCH_ENDED = 'SELECT ended_at AS endedAt FROM step_dispatches WHERE id = ?';
const ADD_SESSION = "INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, dispatch_id, parent_session_id, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)";
/** A finished worker session of the caller's, taken up again by a new dispatch: never one whose dispatch still runs. */
const FOLLOW_UP = `UPDATE sessions SET dispatch_id = ?, title = ?, state = 'open', updated_at = ?, ended_at = NULL WHERE id = ? AND parent_session_id = ?
  AND NOT EXISTS (SELECT 1 FROM step_dispatches AS d WHERE d.id = sessions.dispatch_id AND d.ended_at IS NULL) RETURNING external_thread_id AS thread`;
/** The run's shared copy, once git has made it: on the run's own branch, never a worker's private copy. */
const SHARED_COPY = "SELECT path FROM worktrees WHERE run_id = ? AND kind = 'build' AND branch = ? AND state <> 'creating' AND removed_at IS NULL LIMIT 1";
const END_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";
/** A worker of the caller's, by its dispatch, through `sessions_dispatch`. */
const WORKER = `SELECT s.id AS sessionId, d.run_id AS runId, d.ended_at AS endedAt, d.outcome FROM sessions AS s
  JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.dispatch_id = ? AND s.parent_session_id = ?`;
const PARENT = 'SELECT s.parent_session_id AS parent, d.run_id AS runId FROM sessions AS s LEFT JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.id = ?';
const ADD_MAIL = 'INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id';
const MAIL = 'SELECT run_id AS runId, sender_session_id AS sender FROM agent_mail WHERE id = ? AND recipient_session_id = ?';
/** The caller's unread mail through `agent_mail_unread`, or all of it newest first through `agent_mail_recipient`: each O(limit). */
const UNREAD = 'SELECT id, kind, body, sender_session_id AS sender, created_at AS at FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id LIMIT ?';
const ALL_MAIL = 'SELECT id, kind, body, sender_session_id AS sender, created_at AS at, read_at AS readAt FROM agent_mail WHERE recipient_session_id = ? ORDER BY id DESC LIMIT ?';
const MARK_READ = 'UPDATE agent_mail SET read_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND read_at IS NULL';

const fail = (message: string): never => { throw new Error(message); };
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();
/** A turn that never ran, and why. */
const failure = (error: unknown): { ok: false; reason: string } => ({ ok: false, reason: error instanceof Error ? error.message : String(error) });
/** `limit` (an integer, as its schema checks), which must be at least 1. */
const limitOf = ({ limit = MAIL_PAGE }: Args): number => (Number(limit) >= 1 ? Number(limit) : fail('limit must be at least 1'));

/** The last thing the agent said in `sessionId`, from its newest items. */
function lastWords(reads: ChatReads, sessionId: string): string {
  const last = (reads.transcript(sessionId, undefined, 20).items ?? []).filter((item) => item.kind === 'assistant_message').at(-1);
  return last && 'text' in last ? last.text.trim() : '';
}

/** The run a task or gate id names. */
const runOf = (childId: string): string => CHILD_ID.exec(childId)?.[1] ?? fail(`${childId} is not a task or gate id`);
/** The branch of run `runId`'s shared copy. */
const sharedBranch = (runId: string): string => `relay/run-${runId.slice(0, 8)}`;
const taskIn = (plan: Plan, taskId: string): Task => plan.tasks.find((each) => each.id === taskId) ?? fail(`No task ${taskId}`);

/** Throws unless `task` may be given to a worker now: not done, no worker on it (`busy`), its dependencies done, no gate open. */
function startable(plan: Plan, task: Task, busy: boolean): void {
  if (task.state === 'completed' || busy) throw new Error(`Task ${task.id} is ${task.state}`);
  const unmet = task.dependsOn.filter((dependency) => taskIn(plan, dependency).state !== 'completed');
  if (unmet.length > 0) throw new Error(`Task ${task.id} waits for ${unmet.join(', ')}`);
  if (plan.gates.some((gate) => gate.taskId === task.id && gate.resolution === null)) throw new Error(`Task ${task.id} waits on an open decision gate`);
}

export function coordTools(places: CoordToolPlaces): CoordTools {
  const { conn } = places;
  const now = places.now ?? Date.now;
  const reads = new ChatReads(conn, (hash) => places.blobs.read(hash));
  /** Each runner or check running now, by its dispatch, session or `check:` run, and the work it is. */
  const running = new Map<string, { readonly abort: AbortController; readonly done: Promise<void> }>();
  /** Each run's shared copy git is making now, so workers started together wait for the one copy. */
  const making = new Map<string, Promise<string>>();
  let draining = false;

  const mail = (runId: string | null, from: string | null, to: string, kind: string, body: string): number => {
    const id = conn.transaction(() => {
      const row = conn.prepare(ADD_MAIL).get(runId, from, to, kind, body, now()) as { id: number };
      conn.changed('agent_mail', row.id);
      return row.id;
    });
    places.onMail(to);
    return id;
  };

  /** Run `runId` as the caller coordinates it; throws when it is not theirs or has finished. */
  const ownRun = (runId: string, caller: ToolCaller): Plan => {
    const row = conn.prepare(RUN).get(runId) as { lead: string | null; plan: string; endedAt: number | null } | undefined;
    if (!row || row.lead !== caller.sessionId) throw new Error(`No run ${runId} of yours`);
    if (row.endedAt !== null) throw new Error(`Run ${runId} has finished`);
    return JSON.parse(row.plan) as Plan;
  };
  /** Changes run `runId`'s plan in one transaction, re-read inside it, so two calls never lose each other's change. */
  const edit = <T>(runId: string, caller: ToolCaller, change: (plan: Plan) => T): T =>
    conn.transaction(() => {
      const plan = ownRun(runId, caller);
      const result = change(plan);
      conn.prepare(SAVE_PLAN).run(JSON.stringify(plan), now(), runId);
      conn.changed('runs', runId);
      return result;
    });

  /** Refuses new work once the engine drains, before anything of it is written. */
  const open = (): void => void (draining && fail('The engine is draining: nothing new is started'));
  /** Runs `work` in the background, aborted by `drain()`, its failure logged rather than left to end the engine. */
  const track = (key: string, work: (signal: AbortSignal) => Promise<void>): void => {
    const abort = new AbortController();
    const done = work(abort.signal)
      .catch((error: unknown) => console.error(`relay-engine: coordinated work ${key}:`, error))
      .finally(() => running.get(key)?.abort === abort && running.delete(key));
    running.set(key, { abort, done });
  };

  /** One turn of agent `agent` on the caller's route, in `cwd`: what its runner ended with, or why it never started. */
  const runAgent = async (spec: AgentTurn, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }> => {
    const runner = runnerLaunch(spec.route.runner, places.snapshots().quota?.subscriptions ?? null);
    if (typeof runner === 'string') return { ok: false, reason: runner };
    const acp = await AcpSession.start({
      conn, blobs: places.blobs, spawn: places.spawn, tools: places.tools, route: spec.route, cwd: spec.cwd, env: runner.launch.env, now,
      dialect: dialectFor(runner.providerKey), agentName: spec.agent, command: [runner.launch.command, ...runner.launch.args], resume: spec.resume,
      caller: { role: 'worker', readOnly: spec.readOnly, sessionId: spec.sessionId, dispatchId: spec.dispatchId as ToolCaller['dispatchId'] },
    }, signal);
    const stop = (): void => acp.kill();
    signal.addEventListener('abort', stop, { once: true });
    try {
      const end = await acp.prompt(spec.prompt, 'task');
      return { ok: end.state === 'done' && !signal.aborted, reason: end.state === 'done' ? null : end.stopReason };
    } finally {
      signal.removeEventListener('abort', stop);
      acp.kill();
      await acp.exited;
    }
  };

  /** The caller's own route, which the agents it starts run on. */
  const routeOf = (caller: ToolCaller): StepSlotConfig => {
    const row = conn.prepare(ROUTE).get(caller.sessionId) as { runner: string; model: string | null; effort: StepSlotConfig['effort'] | null } | undefined;
    if (!row?.model) throw new Error('Your chat has no model yet, so there is none to start an agent on');
    return { runner: row.runner, model: row.model, ...(row.effort ? { effort: row.effort } : {}) };
  };
  const promptFor = (agent: string, body: string): string => {
    const own = places.snapshots().agents?.find((each) => each.name.toLowerCase() === agent.toLowerCase())?.instructions.trim();
    return [...(own ? [own] : []), body].join('\n\n');
  };

  const sharedCopy = (runId: string): string | undefined => (conn.prepare(SHARED_COPY).get(runId, sharedBranch(runId)) as { path: string } | undefined)?.path;
  /** Where a worker works: the run's shared copy, a new copy of its own, or the repository as it is. */
  const cwdFor = async (where: string, runId: string, dispatchId: string): Promise<string> => {
    if (where === 'current') return places.repoDir;
    if (where === 'new') return (await places.worktrees.createBuild(runId, `${sharedBranch(runId)}-${dispatchId.slice(0, 8)}`)).path;
    const made = sharedCopy(runId) ?? making.get(runId);
    if (made !== undefined) return made;
    const copy = places.worktrees.createBuild(runId, sharedBranch(runId)).then((built) => built.path).finally(() => making.delete(runId));
    return (making.set(runId, copy), copy);
  };

  /** Writes how a worker's turn ended (dispatch, task, session) and tells its coordinator. */
  const finishWorker = (runId: string, task: Task, dispatchId: string, sessionId: string, lead: string, outcome: TaskState, reason: string | null): void => {
    conn.transaction(() => {
      conn.prepare(END_DISPATCH).run(outcome === 'completed' ? 'succeeded' : outcome, reason, now(), dispatchId);
      const row = conn.prepare(RUN).get(runId) as { plan: string };
      const plan = JSON.parse(row.plan) as Plan;
      const stored = taskIn(plan, task.id);
      if (stored.dispatchId === dispatchId) stored.state = outcome;
      conn.prepare(SAVE_PLAN).run(JSON.stringify(plan), now(), runId);
      conn.prepare(END_SESSION).run(now(), sessionId);
      for (const [table, id] of [['step_dispatches', dispatchId], ['runs', runId], ['sessions', sessionId]] as const) conn.changed(table, id);
    });
    const said = lastWords(reads, sessionId);
    mail(runId, sessionId, lead, 'report', `Task ${task.id} "${task.title}" ${outcome}${reason ? `: ${reason}` : ''}. Dispatch ${dispatchId}.${said ? `\n\n${said}` : ''}`);
  };

  const workerStart: ToolHandler = async (args, caller) => {
    const taskId = text(args, 'taskId');
    const agent = text(args, 'agent');
    const where = optionalText(args, 'worktree') ?? 'run';
    const runId = runOf(taskId);
    open();
    const route = routeOf(caller);
    const dispatchId = randomUUID();
    const followUp = optionalText(args, 'sessionId');
    const sessionId = followUp ?? randomUUID();
    const at = now();
    const { task, resume } = edit(runId, caller, (plan) => {
      const task = taskIn(plan, taskId);
      startable(plan, task, task.dispatchId !== null && (conn.prepare(DISPATCH_ENDED).get(task.dispatchId) as { endedAt: number | null }).endedAt === null);
      const { n } = conn.prepare(NEXT_ATTEMPT).get(runId, taskId) as { n: number };
      conn.prepare(ADD_DISPATCH).run(dispatchId, runId, taskId, task.role, n, route.runner, route.model, route.effort ?? null, at, at, at);
      if (followUp === undefined) conn.prepare(ADD_SESSION).run(sessionId, agent, route.runner, route.model, route.effort ?? null, dispatchId, caller.sessionId, oneLine(task.title), at, at);
      const followed = followUp === undefined ? null : conn.prepare(FOLLOW_UP).get(dispatchId, oneLine(task.title), at, followUp, caller.sessionId) as { thread: string | null } | undefined;
      if (followed === undefined) throw new Error(`No finished worker session ${followUp} of yours: one still working must end or be stopped first`);
      const resume = followed?.thread ?? null;
      task.state = 'running';
      task.dispatchId = dispatchId;
      for (const [table, id] of [['step_dispatches', dispatchId], ['sessions', sessionId]] as const) conn.changed(table, id);
      return { task: { ...task }, resume };
    });
    const readOnly = task.role === 'review' || task.role === 'check';
    track(dispatchId, async (signal) => {
      const prompt = promptFor(agent, `# ${task.title}\n\n${task.spec}`);
      const ended = await cwdFor(where, runId, dispatchId).then((cwd) => runAgent({ sessionId, dispatchId, agent, route, readOnly, cwd, prompt, resume }, signal)).catch(failure);
      const outcome = signal.aborted ? 'stopped' : ended.ok ? 'completed' : 'failed';
      finishWorker(runId, task, dispatchId, sessionId, caller.sessionId, outcome, signal.aborted ? 'Stopped' : ended.reason);
    });
    return { dispatchId, sessionId, next: 'End your turn now: the worker\'s report arrives as a message.' };
  };

  const workerStop: ToolHandler = async (args, caller) => {
    const dispatchId = idOf(args, 'dispatchId', 'dispatch');
    if (conn.prepare(WORKER).get(dispatchId, caller.sessionId) === undefined) throw new Error(`No worker ${dispatchId} of yours`);
    const live = running.get(dispatchId);
    live?.abort.abort();
    await live?.done;
    return { stopped: dispatchId, wasRunning: live !== undefined };
  };

  /** Asks `agent` one question in a look-only session; its answer is mailed back to the caller. */
  const consult: ToolHandler = (args, caller) => {
    const agent = text(args, 'agent');
    const question = text(args, 'question');
    open();
    const route = routeOf(caller);
    const sessionId = randomUUID();
    const at = now();
    conn.transaction(() => (conn.prepare(ADD_SESSION).run(sessionId, agent, route.runner, route.model, route.effort ?? null, null, caller.sessionId, oneLine(question), at, at), conn.changed('sessions', sessionId)));
    track(sessionId, async (signal) => {
      const ended = await runAgent({ sessionId, dispatchId: null, agent, route, readOnly: true, cwd: places.repoDir, prompt: promptFor(agent, question), resume: null }, signal)
        .catch(failure);
      conn.transaction(() => (conn.prepare(END_SESSION).run(now(), sessionId), conn.changed('sessions', sessionId)));
      const answer = ended.ok ? lastWords(reads, sessionId) : '';
      mail(null, sessionId, caller.sessionId, 'consult', answer !== '' ? `${agent} answers "${question}":\n\n${answer}` : `${agent} could not answer "${question}": ${ended.reason ?? 'it said nothing'}`);
    });
    return { consulting: agent, sessionId, next: 'End your turn now: the answer arrives as a message.' };
  };

  const checkStart: ToolHandler = (args, caller) => {
    const runId = idOf(args, 'runId', 'run');
    ownRun(runId, caller);
    open();
    const command = toolCheckCommand(conn);
    const cwd = sharedCopy(runId) ?? places.repoDir;
    track(`check:${runId}:${randomUUID()}`, async (signal) => {
      const result = await runCheck(command, cwd, signal);
      if (signal.aborted) return;
      const checkRunId = recordCheck(conn, null, command, result, now());
      mail(runId, null, caller.sessionId, 'check', `The project check ${result.passed ? 'passed' : 'failed'} on run ${runId} (check run ${checkRunId}).\n\n${result.output.trim()}`);
    });
    return { started: command, where: cwd === places.repoDir ? 'project' : 'copy', next: 'End your turn now: the result arrives as a message.' };
  };

  const handlers: Record<string, ToolHandler> = {
    consult,
    run_create: (args, caller) => {
      const runId = randomUUID();
      const plan: Plan = { coordinated: true, specPath: optionalText(args, 'specPath') ?? null, tasks: [], gates: [] };
      conn.transaction(() => (conn.prepare(ADD_RUN).run(runId, caller.sessionId, text(args, 'objective'), JSON.stringify(plan), now(), now()), conn.changed('runs', runId)));
      return { runId };
    },
    task_create: (args, caller) => {
      const runId = idOf(args, 'runId', 'run');
      const role = optionalText(args, 'role') ?? 'build';
      const dependsOn = Array.isArray(args.dependsOn) ? (args.dependsOn as string[]) : [];
      return edit(runId, caller, (plan) => {
        for (const dependency of dependsOn) taskIn(plan, dependency);
        const task: Task = { id: `${runId}/t${plan.tasks.length + 1}`, title: text(args, 'title'), spec: text(args, 'spec'), role, dependsOn, state: 'ready', dispatchId: null };
        plan.tasks.push(task);
        return { taskId: task.id };
      });
    },
    worker_start: workerStart,
    worker_stop: workerStop,
    worker_read: (args, caller) => {
      const dispatchId = idOf(args, 'dispatchId', 'dispatch');
      const worker = conn.prepare(WORKER).get(dispatchId, caller.sessionId) as { sessionId: string; endedAt: number | null; outcome: string | null } | undefined;
      if (!worker) throw new Error(`No worker ${dispatchId} of yours`);
      const { items } = reads.transcript(worker.sessionId, undefined, limitOf(args));
      return { dispatchId, state: worker.endedAt === null ? 'running' : worker.outcome, items: items ?? [] };
    },
    run_finish: (args, caller) => {
      const runId = idOf(args, 'runId', 'run');
      const outcome = text(args, 'outcome');
      return conn.transaction(() => {
        const plan = ownRun(runId, caller);
        if (conn.prepare(RUN_BUSY).get(runId) !== undefined) throw new Error(`Run ${runId} still has workers running: stop them first`);
        plan.summary = optionalText(args, 'summary') ?? '';
        conn.prepare(FINISH_RUN).run(outcome, JSON.stringify(plan), now(), runId);
        conn.changed('runs', runId);
        return { runId, outcome };
      });
    },
    send: (args, caller) => {
      const to = text(args, 'to');
      const body = `${text(args, 'subject')}\n\n${text(args, 'body')}`;
      if (to === 'coordinator') {
        const row = conn.prepare(PARENT).get(caller.sessionId) as { parent: string | null; runId: string | null } | undefined;
        if (!row?.parent) throw new Error('You have no coordinator to write to');
        return { messageId: mail(row.runId, caller.sessionId, row.parent, 'message', body) };
      }
      const worker = conn.prepare(WORKER).get(idOf(args, 'to', 'dispatch'), caller.sessionId) as { sessionId: string; runId: string } | undefined;
      if (!worker) throw new Error(`No worker ${to} of yours`);
      return { messageId: mail(worker.runId, caller.sessionId, worker.sessionId, 'message', body) };
    },
    reply: (args, caller) => {
      const messageId = Number(text(args, 'messageId'));
      const row = conn.prepare(MAIL).get(messageId, caller.sessionId) as { runId: string | null; sender: string | null } | undefined;
      if (!row) throw new Error(`No message ${args.messageId} to you`);
      if (row.sender === null) throw new Error('That message came from Relay itself: there is no one to answer');
      return { messageId: mail(row.runId, caller.sessionId, row.sender, 'reply', text(args, 'body')) };
    },
    inbox: (args, caller) => {
      const limit = limitOf(args);
      const messages = (args.includeRead === true ? conn.prepare(ALL_MAIL) : conn.prepare(UNREAD)).all(caller.sessionId, limit) as { id: number; readAt?: number | null }[];
      const unread = messages.filter((message) => (message.readAt ?? null) === null).map((message) => message.id);
      if (args.markRead === false || unread.length === 0) return { messages };
      conn.transaction(() => (conn.prepare(MARK_READ).run(now(), JSON.stringify(unread)), unread.forEach((id) => conn.changed('agent_mail', id))));
      return { messages };
    },
    gate_create: (args, caller) => {
      const taskId = text(args, 'taskId');
      const runId = runOf(taskId);
      const row = conn.prepare(RUN).get(runId) as { lead: string | null } | undefined;
      const worker = conn.prepare(PARENT).get(caller.sessionId) as { runId: string | null } | undefined;
      const lead = row?.lead ?? null;
      if (lead === null || (lead !== caller.sessionId && worker?.runId !== runId)) throw new Error(`Task ${taskId} is not in a run you work in`);
      const options = Array.isArray(args.options) ? (args.options as string[]) : [];
      const gateId = edit(runId, { ...caller, sessionId: lead }, (plan) => {
        taskIn(plan, taskId);
        const gate: Gate = { id: `${runId}/g${plan.gates.length + 1}`, taskId, question: text(args, 'question'), options, raisedBy: caller.sessionId, resolution: null };
        plan.gates.push(gate);
        return gate.id;
      });
      if (lead !== caller.sessionId) mail(runId, caller.sessionId, lead, 'gate', `Decision gate ${gateId} on task ${taskId}: ${text(args, 'question')}\nOptions: ${options.join(' / ')}`);
      return { gateId };
    },
    gate_resolve: (args, caller) => {
      const gateId = text(args, 'gateId');
      const runId = runOf(gateId);
      const resolution = text(args, 'resolution');
      const gate = edit(runId, caller, (plan) => {
        const found = plan.gates.find((each) => each.id === gateId);
        if (!found) throw new Error(`No gate ${gateId}`);
        if (found.resolution !== null) throw new Error(`Gate ${gateId} is already resolved`);
        found.resolution = resolution;
        return { ...found };
      });
      if (gate.raisedBy !== caller.sessionId) mail(runId, caller.sessionId, gate.raisedBy, 'gate', `Gate ${gateId} resolved: ${resolution}`);
      return { gateId, resolution };
    },
    check_start: checkStart,
  };

  return {
    handlers,
    async drain(): Promise<void> {
      draining = true;
      const work = [...running.values()];
      for (const { abort } of work) abort.abort();
      await Promise.all(work.map(({ done }) => done));
    },
  };
}
