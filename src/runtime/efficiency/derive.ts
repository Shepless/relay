import type { FindingKind } from '../../shared/findingKinds';
import type { TryOutcome } from '../../shared/contracts/efficiency';
import { timesOf, type LogEvent } from '../core/sliceLog';

const MINUTE = 60_000;

export interface DerivedTry {
  n: number;
  startedAt: number;
  endedAt: number;
  /** How it ended, from the reason of the next build start; none for the last try unless the slice merged. */
  outcome: TryOutcome | null;
}
export interface DerivedFinding {
  try: number;
  kind: FindingKind | null;
  text: string;
}
export interface Derived {
  tries: DerivedTry[];
  retries: number;
  stepMinutes: { build: number; test: number; review: number; merge: number };
  minutes: number;
  heldMinutes: number;
  findings: DerivedFinding[];
}

/** A try starts when a builder is given the work (the rule behind `triesOf().builds`). */
const buildStarts = (events: readonly LogEvent[]): LogEvent<'agent_started'>[] => events.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');

function outcomeBefore(reason: string | undefined): TryOutcome {
  if (reason === 'review' || reason === 'small') {
    return 'sent_back';
  }
  return reason === 'tests' ? 'failed_tests' : 'again';
}

/** What a slice's log says about its tries, time and findings. `now` closes a state still open. */
export function deriveUsage(events: readonly LogEvent[], now: number): Derived {
  const starts = buildStarts(events);
  const times = timesOf(events, now);
  const merged = times.mergedAt !== null;
  const end = times.mergedAt ?? now;
  const tries = starts.map((start, i): DerivedTry => {
    const next = starts[i + 1];
    return {
      n: i + 1,
      startedAt: start.at,
      endedAt: next ? next.at : end,
      outcome: next ? outcomeBefore(next.data.reason) : merged ? 'merged' : null,
    };
  });
  const stepMinutes = { build: times.building / MINUTE, test: times.testing / MINUTE, review: times.checking / MINUTE, merge: times.merging / MINUTE };
  const findings = events.flatMap((event) => {
    if (event.kind !== 'verdict') {
      return [];
    }
    const n = Math.max(1, starts.filter((start) => start.seq < event.seq).length);
    return event.data.findings.map((finding): DerivedFinding => ({ try: n, kind: finding.kind ?? null, text: finding.text }));
  });
  return {
    tries,
    retries: Math.max(0, starts.length - 1),
    stepMinutes,
    minutes: stepMinutes.build + stepMinutes.test + stepMinutes.review + stepMinutes.merge,
    heldMinutes: times.held / MINUTE,
    findings,
  };
}
