// Runs the owner's chats live: the messages queued in a chat (`ChatQueue`) are taken, steers first and the rest together
// as one turn, and answered in one ACP session per chat, started (or carried on from `external_thread_id`) on the chat's own runner, model and
// effort, with relay-mcp's tools. A runner is any configured subscription, started with its own launch.
// While a turn runs its chat is `running`; what the runner streams is written as it comes (`TurnStream`), so the
// `chat` stream sends it at once. Stop, close, delete and drain cancel the turn and end the runner, even one still
// starting, so its process row goes; the next message starts it again on the same conversation. A turn that could not run, or failed, says why in a notice item. Which chats have a turn under
// way, and their runners, live only here: what a restart needs (the queued turns, the thread ids) is in `project.db`, and
// a turn a restart cut short is marked interrupted before any runs. A steer joins the turn in flight: sent with its prompt
// while its runner is still starting, given to it when its runner offers steering, else that turn is cancelled, its
// partial reply kept and marked "Interrupted", and the steer runs next. A chat the owner stopped keeps its queue until they write again. A move shows as a pending switch until a turn runs on it; compacting runs `/compact`, else a fresh-session hand-over.
import { EFFORTS, type RpcOutput, type StepSlotConfig, type Subscription } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { dialectFor } from '../dialects/registry';
import { addCompacted, compactPrompt, markSwitched, withHandOver } from '../views/chat-items';
import { ChatQueue, INTERRUPTED } from '../views/chat-queue';
import { settleQuestions, withLeadRole } from '../tools/lead-tools';
import { recordReply, replyEvent, type NotifyEvent } from '../views/chat-writes';
import type { Snapshots } from '../views/session';
import { AcpSession, type AcpSessionOptions } from './session';
import { runnerLaunch } from './spawn';

interface ChatRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: AcpSessionOptions['spawn'];
  /** The host's subscriptions (`snapshot.quota`), each chat's runner started on its launch; null until sent, when only a built-in tool starts, on its default launch. */
  readonly subscriptions: () => readonly Subscription[] | null;
  /** The folder every chat's runner works in: the project's own. */
  readonly cwd: string;
  readonly tools: AcpSessionOptions['tools'];
  /** The route a chat with no model yet runs on (and keeps), or null when there is none to give it. */
  readonly defaultRoute?: () => StepSlotConfig | null;
  /** The host's agents (`snapshot.agents`, null until sent): when given, a fresh Lead thread is first told Lead's role and instructions. */
  readonly agents?: () => Snapshots['agents'];
  /** Runs what chat `sessionId`'s settled approval cards approved, at most once each; answers a note of what ran for the next prompt, and which cards ran. */
  readonly executeApproval?: Parameters<typeof settleQuestions>[5];
  readonly now?: () => number;
}

/** The chat a taken turn runs in: its agent, route and conversation. */
interface ChatRoute {
  readonly agent: string;
  readonly primaryLead: number;
  readonly runner: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly thread: string | null;
}

/** A chat's runner, and the route and launch it was started on: a change to either gets a new one. */
interface Live {
  readonly acp: AcpSession;
  readonly route: string;
}

/** A chat's one turn in flight, when it settles, and whether its prompt has been sent yet. */
interface InFlight {
  readonly turnId: number;
  readonly done: Promise<void>;
  prompted: boolean;
}

type Compacted = RpcOutput<'chat.compact'>;
/** How long a cancelled turn may take to answer before its runner is ended anyway. */
const STOP_GRACE_MS = 5_000;
const CHAT = `SELECT agent_name AS agent, is_primary_lead AS primaryLead, runner_kind AS runner, model_id AS model, effort,
  external_thread_id AS thread FROM sessions WHERE id = ?`;
const TO_IDLE = "UPDATE sessions SET state = 'idle', updated_at = ? WHERE id = ? AND state = 'running'";
const SET_ROUTE = 'UPDATE sessions SET runner_kind = ?, model_id = ?, effort = ?, updated_at = ? WHERE id = ? AND model_id IS NULL';
const STILL_RUNNING = "SELECT 1 AS yes FROM turns WHERE id = ? AND state = 'running'";
const BUSY = "SELECT 1 AS yes FROM turns WHERE session_id = ? AND (state = 'queued' OR state = 'running') LIMIT 1";
const OPEN_COMPACT = `INSERT INTO turns (session_id, ordinal, source, state, created_at, started_at)
  VALUES (?1, (SELECT coalesce(max(ordinal), 0) + 1 FROM turns WHERE session_id = ?1), 'compact', 'running', ?2, ?2) RETURNING id`;
const TO_RUNNING = "UPDATE sessions SET state = 'running', updated_at = ? WHERE id = ?";
const STILL_OPEN = "SELECT 1 AS yes FROM sessions WHERE id = ? AND state <> 'closed'";
const HALTED = 'This chat was stopped before it could be compacted';

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isLead = (chat: ChatRoute): boolean => chat.primaryLead === 1 || chat.agent.toLowerCase() === 'lead';
/** Whether `chat`'s runner may only look at the workspace: a Lead's always (it delegates), else as its agent is defined, unknown ones only looking. */
const looksOnly = (chat: ChatRoute, agents?: () => Snapshots['agents']): boolean =>
  isLead(chat) || (agents?.()?.find(({ name }) => name.toLowerCase() === chat.agent.toLowerCase())?.readOnly ?? true);
/** `prompt` as `chat` is sent it: a fresh Lead thread, given the host's `agents`, is first told Lead's role. */
const framed = (chat: ChatRoute, prompt: string, agents?: () => Snapshots['agents']): string =>
  (agents && chat.thread === null && isLead(chat) ? withLeadRole(prompt, chat.agent, agents()) : prompt);

/** The route `chat` runs on, exactly as the owner picked it, or why it cannot run. */
function routeOf({ runner, model, effort }: ChatRoute): StepSlotConfig | string {
  if (!model) return 'This chat has no model yet: pick one, then send again';
  const route: StepSlotConfig = { runner, model };
  return effort !== null && (EFFORTS as readonly string[]).includes(effort) ? { ...route, effort: effort as NonNullable<StepSlotConfig['effort']> } : route;
}

export class ChatRunner {
  private readonly live = new Map<string, Live>();
  /** Each chat whose runner is starting now: aborting it ends that runner at once. */
  private readonly starting = new Map<string, AbortController>();
  /** Each chat taking its queued turns now: settles once none is left. */
  private readonly pumps = new Map<string, Promise<void>>();
  /** Each chat's one turn in flight. */
  private readonly inFlight = new Map<string, InFlight>();
  /** Each chat being stopped: its next turn is taken only once the stopped turn's runner has ended. */
  private readonly retiring = new Map<string, Promise<void>>();
  /** Each chat whose steers are being given to its turn in flight: its next turn is taken only once they are settled. */
  private readonly steering = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly queue: ChatQueue;
  private readonly readBlob = (hash: string): string => this.options.blobs.read(hash);
  private closed = false;
  private resumed = false;
  private notify: (event: NotifyEvent) => void = () => undefined;

  /** Starts with no turn in flight: any a chat was running at the last stop is marked interrupted. */
  constructor(private readonly options: ChatRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.queue = new ChatQueue(options.conn, options.blobs, this.now);
    this.queue.recover();
  }

  /** Once, when the host's tools are first known: each chat left with queued messages by a restart runs them. */
  resume(): void {
    if (this.resumed || this.closed) return;
    this.resumed = true;
    for (const sessionId of this.queue.waiting()) {
      this.sent(sessionId).catch((error: unknown) => console.error(`relay-engine: resuming chat ${sessionId}:`, error));
    }
  }

  /** The owner steered chat `sessionId` (queued ahead of the rest): given to the reply in flight when its runner offers steering, else that turn is cancelled and marked interrupted and the steer taken next. Settles once the queue is empty. */
  async steer(sessionId: string): Promise<void> {
    // Steers are settled one at a time, and no turn is taken while one is: a steer the runner took in is never run again.
    await holding(this.steering, sessionId, (this.steering.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(() => this.steerInto(sessionId)));
    await this.sent(sessionId);
  }

  /** The owner wrote to chat `sessionId`: its queued turns are run in order. Settles once none is left. */
  sent(sessionId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    let pump = this.pumps.get(sessionId);
    if (!pump) {
      pump = this.pump(sessionId);
      this.pumps.set(sessionId, pump);
    }
    return pump;
  }

  /** Chat `sessionId` was stopped, closed or deleted (its turns already marked stopped): a runner still starting is ended at once; the turn in flight is cancelled and, once answered (or after STOP_GRACE_MS), its runner is ended. A message sent meanwhile waits, then starts it again. */
  async stopped(sessionId: string): Promise<void> {
    await holding(this.retiring, sessionId, this.halt(sessionId));
  }

  /** Compacts chat `sessionId`'s context on its route (`compactPrompt`). Answers once that turn is open (a message sent meanwhile waits); a busy chat is refused. */
  compact(sessionId: string, instructions?: string): Promise<Compacted> {
    if (this.closed || this.pumps.has(sessionId) || this.held(sessionId) || this.options.conn.prepare(BUSY).get(sessionId)) {
      return Promise.reject(new Error('Wait until this chat has finished replying and its queue is empty'));
    }
    return new Promise((resolve, reject) => {
      const work = this.compactTurn(sessionId, instructions, resolve).catch(reject); // once open, a failure is said in the chat
      this.pumps.set(sessionId, this.pump(sessionId, work));
    });
  }
  onNotify(notify: (event: NotifyEvent) => void): void { this.notify = notify; }

  /** Ends every runner, starting or running, cancelling turns in flight, and waits for each chat's turns to settle. */
  async close(): Promise<void> {
    this.closed = true;
    for (const starting of this.starting.values()) starting.abort();
    // A turn cut short by a graceful stop reads as one a restart cut short: interrupted, its partial reply kept.
    for (const [sessionId, { turnId }] of this.inFlight) this.queue.end(sessionId, turnId, { ...INTERRUPTED, reason: 'the engine stopped' });
    await Promise.all([...this.live].map(([sessionId, { acp }]) => {
      acp.cancel();
      return this.retire(sessionId, acp);
    }));
    await Promise.allSettled(this.pumps.values());
  }

  /** Gives chat `sessionId`'s waiting steers to its turn in flight: folded into its prompt while its runner starts; else to its runner when it takes them in; else that turn is ended as interrupted and cancelled, so the steers are taken next. */
  private async steerInto(sessionId: string): Promise<void> {
    const turn = this.inFlight.get(sessionId);
    const steers = turn ? this.queue.steers(sessionId) : null;
    if (!turn || !steers) return;
    if (!turn.prompted) {
      // A turn stopped (or failed) while starting sends nothing: its steers wait in the queue instead.
      if (this.options.conn.prepare(STILL_RUNNING).get(turn.turnId)) this.queue.steered(sessionId, turn.turnId, steers.turnIds);
      return;
    }
    const acp = this.live.get(sessionId)?.acp;
    if (acp?.busy && (await acp.steer(steers.prompt))) {
      this.queue.steered(sessionId, turn.turnId, steers.turnIds);
      return;
    }
    if (this.inFlight.get(sessionId) === turn) await this.interrupt(sessionId, turn); // else it ended meanwhile
  }

  /** Ends turn `turn`, whose prompt was sent, as interrupted by a steer, so the steer is taken next. */
  private async interrupt(sessionId: string, turn: InFlight): Promise<void> {
    this.queue.end(sessionId, turn.turnId, { ...INTERRUPTED, reason: 'steered' });
    const running = this.live.get(sessionId)?.acp;
    if (running?.busy) running.cancel();
    // A runner that will not stop its turn is ended, so the steer is not held behind it.
    if (!(await within(turn.done, STOP_GRACE_MS)) && running) await this.retire(sessionId, running);
  }

  /** Waits until chat `sessionId` is neither being stopped nor steered, so its next turn can be taken. */
  private async settled(sessionId: string): Promise<void> {
    for (let barrier = this.held(sessionId); barrier; barrier = this.held(sessionId)) await barrier.catch(() => undefined);
  }

  private held(sessionId: string): Promise<void> | undefined { return this.retiring.get(sessionId) ?? this.steering.get(sessionId); }
  private async halt(sessionId: string): Promise<void> {
    this.starting.get(sessionId)?.abort();
    const live = this.live.get(sessionId);
    live?.acp.cancel();
    await within(this.inFlight.get(sessionId)?.done ?? Promise.resolve(), STOP_GRACE_MS);
    if (live) await this.retire(sessionId, live.acp);
  }

  /** Takes chat `sessionId`'s queued turns once `first` (a compaction) has settled. */
  private async pump(sessionId: string, first: Promise<void> = Promise.resolve()): Promise<void> {
    try {
      await first; // `sent` records this pump before it can find the queue empty and forget itself
      for (;;) {
        await this.settled(sessionId);
        const turnId = this.closed ? null : this.queue.take(sessionId);
        if (turnId === null) return;
        const done = this.run(sessionId, turnId);
        this.inFlight.set(sessionId, { turnId, done, prompted: false });
        try {
          await done;
        } finally {
          this.inFlight.delete(sessionId);
        }
      }
    } finally {
      this.pumps.delete(sessionId);
    }
  }

  private async run(sessionId: string, turnId: number): Promise<void> {
    const { conn } = this.options;
    try {
      const chat = conn.prepare(CHAT).get(sessionId) as ChatRoute | undefined;
      if (!chat) throw new Error(`No chat ${sessionId}`);
      const route = routeOf(this.withDefaultRoute(sessionId, chat));
      if (typeof route === 'string') throw new Error(route);
      const acp = await this.sessionFor(sessionId, chat, route);
      // The owner's message answers what was asked; what their click approved runs now (a steer meanwhile is folded in), and Lead is told how it went first, in place of the clicks that ran it.
      const { note, ran } = await settleQuestions(conn, this.options.blobs, sessionId, turnId, this.now, this.options.executeApproval);
      // Stopped as it was taken or while its approval ran: nothing is sent; its runner is ended as the stop would have.
      if (!conn.prepare(STILL_RUNNING).get(turnId)) {
        if (this.closed || this.retiring.has(sessionId)) await this.retire(sessionId, acp);
        return;
      }
      // From here a steer is given to the runner, not folded into the prompt, which is read now with every steer folded so far.
      const flight = this.inFlight.get(sessionId);
      if (flight?.turnId === turnId) flight.prompted = true;
      const prompt = withHandOver(conn, this.readBlob, { sessionId, turnId, fresh: chat.thread === null, at: this.now() }, [note, this.queue.prompt(turnId, new Set(ran))].filter((part) => part !== '').join('\n\n'));
      const end = await acp.prompt(framed(chat, prompt, this.options.agents), 'owner', turnId);
      if (end.state === 'failed') this.fail(sessionId, turnId, end.stopReason ?? 'the turn failed');
    } catch (error) {
      this.fail(sessionId, turnId, reasonOf(error));
    } finally {
      this.idle(sessionId, turnId);
    }
  }

  /** The turn is over: the chat is idle, and a Lead reply or question marks it unread and is told to the owner, worded after the commit. */
  private idle(sessionId: string, turnId: number): void {
    const { conn } = this.options;
    const replied = conn.transaction(() => {
      this.setState(TO_IDLE, sessionId, this.now());
      return recordReply(conn, sessionId, turnId);
    });
    try {
      if (replied) this.notify(replyEvent(this.readBlob, replied));
    } catch (error) { console.error(`relay-engine: notifying of chat ${sessionId}:`, error); } // costs the notification, never the turn's end
  }

  /** Opens and runs chat `sessionId`'s compacting turn, telling `opened` how once it is open; a stop, close or delete meanwhile leaves none (a new runner would write a deleted chat back). */
  private async compactTurn(sessionId: string, instructions: string | undefined, opened: (compacted: Compacted) => void): Promise<void> {
    const { conn } = this.options;
    const chat = conn.prepare(CHAT).get(sessionId) as ChatRoute | undefined;
    const route = chat ? routeOf(chat) : `No chat ${sessionId}`;
    if (!chat || typeof route === 'string') throw new Error(route as string);
    let acp = await this.sessionFor(sessionId, chat, route);
    const mode = acp.supportsCommand('compact') ? 'native' : 'handoff';
    const prompt = compactPrompt(conn, this.readBlob, sessionId, mode, instructions);
    const halted = (): boolean => this.closed || this.retiring.has(sessionId) || !conn.prepare(STILL_OPEN).get(sessionId);
    if (mode === 'handoff') {
      await this.retire(sessionId, acp);
      if (halted()) throw new Error(HALTED);
      acp = await this.sessionFor(sessionId, { ...chat, thread: null }, route);
    }
    const at = this.now();
    const turnId = conn.transaction(() => { // on a fresh session its new thread has replaced the old one
      if (halted()) return null;
      const id = Number((conn.prepare(OPEN_COMPACT).get(sessionId, at) as { id: number }).id);
      conn.changed('turns', id);
      this.setState(TO_RUNNING, sessionId, at);
      markSwitched(conn, sessionId, id, at); // a move made since the last turn has now run
      return id;
    });
    if (turnId === null) await this.retire(sessionId, acp);
    if (turnId === null) throw new Error(HALTED);
    opened({ mode, turnId });
    const done = acp.prompt(mode === 'handoff' ? framed({ ...chat, thread: null }, prompt, this.options.agents) : prompt, 'compact', turnId).then(
      (end) => (end.state === 'failed' ? this.fail(sessionId, turnId, end.stopReason ?? 'the turn failed') : addCompacted(conn, sessionId, turnId, route, this.now())),
      (error: unknown) => this.fail(sessionId, turnId, reasonOf(error)),
    );
    this.inFlight.set(sessionId, { turnId, done, prompted: true });
    await done.finally(() => {
      this.inFlight.delete(sessionId);
      conn.transaction(() => this.setState(TO_IDLE, sessionId, this.now()));
    });
  }

  /** `chat` as it runs: one with no model yet is given the default route, kept on the chat as its own; with no default to give, it stays as it is. */
  private withDefaultRoute(sessionId: string, chat: ChatRoute): ChatRoute {
    if (chat.model) return chat;
    const route = this.options.defaultRoute?.() ?? null;
    if (!route) return chat;
    const { conn } = this.options;
    const effort = route.effort ?? null;
    conn.transaction(() => {
      if (Number(conn.prepare(SET_ROUTE).run(route.runner, route.model, effort, this.now(), sessionId).changes) > 0) conn.changed('sessions', sessionId);
    });
    return { ...chat, runner: route.runner, model: route.model, effort };
  }

  /**
   * The chat's runner on `route`, started (carrying on its conversation) when it has none or one on another route or launch; a chat whose
   * tool can no longer be started has its runner ended, and this fails. A stop or drain while it starts ends it, and this fails too.
   */
  private async sessionFor(sessionId: string, chat: ChatRoute, route: StepSlotConfig): Promise<AcpSession> {
    const runner = runnerLaunch(route.runner, this.options.subscriptions());
    const live = this.live.get(sessionId);
    if (typeof runner === 'string') {
      if (live) await this.retire(sessionId, live.acp);
      throw new Error(runner);
    }
    const { launch, providerKey } = runner, readOnly = looksOnly(chat, this.options.agents);
    const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([route.runner, route.model, route.effort ?? null, providerKey, launch.command, launch.args, env, readOnly]);
    if (live?.route === key) return live.acp;
    const starting = new AbortController();
    this.starting.set(sessionId, starting);
    try {
      if (live) await this.retire(sessionId, live.acp);
      const { conn, blobs, spawn, cwd, tools } = this.options;
      const acp = await AcpSession.start({
        conn, blobs, spawn, cwd, tools, route, now: this.now, resume: chat.thread, env: launch.env,
        dialect: dialectFor(providerKey), agentName: chat.agent, command: [launch.command, ...launch.args],
        caller: { role: isLead(chat) ? 'lead' : 'chat', readOnly, sessionId, dispatchId: null },
      }, starting.signal);
      this.live.set(sessionId, { acp, route: key });
      // A runner that exits by itself is forgotten, so the next message starts it again.
      void acp.exited.then(() => {
        if (this.live.get(sessionId)?.acp === acp) this.live.delete(sessionId);
      });
      return acp;
    } finally {
      this.starting.delete(sessionId);
    }
  }
  /** Writes `update` into chat `sessionId`'s turn in flight (`AcpSession.post`); false when it has none. */
  post(sessionId: string, update: Readonly<Record<string, unknown>>): boolean { return this.live.get(sessionId)?.acp.post(update) ?? false; }

  /** Ends runner `acp` of chat `sessionId`, forgetting it if it is still the chat's own. */
  private async retire(sessionId: string, acp: AcpSession): Promise<void> {
    if (this.live.get(sessionId)?.acp === acp) this.live.delete(sessionId);
    acp.kill();
    await acp.exited;
  }

  /** Marks the turn failed (unless the owner stopped it, or a steer interrupted it) and says why in a notice. */
  private fail(sessionId: string, turnId: number, reason: string): void {
    this.queue.end(sessionId, turnId, { state: 'failed', reason, noticeKind: 'error', text: `This turn could not finish: ${reason}` });
  }

  /** Moves the chat's state by `sql` (taking the time, then the id), announcing it when it moved. */
  private setState(sql: string, sessionId: string, at: number): void {
    const { conn } = this.options;
    if (Number(conn.prepare(sql).run(at, sessionId).changes) > 0) conn.changed('sessions', sessionId);
  }
}

/** Holds chat `sessionId` in `barriers` (its next turn waits) until `barrier` settles. */
async function holding(barriers: Map<string, Promise<void>>, sessionId: string, barrier: Promise<void>): Promise<void> {
  barriers.set(sessionId, barrier);
  await barrier.finally(() => {
    if (barriers.get(sessionId) === barrier) barriers.delete(sessionId);
  });
}

/** Waits for `work`, but no longer than `ms`: true when it settled in time. */
async function within(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer));
}
