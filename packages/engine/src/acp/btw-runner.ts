// Answers the owner's `/btw` side questions to Lead without touching Lead's own conversation: each runs as a hidden
// one-shot child session (`parent_session_id` the Lead chat, so `chat.list`, the Agents rail and `reconcileAfterRestart`
// treat it as a consult) on the chat's own route, read-only (it runs in the live repository) and given no relay-mcp, and
// told only the chat's latest messages (`handoffSummary`) and what a turn Lead is running has called (`activeTurnSummary`), both bounded. It streams through the `chat` stream of its own id
// under a `chat` lease, beside any turn the Lead chat is running, and is ended by the owner's stop, a timeout or the drain.
import { randomUUID } from 'node:crypto';
import { describeProblem, OWNER_VOICE_RULE, problem, type SessionId, type StepSlotConfig, type Subscription } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { dialectFor } from '../dialects/registry';
import { activeTurnSummary, handoffSummary } from '../views/chat-items';
import { ChatQueue, INTERRUPTED, type Ending } from '../views/chat-queue';
import { withLease, type LeaseClient } from '../views/session';
import { isLead, routeOf, type ChatRoute } from './chat-runner';
import { AcpSession, type AcpSessionOptions } from './session';
import { runnerLaunch, secretEnvFor } from './spawn';

interface BtwRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: AcpSessionOptions['spawn'];
  /** The host's subscriptions (`snapshot.quota`): a side question starts on its chat's runner's launch. */
  readonly subscriptions: () => readonly Subscription[] | null;
  /** Decrypted per-subscription env secrets (`snapshot.secrets`), held in memory only and merged into the runner's launch env. */
  readonly secrets?: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The project's folder, where the runner starts. */
  readonly cwd: string;
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  readonly leases?: LeaseClient;
  readonly now?: () => number;
}

/** How long a side question may take, from being asked to its answer, before it is ended. */
export const BTW_TIMEOUT_MS = 120_000;
/** At most this many side questions run at once in a project: each holds a runner and a `chat` lease. */
const BTW_MAX_RUNNING = 2;

const LEAD_CHAT = `SELECT agent_name AS agent, is_primary_lead AS primaryLead, runner_kind AS runner, model_id AS model, effort,
  external_thread_id AS thread FROM sessions WHERE id = ? AND parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL`;
const ADD_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, parent_session_id, title, state, created_at, updated_at)
  VALUES (?, 'Lead', ?, ?, ?, ?, ?, 'open', ?, ?)`;
const CLOSE_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";
const TITLE_CHARS = 80;
const FRAMING = [
  'The owner asks you a quick side question ("/btw") about the conversation above. Answer it briefly from what you know;',
  'this is an aside: change no files and run nothing that changes anything.',
].join(' ');

/** A timeout stops the turn (as the owner's stop would), so the runner's exit that follows never rewrites why it ended. */
const TIMED_OUT: Ending = {
  state: 'stopped', reason: 'timed out', noticeKind: 'error', text: `This side question had no answer within ${BTW_TIMEOUT_MS / 1000} seconds`,
};
const STOPPED: Ending = { ...INTERRUPTED, reason: 'stopped' };
const DRAINED: Ending = { ...INTERRUPTED, reason: 'the engine stopped' };
const failed = (error: unknown): Ending => {
  const reason = error instanceof Error ? error.message : String(error);
  const { title, body, nextStep } = describeProblem('side_question_failed');
  return { state: 'failed', reason, noticeKind: 'error', text: `${title}. ${body} ${nextStep ?? ''}`.trim() };
};

export class BtwRunner {
  /** Each side question running, by its session: aborted with the `Ending` it ends with. */
  private readonly running = new Map<string, { readonly abort: AbortController; readonly done: Promise<void> }>();
  private readonly queue: ChatQueue;
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: BtwRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.queue = new ChatQueue(options.conn, options.blobs, this.now);
  }

  /** Asks Lead chat `leadSessionId` side question `question`: answers its session's id at once, and answers it in the background. */
  ask(leadSessionId: string, question: string): SessionId {
    if (this.closed) throw new Error('The engine is draining');
    if (this.running.size >= BTW_MAX_RUNNING) throw new Error(`At most ${BTW_MAX_RUNNING} side questions run at once: wait for one to finish`);
    const text = question.trim();
    if (text === '') throw new Error('Write a side question after /btw');
    const { conn, blobs } = this.options;
    const chat = conn.prepare(LEAD_CHAT).get(leadSessionId) as ChatRoute | undefined;
    if (!chat || !isLead(chat)) throw problem('chat_gone');
    const route = routeOf(chat);
    if (typeof route === 'string') throw new Error(route);
    // Read before the write lock, as the prompt is made: only what the chat has said so far, never its runner's thread.
    const prompt = [handoffSummary(conn, (hash) => blobs.read(hash), leadSessionId, null), activeTurnSummary(conn, leadSessionId), FRAMING, OWNER_VOICE_RULE, text].filter(Boolean).join('\n\n---\n\n');
    const stored = this.queue.store({ text, attachments: [] });
    const id = randomUUID() as SessionId;
    const at = this.now();
    conn.transaction(() => {
      conn.prepare(ADD_SESSION).run(id, route.runner, route.model, route.effort ?? null, leadSessionId, text.slice(0, TITLE_CHARS), at, at);
      conn.changed('sessions', id);
      this.queue.append(id, stored, false);
    });
    const turnId = this.queue.take(id);
    if (turnId === null) throw new Error(`Side question ${id} could not start`);
    const abort = new AbortController();
    const done = this.run(id, turnId, chat, route, prompt, abort);
    this.running.set(id, { abort, done });
    return id;
  }

  /** Side question `sessionId` was stopped (its turn already marked so): its runner is ended. Nothing for any other session. */
  async stop(sessionId: string): Promise<void> {
    const running = this.running.get(sessionId);
    running?.abort.abort(STOPPED);
    await running?.done;
  }

  /** Ends every side question, each marked interrupted, and waits until each has settled. */
  async close(): Promise<void> {
    this.closed = true;
    for (const { abort } of this.running.values()) abort.abort(DRAINED);
    await Promise.all([...this.running.values()].map(({ done }) => done));
  }

  private async run(id: string, turnId: number, chat: ChatRoute, route: StepSlotConfig, prompt: string, abort: AbortController): Promise<void> {
    const { signal } = abort;
    const timer = setTimeout(() => abort.abort(TIMED_OUT), BTW_TIMEOUT_MS);
    try {
      await withLease(this.options.leases, 'chat', id, async () => {
        signal.throwIfAborted();
        const runner = runnerLaunch(route.runner, this.options.subscriptions(), secretEnvFor(this.options.secrets?.(), route.runner));
        if (typeof runner === 'string') throw new Error(runner);
        const { conn, blobs, spawn, cwd } = this.options;
        const acp = await AcpSession.start({
          conn, blobs, spawn, cwd, route, now: this.now, resume: null, deferThreadSave: true, env: runner.launch.env, permissions: 'read-only',
          dialect: dialectFor(runner.providerKey), agentName: chat.agent, command: [runner.launch.command, ...runner.launch.args],
          caller: { role: 'chat', sessionId: id, dispatchId: null },
          ...(this.options.onAuthFailed ? { onAuthFailed: this.options.onAuthFailed } : {}),
          ...(this.options.onTurnUsage ? { onTurnUsage: this.options.onTurnUsage } : {}),
        }, signal);
        // The turn is ended first, with why, so the runner's exit cannot end it as a failure.
        const end = (): void => {
          this.queue.end(id, turnId, signal.reason as Ending);
          acp.kill();
        };
        signal.addEventListener('abort', end, { once: true });
        try {
          const answered = await acp.prompt(prompt, 'owner', turnId);
          if (answered.state === 'failed') throw new Error(answered.stopReason ?? 'the turn failed');
        } finally {
          signal.removeEventListener('abort', end);
          acp.kill();
          await acp.exited;
        }
      }, signal);
    } catch (error) {
      // Aborted before its runner was up (waiting on its lease, starting), the turn is ended here; an ended one is left as it is.
      this.queue.end(id, turnId, signal.aborted ? (signal.reason as Ending) : failed(error));
    } finally {
      clearTimeout(timer);
      const { conn } = this.options;
      conn.transaction(() => {
        conn.prepare(CLOSE_SESSION).run(this.now(), id);
        conn.changed('sessions', id);
      });
      this.running.delete(id);
    }
  }
}
