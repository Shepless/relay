// Runs the owner's chats live: each message `ChatWrites` kept as a queued turn is taken, oldest first, and answered in
// one ACP session per chat, started (or carried on from `external_thread_id`) on the chat's own runner, model and
// effort, with the read-only relay-mcp tools. A runner is any configured subscription, started with its own launch.
// While a turn runs its chat is `running`; what the runner streams is written as it comes (`TurnStream`), so the
// `chat` stream sends it at once. Stop, close, delete and drain cancel the turn and end the runner, even one still
// starting, so its process row goes; the next message starts it again on the same conversation. A turn that could not run, or failed, says why in a notice item. Which chats have a turn under
// way, and their runners, live only here: what a restart needs (the queued turns, the thread ids) is in `project.db`.
import { EFFORTS, type StepSlotConfig, type Subscription } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { dialectFor } from '../dialects/registry';
import { AcpSession, type AcpSessionOptions } from './session';
import { runnerLaunch } from './spawn';

interface ChatRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: AcpSessionOptions['spawn'];
  /**
   * The host's subscriptions (`snapshot.quota`), whose launch each chat's runner is started with; null until the host
   * has sent them, when only a built-in tool can start, on its default launch.
   */
  readonly subscriptions: () => readonly Subscription[] | null;
  /** The folder every chat's runner works in: the project's own. */
  readonly cwd: string;
  readonly tools: AcpSessionOptions['tools'];
  /** The route a chat with no model yet runs on (and keeps), or null when there is none to give it. */
  readonly defaultRoute?: () => StepSlotConfig | null;
  readonly now?: () => number;
}

/** The oldest owner message still queued in a chat, with the chat's route and conversation. */
interface Queued {
  readonly turnId: number;
  readonly payload: string | null;
  readonly hash: string | null;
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

/** How long a cancelled turn may take to answer before its runner is ended anyway. */
const STOP_GRACE_MS = 5_000;

const NEXT_QUEUED = `SELECT t.id AS turnId, i.payload_json AS payload, b.hash AS hash, s.agent_name AS agent, s.is_primary_lead AS primaryLead,
    s.runner_kind AS runner,
    s.model_id AS model, s.effort AS effort, s.external_thread_id AS thread
  FROM turns AS t JOIN sessions AS s ON s.id = t.session_id
  LEFT JOIN items AS i ON i.turn_id = t.id AND i.kind = 'user_message' LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE t.session_id = ? AND t.state = 'queued' ORDER BY t.ordinal LIMIT 1`;
const TAKE_TURN = "UPDATE turns SET state = 'running', started_at = ? WHERE id = ?";
const TO_RUNNING = "UPDATE sessions SET state = 'running', updated_at = ? WHERE id = ? AND state <> 'running'";
const TO_IDLE = "UPDATE sessions SET state = 'idle', updated_at = ? WHERE id = ? AND state = 'running'";
const SET_ROUTE = 'UPDATE sessions SET runner_kind = ?, model_id = ?, effort = ?, updated_at = ? WHERE id = ? AND model_id IS NULL';
const STILL_RUNNING = "SELECT 1 AS yes FROM turns WHERE id = ? AND state = 'running'";
const FAIL_TURN = `UPDATE turns SET state = 'failed', stop_reason = coalesce(stop_reason, ?), ended_at = coalesce(ended_at, ?)
  WHERE id = ? AND state IN ('running', 'failed') RETURNING id`;
const ADD_NOTICE = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
  VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'notice', ?4, ?5, ?5)
  ON CONFLICT (session_id, item_key) DO NOTHING RETURNING id`;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The route chat `queued` runs on, exactly as the owner picked it, or why it cannot run. */
function routeOf({ runner, model, effort }: Queued): StepSlotConfig | string {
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
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Each chat being stopped: its next turn is taken only once the stopped turn's runner has ended. */
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: ChatRunnerOptions) {
    this.now = options.now ?? Date.now;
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

  /**
   * Chat `sessionId` was stopped, closed or deleted (its turns already marked stopped): a runner still starting is
   * ended at once; the turn in flight is cancelled and, once it has answered (or after STOP_GRACE_MS), the runner it
   * ran on is ended. A message sent meanwhile waits for that, then starts the runner again.
   */
  async stopped(sessionId: string): Promise<void> {
    const barrier = this.halt(sessionId);
    this.retiring.set(sessionId, barrier);
    try {
      await barrier;
    } finally {
      if (this.retiring.get(sessionId) === barrier) this.retiring.delete(sessionId);
    }
  }

  /** Ends every runner, starting or running, cancelling turns in flight, and waits for each chat's turns to settle. */
  async close(): Promise<void> {
    this.closed = true;
    for (const starting of this.starting.values()) starting.abort();
    await Promise.all([...this.live].map(([sessionId, { acp }]) => {
      acp.cancel();
      return this.retire(sessionId, acp);
    }));
    await Promise.allSettled(this.pumps.values());
  }

  private async halt(sessionId: string): Promise<void> {
    this.starting.get(sessionId)?.abort();
    const live = this.live.get(sessionId);
    live?.acp.cancel();
    await within(this.inFlight.get(sessionId) ?? Promise.resolve(), STOP_GRACE_MS);
    if (live) await this.retire(sessionId, live.acp);
  }

  private async pump(sessionId: string): Promise<void> {
    try {
      await Promise.resolve(); // `sent` records this pump before it can find the queue empty and forget itself
      for (;;) {
        await this.retiring.get(sessionId);
        const queued = this.closed ? null : this.take(sessionId);
        if (!queued) return;
        const turn = this.run(sessionId, queued);
        this.inFlight.set(sessionId, turn);
        try {
          await turn;
        } finally {
          this.inFlight.delete(sessionId);
        }
      }
    } finally {
      this.pumps.delete(sessionId);
    }
  }

  /** Takes the chat's oldest queued turn, in the transaction that marks it and its chat running. */
  private take(sessionId: string): Queued | null {
    const { conn } = this.options;
    return conn.transaction(() => {
      const queued = conn.prepare(NEXT_QUEUED).get(sessionId) as Queued | undefined;
      if (!queued) return null;
      const at = this.now();
      conn.prepare(TAKE_TURN).run(at, queued.turnId);
      conn.changed('turns', queued.turnId);
      this.setState(TO_RUNNING, sessionId, at);
      return queued;
    });
  }

  private async run(sessionId: string, queued: Queued): Promise<void> {
    try {
      const route = routeOf(this.withDefaultRoute(sessionId, queued));
      if (typeof route === 'string') throw new Error(route);
      const acp = await this.sessionFor(sessionId, queued, route);
      // Stopped as it was taken: nothing is sent, and its runner is ended as the stop would have.
      if (!this.options.conn.prepare(STILL_RUNNING).get(queued.turnId)) {
        await this.retire(sessionId, acp);
        return;
      }
      const end = await acp.prompt(this.promptOf(queued), 'owner', queued.turnId);
      if (end.state === 'failed') this.fail(sessionId, queued.turnId, end.stopReason ?? 'the turn failed');
    } catch (error) {
      this.fail(sessionId, queued.turnId, reasonOf(error));
    } finally {
      this.options.conn.transaction(() => this.setState(TO_IDLE, sessionId, this.now()));
    }
  }

  /**
   * `queued` as it runs: a chat with no model yet is given the default route, kept on the chat so it shows and stays
   * the chat's own route; with no default to give, it stays as it is.
   */
  private withDefaultRoute(sessionId: string, queued: Queued): Queued {
    if (queued.model) return queued;
    const route = this.options.defaultRoute?.() ?? null;
    if (!route) return queued;
    const { conn } = this.options;
    const effort = route.effort ?? null;
    conn.transaction(() => {
      if (Number(conn.prepare(SET_ROUTE).run(route.runner, route.model, effort, this.now(), sessionId).changes) > 0) conn.changed('sessions', sessionId);
    });
    return { ...queued, runner: route.runner, model: route.model, effort };
  }

  /**
   * The chat's runner on `route`, started (carrying on its conversation) when it has none or one on another route or
   * launch; a chat whose tool can no longer be started has its runner ended, and this fails. A stop or drain while it
   * starts ends it, and this fails too.
   */
  private async sessionFor(sessionId: string, queued: Queued, route: StepSlotConfig): Promise<AcpSession> {
    const runner = runnerLaunch(route.runner, this.options.subscriptions());
    const live = this.live.get(sessionId);
    if (typeof runner === 'string') {
      if (live) await this.retire(sessionId, live.acp);
      throw new Error(runner);
    }
    const { launch, providerKey } = runner;
    const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([route.runner, route.model, route.effort ?? null, providerKey, launch.command, launch.args, env]);
    if (live?.route === key) return live.acp;
    const starting = new AbortController();
    this.starting.set(sessionId, starting);
    try {
      if (live) await this.retire(sessionId, live.acp);
      const { conn, blobs, spawn, cwd, tools } = this.options;
      const lead = queued.primaryLead === 1 || queued.agent.toLowerCase() === 'lead';
      const acp = await AcpSession.start({
        conn, blobs, spawn, cwd, tools, route, now: this.now, resume: queued.thread, env: launch.env,
        dialect: dialectFor(providerKey), agentName: queued.agent, command: [launch.command, ...launch.args],
        caller: { role: lead ? 'lead' : 'chat', readOnly: true, sessionId, dispatchId: null },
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

  /** Ends runner `acp` of chat `sessionId`, forgetting it if it is still the chat's own. */
  private async retire(sessionId: string, acp: AcpSession): Promise<void> {
    if (this.live.get(sessionId)?.acp === acp) this.live.delete(sessionId);
    acp.kill();
    await acp.exited;
  }

  /** The text the runner is given: what the owner wrote (or their answers), and the files they attached. */
  private promptOf({ payload, hash }: Queued): string {
    const raw = hash === null ? payload : this.options.blobs.read(hash);
    const message = (raw === null ? {} : JSON.parse(raw)) as { text?: unknown; attachments?: unknown };
    const text = typeof message.text === 'string' ? message.text : '';
    const files = Array.isArray(message.attachments) ? message.attachments.filter((path) => typeof path === 'string') : [];
    return files.length === 0 ? text : `${text}\n\nAttached files:\n${files.join('\n')}`;
  }

  /** Marks the turn failed (unless the owner stopped it) and says why in a notice the chat shows. */
  private fail(sessionId: string, turnId: number, reason: string): void {
    const { conn } = this.options;
    conn.transaction(() => {
      const at = this.now();
      if (!conn.prepare(FAIL_TURN).get(reason, at, turnId)) return;
      conn.changed('turns', turnId);
      const text = `This turn could not finish: ${reason}`;
      const added = conn.prepare(ADD_NOTICE).get(sessionId, turnId, `notice:${turnId}`, JSON.stringify({ noticeKind: 'error', text }), at) as
        { id: number } | undefined;
      if (added) conn.changed('items', Number(added.id));
    });
  }

  /** Moves the chat's state by `sql` (taking the time, then the id), announcing it when it moved. */
  private setState(sql: string, sessionId: string, at: number): void {
    const { conn } = this.options;
    if (Number(conn.prepare(sql).run(at, sessionId).changes) > 0) conn.changed('sessions', sessionId);
  }
}

/** Waits for `work`, but no longer than `ms`. */
async function within(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
