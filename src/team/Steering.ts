import { textStats, traceEvent } from '../trace/Trace';

/**
 * Mid-flight steering: notes the user sends to work that is already running. A note waits
 * here until the work reaches its next turn boundary (a review loop's next round, a
 * workflow's next stage, a hand-off's child turn, or the end of the chat's own turn), never
 * mid-tool-call, and goes to the agent as a `<steering-note>` block. The run journal gets a
 * `steer` event with the note's size and fingerprint only, never its text.
 */

export type SteerMode = 'nudge' | 'interrupt';

/** Who a note is for: any of a chat, a run (ledger) or an agent session. */
export interface SteerTarget {
  chatId?: string;
  runId?: string;
  sessionId?: string;
}

interface QueuedNote extends SteerTarget {
  note: string;
  mode: SteerMode;
  at: number;
}

/** A queued note is dropped after this long unread (a chat that was closed for good). */
const NOTE_MAX_AGE_MS = 6 * 3600_000;

/** At most this many characters of one note reach an agent. */
const NOTE_MAX_CHARS = 4000;

function matches(n: QueuedNote, t: SteerTarget): boolean {
  return (!!t.chatId && n.chatId === t.chatId) || (!!t.runId && n.runId === t.runId) || (!!t.sessionId && n.sessionId === t.sessionId);
}

/** The block an agent is sent for these notes (empty when there are none). */
export function formatSteeringNotes(notes: string[]): string {
  const kept = notes.map(n => n.trim()).filter(Boolean)
    .map(n => (n.length > NOTE_MAX_CHARS ? `${n.slice(0, NOTE_MAX_CHARS)}…` : n));
  if (!kept.length) { return ''; }
  const body = kept.length === 1 ? kept[0] : kept.map((n, i) => `${i + 1}. ${n}`).join('\n\n');
  return `<steering-note>\nThe user sent this while you were working. Take it into account from now on; it changes or adds to your task:\n\n${body}\n</steering-note>\n\n`;
}

export class SteeringMailbox {
  private notes: QueuedNote[] = [];

  /** Queue a note for the target's next turn boundary. False when the note is empty or has no target. */
  enqueue(target: SteerTarget, note: string, mode: SteerMode = 'nudge'): boolean {
    const text = note.trim();
    if (!text || (!target.chatId && !target.runId && !target.sessionId)) { return false; }
    this.prune();
    this.notes.push({ ...target, note: text, mode, at: Date.now() });
    traceEvent('steer', {
      mode, target: target.chatId ? 'chat' : target.runId ? 'run' : 'session',
      chatId: target.chatId, runId: target.runId, sessionId: target.sessionId, ...textStats(text),
    });
    return true;
  }

  /** Whether a note is waiting for any of the target's keys. */
  has(target: SteerTarget): boolean {
    this.prune();
    return this.notes.some(n => matches(n, target));
  }

  /**
   * Take every note waiting for any of the target's keys, formatted as one `<steering-note>`
   * block ('' when none). `at` names the boundary it was delivered at, for the journal.
   */
  takeFor(target: SteerTarget, at = 'turn'): string {
    this.prune();
    const taken = this.notes.filter(n => matches(n, target));
    if (!taken.length) { return ''; }
    this.notes = this.notes.filter(n => !taken.includes(n));
    const block = formatSteeringNotes(taken.map(n => n.note));
    traceEvent('steer.delivered', { at, notes: taken.length, chatId: target.chatId, runId: target.runId, sessionId: target.sessionId, ...textStats(block) });
    return block;
  }

  /** Drop waiting notes with this text for the target (an Interrupt sends it itself). Returns how many. */
  drop(target: SteerTarget, note: string): number {
    const text = note.trim();
    const before = this.notes.length;
    this.notes = this.notes.filter(n => !(matches(n, target) && n.note === text));
    return before - this.notes.length;
  }

  private prune(): void {
    const now = Date.now();
    this.notes = this.notes.filter(n => now - n.at < NOTE_MAX_AGE_MS);
  }
}
