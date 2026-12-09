// Lead's coordination tools: runs it coordinates itself (no slice), their tasks, workers started on tasks (each its own
// ACP session and step dispatch), and the mail that carries every report, question and answer between them. Everything
// a restart needs lives in `project.db`: the run and its tasks (`runs.pipeline_json`), each worker's dispatch and
// session, and mail. Only the runners running now live here, each aborted by `drain()`.
import type { StepSlotConfig } from '@relay-v3/contract';
import { RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch } from '../acp/spawn';
import { mailBody } from '../acp/wakes';
import { dialectFor } from '../dialects/registry';
import type { Worktrees } from '../git/worktrees';
import type { PromptAssembler } from '../knowledge/deliver';
import { availabilityOf, lastWords, routeOf } from '../pipeline/adapters';
import type { ResourceBudget } from '../pipeline/containment';
import { keepMail as keepOneMail } from '../pipeline/mail';
import { dispatchEndedBlockedBlank } from '../views/chat-queue';
import { ChatReads } from '../views/chat-reads';
import { withLease, type LeaseClient, type Snapshots } from '../views/session';
import { idOf, optionalText, text, type Args, type LiveWorkers } from './pipeline-tools';
import { fail, reportOf, runOf, startable, stepFor, taskIn, type Plan, type Task, type TaskState } from './coord-plan';
import type { ToolCaller, ToolHandler } from './server';
import { readDispatch } from './worker-read';

interface CoordToolPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly repoDir: string;
  /** A run's shared copy, made the first time a worker of it needs one, and every copy of a run removed when it finishes. */
  readonly worktrees: Pick<Worktrees, 'createBuild' | 'removeForRun'>;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: AcpSessionOptions['tools'];
  /** The host's sandbox as last detected (`sandbox/launch.ts`): runners are held as it allows, fail-closed when absent. */
  readonly sandbox?: AcpSessionOptions['sandbox'];
  /** The host's subscriptions (how a runner starts), workflows (what a worker routes over) and agents (their instructions and access). */
  readonly snapshots: () => Readonly<Snapshots>;
  /** Told once mail for `sessionId` is kept, so its wake is queued (`WakeScheduler.notify`). */
  readonly onMail: (sessionId: string) => void;
  /** Makes a worker's prompt from the rules and its role's packs; without it, a worker gets only its agent's instructions. */
  readonly assemble?: PromptAssembler;
  /** Global concurrency leases: a worker runs under an `agent` lease, as a pipeline step does, so it counts against the cap and keeps the engine awake. */
  readonly leases?: LeaseClient;
  readonly now?: () => number;
}

/** The coordination tools, the workers running now (steered or stopped by session), and the drain that ends every worker they started. */
interface CoordTools extends LiveWorkers {
  readonly handlers: Record<string, ToolHandler>;
  drain(): Promise<void>;
  /** Kills the worker of a dispatch the watchdog has already ended, and tells its coordinator why; nothing when none runs. */
  abortDispatch(dispatchId: string, reason: string): void;
}
/** One agent turn to run: whose session, for which dispatch, on what route, where, and what it is asked. */
interface AgentTurn {
  readonly sessionId: string; readonly dispatchId: string; readonly agent: string; readonly route: StepSlotConfig;
  readonly looksOnly: boolean; readonly cwd: string; readonly prompt: string; readonly resume: string | null;
  /** The `agent` lease's budget: a writable worker's runner is contained by it. */
  readonly budget?: ResourceBudget | undefined;
}
const MAIL_PAGE = 50;

const ADD_RUN = "INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)";
const RUN = 'SELECT lead_session_id AS lead, pipeline_json AS plan, ended_at AS endedAt FROM runs WHERE id = ? AND slice_id IS NULL';
const SAVE_PLAN = 'UPDATE runs SET pipeline_json = ?, updated_at = ? WHERE id = ?';
const FINISH_RUN = 'UPDATE runs SET state = ?1, pipeline_json = ?2, updated_at = ?3, ended_at = ?3 WHERE id = ?4 AND ended_at IS NULL';
const RUN_BUSY = 'SELECT 1 FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL LIMIT 1';
const ROUTE = 'SELECT runner_kind AS runner, model_id AS model, effort FROM sessions WHERE id = ?';
const NEXT_ATTEMPT = 'SELECT coalesce(max(attempt), 0) + 1 AS n FROM step_dispatches WHERE run_id = ? AND step_name = ?';
const ADD_DISPATCH = `INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at, last_heartbeat_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`;
const END_DISPATCH = `UPDATE step_dispatches SET state = 'ended', outcome = ?1, last_error = ?2, summary = coalesce(?5, summary), updated_at = ?3, ended_at = ?3
  WHERE id = ?4 AND ended_at IS NULL`;
/** The caller's running dispatch: its run, the task it works (its step) and the slice a pipeline run builds. */
const OWN_DISPATCH = `SELECT d.run_id AS runId, d.step_name AS taskId, r.slice_id AS sliceId FROM step_dispatches AS d
  JOIN runs AS r ON r.id = d.run_id WHERE d.id = ? AND d.ended_at IS NULL`;
/** Task `?2` of the plan of the slice dispatch `?1` builds, through the slice's checklist index. */
const PLAN_TASK = `SELECT c.id, c.slice_id AS sliceId, s.revision FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
  JOIN slices AS s ON s.id = r.slice_id JOIN slice_checklist AS c ON c.slice_id = s.id WHERE d.id = ?1 AND c.position = ?2`;
const DISPATCH_ENDED = 'SELECT ended_at AS endedAt FROM step_dispatches WHERE id = ?';
const ADD_SESSION = "INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, dispatch_id, parent_session_id, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)";
/** A finished worker session of the caller's, taken up again by a new dispatch: never one whose dispatch still runs. */
const FOLLOW_UP = `UPDATE sessions SET dispatch_id = ?, title = ?, state = 'open', updated_at = ?, ended_at = NULL WHERE id = ? AND parent_session_id = ?
  AND NOT EXISTS (SELECT 1 FROM step_dispatches AS d WHERE d.id = sessions.dispatch_id AND d.ended_at IS NULL) RETURNING external_thread_id AS thread`;
/** The run's shared copy, once git has made it: on the run's own branch, never a worker's private copy. */
const SHARED_COPY = "SELECT path FROM worktrees WHERE run_id = ? AND kind = 'build' AND branch = ? AND state <> 'creating' AND removed_at IS NULL LIMIT 1";
/** Closes a worker's session, unless a follow-up dispatch has taken it up since. */
const END_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2 AND dispatch_id = ?3";
/** A worker of the caller's, by its dispatch, through `sessions_dispatch`. */
const WORKER = `SELECT s.id AS sessionId, d.run_id AS runId, d.ended_at AS endedAt, d.outcome FROM sessions AS s
  JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.dispatch_id = ? AND s.parent_session_id = ?`;
const PARENT = 'SELECT s.parent_session_id AS parent, d.run_id AS runId FROM sessions AS s LEFT JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.id = ?';
const MAIL = 'SELECT run_id AS runId, sender_session_id AS sender FROM agent_mail WHERE id = ? AND recipient_session_id = ?';
/** The caller's unread mail through `agent_mail_unread`, or all of it newest first through `agent_mail_recipient`: each O(limit). */
const UNREAD = 'SELECT id, kind, body, body_hash AS bodyHash, sender_session_id AS sender, created_at AS at FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id LIMIT ?';
const ALL_MAIL = 'SELECT id, kind, body, body_hash AS bodyHash, sender_session_id AS sender, created_at AS at, read_at AS readAt FROM agent_mail WHERE recipient_session_id = ? ORDER BY id DESC LIMIT ?';
const MARK_READ = 'UPDATE agent_mail SET read_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND read_at IS NULL';

/** Why a worker whose turn ended blank after Relay refused a tool call failed. */
const BLOCKED_BLANK = 'Turn ended with no reply after Relay blocked a tool call';
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();
/** A turn that never ran, and why. */
const failure = (error: unknown): { ok: false; reason: string } => ({ ok: false, reason: error instanceof Error ? error.message : String(error) });
/** `limit` (an integer, as its schema checks), which must be at least 1. */
const limitOf = ({ limit = MAIL_PAGE }: Args): number => (Number(limit) >= 1 ? Number(limit) : fail('limit must be at least 1'));

/** The branch of run `runId`'s shared copy. */
const sharedBranch = (runId: string): string => `relay/run-${runId.slice(0, 8)}`;

export function coordTools(places: CoordToolPlaces): CoordTools {
  const { conn } = places;
  const now = places.now ?? Date.now;
  const reads = new ChatReads(conn, (hash) => places.blobs.read(hash));
  const roadmap = new RoadmapStore(conn, now);
  /** Each runner running now, by its dispatch: its run and the work it is. */
  const running = new Map<string, { readonly runId: string; readonly abort: AbortController; readonly done: Promise<void> }>();
  /** Each worker session whose work runs now: the `running` key it is stopped by, and its runner while one is up. */
  const live = new Map<string, { readonly key: string; acp: AcpSession | null }>();
  /** Each run's shared copy git is making now, so workers started together wait for the one copy. */
  const making = new Map<string, Promise<string>>();
  /** Why the watchdog reaped each worker it killed, until that worker has settled. */
  const reaped = new Map<string, string>();
  let draining = false;

  /** Keeps one mail in the running transaction; its recipient's wake is queued once that commits. */
  const keepMail = (runId: string | null, from: string | null, to: string, kind: string, body: string): number =>
    keepOneMail(conn, { runId, from, to, kind, body, at: now() }, places.blobs);
  const mail = (runId: string | null, from: string | null, to: string, kind: string, body: string): number => {
    const id = conn.transaction(() => keepMail(runId, from, to, kind, body));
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
  /** Runs worker `key` of run `runId` in the background (as session `sessionId`'s, until its runner has gone), aborted by `drain()`, its failure logged rather than left to end the engine. */
  const track = (key: string, runId: string, sessionId: string, work: (signal: AbortSignal) => Promise<void>): void => {
    const abort = new AbortController();
    live.set(sessionId, { key, acp: null });
    const done = work(abort.signal)
      .catch((error: unknown) => console.error(`relay-engine: coordinated work ${key}:`, error))
      .finally(() => {
        if (running.get(key)?.abort === abort) running.delete(key);
        if (live.get(sessionId)?.key === key) live.delete(sessionId);
      });
    running.set(key, { runId, abort, done });
  };
  /** Aborts the work `key` names and waits for it to end; false when none runs. */
  const stop = async (key: string): Promise<boolean> => { const work = running.get(key); work?.abort.abort(); await work?.done; return work !== undefined; };

  /** Whether dispatch `dispatchId` has not yet settled (via `report_done`) and its last turn ended blank after Relay blocked a tool call. */
  const blockedBlank = (dispatchId: string): boolean =>
    (conn.prepare(DISPATCH_ENDED).get(dispatchId) as { endedAt: number | null } | undefined)?.endedAt === null
    && dispatchEndedBlockedBlank(conn, dispatchId);

  /** One turn of agent `agent` on the caller's route, in `cwd`: what its runner ended with, or why it never started. */
  const runAgent = async (spec: AgentTurn, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }> => {
    const runner = runnerLaunch(spec.route.runner, places.snapshots().quota?.subscriptions ?? null);
    if (typeof runner === 'string') return { ok: false, reason: runner };
    const acp = await AcpSession.start({
      conn, blobs: places.blobs, spawn: places.spawn, tools: places.tools, sandbox: places.sandbox, route: spec.route, cwd: spec.cwd, env: runner.launch.env, now,
      dialect: dialectFor(runner.providerKey), agentName: spec.agent, command: [runner.launch.command, ...runner.launch.args], resume: spec.resume, budget: spec.budget,
      looksOnly: spec.looksOnly, caller: { role: 'worker', readOnly: spec.looksOnly, sessionId: spec.sessionId, dispatchId: spec.dispatchId as ToolCaller['dispatchId'] },
    }, signal);
    const kill = (): void => void acp.kill();
    signal.addEventListener('abort', kill, { once: true });
    const worker = live.get(spec.sessionId);
    if (worker) worker.acp = acp;
    try {
      const end = await acp.prompt(spec.prompt, 'task');
      if (end.state !== 'done') return { ok: false, reason: end.stopReason };
      // Ended blank after Relay refused a tool call without calling report_done: the worker stopped short, it did not finish.
      if (!signal.aborted && blockedBlank(spec.dispatchId)) return { ok: false, reason: BLOCKED_BLANK };
      return { ok: !signal.aborted, reason: null };
    } finally {
      signal.removeEventListener('abort', kill);
      if (worker) worker.acp = null;
      acp.kill();
      await acp.exited;
    }
  };

  /** The caller's own route, which the agents it starts run on. */
  const callerRoute = (caller: ToolCaller): StepSlotConfig => {
    const row = conn.prepare(ROUTE).get(caller.sessionId) as { runner: string; model: string | null; effort: StepSlotConfig['effort'] | null } | undefined;
    if (!row?.model) throw new Error('Your chat has no model yet, so there is none to start an agent on');
    return { runner: row.runner, model: row.model, ...(row.effort ? { effort: row.effort } : {}) };
  };
  const agentNamed = (agent: string) => places.snapshots().agents?.find((each) => each.name.toLowerCase() === agent.toLowerCase());
  /** Worker `sessionId`'s prompt: its agent's instructions, the rules and the packs for its role (a coordinated run has no lanes), then `task`. */
  const promptFor = async (sessionId: string, agent: string, task: string): Promise<string> => {
    const { instructions = '', role = agent } = agentNamed(agent) ?? {};
    return places.assemble ? places.assemble({ sessionId, role: role.toLowerCase(), instructions, lanes: [], task }) : [instructions.trim(), task].filter(Boolean).join('\n\n');
  };
  /** A worker's route, as the pipeline routes the host's step for its agent's role (a review away from the builder's family); else the caller's. */
  const routeFor = (agent: string, review: boolean, runId: string, caller: ToolCaller): StepSlotConfig => {
    const snapshots = places.snapshots();
    const role = (agentNamed(agent)?.role ?? agent).toLowerCase();
    const availability = availabilityOf(snapshots, now());
    const matched = stepFor(snapshots.workflows?.workflows ?? [], role, review);
    if (!availability || !matched) return callerRoute(caller);
    const routed = routeOf(conn, runId, matched.slug, matched.step, [], availability);
    return routed.kind === 'dispatch' ? routed.route : fail(routed.hold.reason);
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

  /** Ends a worker's dispatch and settles its task in the run's plan; false when it had already ended (it reported). */
  const endTask = (runId: string, taskId: string, dispatchId: string, outcome: TaskState, reason: string | null, summary: string | null): boolean =>
    Number(conn.prepare(END_DISPATCH).run(outcome === 'completed' ? 'succeeded' : outcome, reason, now(), dispatchId, summary).changes) > 0
      && settleTask(runId, taskId, dispatchId, outcome);
  /** Settles the task dispatch `dispatchId` works in the run's plan. */
  const settleTask = (runId: string, taskId: string, dispatchId: string, outcome: TaskState): true => {
    const plan = JSON.parse((conn.prepare(RUN).get(runId) as { plan: string }).plan) as Plan;
    const stored = taskIn(plan, taskId);
    if (stored.dispatchId === dispatchId) stored.state = outcome;
    conn.prepare(SAVE_PLAN).run(JSON.stringify(plan), now(), runId);
    for (const [table, id] of [['step_dispatches', dispatchId], ['runs', runId]] as const) conn.changed(table, id);
    return true;
  };

  /** Writes how a worker's turn ended (dispatch, task, session) and, unless it reported already or its run is closed, tells its coordinator. */
  const finishWorker = (runId: string, task: Task, dispatchId: string, sessionId: string, lead: string, outcome: TaskState, reason: string | null): void => {
    const timedOut = reaped.delete(dispatchId);
    const notify = conn.transaction(() => {
      // The watchdog ended a reaped worker's dispatch already: its task still settles, and its coordinator is told.
      const ended = endTask(runId, task.id, dispatchId, outcome, reason, null) || (timedOut && settleTask(runId, task.id, dispatchId, outcome));
      conn.prepare(END_SESSION).run(now(), sessionId, dispatchId);
      conn.changed('sessions', sessionId);
      return ended && (conn.prepare(RUN).get(runId) as { endedAt: number | null } | undefined)?.endedAt === null;
    });
    if (!notify) return;
    const said = lastWords(reads, sessionId);
    mail(runId, sessionId, lead, 'report', `Task ${task.id} "${task.title}" ${outcome}${reason ? `: ${reason}` : ''}. Dispatch ${dispatchId}.${said ? `\n\n${said}` : ''}`);
  };

  // The caller's coordinator and the run they share, and mail to it; then the caller's running dispatch, known from its session alone.
  const coordinatorOf = (caller: ToolCaller): { parent: string; runId: string | null } => {
    const row = conn.prepare(PARENT).get(caller.sessionId) as { parent: string | null; runId: string | null } | undefined;
    return row?.parent ? { parent: row.parent, runId: row.runId } : fail('You have no coordinator to write to');
  };
  const toCoordinator = (caller: ToolCaller, kind: string, body: string): number => {
    const { parent, runId } = coordinatorOf(caller);
    return mail(runId, caller.sessionId, parent, kind, body);
  };
  const ownDispatch = ({ dispatchId }: ToolCaller): { runId: string; taskId: string; sliceId: string | null } => {
    if (dispatchId === null) throw new Error('This session runs no task to report on');
    return (conn.prepare(OWN_DISPATCH).get(dispatchId) as { runId: string; taskId: string; sliceId: string | null } | undefined)
      ?? fail('This session has no task running to report on');
  };

  const workerStart: ToolHandler = async (args, caller) => {
    const taskId = text(args, 'taskId');
    const agent = text(args, 'agent');
    const runId = runOf(taskId);
    open();
    const route = routeFor(agent, taskIn(ownRun(runId, caller), taskId).role === 'review', runId, caller);
    const dispatchId = randomUUID();
    const followUp = optionalText(args, 'sessionId');
    const notFinished = `No finished worker session ${followUp} of yours: one still working must end or be stopped first`;
    // A worker that reported is busy until its runner has gone: a follow-up never shares a session with it.
    if (followUp !== undefined && live.has(followUp)) fail(notFinished);
    const sessionId = followUp ?? randomUUID();
    const at = now();
    const { task, resume } = edit(runId, caller, (plan) => {
      const task = taskIn(plan, taskId);
      startable(plan, task, task.dispatchId !== null && (conn.prepare(DISPATCH_ENDED).get(task.dispatchId) as { endedAt: number | null }).endedAt === null);
      const { n } = conn.prepare(NEXT_ATTEMPT).get(runId, taskId) as { n: number };
      conn.prepare(ADD_DISPATCH).run(dispatchId, runId, taskId, task.role === 'review' ? 'review' : 'agent', task.role, n, route.runner, route.model, route.effort ?? null, at, at, at);
      if (followUp === undefined) conn.prepare(ADD_SESSION).run(sessionId, agent, route.runner, route.model, route.effort ?? null, dispatchId, caller.sessionId, oneLine(task.title), at, at);
      const followed = followUp === undefined ? null : conn.prepare(FOLLOW_UP).get(dispatchId, oneLine(task.title), at, followUp, caller.sessionId) as { thread: string | null } | undefined;
      if (followed === undefined) fail(notFinished);
      const resume = followed?.thread ?? null;
      task.state = 'running';
      task.dispatchId = dispatchId;
      for (const [table, id] of [['step_dispatches', dispatchId], ['sessions', sessionId]] as const) conn.changed(table, id);
      return { task: { ...task }, resume };
    });
    // Workspace access only: its Relay tools go by role, so a look-only worker still reports, asks and ticks.
    const looksOnly = agentNamed(agent)?.readOnly === true || task.role === 'review' || task.role === 'check';
    const where = optionalText(args, 'worktree') ?? (looksOnly ? 'current' : 'run');
    track(dispatchId, runId, sessionId, async (signal) => {
      const ended = await Promise.all([cwdFor(where, runId, dispatchId), promptFor(sessionId, agent, `# ${task.title}\n\n${task.spec}`)])
        .then(([cwd, prompt]) => withLease(places.leases, 'agent', runId, ({ budget }) => runAgent({ sessionId, dispatchId, agent, route, looksOnly, cwd, prompt, resume, budget }, signal), signal))
        .catch(failure);
      const timedOut = reaped.get(dispatchId);
      const outcome = timedOut !== undefined ? 'failed' : signal.aborted ? 'stopped' : ended.ok ? 'completed' : 'failed';
      finishWorker(runId, task, dispatchId, sessionId, caller.sessionId, outcome, timedOut ?? (signal.aborted ? 'Stopped' : ended.reason));
    });
    return { dispatchId, sessionId, next: 'End your turn now: the worker\'s report arrives as a message.' };
  };

  const workerStop: ToolHandler = async (args, caller) => {
    const dispatchId = idOf(args, 'dispatchId', 'dispatch');
    if (conn.prepare(WORKER).get(dispatchId, caller.sessionId) === undefined) throw new Error(`No worker ${dispatchId} of yours`);
    return { stopped: dispatchId, wasRunning: await stop(dispatchId) };
  };

  const handlers: Record<string, ToolHandler> = {
    run_create: (args, caller) => {
      const runId = randomUUID();
      const plan: Plan = { coordinated: true, specPath: optionalText(args, 'specPath') ?? null, tasks: [] };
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
    // read-only, any dispatch of this project: a worker of any chat's, or a pipeline slice or release step
    worker_read: (args) => readDispatch({ conn, blobs: places.blobs, reads }, idOf(args, 'dispatchId', 'dispatch'), args),
    run_finish: async (args, caller) => {
      const runId = idOf(args, 'runId', 'run');
      const outcome = text(args, 'outcome');
      conn.transaction(() => {
        const plan = ownRun(runId, caller);
        // busy until every runner of the run has gone, a worker that reported included
        if (conn.prepare(RUN_BUSY).get(runId) !== undefined || [...running.values()].some((work) => work.runId === runId)) throw new Error(`Run ${runId} still has workers running: stop them first`);
        plan.summary = optionalText(args, 'summary') ?? '';
        conn.prepare(FINISH_RUN).run(outcome, JSON.stringify(plan), now(), runId);
        conn.changed('runs', runId);
      });
      await places.worktrees.removeForRun(runId);
      return { runId, outcome };
    },
    send: (args, caller) => {
      const to = text(args, 'to');
      const body = `${text(args, 'subject')}\n\n${text(args, 'body')}`;
      if (to === 'coordinator') return { messageId: toCoordinator(caller, 'message', body) };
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
    ask: (args, caller) => ({ messageId: toCoordinator(caller, 'question', text(args, 'question')), next: 'End your turn now: the answer arrives as a message.' }),
    report_done: (args, caller) => {
      const { runId, taskId, sliceId } = ownDispatch(caller);
      if (sliceId !== null) return { reported: true }; // the pipeline ends a slice's step, from what it measures
      const outcome = args.outcome === 'succeeded' ? 'completed' : 'failed';
      const summary = text(args, 'summary');
      const dispatchId = caller.dispatchId as string;
      const { parent } = coordinatorOf(caller);
      const messageId = conn.transaction(() => {
        if (!endTask(runId, taskId, dispatchId, outcome, outcome === 'failed' ? summary : null, summary)) fail('This task has already ended');
        return keepMail(runId, caller.sessionId, parent, 'report', reportOf(taskId, dispatchId, outcome, args));
      });
      places.onMail(parent);
      return { reported: true, messageId };
    },
    task_done: (args, caller) => {
      if (caller.dispatchId === null) throw new Error('This session builds no slice');
      const task = Number(args.task);
      const row = conn.prepare(PLAN_TASK).get(caller.dispatchId, task) as { id: number; sliceId: string; revision: number } | undefined;
      if (!row) throw new Error(`The slice you build has no task ${task}`);
      roadmap.updateChecklistItem(row.sliceId, row.revision, row.id, { done: true });
      return { ticked: task };
    },
    inbox: (args, caller) => {
      const limit = limitOf(args);
      const rows = (args.includeRead === true ? conn.prepare(ALL_MAIL) : conn.prepare(UNREAD)).all(caller.sessionId, limit) as { id: number; body: string; bodyHash: string | null; readAt?: number | null }[];
      const messages = rows.map(({ bodyHash, ...message }) => ({ ...message, body: mailBody({ body: message.body, bodyHash }, places.blobs) }));
      const unread = messages.filter((message) => (message.readAt ?? null) === null).map((message) => message.id);
      if (args.markRead === false || unread.length === 0) return { messages };
      conn.transaction(() => (conn.prepare(MARK_READ).run(now(), JSON.stringify(unread)), unread.forEach((id) => conn.changed('agent_mail', id))));
      return { messages };
    },
  };

  return {
    handlers,
    steerSession: async (sessionId, words) => (await live.get(sessionId)?.acp?.steer(words)) ?? false,
    stopSession: async (sessionId) => { const worker = live.get(sessionId); return worker !== undefined && stop(worker.key); },
    abortDispatch(dispatchId, reason) {
      const work = running.get(dispatchId);
      if (!work) return;
      reaped.set(dispatchId, reason);
      work.abort.abort();
    },
    async drain(): Promise<void> {
      draining = true;
      const work = [...running.values()];
      for (const { abort } of work) abort.abort();
      await Promise.all(work.map(({ done }) => done));
    },
  };
}
