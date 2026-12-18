import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { Chip } from './relay/Extras';
import { Icon, type IconName } from './relay/Icon';
import { RESERVED_STEP_NAMES, type RpcOutput, type SliceStatus } from '@relay-v3/contract';
import type { RunningAgent } from './lead-chat-state';
import { stepLabel } from './roadmap-card-model';
import { S1StepTrack } from './StepTrack';

/**
 * A slice's latest run as the shared `StepTrack`: its whole workflow in order, each step with how it stands (done,
 * running, held, failed, still to come). `duration` is the one way a span of time is said across the work screens.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type Step = Detail['steps'][number];
type Mark = 'done' | 'active' | 'held' | 'failed' | 'pending';
type TrackState = Parameters<typeof S1StepTrack>[0]['steps'][number]['state'];

const MARK_OF: Readonly<Record<string, Mark>> = {
  succeeded: 'done', passed: 'done', ok: 'done', done: 'done', completed: 'done', approved: 'done', approved_with_fixes: 'done',
  running: 'active', active: 'active', needs_user: 'held', timed_out: 'failed',
  waiting: 'held', held: 'held', awaiting_gate: 'held', needs_decision: 'held',
  failed: 'failed', error: 'failed', stopped: 'failed', interrupted: 'failed', changes: 'failed', cancelled: 'failed',
};

/** The track's own state names: a held step is the one waiting on the owner. */
const TRACK_STATE: Readonly<Record<Mark, TrackState>> = { done: 'done', active: 'active', held: 'needs_user', failed: 'failed', pending: 'pending' };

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

/**
 * A step that ran in a worker session, as the transcript slide-over shows an agent; null while none is opened or it
 * has no session (the slide-over is closed).
 */
export type TranscriptStep = Pick<Step, 'name' | 'agent' | 'status' | 'sessionId' | 'startedAt' | 'endedAt'>;
export type TranscriptAgent = RunningAgent & { readonly stepName?: string };
export function stepTranscriptOf(title: string, step: TranscriptStep | null): TranscriptAgent | null {
  if (step === null || step.sessionId == null) return null;
  const mark = MARK_OF[step.status];
  const state = mark === 'active' ? 'running' : mark === 'done' ? 'done' : 'failed';
  return { sessionId: step.sessionId, agent: step.agent ?? step.name, title, stepName: step.name, kind: 'worker', state, startedAt: step.startedAt ?? 0, endedAt: state === 'running' ? null : step.endedAt ?? null };
}

interface SliceStepTrackProps {
  readonly detail: Detail;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  readonly now: number;
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

function stepTime(step: Step, now: number) {
  if (step.durationMs != null) return elapsed(step.durationMs);
  if (step.startedAt == null || (step.endedAt == null && step.status !== 'running')) return '—';
  return elapsed((step.endedAt ?? now) - step.startedAt);
}

/** A step with no dispatch: the current one stands as the slice does; a gate passed before a later reached step is done. */
function undispatchedMark(name: string, index: number, progress: number, currentStep: string | null, status: SliceStatus): Mark {
  if (name === currentStep) return status.kind === 'stopped' ? 'failed' : status.kind === 'building' ? 'active' : 'held';
  return index < progress ? 'done' : 'pending';
}

/** Repair and Relay's own recovery steps (`replan` after `merge`) can run at any point, so they never prove progress. */
function isRecovery(name: string, step: Step | undefined): boolean {
  return step?.type === 'repair' || name === 'repair' || RESERVED_STEP_NAMES.some((reserved) => reserved === name);
}

export function SliceStepTrack({ detail, status, now }: SliceStepTrackProps) {
  const reached = new Map(detail.steps.map((step) => [step.name, step]));
  // The workflow's own order first, then any dispatched step it does not list (a run-inserted recovery step).
  const names = [...new Set([...(detail.stepNames ?? []), ...reached.keys()])];
  // Gates and queued steps have no dispatch; reaching a later normal step is what proves an earlier one passed.
  const progress = names.findLastIndex((name) => !isRecovery(name, reached.get(name)) && (name === detail.currentStep || reached.has(name)));
  const steps = names.map((name, index) => {
    const step = reached.get(name);
    return { name, step, mark: step === undefined ? undispatchedMark(name, index, progress, detail.currentStep, status) : markOf(step, status) };
  })
    .filter(({ step, mark }) => !(step?.type === 'repair' && mark === 'pending'))
    .map(({ name, step, mark }) => ({ label: stepLabel(name), state: TRACK_STATE[mark], duration: step === undefined ? '—' : stepTime(step, now) }));
  return <S1StepTrack steps={steps} />;
}

const GLYPHS = new Map<string, IconName>([
  ['architecture', 'Blueprint'], ['ui_design', 'Palette'], ['design', 'Palette'], ['build', 'Wrench'],
  ['review', 'Eye'], ['test', 'Flask'], ['tests', 'Flask'], ['check', 'Flask'], ['repair', 'FirstAidKit'],
  ['research', 'Binoculars'], ['merge', 'GitMerge'], ['release', 'RocketLaunch'],
]);

export function StepGlyph({ name, type }: { readonly name: string; readonly type?: string }) {
  const glyph = GLYPHS.get(name.toLowerCase().replace(/[ -]/g, '_')) ?? GLYPHS.get(type ?? '') ?? 'FlowArrow';
  return <Icon name={glyph} size={14} className="text-muted-foreground" />;
}

function TimelineNode({ status }: { status: string }) {
  const state = TRACK_STATE[MARK_OF[status] ?? 'pending'];
  return <span role="img" aria-label={status} data-tone={state} className={cn(
    'grid size-4 place-items-center rounded-full border-2 border-muted-foreground/50',
    state === 'done' && 'border-0 bg-primary text-primary-foreground',
    state === 'active' && 'border-primary',
    state === 'needs_user' && 'border-warning text-warning',
    state === 'failed' && 'border-destructive text-destructive',
  )}>
    {state === 'done' && <Icon name="check" className="size-[13px]" />}
    {state === 'active' && <span className="size-[5px] rounded-full bg-primary" />}
    {state === 'needs_user' && <span className="size-[5px] rounded-full bg-warning" />}
    {state === 'failed' && <Icon name="x" size={12} />}
  </span>;
}

type TimelineMarker = { marker: ReactNode; status?: never } | { status: string; marker?: never };

export function TimelineRow({ name, marker, status, children }: TimelineMarker & { readonly name: string; readonly children: ReactNode }) {
  return (
    <li data-step={name} className="relative flex min-w-0 flex-col gap-1.5 pb-5 pl-7 wrap-anywhere tabular-nums last:pb-0 before:absolute before:top-6 before:-bottom-1 before:left-2 before:w-px before:bg-hairline [&:not(:has(+[data-step]))]:before:hidden">
      <span className="absolute top-1.5 left-0 inline-flex">{status === undefined ? marker : <TimelineNode status={status} />}</span>
      {children}
    </li>
  );
}

export function TranscriptButton({ name, onOpen, inline = false }: { readonly inline?: boolean; readonly name: string; readonly onOpen: () => void }) {
  return <Button size="sm" iconRight="ArrowRight" variant={inline ? 'ghost' : 'outline'} className={cn('ml-auto max-md:min-h-11', inline ? 'shrink-0 px-1 text-xs text-primary' : 'bg-secondary')} aria-label={`Open ${name} transcript`} onClick={onOpen}>Transcript</Button>;
}

export function ModelPill({ model, runner }: { readonly model: string; readonly runner: string | null | undefined }) {
  return <Chip code>{runner == null ? model : `${model} · ${runner}`}</Chip>;
}
