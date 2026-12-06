import type { SliceState, SliceView } from '../../shared/contracts/slices';
import { approvedOf, heldOf, proofOf, reviewOf, stateOf, triesOf } from './sliceLogFacts';
import { nowSaid, progressOf } from './sliceLogSaid';
import { shownAs, timesOf, type Times } from './sliceLogTimes';
import type { LogEvent } from './sliceLogTypes';

type Lengths = Exclude<keyof Times, 'startedAt' | 'mergedAt'>;

/**
 * A slice's times with no clock in them: the lengths of every part that has ended (`closed`), and for each part still
 * going (a state being worked in, a hold, a wait), when it began (`open`). `timesAt` gives `timesOf` at any moment.
 */
export interface RawTimes {
  closed: Times;
  open: Partial<Record<Lengths, number>>;
}

/** Where a slice stands, as its event list says, with nothing in it that depends on the clock or on another table. */
export interface SliceSummary {
  state: SliceState;
  reason: string | null;
  approved: boolean;
  view: Omit<NonNullable<SliceView['core']>, 'times'>;
  /** The end of the output of its last failed run of the tests. */
  output: string | null;
  times: RawTimes;
  /** The backup of the owner's data taken just before its merge (Revert offers it back): absent when none was. */
  backup?: Backup;
}

/** A backup of the owner's data, as a slice's event list has it. */
export interface Backup {
  id: string;
  at: number;
}

/**
 * The summary of a slice from its event list (undefined for one still Planned, which the pipeline does not show). It is
 * kept on the slice's row and only rewritten when the row's `log_seq` is behind its list: so any change to what this
 * returns (its shape, or the words of anything it calls) ships with a migration `UPDATE slices SET log_seq = 0`, after
 * which the start-up heal (`SliceLog.heal`) writes every row again.
 */
export function summaryOf(events: readonly LogEvent[]): SliceSummary | undefined {
  const shown = shownAs(events);
  if (!shown) {
    return undefined;
  }
  const backup = backupIn(events);
  const failedTest = events.filter((event) => event.kind === 'test' && event.data.exit !== 0 && !event.data.none).at(-1);
  return {
    ...shown,
    approved: approvedOf(events),
    view: { state: stateOf(events), held: heldOf(events), line: progressOf(events), tries: triesOf(events), proof: proofOf(events), review: reviewOf(events), now: nowSaid(events) },
    output: failedTest?.kind === 'test' ? (failedTest.data.tail ?? null) : null,
    times: rawTimesOf(events),
    ...(backup ? { backup } : {}),
  };
}

/** The latest backup on a slice's event list, the one rule for it (its summary keeps it; `backupOf` reads it). */
export function backupIn(events: readonly LogEvent[]): Backup | undefined {
  return events.filter((event): event is LogEvent<'backup'> => event.kind === 'backup').at(-1)?.data;
}

/**
 * `timesOf` with the clock taken out. Each part still going adds `max(0, now - since)` to its own length, and nothing
 * else depends on `now`; so `timesOf` at minus infinity is what has ended, and the difference at a moment after every
 * event says when each part still going began. The one rule for times stays `timesOf`.
 */
export function rawTimesOf(events: readonly LogEvent[]): RawTimes {
  const closed = timesOf(events, -Infinity);
  // (after the latest of them, not the last: the wall clock an event is stamped with can step back)
  const after = events.reduce((latest, event) => Math.max(latest, event.at), events[0]?.at ?? 0) + 1;
  const ahead = timesOf(events, after);
  const open: RawTimes['open'] = {};
  for (const key of LENGTHS) {
    const more = ahead[key] - closed[key];
    if (more > 0) {
      open[key] = after - more;
    }
  }
  return { closed, open };
}

/** A slice's times at a moment, from its raw times: equal to `timesOf(events, now)`. */
export function timesAt(raw: RawTimes, now: number): Times {
  const times = { ...raw.closed };
  for (const key of LENGTHS) {
    const since = raw.open[key];
    if (since !== undefined) {
      times[key] += Math.max(0, now - since);
    }
  }
  return times;
}

const LENGTHS: readonly Lengths[] = ['building', 'testing', 'checking', 'merging', 'held', 'waitingMerge', 'waitingTests'];
