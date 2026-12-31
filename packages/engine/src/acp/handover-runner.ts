// Runs one Lead chat handover from the request to the successor: reserves the chat, fences its tools, has the brief
// written on an isolated copy, reads the live facts, commits the swap and then retires the old runner. Until the commit
// the old chat is left as it was, whatever fails. What a restart needs is in `lead_handover`; only the attempt in flight
// and a waiting request's draft revision are held here.
import type { SessionId } from '@relay-v3/contract';
import { sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { ensureRecordIndex } from '../files/record-index';
import { stageHandover } from '../views/chat-items';
import {
  beginPendingHandover, commitHandover, conversationMark, HandoverRefused, lastOrdinal, pendingHandover, reserveHandover, settleHandover,
  type Guards, type HandoverReason, type HandoverStart,
} from '../views/handover-cutover';
import { handoverEnvelope, handoverSnapshot, HandoverTooLargeError, snapshotRevision } from '../views/handover-snapshot';
import { buildHandoverPrompt, parseHandoverBrief } from './handover-brief';
import { generateHandover, HandoverError, type HandoverForkOptions } from './handover-fork';

/** How often the live facts are read again when they move under a commit. */
const RESTAGES = 2;
const FORMAT_RETRY = 'Your reply was not accepted. Fix only the format and reply again with just the JSON object, as asked before.';

interface HandoverRunnerOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly recordsDir: string;
  /** How the isolated copy that writes the brief is run. */
  readonly fork: Omit<HandoverForkOptions, 'conn' | 'blobs' | 'now' | 'onTeardown'>;
  readonly chat: { busy(sessionId: string): boolean; dispose(sessionId: string): Promise<void> };
  readonly wakes: { isDelivering(sessionId: string): boolean; notify(sessionId: string): void };
  readonly tools: { fence(sessionId: string): () => void; revokeSession(sessionId: string): void };
  readonly now?: () => number;
}

type HandoverOutcome =
  | { readonly phase: 'committed'; readonly successorId: string }
  | { readonly phase: 'failed' | 'cancelled'; readonly reason: HandoverReason };

interface Running {
  readonly requestId: string;
  readonly abort: AbortController;
  readonly done: Promise<HandoverOutcome>;
}

function reasonOf(error: unknown): HandoverReason {
  if (error instanceof HandoverRefused || error instanceof HandoverError) return error.reason;
  return error instanceof HandoverTooLargeError ? 'too_large' : 'storage_failed';
}

export class HandoverRunner {
  private readonly running = new Map<string, Running>();
  /** The draft revision each waiting request was made at; a restart ends the request with it. */
  private readonly waiting = new Map<string, number>();
  private readonly now: () => number;
  private readonly readBlob = (hash: string): string => this.options.blobs.read(hash);
  /** Brief-writing runners still ending behind their brief. */
  private readonly teardowns = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly options: HandoverRunnerOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Reserves the handover, throwing {@link HandoverRefused} when it may not start. Answers the attempt's end, or null
   * when it waits for the asking turn to finish (`idle`).
   */
  start(request: HandoverStart): { readonly done: Promise<HandoverOutcome> } | null {
    if (this.closed) throw new HandoverRefused('interrupted');
    const { sessionId, requestId, originTurnId } = request;
    reserveHandover(this.options.conn, { ...this.guards(sessionId, request.draftRevision), ...request });
    if (originTurnId === undefined) return { done: this.prepare(sessionId, requestId, request.draftRevision) };
    this.waiting.set(requestId, request.draftRevision);
    return null;
  }

  /** Chat `sessionId` has no turn left: a request it made of itself starts now, or ends if the chat has moved on. */
  idle(sessionId: string): { readonly done: Promise<HandoverOutcome> } | null {
    const requestId = this.closed ? null : pendingHandover(this.options.conn, sessionId);
    if (requestId === null) return null;
    const draftRevision = this.waiting.get(requestId);
    this.waiting.delete(requestId);
    try {
      if (draftRevision === undefined) throw new HandoverRefused('interrupted');
      beginPendingHandover(this.options.conn, requestId, this.guards(sessionId, draftRevision));
      return { done: this.prepare(sessionId, requestId, draftRevision) };
    } catch (error) {
      return { done: Promise.resolve(this.givenUp(sessionId, requestId, reasonOf(error))) };
    }
  }

  /** The owner's cancel: false when that request had already ended, committed or not its chat's. */
  cancel(sessionId: string, requestId: string): boolean {
    if (!settleHandover(this.options.conn, sessionId, requestId, 'cancelled', this.now())) return false;
    this.waiting.delete(requestId);
    const running = this.running.get(sessionId);
    if (running?.requestId === requestId) running.abort.abort(new HandoverRefused('cancelled'));
    else this.options.wakes.notify(sessionId);
    return true;
  }

  /** Ends every attempt before the database closes; the old chats stay as they were. */
  async close(): Promise<void> {
    this.closed = true;
    for (const { abort } of this.running.values()) abort.abort(new HandoverRefused('interrupted'));
    await Promise.allSettled([...this.running.values()].map(({ done }) => done));
    await Promise.all(this.teardowns);
  }

  private guards(sessionId: string, draftRevision: number): Guards {
    const { chat, wakes } = this.options;
    return { sessionId, draftRevision, busy: () => chat.busy(sessionId) || wakes.isDelivering(sessionId), readBlob: this.readBlob, now: this.now() };
  }

  private prepare(sessionId: string, requestId: string, draftRevision: number): Promise<HandoverOutcome> {
    const abort = new AbortController();
    const done = this.attempt(sessionId, requestId, draftRevision, abort.signal).finally(() => this.running.delete(sessionId));
    this.running.set(sessionId, { requestId, abort, done });
    return done;
  }

  /** Never rejects: a failure is recorded on the attempt, and the old chat is woken by the mail held meanwhile. */
  private async attempt(sessionId: string, requestId: string, draftRevision: number, signal: AbortSignal): Promise<HandoverOutcome> {
    let unfence: () => void = () => undefined;
    try {
      unfence = this.options.tools.fence(sessionId);
      const successorId = await this.handOver(sessionId, requestId, draftRevision, signal);
      await this.retire(sessionId, successorId);
      return { phase: 'committed', successorId };
    } catch (error) {
      // Once cancelled or stopped, whatever else then failed is not why.
      const reason = reasonOf(signal.aborted ? signal.reason : error);
      if (reason === 'storage_failed') console.error(`relay-engine: handing over chat ${sessionId}:`, error);
      return this.givenUp(sessionId, requestId, reason);
    } finally {
      unfence();
    }
  }

  private givenUp(sessionId: string, requestId: string, reason: HandoverReason): HandoverOutcome {
    settleHandover(this.options.conn, sessionId, requestId, reason, this.now());
    this.options.wakes.notify(sessionId);
    return { phase: reason === 'cancelled' ? 'cancelled' : 'failed', reason };
  }

  /** The brief, the live facts and the commit; answers the successor. */
  private async handOver(sessionId: string, requestId: string, draftRevision: number, signal: AbortSignal): Promise<string> {
    const { conn, blobs, recordsDir, fork } = this.options;
    const mark = conversationMark(conn, sessionId);
    const onTeardown = (ended: Promise<void>): void => {
      this.teardowns.add(ended);
      void ended.then(() => this.teardowns.delete(ended));
    };
    const reply = await generateHandover({ ...fork, conn, blobs, now: this.now, onTeardown }, {
      sourceSessionId: sessionId, prompt: buildHandoverPrompt(), retryPrompt: FORMAT_RETRY, accepts: (text) => parseHandoverBrief(text).ok, signal,
    });
    const parsed = parseHandoverBrief(reply.text);
    if (!parsed.ok) throw new HandoverRefused('generation_failed');
    const successorId = randomUUID();
    await ensureRecordIndex(conn, recordsDir);
    for (let stale = 0; stale <= RESTAGES; stale += 1) {
      // Marked before the facts are read, so anything that moves while they are is seen at the commit.
      const capturedAt = this.now();
      const revision = snapshotRevision(conn, sessionId, capturedAt);
      const snapshot = await handoverSnapshot(conn, recordsDir, sessionId, capturedAt);
      signal.throwIfAborted();
      const text = handoverEnvelope({ from: sessionId, to: successorId, capturedAt, sourceOrdinal: lastOrdinal(conn, sessionId), snapshot, conversation: parsed.brief });
      const brief = stageHandover(blobs, { from: sessionId as SessionId, capturedAt, sourceMode: reply.mode }, text);
      let committed = false;
      try {
        const cutover = { ...this.guards(sessionId, draftRevision), requestId, successorId, mark, revision, brief, sourceMode: reply.mode };
        committed = commitHandover(conn, cutover) === 'committed';
        if (committed) return successorId;
      } finally {
        brief.release();
        if (!committed && brief.blob) sweepOrphanBlobs(conn, blobs, [brief.blob.hash]);
      }
    }
    throw new HandoverRefused('changed');
  }

  /** The swap is committed: nothing here can undo it, so each step's failure is only reported. */
  private async retire(sessionId: string, successorId: string): Promise<void> {
    const { chat, tools, wakes } = this.options;
    const report = (what: string) => (error: unknown): void => console.error(`relay-engine: ${what} after handing over chat ${sessionId}:`, error);
    try {
      tools.revokeSession(sessionId);
      await chat.dispose(sessionId);
    } catch (error) {
      report('retiring the old runner')(error);
    }
    try {
      wakes.notify(successorId);
    } catch (error) {
      report('waking the successor')(error);
    }
  }
}
