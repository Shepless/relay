import type { RpcOutput, SliceStatus } from '@relay-v3/contract';
import { Fragment } from 'react';
import { cn } from '../ui/cn';

/**
 * A slice's latest run as a horizontal track: one column per step it has reached, each with how it stands (done,
 * running, held, failed, still to come) and how long it took, read from the slice's runs.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type Step = Detail['steps'][number];
export type Run = RpcOutput<'pipeline.runs'>['runs'][number];
type Mark = 'done' | 'active' | 'held' | 'failed' | 'pending';

const MARK_OF: Readonly<Record<string, Mark>> = {
  succeeded: 'done', passed: 'done', completed: 'done', approved: 'done', approved_with_fixes: 'done',
  running: 'active',
  waiting: 'held', held: 'held', awaiting_gate: 'held', needs_decision: 'held',
  failed: 'failed', error: 'failed', stopped: 'failed', interrupted: 'failed', changes: 'failed', cancelled: 'failed',
};

const ICON: Readonly<Record<Mark, { readonly glyph: string; readonly word: string; readonly tone: string }>> = {
  done: { glyph: '✓', word: 'Done', tone: 'bg-success/18 text-success' },
  active: { glyph: '●', word: 'Running', tone: 'border-[1.5px] border-primary text-primary ring-4 ring-primary/14 motion-safe:animate-pulse' },
  held: { glyph: '!', word: 'Held', tone: 'bg-warning/18 text-warning' },
  failed: { glyph: '×', word: 'Failed', tone: 'bg-destructive/18 text-destructive' },
  pending: { glyph: '', word: 'Not reached', tone: 'border-[1.5px] border-muted-foreground/50' },
};

/** A span of time in its largest whole unit: `40s`, `4m`, `2h`, `3d`. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** How a step stands: a running step of a stopped slice has failed there; of one that waits (held, at its gate, or between retries), is held. */
function markOf(step: Step, status: SliceStatus): Mark {
  const mark = MARK_OF[step.status] ?? 'pending';
  if (mark !== 'active') return mark;
  if (status.kind === 'stopped') return 'failed';
  return status.kind === 'building' ? mark : 'held';
}

/** The step's time, from its newest run: how long it took, how long it has run, or how long it has waited. */
function timing(mark: Mark, run: Run | undefined, now: number): string {
  if (mark === 'pending') return '';
  if (run === undefined) return mark === 'held' ? 'held' : '';
  const took = duration((run.endedAt ?? now) - run.startedAt);
  return mark === 'held' ? `waiting ${took}` : mark === 'active' || run.endedAt !== null ? took : '';
}

interface SliceStepTrackProps {
  readonly detail: Detail;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  /** The slice's runs, newest first, or null while they are read. */
  readonly runs: readonly Run[] | null;
}

export function SliceStepTrack({ detail, status, runs }: SliceStepTrackProps) {
  // a repair step is drawn only once it has run
  const steps = detail.steps.map((step) => ({ step, mark: markOf(step, status) })).filter(({ step, mark }) => !(step.type === 'repair' && mark === 'pending'));
  if (steps.length === 0) return null;
  const now = Date.now();
  const newestRun = new Map<string | null, Run>();
  for (const run of runs ?? []) if (!newestRun.has(run.step)) newestRun.set(run.step, run); // runs come newest first
  return (
    <ol aria-label="Steps" className="flex shrink-0 items-start overflow-x-auto border-b border-border px-4 py-3">
      {steps.map(({ step, mark }, at) => (
        <Fragment key={step.name}>
          {at > 0 && <li aria-hidden className={cn('mt-[10px] h-[1.5px] min-w-4 flex-1', steps[at - 1]?.mark === 'done' ? 'bg-success' : 'bg-border')} />}
          <li data-step={step.name} data-mark={mark} className="flex min-w-14 shrink-0 flex-col items-center gap-1 text-center">
            <span role="img" aria-label={ICON[mark].word} className={cn('flex size-[21px] items-center justify-center rounded-full text-[11px] font-semibold', ICON[mark].tone)}>
              {ICON[mark].glyph}
            </span>
            <span className="text-[11.5px] font-medium">{step.name}</span>
            <span className="font-mono text-[10.5px] text-muted-foreground">{timing(mark, newestRun.get(step.name), now)}</span>
          </li>
        </Fragment>
      ))}
    </ol>
  );
}
