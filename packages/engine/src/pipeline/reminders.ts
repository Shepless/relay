// Durable reminders (`chat_reminders`): one-shot (`at` / `afterSeconds`) and 5-field UTC `cron` reminders that wake
// their owning chat via `agent_mail` (`kind: 'reminder'`) and `WakeScheduler`. Each firing commits the mail and the
// one-shot completion (or cron advance to the next future slot strictly after `now`) in one transaction, so a crash
// never drops or duplicates a delivery and offline cron slots catch up at most once. The timer is unref'd and capped
// at 60 s; the connection's `onChange` feed on `chat_reminders` re-arms it whenever reminders change. Finished rows are
// pruned by age and count as each one finishes, so the history stays bounded.
import { nextCronRun, parseCron } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { captureMail, keepMail } from './mail';

interface ReminderItem {
  readonly reminderId: string;
  readonly sessionId: string;
  readonly note: string;
  readonly cron: string | null;
  readonly dueAt: number | null;
  readonly enabled: boolean;
  readonly fireCount: number;
  readonly lastFiredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A reminder with the title of the chat that owns it. */
interface ScheduledReminder extends ReminderItem {
  readonly sessionTitle: string;
}

interface ReminderSetInput {
  readonly note: string;
  readonly at?: string;
  readonly afterSeconds?: number;
  readonly cron?: string;
}

/** The connection's committed-change feed (`Connection.onChange`); `SqlConnection` alone does not carry it. */
interface ChangeBus {
  onChange(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void;
}

interface ReminderEngineOptions {
  readonly conn: SqlConnection;
  readonly blobs?: Pick<BlobStore, 'put'>;
  readonly onMail?: (sessionId: string) => void;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
}

interface Row {
  readonly id: string;
  readonly sessionId: string;
  readonly note: string;
  readonly cronExpr: string | null;
  readonly dueAt: number | null;
  readonly enabled: number;
  readonly fireCount: number;
  readonly lastFiredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface DueRow {
  readonly primaryLead: number;
  readonly id: string;
  readonly sessionId: string;
  readonly note: string;
  readonly cronExpr: string | null;
  readonly dueAt: number | null;
  readonly enabled: number;
  readonly endedAt: number | null;
}

const MAX_NOTE_CHARS = 4_000;
const MAX_TIMER_MS = 60_000;
const FINISHED_MAX_AGE_MS = 30 * 86_400_000;
const FINISHED_MAX_COUNT = 25;
const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

const COLS = `id, session_id AS sessionId, note, cron_expr AS cronExpr, due_at AS dueAt, enabled,
  fire_count AS fireCount, last_fired_at AS lastFiredAt, created_at AS createdAt, updated_at AS updatedAt`;
const ONE_ITEM = `SELECT ${COLS} FROM chat_reminders WHERE id = ?`;
const LIST_ALL = `SELECT ${COLS} FROM chat_reminders ORDER BY enabled DESC, due_at IS NULL, due_at ASC, id ASC`;
const LIST_ACTIVE = `SELECT ${COLS} FROM chat_reminders WHERE enabled = 1 AND due_at IS NOT NULL ORDER BY due_at ASC, id ASC`;
const LIST_SESSION_ALL = `SELECT ${COLS} FROM chat_reminders WHERE session_id = ? ORDER BY enabled DESC, due_at IS NULL, due_at ASC, id ASC`;
const LIST_SESSION_ACTIVE = `SELECT ${COLS} FROM chat_reminders WHERE session_id = ? AND enabled = 1 ORDER BY due_at ASC, id ASC`;
/** The most pending, and the most finished, reminders the schedules screen lists. */
const SCHEDULED_PENDING_MAX = 100;
const SCHEDULED_DONE_MAX = 10;
const TITLED = `SELECT r.id, r.session_id AS sessionId, r.note, r.cron_expr AS cronExpr, r.due_at AS dueAt, r.enabled,
  r.fire_count AS fireCount, r.last_fired_at AS lastFiredAt, r.created_at AS createdAt, r.updated_at AS updatedAt,
  coalesce(s.title, '') AS sessionTitle FROM chat_reminders r LEFT JOIN sessions s ON s.id = r.session_id`;
const SCHEDULED_PENDING = `${TITLED} WHERE r.enabled = 1 AND r.due_at IS NOT NULL ORDER BY r.due_at ASC, r.id ASC LIMIT ${SCHEDULED_PENDING_MAX}`;
// Most recently finished first; retention keeps the finished history small enough to sort.
const SCHEDULED_DONE = `${TITLED} WHERE r.enabled = 0 ORDER BY r.updated_at DESC, r.rowid DESC LIMIT ${SCHEDULED_DONE_MAX}`;
// Predicates match `chat_reminders_due` exactly so due and next-schedule queries never scan.
const ACTIVE = 'FROM chat_reminders WHERE enabled = 1 AND due_at IS NOT NULL';
const DUE = `SELECT id ${ACTIVE} AND due_at <= ? ORDER BY due_at ASC, id ASC`;
const NEXT_DUE = `SELECT due_at AS dueAt ${ACTIVE} ORDER BY due_at ASC, id ASC LIMIT 1`;
const NEXT_AFTER = `SELECT due_at AS dueAt ${ACTIVE} AND due_at > ? ORDER BY due_at ASC, id ASC LIMIT 1`;
const ONE_WITH_SESSION = `SELECT r.id, r.session_id AS sessionId, r.note, r.cron_expr AS cronExpr, r.due_at AS dueAt, r.enabled,
  s.is_primary_lead AS primaryLead, s.ended_at AS endedAt FROM chat_reminders r LEFT JOIN sessions s ON s.id = r.session_id WHERE r.id = ?`;
const OWNER = 'SELECT session_id AS sessionId FROM chat_reminders WHERE id = ?';
const SESSION_OPEN = 'SELECT ended_at AS endedAt FROM sessions WHERE id = ?';
const INSERT = `INSERT INTO chat_reminders (id, session_id, note, cron_expr, due_at, enabled, fire_count, created_at, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?5, 1, 0, ?6, ?6)`;
const DISABLE = 'UPDATE chat_reminders SET enabled = 0, due_at = NULL, updated_at = ?2 WHERE id = ?1';
const COMPLETE_ONE_SHOT = 'UPDATE chat_reminders SET enabled = 0, due_at = NULL, fire_count = fire_count + 1, last_fired_at = ?2, updated_at = ?2 WHERE id = ?1';
const ADVANCE_CRON = 'UPDATE chat_reminders SET due_at = ?2, fire_count = fire_count + 1, last_fired_at = ?3, updated_at = ?3 WHERE id = ?1';
const REMOVE = 'DELETE FROM chat_reminders WHERE id = ?';
// A finished row's `updated_at` is when it finished.
const PRUNE_FINISHED = `DELETE FROM chat_reminders WHERE enabled = 0 AND (updated_at < ?1 OR id NOT IN (
  SELECT id FROM chat_reminders WHERE enabled = 0 ORDER BY updated_at DESC, rowid DESC LIMIT ${FINISHED_MAX_COUNT}))`;
const CLEAR_SENT = 'DELETE FROM chat_reminders WHERE enabled = 0 RETURNING id';
const CLEAR_SESSION_SENT = 'DELETE FROM chat_reminders WHERE session_id = ? AND enabled = 0 RETURNING id';

const itemOf = (row: Row): ReminderItem => ({
  reminderId: row.id, sessionId: row.sessionId, note: row.note, cron: row.cronExpr, dueAt: row.dueAt,
  enabled: row.enabled === 1, fireCount: row.fireCount, lastFiredAt: row.lastFiredAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
});

function noteOf(raw: string): string {
  const note = raw.trim();
  if (note === '') throw new Error('note must not be blank');
  if (note.length > MAX_NOTE_CHARS) throw new Error(`note must be at most ${MAX_NOTE_CHARS} characters`);
  return note;
}

function validCalendarParts(match: RegExpExecArray): boolean {
  const [year, month, day, hour, minute, second] = [match[1], match[2], match[3], match[4], match[5], match[6] ?? '0'].map(Number);
  const probe = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
  const sameDate = probe.getUTCFullYear() === year && probe.getUTCMonth() === month! - 1 && probe.getUTCDate() === day;
  const sameTime = probe.getUTCHours() === hour && probe.getUTCMinutes() === minute && probe.getUTCSeconds() === second;
  if (!sameDate || !sameTime) return false;
  if (match[7] === 'Z') return true;
  return Number(match[9]) <= 23 && Number(match[10]) <= 59;
}

function parseIsoFuture(raw: string, now: number): number {
  const trimmed = raw.trim();
  const match = ISO_WITH_OFFSET.exec(trimmed);
  if (!match || !validCalendarParts(match)) {
    throw new Error(`Invalid ISO-8601 timestamp "${raw}": use a valid date-time with timezone offset (e.g. "2026-12-21T15:00:00Z")`);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ISO-8601 timestamp "${raw}"`);
  if (ms <= now) throw new Error(`Reminder time "${raw}" must be in the future`);
  return ms;
}

function scheduleOf(input: ReminderSetInput, now: number): { dueAt: number; cronExpr: string | null } {
  const given = [input.at, input.afterSeconds, input.cron].filter((value) => value !== undefined).length;
  if (given !== 1) throw new Error('Give exactly one of at, afterSeconds or cron');
  if (input.at !== undefined) return { dueAt: parseIsoFuture(input.at, now), cronExpr: null };
  if (input.afterSeconds !== undefined) {
    if (!Number.isInteger(input.afterSeconds) || input.afterSeconds < 1) throw new Error('afterSeconds must be a positive integer');
    const dueAt = now + input.afterSeconds * 1_000;
    if (!Number.isSafeInteger(dueAt) || !Number.isFinite(new Date(dueAt).getTime())) throw new Error('afterSeconds is too large');
    return { dueAt, cronExpr: null };
  }
  const cronExpr = input.cron!.trim();
  const parsed = parseCron(cronExpr);
  if (!parsed.ok) throw new Error(`Invalid cron expression "${cronExpr}": ${parsed.error}`);
  return { dueAt: nextCronRun(parsed.schedule, now), cronExpr };
}

const timeoutSet = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export class ReminderEngine {
  private readonly conn: SqlConnection;
  private readonly now: () => number;
  private readonly logged = new Map<string, string>();
  private cancelTimer: (() => void) | null = null;
  private stopChanges: (() => void) | null = null;
  private started = false;
  private ticking = false;
  private closed = false;

  constructor(private readonly options: ReminderEngineOptions) {
    this.conn = options.conn;
    this.now = options.now ?? Date.now;
  }

  /** Creates a durable reminder for `sessionId` and returns immediately without waiting for `dueAt`. */
  set(sessionId: string, input: ReminderSetInput): ReminderItem {
    const at = this.now();
    const note = noteOf(input.note);
    const { dueAt, cronExpr } = scheduleOf(input, at);
    const session = this.conn.prepare(SESSION_OPEN).get(sessionId) as { endedAt: number | null } | undefined;
    if (!session || session.endedAt !== null) throw new Error(`Session ${sessionId} is not open`);
    const id = randomUUID();
    this.conn.transaction(() => {
      this.conn.prepare(INSERT).run(id, sessionId, note, cronExpr, dueAt, at);
      this.conn.changed('chat_reminders', id);
    });
    return itemOf(this.conn.prepare(ONE_ITEM).get(id) as unknown as Row);
  }

  /** Lists reminders for `sessionId` (or all sessions when `sessionId` is null, for Lead). */
  list(sessionId: string | null, options: { includeFired?: boolean } = {}): ReminderItem[] {
    const includeFired = options.includeFired === true;
    const rows = sessionId === null
      ? this.conn.prepare(includeFired ? LIST_ALL : LIST_ACTIVE).all()
      : this.conn.prepare(includeFired ? LIST_SESSION_ALL : LIST_SESSION_ACTIVE).all(sessionId);
    return (rows as unknown as Row[]).map(itemOf);
  }

  /** Pending reminders (soonest first), then the most recently created finished ones, each with its chat's title; both bounded. */
  scheduled(): ScheduledReminder[] {
    const rows = [SCHEDULED_PENDING, SCHEDULED_DONE].flatMap((sql) => this.conn.prepare(sql).all() as unknown as (Row & { sessionTitle: string })[]);
    return rows.map((row) => ({ ...itemOf(row), sessionTitle: row.sessionTitle }));
  }

  /** Cancels and deletes `reminderId`; non-null `sessionId` restricts deletion to that session's own reminders. */
  cancel(reminderId: string, sessionId: string | null): { reminderId: string; cancelled: true } {
    this.conn.transaction(() => {
      const owner = this.conn.prepare(OWNER).get(reminderId) as { sessionId: string } | undefined;
      if (!owner) throw new Error(`No reminder ${reminderId}`);
      if (sessionId !== null && owner.sessionId !== sessionId) throw new Error(`Reminder ${reminderId} belongs to another chat`);
      this.conn.prepare(REMOVE).run(reminderId);
      this.conn.changed('chat_reminders', reminderId);
    });
    this.logged.delete(reminderId);
    return { reminderId, cancelled: true };
  }

  /** Deletes finished reminders; non-null `sessionId` restricts deletion to that session's own. */
  clearSent(sessionId: string | null): { removed: number } {
    const removed = this.conn.transaction(() => {
      const rows = (sessionId === null ? this.conn.prepare(CLEAR_SENT).all() : this.conn.prepare(CLEAR_SESSION_SENT).all(sessionId)) as { id: string }[];
      for (const { id } of rows) this.conn.changed('chat_reminders', id);
      return rows.length;
    });
    return { removed };
  }

  /** Earliest active reminder due timestamp (epoch ms), or null when none are active. */
  nextScheduleAt(): number | null {
    if (!this.conn.db.isOpen) return null;
    const row = this.conn.prepare(NEXT_DUE).get() as { dueAt: number } | undefined;
    return row?.dueAt ?? null;
  }

  /** Starts watching `chat_reminders` on `bus`, catches up any due reminders once, and arms the timer. */
  start(bus: ChangeBus): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.stopChanges = bus.onChange((change) => {
      if (change.table === 'chat_reminders' && !this.ticking) this.arm();
    });
    this.tick();
  }

  /** Fires every currently due reminder atomically (catching up missed cron slots at most once) and re-arms the timer. */
  tick(): number {
    if (this.closed || !this.conn.db.isOpen) return 0;
    const at = this.now();
    this.ticking = true;
    const notified = new Set<string>();
    let fired = 0;
    try {
      const due = this.conn.prepare(DUE).all(at) as { id: string }[];
      for (const { id } of due) {
        const sessionId = this.attempt(id, at);
        if (sessionId === null) continue;
        notified.add(sessionId);
        fired += 1;
      }
    } finally {
      this.ticking = false;
      this.arm(at);
    }
    for (const sessionId of notified) this.options.onMail?.(sessionId);
    return fired;
  }

  /** Stops the timer and change listener; reminders remain persisted in `chat_reminders`. */
  close(): void {
    this.closed = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.stopChanges?.();
    this.stopChanges = null;
  }

  private attempt(id: string, at: number): string | null {
    try {
      const sessionId = this.fireOne(id, at);
      this.logged.delete(id);
      return sessionId;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.logged.get(id) !== reason) {
        this.logged.set(id, reason);
        console.error(`relay-engine: reminder ${id} did not fire: ${reason}`);
      }
      return null;
    }
  }

  private fireOne(id: string, at: number): string | null {
    return this.conn.transaction(() => {
      const row = this.conn.prepare(ONE_WITH_SESSION).get(id) as unknown as DueRow | undefined;
      if (!row || row.enabled !== 1 || row.dueAt === null || row.dueAt > at) return null;
      if (row.endedAt !== null) {
        this.finish(DISABLE, id, at);
        return null;
      }
      if (row.cronExpr !== null) return this.fireCron(row, at);
      this.capture(row, row.note, at);
      this.finish(COMPLETE_ONE_SHOT, id, at);
      return row.sessionId;
    });
  }

  /** Ends `id` with `sql` and prunes old finished rows; runs inside the caller's transaction. */
  private finish(sql: string, id: string, at: number): void {
    this.conn.prepare(sql).run(id, at);
    this.conn.prepare(PRUNE_FINISHED).run(at - FINISHED_MAX_AGE_MS);
    this.conn.changed('chat_reminders', id);
  }

  private capture(row: DueRow, body: string, at: number): void {
    const mail = { eventKey: `${row.id}:${row.dueAt}`, to: row.sessionId, body, at };
    if (row.primaryLead) captureMail(this.conn, { kind: 'reminder.due', scope: 'lead' }, row.id, mail, this.options.blobs);
    else keepMail(this.conn, { ...mail, route: 'conversation' }, this.options.blobs);
  }

  private fireCron(row: DueRow, at: number): string | null {
    const parsed = parseCron(row.cronExpr ?? '');
    if (!parsed.ok) {
      this.finish(DISABLE, row.id, at);
      console.error(`relay-engine: disabled reminder ${row.id} with invalid cron: ${parsed.error}`);
      return null;
    }
    // Advance strictly past `at` (now), never `dueAt`, so offline missed slots catch up at most once.
    const nextDueAt = nextCronRun(parsed.schedule, at);
    this.capture(row, `${row.note} (recurring: ${row.cronExpr ?? ''} UTC)`, at);
    this.conn.prepare(ADVANCE_CRON).run(row.id, nextDueAt, at);
    this.conn.changed('chat_reminders', row.id);
    return row.sessionId;
  }

  private arm(attemptedThrough?: number): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.closed || !this.started || !this.conn.db.isOpen) return;
    // A failed transaction leaves its row due. Retry on the next scheduled tick or in 60s, never in a zero-delay loop.
    const now = this.now();
    const next = attemptedThrough !== undefined && this.logged.size > 0
      ? (this.conn.prepare(NEXT_AFTER).get(attemptedThrough) as { dueAt: number } | undefined)?.dueAt ?? now + MAX_TIMER_MS
      : this.nextScheduleAt();
    if (next === null) return;
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, next - now));
    this.cancelTimer = (this.options.setTimer ?? timeoutSet)(() => {
      this.cancelTimer = null;
      this.tick();
    }, delay);
  }
}
