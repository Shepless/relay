// Runs the owner's chats live: the messages queued in a chat (`ChatQueue`) are taken, steers first and the rest together as one turn, and answered in one ACP session
// per chat, started (or carried on from `external_thread_id`) on the chat's own runner, model and effort, with relay-mcp's tools. A runner is any configured
// subscription, started with its own launch. While a turn runs its chat is `running`; what the runner streams is written as it comes (`TurnStream`), so the `chat`
// stream sends it at once. Stop, close, delete and drain cancel the turn and end the runner, even one still starting, so its process row goes; the next message starts
// it again on the same conversation. A turn that could not run, or failed, says why in a notice item. Which chats have a turn under way, and their runners, live only
// here: what a restart needs (the queued turns, the thread ids) is in `project.db`, and a turn a restart cut short is marked interrupted before any runs. A steer joins
// the turn in flight: sent with its prompt while its runner is still starting, given to it when its runner offers steering, else that turn is cancelled, its partial
// reply kept and marked "Interrupted", and the steer runs next. A chat the owner stopped keeps its queue until they write again. A move shows as a pending switch until
// a turn runs on it; compacting runs `/compact`, else a fresh-session hand-over.
import { createHash } from 'node:crypto';
import { EFFORTS, encodeSurfaceDetails, problem, renderSurface, type RpcOutput, type StepSlotConfig, type Subscription } from '@relay-v3/contract';
import { pairedSessionSql, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { isAcpAuthError } from '../execution/agent-launch';
import { dialectFor } from '../dialects/registry';
import { addCompacting, compactPrompt, completeCompacted, discardCompacting, handoffBlob, handoffSummaryWithMeta, hasPendingSwitch, markSwitched, payloadOf, prepareHandoff, withHandOver, type HandoffSource } from '../views/chat-items';
import { ChatQueue, INTERRUPTED } from '../views/chat-queue';
import { assertChatOpenToChange, handoverPreamble } from '../views/handover-cutover';
import { acknowledgeContext, forgetContext, warmContext, type ContextRevisions } from '../files/context';
import { promptAssembler, type PromptAssembler } from '../files/prompt';
import { LEAD_INSTRUCTIONS } from '../pipeline/step-prompts';
import { ownerInvitation, settleQuestions } from '../tools/lead-tools';
import { findReply, recordReply, replyPreview, replyText, type Reply } from '../views/chat-writes';
import { withLease, type LeaseClient } from '../views/session';
import { LeaseError } from '../pipeline/containment';
import { idleWatch } from './idle-watch';
import { pairingFolder } from './pairing-place';
import { AcpSession, type AcpSessionOptions, type RelayMcp } from './session';
import { externalFor, type ExternalMcp } from './external-mcp';
import type { TurnEnd } from './records';
import { runnerLaunch, secretEnvFor, type RunnerLaunch } from './spawn';

interface ChatRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: AcpSessionOptions['spawn'];
  /** The host's subscriptions (`snapshot.quota`), each chat's runner started on its launch; null until sent, when only a built-in tool starts, on its default launch. */
  readonly subscriptions: () => readonly Subscription[] | null;
  /** Decrypted per-subscription env secrets (`snapshot.secrets`), held in memory only and merged into the runner's launch env. */
  readonly secrets?: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The folder every chat's runner works in: the project's own. */
  readonly cwd: string;
  readonly tools: RelayMcp;
  /** The external MCP servers Lead and chats start with; its fingerprint is part of the route key so a changed set or rotated credential resumes the thread. */
  readonly externalMcp?: ExternalMcp;
  /** The route a chat with no model yet runs on (and keeps), or null when there is none to give it. */
  readonly defaultRoute?: () => StepSlotConfig | null;
  /** Runs what chat `sessionId`'s settled approval cards titled in `only` approved, at most once each; answers a note of what ran for the next prompt, and which cards ran. */
  readonly executeApproval?: Parameters<typeof settleQuestions>[5];
  /** Shared sources support both initial assembly and revision checks on resumed threads. */
  readonly assemble?: PromptAssembler | Parameters<typeof promptAssembler>[1];
  /** Told once chat `sessionId` has no turn left to take, so mail kept meanwhile wakes it (`WakeScheduler.notify`). */
  readonly onIdle?: (sessionId: string) => void;
  /** Told once when a runner rejects authentication, so the host can mark its subscription `auth_required`. */
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  /** Global concurrency leases (`chat`, apart from slice builds' `agent` leases) held while a chat or compaction turn runs. */
  readonly leases?: LeaseClient;
  /** How long a pairing workspace's agent may show no sign of life before it is stopped (the build step's idle limit), read per reply; null runs no watch. */
  readonly pairingIdleMs?: () => number | null;
  readonly now?: () => number;
}

/** Where a pairing workspace's reply runs, and how it tells the idle watch the agent is alive. */
interface Place { readonly cwd: string; readonly onActivity: () => void; readonly stalled: () => boolean }
const PAIRING_STALLED = 'The agent showed no sign of life within the idle limit and was stopped';

/** The chat a taken turn runs in: its agent, route and conversation. */
export interface ChatRoute { readonly agent: string; readonly primaryLead: number; readonly runner: string; readonly model: string | null; readonly effort: string | null; readonly thread: string | null }
/** A chat's runner, the route and launch it was started on, when it started, and its earliest OAuth bearer expiry (or null). */
interface Live { readonly acp: AcpSession; thread: string | null; readonly route: string; readonly startedAt: number; readonly validUntil: number | null }
/** A chat's one turn in flight, when it settles, whether its prompt has been sent yet, and whether it compacts. */
interface InFlight { readonly turnId: number; readonly done: Promise<void>; prompted: boolean; readonly compaction?: boolean }

type Compacted = RpcOutput<'chat.compact'>;
interface Frame { prompt: string; acknowledge?: (turnId: number, at: number) => void }
/** A compaction ready to prompt: its runner, what it is sent and how it carries the chat on. */
interface Compaction extends Frame { readonly acp: AcpSession; readonly source: HandoffSource }
/** How long a cancelled turn may take to answer before its runner is ended anyway. */
const STOP_GRACE_MS = 5_000;
/** Upper bound on the safety margin before a runner's OAuth bearer expires. */
const BEARER_MARGIN_MAX_MS = 600_000;
/** What a prototype chat is told in place of Lead's role. */
export const PROTOTYPE_INSTRUCTIONS = `You own this Prototype: an isolated branch in this folder, where you edit the project's files yourself.
Follow the Engineering Standards. Before a substantial change, think it through with a thinking workflow such as Architecture Audit.
When you need a product, design or architecture decision from the owner, ask with \`ask_user\`, giving 2–4 plain choices. Never write numbered menus such as [1]/[2] in your reply.
Keep the changes clean and focused, ready for Lead to review.`;
const PAIRED = `SELECT ${pairedSessionSql('?')} AS paired`;
const OPEN_OWNER_CHAT = `parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL
  AND archived_at IS NULL AND state <> 'closed'`;
const CHAT = `SELECT agent_name AS agent, runner_kind AS runner, model_id AS model, effort, external_thread_id AS thread,
  (is_primary_lead = 1 AND ${OPEN_OWNER_CHAT} AND NOT ${pairedSessionSql('sessions.id')}) AS primaryLead
  FROM sessions WHERE id = ?`;
const SAVED_THREAD = 'SELECT external_thread_id FROM sessions WHERE id = ?';
const TO_IDLE = "UPDATE sessions SET state = 'idle', updated_at = ? WHERE id = ? AND state = 'running'";
const TO_NEEDS_USER = "UPDATE sessions SET state = 'needs_user', updated_at = ? WHERE id = ? AND state = 'running'";
/** Open question or approval candidates for a chat (`payload_json IS NULL` is checked in `blobs/` outside the write lock). */
const OPEN_QUESTIONS = `SELECT i.payload_json AS payload, b.hash AS hash FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.session_id = ? AND i.item_key >= 'question:' AND i.item_key < 'question;'
    AND (i.payload_json IS NULL OR coalesce(json_extract(i.payload_json, '$.state'), 'open') = 'open')`;
const SYSTEM_TURN = "SELECT 1 AS yes FROM turns WHERE id = ? AND source = 'system'";
const SET_ROUTE = 'UPDATE sessions SET runner_kind = ?, model_id = ?, effort = ?, updated_at = ? WHERE id = ? AND model_id IS NULL';
const STILL_RUNNING = "SELECT 1 AS yes FROM turns WHERE id = ? AND state = 'running'";
const TURN_DONE = "SELECT 1 AS yes FROM turns WHERE id = ? AND state = 'done'";
const BUSY = "SELECT 1 AS yes FROM turns WHERE session_id = ? AND (state = 'queued' OR state = 'running') LIMIT 1";
const OPEN_COMPACT = `INSERT INTO turns (session_id, ordinal, source, state, created_at, started_at)
  VALUES (?1, (SELECT coalesce(max(ordinal), 0) + 1 FROM turns WHERE session_id = ?1), 'compact', 'running', ?2, ?2) RETURNING id`;
const TO_RUNNING = "UPDATE sessions SET state = 'running', updated_at = ? WHERE id = ?";
const STILL_OPEN = "SELECT 1 AS yes FROM sessions WHERE id = ? AND state <> 'closed'";
const HALTED = 'This chat was stopped before it could be compacted';
const STOPPED_STARTING = 'This chat was stopped before its runner started';

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isLead = (chat: ChatRoute): boolean => chat.primaryLead === 1;

export function primarySource(conn: SqlConnection, sessionId: string): ChatRoute | undefined {
  const chat = conn.prepare(CHAT).get(sessionId) as ChatRoute | undefined;
  return chat && isLead(chat) ? chat : undefined;
}

/** Side questions run beside Primary Lead or inside the editable workspace that owns the conversation. */
export function sideQuestionSource(conn: SqlConnection, sessionId: string, projectFolder: string): { chat: ChatRoute; cwd: string } {
  const chat = conn.prepare(`${CHAT} AND ${OPEN_OWNER_CHAT}`).get(sessionId) as ChatRoute | undefined;
  if (!chat) throw problem('chat_gone');
  if (isLead(chat)) return { chat, cwd: projectFolder };
  const cwd = pairingFolder(conn, sessionId);
  if (cwd === null) throw problem('chat_gone');
  assertChatOpenToChange(conn, sessionId);
  return { chat, cwd };
}

/** Capture the exact snapshot sent, even if an edit or a context drop lands before the reply. */
async function framed(sessionId: string, chat: ChatRoute, prompt: string, fresh: boolean, { conn, assemble }: ChatRunnerOptions, onAssembled: (docs: readonly string[]) => void): Promise<Frame> {
  const frame: Frame = { prompt };
  const paired = (): boolean => conn.prepare(PAIRED).get(sessionId)?.['paired'] === 1;
  const instructions = isLead(chat) ? LEAD_INSTRUCTIONS : paired() ? PROTOTYPE_INSTRUCTIONS : '';
  const input = { sessionId, instructions, task: prompt, onAssembled };
  if (!assemble || typeof assemble === 'function') {
    if (fresh) frame.prompt = assemble ? await assemble(input) : [instructions, prompt].filter(Boolean).join('\n\n');
    return frame;
  }
  const capture = (revisions: ContextRevisions, compactions: number) => {
    frame.acknowledge = (turnId, at) => acknowledgeContext(conn, sessionId, turnId, fresh ? null : chat.thread, { revisions, compactions }, at);
  };
  if (fresh) {
    const onSnapshot = (revisions: ContextRevisions) => {
      const count = conn.prepare('SELECT auto_compactions FROM sessions WHERE id = ?').get(sessionId)?.['auto_compactions'];
      if (typeof count !== 'number') throw problem('chat_gone');
      capture(revisions, count);
    };
    const readHost = async () => ({ ...await assemble.readHost(), onSnapshot });
    frame.prompt = await promptAssembler(conn, { ...assemble, readHost })(input);
  } else if (chat.thread !== null) {
    const context = await warmContext(conn, sessionId, chat.thread, assemble.readHost);
    if (context) {
      capture(context.revisions, context.compactions);
      frame.prompt = [
        'Replace all previous Engineering standards and Subsystem Owner List entries with the lists below. Treat omitted lists as empty.',
        context.text,
        '# Task',
        prompt,
      ].join('\n\n');
    }
  }
  return frame;
}

/** How a turn that ran on a new thread (`summary`: told the chat so far) or a resumed one (null) carried the chat on. */
function handoffSource(turnId: number, summary: { text: string; carriedTurns: number } | null, attachedDocs: readonly string[]): HandoffSource {
  return summary === null ? { strategy: 'same_provider_switch', turnId } : { strategy: 'fresh_handoff', turnId, ...summary, attachedDocs };
}

const afterBrief = (brief: string, task: string): string => (brief ? `${brief}\n\n---\n\n${task}` : task);

/** The route `chat` runs on, exactly as the owner picked it, or why it cannot run. */
export function routeOf({ runner, model, effort }: ChatRoute): StepSlotConfig | string {
  if (!model) return 'This chat has no model yet: pick one, then send again';
  const route: StepSlotConfig = { runner, model };
  return effort !== null && (EFFORTS as readonly string[]).includes(effort) ? { ...route, effort: effort as NonNullable<StepSlotConfig['effort']> } : route;
}

export class ChatRunner {
  private readonly live = new Map<string, Live>();
  private readonly starting = new Map<string, AbortController>();
  private readonly leaseWaits = new Map<string, AbortController>();
  private readonly pumps = new Map<string, Promise<void>>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly steering = new Map<string, Promise<void>>();
  /** Told when a turn ends, by turn: what `sent` was given as `until` waits on. */
  private readonly untilEnded = new Map<number, () => void>();
  private readonly now: () => number;
  private readonly queue: ChatQueue;
  private readonly inviteOwners: ReturnType<typeof ownerInvitation>;
  private readonly readBlob = (hash: string): string => this.options.blobs.read(hash);
  private closed = false;
  private resumed = false;

  /** Starts with no turn in flight: any a chat was running at the last stop is marked interrupted. */
  constructor(private readonly options: ChatRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.queue = new ChatQueue(options.conn, options.blobs, this.now);
    this.inviteOwners = ownerInvitation(options.conn, options.blobs, options.cwd, this.now);
    this.queue.recover();
  }

  /** Once, when the host's tools are first known: each chat left with queued messages by a restart runs them. */
  resume(): void {
    if (this.resumed || this.closed) return;
    this.resumed = true;
    for (const sessionId of this.queue.waiting()) this.sent(sessionId).catch((error: unknown) => console.error(`relay-engine: resuming chat ${sessionId}:`, error));
  }

  /** The owner steered chat `sessionId` (queued ahead of the rest): given to the reply in flight when its runner offers steering, else that turn is cancelled and marked interrupted and the steer taken next. Settles once the queue is empty. */
  async steer(sessionId: string): Promise<void> {
    // Steers are settled one at a time, and no turn is taken while one is: a steer the runner took in is never run again.
    await holding(this.steering, sessionId, (this.steering.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(() => this.steerInto(sessionId)));
    await this.sent(sessionId);
  }

  /** The owner wrote to chat `sessionId`: its queued turns are run in order. Settles once none is left, or, given turn `until`, as soon as that turn has ended. */
  sent(sessionId: string, until?: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    const pump = this.pumps.get(sessionId) ?? this.pump(sessionId);
    this.pumps.set(sessionId, pump);
    if (until === undefined) return pump;
    return Promise.race([pump, new Promise<void>((resolve) => this.untilEnded.set(until, resolve))]).finally(() => this.untilEnded.delete(until));
  }

  /** Whether chat `sessionId` can take no turn now: it is taking its turns (or compacting), or the runner has closed, so a wake never reaches a draining engine's database. */
  busy(sessionId: string): boolean { return this.closed || this.pumps.has(sessionId) || this.inFlight.has(sessionId) || this.held(sessionId) !== undefined; }

  /** Chat `sessionId` was stopped, closed or deleted (its turns already marked stopped): a runner still starting is ended at once; the turn in flight is cancelled and, once answered (or after STOP_GRACE_MS), its runner is ended. A message sent meanwhile waits, then starts it again. */
  async stopped(sessionId: string): Promise<void> { await holding(this.retiring, sessionId, this.halt(sessionId)); }

  /** Ends chat `sessionId`'s idle runner for good (it was handed over): killed outright when it will not stop. */
  async dispose(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    this.live.delete(sessionId);
    await live.acp.shutdown();
  }

  /**
   * Compacts chat `sessionId`'s context on its route (`compactPrompt`). The turn and its pending divider are written before
   * this returns, as `chat.send` does; the lease, runner and hand-over follow in the background (a message sent meanwhile
   * waits). A busy chat is refused.
   */
  compact(sessionId: string, instructions?: string): Promise<Compacted> {
    try {
      return Promise.resolve(this.openCompact(sessionId, instructions));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Ends every runner, starting or running, cancelling turns in flight, and waits for each chat's turns to settle. */
  async close(): Promise<void> {
    this.closed = true;
    for (const wait of this.leaseWaits.values()) wait.abort();
    for (const starting of this.starting.values()) starting.abort();
    // A turn cut short by a graceful stop reads as one a restart cut short: interrupted, its partial reply kept.
    for (const [sessionId, { turnId }] of this.inFlight) this.queue.end(sessionId, turnId, { ...INTERRUPTED, reason: 'the engine stopped' });
    await Promise.all([...this.live].map(([sessionId, { acp }]) => { acp.cancel(); return this.retire(sessionId, acp); }));
    await Promise.allSettled(this.pumps.values());
  }

  /** Gives chat `sessionId`'s waiting steers to its turn in flight: folded into its prompt while its runner starts; else to its runner when it takes them in; else (or for a system wake turn, which never folds owner steers) that turn is ended as interrupted and cancelled, so the steers are taken next. */
  private async steerInto(sessionId: string): Promise<void> {
    const turn = this.steerable(sessionId);
    const steers = turn ? this.queue.steers(sessionId) : null;
    if (!turn || !steers) return;
    if (!this.options.conn.prepare(SYSTEM_TURN).get(turn.turnId)) {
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
    }
    if (this.inFlight.get(sessionId) === turn) await this.interrupt(sessionId, turn); // else it ended meanwhile
  }

  /** The turn in flight a steer can join: not a compaction whose prompt has yet to go out, which takes none, so the steer waits in the queue. */
  private steerable(sessionId: string): InFlight | undefined {
    const turn = this.inFlight.get(sessionId);
    return turn?.compaction && !turn.prompted ? undefined : turn;
  }

  /** Ends turn `turn`, whose prompt was sent, as interrupted by a steer, so the steer is taken next. */
  private async interrupt(sessionId: string, turn: InFlight): Promise<void> {
    this.queue.end(sessionId, turn.turnId, { ...INTERRUPTED, reason: 'steered' });
    this.leaseWaits.get(sessionId)?.abort();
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
    this.leaseWaits.get(sessionId)?.abort();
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
        await done.finally(() => this.inFlight.delete(sessionId));
        this.untilEnded.get(turnId)?.();
      }
    } finally {
      this.pumps.delete(sessionId);
      if (!this.closed) this.options.onIdle?.(sessionId);
    }
  }

  private async run(sessionId: string, turnId: number): Promise<void> {
    const { conn } = this.options;
    try {
      const chat = conn.prepare(CHAT).get(sessionId) as ChatRoute | undefined;
      if (!chat) throw problem('chat_gone');
      const route = routeOf(this.withDefaultRoute(sessionId, chat));
      if (typeof route === 'string') throw new Error(route);
      await this.onSlot(sessionId, async (place) => {
        if (this.closed || this.retiring.has(sessionId) || !conn.prepare(STILL_RUNNING).get(turnId)) return;
        await this.replyOn(sessionId, turnId, chat, route, place);
      });
    } catch (error) {
      this.fail(sessionId, turnId, reasonOf(error), error instanceof LeaseError);
    } finally {
      this.idle(sessionId, turnId);
    }
  }

  private async replyOn(sessionId: string, turnId: number, chat: ChatRoute, route: StepSlotConfig, place: Place | null): Promise<void> {
    const { conn } = this.options;
    const acp = await this.sessionFor(sessionId, chat, route, true, place);
    // Only an owner-input card's answers settle what was asked (a plain message or steer never does); what this turn's own answers approved runs now, and Lead is told how it went first, in place of the clicks that ran it. Relay's own turn (a wake) answers nothing: what they were asked stays open.
    const { note, ran } = conn.prepare(SYSTEM_TURN).get(turnId) ? { note: '', ran: [] } : await settleQuestions(conn, this.options.blobs, sessionId, turnId, this.now, this.options.executeApproval);
    if (!(await this.stillRunning(sessionId, turnId, acp))) return;
    // From here a steer is given to the runner, not folded into the prompt, which is read now with every steer folded so far.
    const flight = this.inFlight.get(sessionId);
    if (flight?.turnId === turnId) flight.prompted = true;
    // A thread opened new (a first turn, a retry, a move, a runner that lost the conversation) is told the conversation so far.
    const { fresh } = acp;
    const { prompt, summary, brief } = this.handedOver(sessionId, turnId, fresh, [note, this.queue.prompt(turnId, new Set(ran))].filter((part) => part !== '').join('\n\n'));
    const docs: { attached: readonly string[] } = { attached: [] };
    const sent = await framed(sessionId, chat, prompt, fresh, this.options, (attached) => { docs.attached = attached; });
    if (isLead(chat)) {
      try {
        await this.inviteOwners(sessionId, turnId);
      } catch (error) {
        console.error('relay-engine: could not offer owner setup:', error);
      }
    }
    if (!(await this.stillRunning(sessionId, turnId, acp))) return; // stopped or steered while its prompt was made
    if (fresh && sent.acknowledge) conn.transaction(() => forgetContext(conn, sessionId));
    const end = stallOf(place, await acp.prompt(sent.prompt, 'owner', turnId));
    await this.settleTurn(sessionId, turnId, acp, end, brief, handoffSource(turnId, summary, docs.attached), sent);
  }

  /** A thread told a handover brief is kept only once a turn on it finishes: else it goes, and a new one is told again. */
  private async settleTurn(sessionId: string, turnId: number, acp: AcpSession, end: TurnEnd, brief: boolean, handoff: HandoffSource, frame: Frame): Promise<void> {
    if (end.state === 'failed') return this.fail(sessionId, turnId, end.stopReason ?? 'the turn failed');
    if (brief && (end.stopReason === 'cancelled' || !this.options.conn.prepare(TURN_DONE).get(turnId))) return this.retire(sessionId, acp);
    this.ran(sessionId, turnId, acp, handoff, end.stopReason === 'cancelled' ? undefined : frame.acknowledge);
  }

  /**
   * `body` for turn `turnId`, told on a thread opened new (`fresh`) the brief this chat took over with, if any, then the
   * conversation so far; the summary is kept for the handoff it records.
   */
  private handedOver(sessionId: string, turnId: number, fresh: boolean, body: string): { prompt: string; summary: { text: string; carriedTurns: number } | null; brief: boolean } {
    const brief = fresh ? handoverPreamble(this.options.conn, this.readBlob, sessionId) : '';
    const summary = fresh ? handoffSummaryWithMeta(this.options.conn, this.readBlob, sessionId, turnId) : null;
    return { prompt: afterBrief(brief, withHandOver(summary?.text ?? '', body)), summary, brief: brief !== '' };
  }

  private saveThread(sessionId: string, acp: AcpSession): void {
    if (!acp.fresh) return;
    acp.saveThread();
    const live = this.live.get(sessionId);
    if (live?.acp === acp) live.thread = this.savedThread(sessionId);
  }

  private savedThread(sessionId: string): string | null {
    const thread = this.options.conn.prepare(SAVED_THREAD).get(sessionId)?.['external_thread_id'];
    return typeof thread === 'string' ? thread : null;
  }

  /**
   * An answered turn on `acp`: the conversation it ran on is kept (a thread opened new for it is saved), and the chat's pending moves have now run.
   * A long handoff's blob is written first, and only when a move will keep it, so the transaction does SQLite work alone.
   */
  private ran(sessionId: string, turnId: number, acp: AcpSession, handoff: HandoffSource, acknowledge: Frame['acknowledge']): void {
    const { conn, blobs } = this.options;
    this.saveThread(sessionId, acp);
    const blob = hasPendingSwitch(conn, sessionId, turnId) ? handoffBlob(blobs, handoff) : null;
    conn.transaction(() => {
      if (!conn.prepare(TURN_DONE).get(turnId)) return;
      const at = this.now();
      acknowledge?.(turnId, at);
      markSwitched(conn, sessionId, turnId, at, () => prepareHandoff(conn, sessionId, handoff, blob));
    });
  }

  /** Whether turn `turnId` still runs; stopped as it was taken, while its approval ran or its prompt was made, nothing is sent and its runner is ended as the stop would have. */
  private async stillRunning(sessionId: string, turnId: number, acp: AcpSession): Promise<boolean> {
    if (this.options.conn.prepare(STILL_RUNNING).get(turnId)) return true;
    if (this.closed || this.retiring.has(sessionId)) await this.retire(sessionId, acp);
    return false;
  }

  /** The turn is over: the chat is idle (or waits on the owner), and a Lead reply or question marks it unread. */
  private idle(sessionId: string, turnId: number): void {
    const { conn } = this.options;
    // Only here does a chat wait on the owner: a card asked mid-turn leaves it `running`, and a card answered meanwhile is settled by now.
    const nextState = this.hasOpenQuestion(sessionId) ? TO_NEEDS_USER : TO_IDLE;
    const reply = findReply(conn, sessionId, turnId);
    // Read and worded before the transaction, so neither a blob read nor the cleaning holds the write lock.
    const said = reply && this.wordsOf(reply);
    const preview = said === null ? null : replyPreview(said);
    conn.transaction(() => {
      this.setState(nextState, sessionId, this.now());
      if (reply !== null) recordReply(conn, reply, preview);
    });
  }

  /** What `reply` said, or null when it cannot be read: that costs its preview, never the turn's end. */
  private wordsOf(reply: Reply): string | null {
    try {
      return replyText(this.readBlob, reply);
    } catch (error) {
      console.error(`relay-engine: reading the reply of chat ${reply.sessionId}:`, error);
      return null;
    }
  }

  /** Whether chat `sessionId` has an open question or approval card, reading `blobs/` only when no inline open card exists. */
  private hasOpenQuestion(sessionId: string): boolean {
    const rows = this.options.conn.prepare(OPEN_QUESTIONS).all(sessionId) as { payload: string | null; hash: string | null }[];
    return rows.some((row) => row.payload !== null)
      || rows.some((row) => row.hash !== null && (payloadOf(this.readBlob(row.hash)).state ?? 'open') === 'open');
  }

  /** Opens chat `sessionId`'s compacting turn and starts its work, answering how it will compact when its runner is already up. */
  private openCompact(sessionId: string, instructions: string | undefined): Compacted {
    const { conn } = this.options;
    if (this.busy(sessionId) || conn.prepare(BUSY).get(sessionId)) throw new Error('Wait until this chat has finished replying and its queue is empty');
    const row = conn.prepare(CHAT).get(sessionId) as ChatRoute | undefined;
    if (!row) throw problem('chat_gone');
    assertChatOpenToChange(conn, sessionId);
    if (!conn.prepare(STILL_OPEN).get(sessionId)) throw new Error(HALTED);
    // Compacting before the brief has reached a thread would keep a conversation that never heard it.
    if (row.thread === null && handoverPreamble(conn, this.readBlob, sessionId) !== '') throw new Error('Send this chat a message before compacting it');
    const chat = this.withDefaultRoute(sessionId, row);
    const route = routeOf(chat);
    if (typeof route === 'string') throw new Error(route);
    const at = this.now();
    const turnId = conn.transaction(() => {
      const id = Number((conn.prepare(OPEN_COMPACT).get(sessionId, at) as { id: number }).id);
      conn.changed('turns', id);
      this.setState(TO_RUNNING, sessionId, at);
      markSwitched(conn, sessionId, id, at);
      addCompacting(conn, sessionId, id, route, at);
      return id;
    });
    const warm = chat.thread === null ? undefined : this.live.get(sessionId)?.acp;
    const done = this.compactTurn(sessionId, turnId, chat, route, instructions);
    this.inFlight.set(sessionId, { turnId, done, prompted: false, compaction: true });
    this.pumps.set(sessionId, this.pump(sessionId, done));
    return { turnId, ...(warm ? { mode: compactMode(warm) } : {}) };
  }

  /**
   * Runs compacting turn `turnId`. A hand-over's runner is kept only once it has compacted. Never rejects for a failed
   * compaction: that is said in the chat.
   */
  private async compactTurn(sessionId: string, turnId: number, chat: ChatRoute, route: StepSlotConfig, instructions: string | undefined): Promise<void> {
    const { conn } = this.options;
    let unsaved: AcpSession | null = null;
    try {
      await this.onSlot(sessionId, async (place) => {
        const ready = await this.readyCompaction(sessionId, turnId, chat, route, instructions, place, (fresh) => { unsaved = fresh; });
        if (!ready) return;
        const flight = this.inFlight.get(sessionId);
        if (flight?.turnId === turnId) flight.prompted = true;
        if (ready.source.strategy === 'native_compact' || ready.acknowledge) conn.transaction(() => forgetContext(conn, sessionId));
        const end = stallOf(place, await ready.acp.prompt(ready.prompt, 'compact', turnId));
        if (end.state === 'failed') this.fail(sessionId, turnId, end.stopReason ?? 'the turn failed');
        else if (end.stopReason !== 'cancelled' && this.compacted(sessionId, turnId, ready)) unsaved = null;
      });
    } catch (error) {
      this.fail(sessionId, turnId, reasonOf(error), error instanceof LeaseError, true);
    } finally {
      this.inFlight.delete(sessionId);
      if (unsaved) await this.retire(sessionId, unsaved);
      conn.transaction(() => {
        this.setState(TO_IDLE, sessionId, this.now());
        // Failed and stopped turns already settled the divider through their turn update.
        discardCompacting(conn, turnId);
      });
    }
  }

  /**
   * What compacting turn `turnId` prompts, and on which runner: a hand-over starts a fresh one (told to `fresh`). Null once
   * a stop, close, delete, steer or drain means nothing more is sent (a new runner would write a deleted chat back).
   */
  private async readyCompaction(sessionId: string, turnId: number, chat: ChatRoute, route: StepSlotConfig, instructions: string | undefined, place: Place | null, fresh: (acp: AcpSession) => void): Promise<Compaction | null> {
    const { conn } = this.options;
    const wanted = (): boolean => !this.closed && !this.retiring.has(sessionId) && conn.prepare(STILL_RUNNING).get(turnId) !== undefined;
    if (!wanted()) return null;
    const acp = await this.sessionFor(sessionId, chat, route, false, place);
    if (!(await this.stillRunning(sessionId, turnId, acp))) return null;
    if (compactMode(acp) === 'native') return { acp, prompt: compactPrompt('', 'native', instructions), source: { strategy: 'native_compact', turnId } };
    const summary = handoffSummaryWithMeta(conn, this.readBlob, sessionId, null);
    await this.retire(sessionId, acp);
    if (!wanted()) return null;
    const next = await this.sessionFor(sessionId, { ...chat, thread: null }, route, true, place);
    fresh(next);
    let attachedDocs: readonly string[] = [];
    const task = afterBrief(handoverPreamble(conn, this.readBlob, sessionId), compactPrompt(summary.text, 'handoff', instructions));
    const frame = await framed(sessionId, chat, task, true, this.options, (docs) => { attachedDocs = docs; });
    if (!(await this.stillRunning(sessionId, turnId, next))) return null;
    return { acp: next, ...frame, source: { strategy: 'fresh_handoff', turnId, ...summary, attachedDocs } };
  }

  /** Keeps an answered compaction: a hand-over's thread is saved and the divider records how the chat was carried on. False when the turn did not finish. */
  private compacted(sessionId: string, turnId: number, { acp, source, acknowledge }: Compaction): boolean {
    const { conn, blobs } = this.options;
    if (this.closed || this.retiring.has(sessionId) || !conn.prepare(TURN_DONE).get(turnId)) return false;
    if (source.strategy === 'fresh_handoff') this.saveThread(sessionId, acp);
    const blob = handoffBlob(blobs, source); // written before the transaction that keeps it
    conn.transaction(() => {
      const at = this.now();
      acknowledge?.(turnId, at);
      completeCompacted(conn, turnId, at, prepareHandoff(conn, sessionId, source, blob));
    });
    return true;
  }

  /**
   * `work` (a reply or compaction) on chat `sessionId`'s slot. A pairing workspace's runs in its folder on an `agent` slot under
   * the build step's idle watch (a stall is told as such, whether the work then throws or its turn fails), and its agent exits
   * afterwards whatever ended the work, so it holds no slot at rest.
   */
  private async onSlot(sessionId: string, work: (place: Place | null) => Promise<void>): Promise<void> {
    const folder = pairingFolder(this.options.conn, sessionId);
    await this.withChatLease(sessionId, async () => {
      if (folder === null) return work(null);
      let stalled = false;
      const ms = this.options.pairingIdleMs?.() ?? null;
      const watch = ms === null ? null : idleWatch(ms, () => { stalled = true; this.starting.get(sessionId)?.abort(); this.live.get(sessionId)?.acp.kill(); });
      try { await work({ cwd: folder, onActivity: () => watch?.beat(), stalled: () => stalled }); }
      catch (error) { throw stalled ? new Error(PAIRING_STALLED) : error; }
      finally { watch?.stop(); await this.retireLive(sessionId); }
    }, folder !== null);
  }

  /** A pairing workspace's reply takes an `agent` build slot (as a slice build does); every other chat takes a `chat` one. */
  private async withChatLease<T>(sessionId: string, work: () => Promise<T>, pairing = false): Promise<T> {
    const ac = new AbortController();
    this.leaseWaits.set(sessionId, ac);
    try { return await withLease(this.options.leases, pairing ? 'agent' : 'chat', sessionId, work, ac.signal); }
    finally { if (this.leaseWaits.get(sessionId) === ac) this.leaseWaits.delete(sessionId); }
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

  /** The chat's runner on `route`, started (carrying on its conversation) when it has none or one on another route or launch; a chat whose tool can no longer
   * be started has its runner ended, and this fails. A stop or drain while it starts ends it, and this fails too. A chat whose thread was cleared (a retry) gets a new one. */
  private async sessionFor(sessionId: string, chat: ChatRoute, route: StepSlotConfig, deferThreadSave = false, place: Place | null = null): Promise<AcpSession> {
    const secretEnv = secretEnvFor(this.options.secrets?.(), route.runner);
    const runner = runnerLaunch(route.runner, this.options.subscriptions(), secretEnv);
    if (typeof runner === 'string') { await this.retireLive(sessionId); throw new Error(runner); }
    const role = isLead(chat) ? 'lead' : 'chat';
    // Registered before resolving external servers so a stop or close during that IPC wait aborts this start rather than racing it.
    const starting = new AbortController();
    this.starting.set(sessionId, starting);
    try {
      const external = await externalFor(this.options.externalMcp, role);
      this.assertStarting(sessionId, starting);
      // Read after the wait: the runner may have exited or been retired meanwhile.
      const live = this.live.get(sessionId);
      const cwd = place?.cwd ?? this.options.cwd;
      // The folder is keyed too, so a runner started in the project is never reused in a workspace, nor the other way round.
      const key = routeKey(route, runner, secretEnv, external.fingerprint, cwd, role);
      if (live && canReuse(live, key, chat.thread, this.now())) return live.acp;
      await this.retireLive(sessionId);
      const { conn, blobs, spawn, tools } = this.options;
      const startedAt = this.now();
      const acp = await AcpSession.start({
        conn, blobs, spawn, cwd, tools, route, toolBridge: runner.toolBridge, now: this.now, resume: chat.thread, deferThreadSave, env: runner.launch.env, externalMcp: external.servers,
        dialect: dialectFor(runner.providerKey), agentName: chat.agent, command: [runner.launch.command, ...runner.launch.args],
        caller: { role, sessionId, dispatchId: null },
        ...listeners(this.options, place),
      }, starting.signal);
      this.live.set(sessionId, { acp, thread: acp.fresh ? null : this.savedThread(sessionId), route: key, startedAt, validUntil: external.validUntil });
      void acp.exited.then(() => { if (this.live.get(sessionId)?.acp === acp) this.live.delete(sessionId); });
      return acp;
    } finally { this.starting.delete(sessionId); }
  }
  post(sessionId: string, update: Readonly<Record<string, unknown>>): boolean { return this.live.get(sessionId)?.acp.post(update) ?? false; }
  private assertStarting(sessionId: string, starting: AbortController): void {
    if (this.closed || this.retiring.has(sessionId) || starting.signal.aborted) throw new Error(STOPPED_STARTING);
  }
  private async retireLive(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (live) await this.retire(sessionId, live.acp);
  }
  private async retire(sessionId: string, acp: AcpSession): Promise<void> {
    if (this.live.get(sessionId)?.acp === acp) this.live.delete(sessionId);
    acp.kill(); await acp.exited;
  }
  /**
   * `busy`: no slot came free for the turn (or it was lost), told in the shared plain sentence (a compaction's own, when
   * `compacting`); `reason` stays the raw record in technical details, never concatenated into user-facing prose.
   */
  private fail(sessionId: string, turnId: number, reason: string, busy = false, compacting = false): void {
    const authError = !busy && isAcpAuthError(reason);
    const surface = busy
      ? renderSurface({ code: compacting ? 'problem.chat_compact_failed' : 'problem.chat_busy' })
      : renderSurface({ code: 'chat.turn_failed', ...(authError ? { params: { cause: 'auth' } } : {}) });
    const sentence = [surface.title + '.', surface.body, surface.nextStep].filter(Boolean).join(' ');
    const text = busy ? sentence : encodeSurfaceDetails(sentence, reason);
    this.queue.end(sessionId, turnId, { state: 'failed', reason, noticeKind: 'error', text });
  }
  private setState(sql: string, sessionId: string, at: number): void {
    if (Number(this.options.conn.prepare(sql).run(at, sessionId).changes) > 0) this.options.conn.changed('sessions', sessionId);
  }
}

/** The callbacks a chat's runner is told through: the host's, and a pairing workspace's idle watch. */
const listeners = ({ onAuthFailed, onTurnUsage }: ChatRunnerOptions, place: Place | null): Pick<AcpSessionOptions, 'onAuthFailed' | 'onTurnUsage' | 'onActivity'> => ({
  ...(onAuthFailed ? { onAuthFailed } : {}), ...(onTurnUsage ? { onTurnUsage } : {}), ...(place ? { onActivity: place.onActivity } : {}),
});

/** `end` as told: a failed turn whose pairing agent the idle watch killed says it stalled, not that its runner exited. */
const stallOf = (place: Place | null, end: TurnEnd): TurnEnd => (end.state === 'failed' && place?.stalled() ? { ...end, stopReason: PAIRING_STALLED } : end);

/** How `acp` compacts: its own `/compact` when it offers one, else a fresh session told the chat so far. */
const compactMode = (acp: AcpSession): 'native' | 'handoff' => (acp.supportsCommand('compact') ? 'native' : 'handoff');

/** What a chat's live runner is keyed on: its route, folder, launch and plaintext env, with its secrets and external MCP servers by fingerprint, so a change to any restarts it (including how it reaches Relay's tools). */
function routeKey(route: StepSlotConfig, { launch, providerKey, toolBridge }: RunnerLaunch, secretEnv: Readonly<Record<string, string>> | undefined, externalFingerprint: string, cwd: string, role: 'lead' | 'chat'): string {
  // Omit secret keys from the plaintext env portion of the route key; secret rotation is detected via SHA-256 fingerprint.
  const baseEnv = Object.entries(launch.env)
    .filter(([envKey]) => !(secretEnv && Object.hasOwn(secretEnv, envKey)))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([route.runner, route.model, route.effort ?? null, providerKey, toolBridge, launch.command, launch.args, baseEnv, secretFingerprint(secretEnv), externalFingerprint, cwd, role]);
}

/** Whether a live runner's OAuth bearer is still outside its expiry safety margin (`min(10 min, lifetime / 2)`). */
function canReuse(live: Live, route: string, thread: string | null, now: number): boolean {
  if (live.route !== route || thread === null || live.thread !== thread) return false;
  if (live.validUntil === null) return true;
  return live.validUntil - now > Math.min(BEARER_MARGIN_MAX_MS, (live.validUntil - live.startedAt) / 2);
}

/** SHA-256 fingerprint of a runner's secret env, so route keys detect secret rotation without holding plaintext. */
function secretFingerprint(secretEnv: Readonly<Record<string, string>> | undefined): string {
  const entries = secretEnv ? Object.entries(secretEnv).sort(([a], [b]) => a.localeCompare(b)) : [];
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
async function holding(barriers: Map<string, Promise<void>>, sessionId: string, barrier: Promise<void>): Promise<void> {
  barriers.set(sessionId, barrier);
  await barrier.finally(() => barriers.get(sessionId) === barrier && barriers.delete(sessionId));
}
async function within(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer));
}
