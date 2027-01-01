// Lead wakes, coalesced and only when idle: mail to a session never interrupts a turn; once the session is idle, all
// its eligible unread `agent_mail` is delivered in one turn, however many notes arrived. A chat the owner stopped is never woken
// by itself (`ChatWrites` keeps both flags: a stop sets it, the owner's next message clears it and unparks the chat), and one whose wakes keep failing is parked after WAKE_FAILURE_LIMIT in a row. A failed wake is counted and
// not retried at once: the next mail or turn end tries again. A wake the owner interrupted is not counted. Every wake waits for idle, so `agent_mail.only_if_idle`
// decides nothing here: it is the sender's record only. The mail and both flags live in `project.db`; only which wakes
// are queued or delivering right now is kept in memory.
//
// A delivery claims its exact mail rows for the turn that carries them (`agent_mail.wake_turn_id`), in the transaction
// that queues that turn. Only that turn finishing cleanly marks them read, in the transaction that finishes it; a turn
// that ends any other way releases them, so they stay unread. The claim's writes all live here.
import { CONVERSATION_MAIL_PREFIX, LEAD_MAIL_PREFIX } from '../pipeline/mail';
import { pairingLockedNowSql, type BlobStore, type openProjectDatabase, type SqlConnection } from '@relay-v3/storage';

/** How the scheduler reaches a session: whether a turn is running, and running one turn with the mail as its prompt. */
interface WakeTarget {
  busy(sessionId: string): boolean;
  /**
   * Runs one turn carrying mail `mailIds`, claimed for it, answering once it ends: `delivered` once the turn finished cleanly and so marked them
   * read, `interrupted` when it was cut short; rejects when the session could not be woken or its turn failed.
   */
  deliver(sessionId: string, prompt: string, mailIds: readonly number[]): Promise<'delivered' | 'interrupted'>;
}

/** Consecutive failed wakes after which a session is parked until the owner writes to it. */
const WAKE_FAILURE_LIMIT = 3;
/** The most notes one wake delivers; any left over are delivered by the next. */
const MAIL_PER_WAKE = 50;
/** The most chats startup recovery reads at once. */
const RECOVERY_PAGE = 100;

// Migration 062 enforces the primary flag's identity, including pairing and ancestry.
// Only mail scoped to a chat (a reminder, or the outcome of a playbook it owns) may wake another chat. Old report keys never confer authority.
// A discarded or handed-off pairing chat is read-only: woken, its agent would run in the repository or the branch under review.
// One handed to Lead is too until it is unlocked: its mail waits unread, and the unlock wakes it.
const WAKEABLE = `s.stopped_by_owner = 0 AND s.wake_failures < ${WAKE_FAILURE_LIMIT}
  AND s.parent_session_id IS NULL AND s.dispatch_id IS NULL AND s.state <> 'closed'
  AND s.ended_at IS NULL AND s.archived_at IS NULL
  AND NOT ${pairingLockedNowSql('s.id')}
  AND NOT EXISTS (SELECT 1 FROM lead_handover AS h WHERE h.source = s.id AND h.phase = 'preparing')`;
/** An event-keyed delivery: its prefix, then the event's 64-hex digest. */
const keyed = (prefix: string) => `length(m.event_key) = ${prefix.length + 64}
    AND substr(m.event_key, ${prefix.length + 1}) NOT GLOB '*[^0-9a-f]*'`;
const ELIGIBLE = `m.read_at IS NULL AND m.wake_turn_id IS NULL AND
  CASE WHEN m.event_key GLOB '${LEAD_MAIL_PREFIX}*' THEN
    ${keyed(LEAD_MAIL_PREFIX)}
    AND s.is_primary_lead = 1 AND m.kind IN ('report', 'reminder')
  WHEN m.event_key GLOB '${CONVERSATION_MAIL_PREFIX}*' THEN
    ${keyed(CONVERSATION_MAIL_PREFIX)}
    AND s.is_primary_lead = 0 AND m.kind IN ('report', 'reminder')
  ELSE m.kind = 'reminder' AND (m.event_key IS NULL OR m.event_key GLOB 'direct:*') END`;
const UNREAD_CHATS = `SELECT m.recipient_session_id AS id FROM agent_mail AS m INDEXED BY agent_mail_unread
  JOIN sessions AS s ON s.id = m.recipient_session_id
  WHERE m.recipient_session_id > ? AND ${ELIGIBLE} AND ${WAKEABLE}
  GROUP BY m.recipient_session_id ORDER BY m.recipient_session_id LIMIT ${RECOVERY_PAGE}`;
const UNREAD = `SELECT m.id, m.kind, m.body, m.body_hash AS bodyHash, m.sender_session_id AS senderSessionId, sender.agent_name AS sender,
    r.ended_at AS runEndedAt
  FROM agent_mail AS m JOIN sessions AS s ON s.id = m.recipient_session_id
  LEFT JOIN sessions AS sender ON sender.id = m.sender_session_id
  LEFT JOIN step_dispatches AS d ON d.id = sender.dispatch_id
  LEFT JOIN runs AS r ON r.id = coalesce(m.run_id, d.run_id)
  WHERE m.recipient_session_id = ? AND ${ELIGIBLE} AND ${WAKEABLE} ORDER BY m.id LIMIT ${MAIL_PER_WAKE}`;
const MARK_READ = 'UPDATE agent_mail SET read_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND read_at IS NULL';
const CLAIM = `UPDATE agent_mail AS m SET wake_turn_id = ?1
  FROM turns AS t JOIN sessions AS s ON s.id = t.session_id
  WHERE t.id = ?1 AND t.source = 'system' AND t.state = 'queued' AND m.recipient_session_id = s.id
    AND m.id IN (SELECT value FROM json_each(?2)) AND ${ELIGIBLE} AND ${WAKEABLE}`;
const MOVE_CLAIMS = 'UPDATE agent_mail SET wake_turn_id = ? WHERE wake_turn_id IN (SELECT value FROM json_each(?))';
const ACKNOWLEDGE = 'UPDATE agent_mail SET read_at = ? WHERE wake_turn_id = ? AND read_at IS NULL';
const RELEASE = 'UPDATE agent_mail SET wake_turn_id = NULL WHERE wake_turn_id = ? AND read_at IS NULL';
const WOKE = 'UPDATE sessions SET wake_failures = 0 WHERE id = ?';
const WAKE_FAILED = 'UPDATE sessions SET wake_failures = wake_failures + 1 WHERE id = ?';

class WakeRefused extends Error {}

type Writes = Pick<SqlConnection, 'prepare'>;

/** Claims unread mail `mailIds` for wake turn `turnId`, inside the transaction that queues it. */
export function claimWakeMail(conn: Writes, turnId: number, mailIds: readonly number[]): void {
  if (!mailIds.length) return;
  if (mailIds.length > MAIL_PER_WAKE || Number(conn.prepare(CLAIM).run(turnId, JSON.stringify(mailIds)).changes) !== mailIds.length) {
    throw new WakeRefused('Wake mail or recipient changed');
  }
}

/** Turns `from` are being folded into turn `into`: their claims go with them, before those turns are deleted. */
export function moveWakeClaims(conn: Writes, from: readonly number[], into: number): void {
  conn.prepare(MOVE_CLAIMS).run(into, JSON.stringify(from));
}

/** Turn `turnId` ended, inside the transaction that ends it: cleanly (at `readAt`), the mail it claimed is read; otherwise (null) the claim is dropped. */
export function settleWakeClaims(conn: Writes, turnId: number, readAt: number | null): void {
  if (readAt !== null) conn.prepare(ACKNOWLEDGE).run(readAt, turnId);
  else conn.prepare(RELEASE).run(turnId);
}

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
const mailBody = ({ body, bodyHash }: { body: string; bodyHash: string | null }, blobs: Pick<BlobStore, 'read'>): string =>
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
  private recovered = false;
  private readonly unsubscribe: (() => void) | undefined;

  constructor(
    private readonly conn: SqlConnection & Partial<Pick<ReturnType<typeof openProjectDatabase>, 'onChange'>>,
    private readonly target: WakeTarget,
    /** Where a large mail body is kept. */
    private readonly blobs: Pick<BlobStore, 'read'>,
    /** Runs a queued wake later, after the current work: one wake then serves every note that arrived meanwhile. */
    private readonly defer: (run: () => void) => void = (run) => setImmediate(run),
    private readonly now: () => number = Date.now,
  ) {
    this.unsubscribe = conn.onChange?.(({ table, entityId }) => {
      if (table === 'agent_mail' && typeof entityId === 'string') this.notify(entityId);
    });
  }

  /**
   * Ends all wakes: none queued runs, and one in flight touches the database no more. Call it before closing SQLite.
   * Mail not yet marked read stays unread, so the next engine wake delivers it.
   */
  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.queued.clear();
  }

  /** Whether chat `sessionId` has a wake under way, from its claim until its turn's end has acknowledged it: no handover may start meanwhile. */
  isDelivering(sessionId: string): boolean {
    return this.delivering.has(sessionId);
  }

  /** Once, after a restart, when runners can start: queues a wake for every open chat still holding unread mail, a page at a time. */
  recover(): void {
    if (this.recovered || !this.isOpen()) return;
    this.recovered = true;
    let after = '';
    for (;;) {
      const page = this.conn.prepare(UNREAD_CHATS).all(after) as unknown as { id: string }[];
      for (const { id } of page) this.notify(id);
      const last = page.at(-1);
      if (!last || page.length < RECOVERY_PAGE) return;
      after = last.id;
    }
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
    if (this.delivering.has(sessionId) || this.target.busy(sessionId)) return;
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

  /** Delivers `notes` as one turn, which marks them read as it finishes; false when it was interrupted, failed, or the scheduler or database closed meanwhile. */
  private async deliverNotes(sessionId: string, notes: readonly Note[]): Promise<boolean> {
    this.delivering.add(sessionId);
    try {
      // An interrupted wake (the owner steered or stopped it) is no failure: its mail stays unread, delivered again at the next turn end.
      const outcome = await this.target.deliver(sessionId, compose(notes, this.blobs), notes.map((note) => note.id));
      if (outcome === 'interrupted' || !this.isOpen()) return false;
      this.conn.prepare(WOKE).run(sessionId);
      return true;
    } catch (error) {
      if (error instanceof WakeRefused || !this.isOpen() || isClosedDbError(error)) return false;
      // Counted, not retried now: the next mail or turn end tries again, until the limit parks the session.
      this.conn.prepare(WAKE_FAILED).run(sessionId);
      return false;
    } finally {
      this.delivering.delete(sessionId);
    }
  }
}
