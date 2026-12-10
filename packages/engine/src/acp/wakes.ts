// Lead wakes, coalesced and only when idle: mail to a session never interrupts a turn; once the session is idle, all
// its unread `agent_mail` is delivered in one turn, however many notes arrived. A chat the owner stopped is never woken
// by itself (`ChatWrites` keeps both flags: a stop sets it, the owner's next message clears it and unparks the chat), and one whose wakes keep failing is parked after WAKE_FAILURE_LIMIT in a row. A failed wake is counted and
// not retried at once: the next mail or turn end tries again. A wake the owner interrupted is not counted. Every wake waits for idle, so `agent_mail.only_if_idle`
// decides nothing here: it is the sender's record only. The mail and both flags live in `project.db`; only which wakes
// are queued or delivering right now is kept in memory.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';

/** How the scheduler reaches a session: whether a turn is running, and running one turn with the mail as its prompt. */
interface WakeTarget {
  busy(sessionId: string): boolean;
  /** Runs one turn, answering once it ends: `interrupted` when the owner cut it short; rejects when the session could not be woken or its turn failed. */
  deliver(sessionId: string, prompt: string): Promise<'delivered' | 'interrupted'>;
}

/** Consecutive failed wakes after which a session is parked until the owner writes to it. */
const WAKE_FAILURE_LIMIT = 3;
/** The most notes one wake delivers; any left over are delivered by the next. */
const MAIL_PER_WAKE = 50;

const WAKEABLE = 'SELECT stopped_by_owner AS stopped, wake_failures AS failures, ended_at AS endedAt FROM sessions WHERE id = ?';
const UNREAD = `SELECT m.id, m.kind, m.body, m.body_hash AS bodyHash, m.sender_session_id AS senderSessionId, s.agent_name AS sender,
    r.ended_at AS runEndedAt
  FROM agent_mail AS m
  LEFT JOIN sessions AS s ON s.id = m.sender_session_id
  LEFT JOIN step_dispatches AS d ON d.id = s.dispatch_id
  LEFT JOIN runs AS r ON r.id = coalesce(m.run_id, d.run_id)
  WHERE m.recipient_session_id = ? AND m.read_at IS NULL ORDER BY m.id LIMIT ${MAIL_PER_WAKE}`;
const MARK_READ = 'UPDATE agent_mail SET read_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND read_at IS NULL';
const WOKE = 'UPDATE sessions SET wake_failures = 0 WHERE id = ?';
const WAKE_FAILED = 'UPDATE sessions SET wake_failures = wake_failures + 1 WHERE id = ?';

interface Note {
  readonly id: number;
  readonly kind: string;
  readonly body: string;
  readonly bodyHash: string | null;
  readonly senderSessionId: string | null;
  readonly sender: string | null;
  readonly runEndedAt: number | null;
}

/** A worker's report on a run already closed: it arrived too late to matter. Relay's own mail (no sender) always counts. */
const staleReport = (note: Note): boolean => note.kind === 'report' && note.senderSessionId !== null && note.runEndedAt !== null;

/** A mail's whole body: kept inline, or (a large one) in the blob `body_hash` names, its row holding only a lead-in. */
export const mailBody = ({ body, bodyHash }: { body: string; bodyHash: string | null }, blobs: Pick<BlobStore, 'read'>): string =>
  bodyHash === null ? body : blobs.read(bodyHash);

/** The one prompt a wake delivers: every note, oldest first, with who sent it. */
function compose(notes: readonly Note[], blobs: Pick<BlobStore, 'read'>): string {
  const lines = notes.map((note) => `[${note.kind} from ${note.sender ?? 'Relay'}] ${mailBody(note, blobs)}`);
  return `You have ${notes.length} new message${notes.length === 1 ? '' : 's'}:\n\n${lines.join('\n\n')}`;
}

/** SQLite refuses a statement on a closed database with this code: during teardown it means "stop", not "fail". */
const isClosedDbError = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'ERR_INVALID_STATE';

export class WakeScheduler {
  private readonly queued = new Set<string>();
  private readonly delivering = new Set<string>();
  private closed = false;

  constructor(
    private readonly conn: SqlConnection,
    private readonly target: WakeTarget,
    /** Where a large mail body is kept. */
    private readonly blobs: Pick<BlobStore, 'read'>,
    /** Runs a queued wake later, after the current work: one wake then serves every note that arrived meanwhile. */
    private readonly defer: (run: () => void) => void = (run) => setImmediate(run),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Ends all wakes: none queued runs, and one in flight touches the database no more. Call it before closing SQLite.
   * Mail not yet marked read stays unread, so the next engine wake delivers it.
   */
  close(): void {
    this.closed = true;
    this.queued.clear();
  }

  private isOpen(): boolean {
    return !this.closed && this.conn.db.isOpen;
  }

  /** Mail arrived for `sessionId`, or its turn ended: queues one wake, unless one is queued already. */
  notify(sessionId: string): void {
    if (!this.isOpen()) return;
    // A delivery under way wakes again itself if it succeeds; this covers the end of its own turn too.
    if (this.queued.has(sessionId) || this.delivering.has(sessionId)) return;
    this.queued.add(sessionId);
    this.defer(() => void this.wake(sessionId));
  }

  private async wake(sessionId: string): Promise<void> {
    try {
      await this.wakeNow(sessionId);
    } catch (error) {
      // The database closed under a wake: nothing is lost, its mail is still unread.
      if (!isClosedDbError(error)) throw error;
    }
  }

  private async wakeNow(sessionId: string): Promise<void> {
    this.queued.delete(sessionId);
    if (!this.isOpen()) return;
    // A running turn (or delivery) notifies again when it ends, so this wake is simply dropped.
    if (this.delivering.has(sessionId) || this.target.busy(sessionId) || !this.wakeable(sessionId)) return;
    const all = this.conn.prepare(UNREAD).all(sessionId) as unknown as Note[];
    if (all.length === 0) return;
    const stale: Note[] = [];
    const notes: Note[] = [];
    for (const note of all) (staleReport(note) ? stale : notes).push(note);
    if (stale.length > 0) {
      this.conn.transaction(() => {
        this.conn.prepare(MARK_READ).run(this.now(), JSON.stringify(stale.map((note) => note.id)));
      });
    }
    if (notes.length === 0) {
      if (all.length === MAIL_PER_WAKE) this.notify(sessionId);
      return;
    }
    // Mail that came during a delivery is served by one more wake.
    if (await this.deliverNotes(sessionId, notes)) this.notify(sessionId);
  }

  /** Delivers `notes` as one turn and marks them read; false when it was interrupted, failed, or the scheduler or database closed meanwhile. */
  private async deliverNotes(sessionId: string, notes: readonly Note[]): Promise<boolean> {
    this.delivering.add(sessionId);
    try {
      // An interrupted wake (the owner steered or stopped it) is no failure: its mail stays unread, delivered again at the next turn end.
      if ((await this.target.deliver(sessionId, compose(notes, this.blobs))) === 'interrupted' || !this.isOpen()) return false;
      this.conn.transaction(() => {
        this.conn.prepare(MARK_READ).run(this.now(), JSON.stringify(notes.map((note) => note.id)));
        this.conn.prepare(WOKE).run(sessionId);
      });
      return true;
    } catch (error) {
      if (!this.isOpen() || isClosedDbError(error)) return false;
      // Counted, not retried now: the next mail or turn end tries again, until the limit parks the session.
      this.conn.prepare(WAKE_FAILED).run(sessionId);
      return false;
    } finally {
      this.delivering.delete(sessionId);
    }
  }

  private wakeable(sessionId: string): boolean {
    const row = this.conn.prepare(WAKEABLE).get(sessionId) as { stopped: number; failures: number; endedAt: number | null } | undefined;
    return row !== undefined && row.stopped === 0 && row.failures < WAKE_FAILURE_LIMIT && row.endedAt === null;
  }
}
