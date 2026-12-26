// What the owner is told of a slice or release, as `notify.event`s: ids are stable per occurrence so the server's dedupe
// drops a repeat, and nothing here knows a URL (the server turns `route` and `sliceId` into the page a tap opens).
import type { SliceId } from '@relay-v3/contract';
import type { ReleaseRow } from '../release/store';
import type { NotifyEvent } from '../views/chat-writes';

/** What the slice's last drive left, as read from its row. */
export interface SliceOutcome {
  readonly sliceId: string;
  readonly title: string;
  readonly code: string | null;
  readonly message: string | null;
  readonly holdSince: number | null;
  readonly runId: string | null;
}

const BODY_CHARS = 300;
/** Holds that wait on the owner's answer rather than report a fault. */
const QUESTION_HOLDS: ReadonlySet<string | null> = new Set(['waiting_owner', 'needs_decision']);

// Slice events carry no session: they open /work, so an open Lead chat (the server's watched-session suppression) must not swallow them.

/** Names one hold or completion of a slice, so it is told and mailed once. */
export function sliceEventKey(row: SliceOutcome, outcome: 'completed' | 'held'): string {
  return outcome === 'completed' ? `slice-completed:${row.sliceId}:${row.runId ?? ''}` : `slice-held:${row.sliceId}:${row.code}:${row.holdSince ?? 0}`;
}

/** The event for a slice that was just held; null for the owner's own stop, which is no news to them. */
export function sliceHeldEvent(row: SliceOutcome): NotifyEvent | null {
  if (row.code === 'stopped') return null;
  const event = row.code === 'quota' ? 'usageLimit' : QUESTION_HOLDS.has(row.code) ? 'questions' : 'failures';
  return {
    event, eventId: sliceEventKey(row, 'held'), sessionId: null,
    title: row.title, body: (row.message ?? row.code ?? 'held').slice(0, BODY_CHARS), route: 'work', sliceId: row.sliceId as SliceId,
  };
}

export function sliceCompletedEvent(row: SliceOutcome): NotifyEvent {
  return {
    event: 'sliceCompleted', eventId: sliceEventKey(row, 'completed'), sessionId: null,
    title: row.title, body: 'Slice completed', route: 'work', sliceId: row.sliceId as SliceId,
  };
}

const releaseName = (release: ReleaseRow): string => `Release ${release.version ?? release.idempotencyKey}`;

/** A release now waits at its gate for the owner's go (`releaseReady`) or was held after its retries (`failures`). */
export function releaseStateEvent(release: ReleaseRow, held: boolean, at: number): NotifyEvent {
  return {
    event: held ? 'failures' : 'releaseReady', eventId: `release-${held ? 'held' : 'ready'}:${release.id}:${at}`, sessionId: null,
    title: releaseName(release), body: held ? 'The release is held and needs you' : 'Ready for your go', route: 'releases',
  };
}

export function milestoneReleasedEvent(release: ReleaseRow): NotifyEvent {
  return {
    event: 'milestoneReleased', eventId: `release-released:${release.id}`, sessionId: null,
    title: releaseName(release), body: 'The milestone is released', route: 'releases',
  };
}
