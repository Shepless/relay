import type { ReactNode } from 'react';
import { Button } from './relay/Button';
import { Chip } from './relay/Extras';
import { Icon, type IconName } from './relay/Icon';
import type { RpcOutput, SliceStatus } from '@relay-v3/contract';
import type { RunningAgent } from './lead-chat-state';
import { StepTrack } from './relay/Panel';

/**
 * A slice's latest run as the shared `StepTrack`: one entry per step it has reached, each with how it stands (done,
 * running, held, failed, still to come). `duration` is the one way a span of time is said across the work screens.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type Step = Detail['steps'][number];
type Mark = 'done' | 'active' | 'held' | 'failed' | 'pending';
type TrackState = Parameters<typeof StepTrack>[0]['steps'][number]['state'];

const MARK_OF: Readonly<Record<string, Mark>> = {
  succeeded: 'done', passed: 'done', ok: 'done', done: 'done', completed: 'done', approved: 'done', approved_with_fixes: 'done',
  running: 'active',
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
  /** Opens a step's transcript; only a step with a session is clickable. */
  readonly onOpenTranscript: (step: TranscriptStep) => void;
}

export function SliceStepTrack({ detail, status, onOpenTranscript }: SliceStepTrackProps) {
  // a repair step is drawn only once it has run
  const steps = detail.steps
    .map((step) => ({ step, mark: markOf(step, status) }))
    .filter(({ step, mark }) => !(step.type === 'repair' && mark === 'pending'))
    .map(({ step, mark }) => ({ label: step.name, state: TRACK_STATE[mark], ...(step.sessionId == null ? {} : { onClick: () => onOpenTranscript(step) }) }));
  if (steps.length === 0) return null;
  return (
    <div role="group" aria-label="Steps" className="shrink-0 overflow-x-auto tabular-nums px-4 pb-3.5 md:px-6">
      <StepTrack steps={steps} />
    </div>
  );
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

export function TimelineRow({ name, marker, children }: { readonly name: string; readonly marker: ReactNode; readonly children: ReactNode }) {
  return (
    <li data-step={name} className="relative flex min-w-0 flex-col gap-1.5 pb-5 pl-7 tabular-nums last:pb-0 before:absolute before:top-5 before:bottom-0 before:left-2 before:w-px before:bg-border last:before:hidden">
      <span className="absolute top-0.5 left-0 inline-flex">{marker}</span>
      {children}
    </li>
  );
}

export function TranscriptButton({ name, onOpen }: { readonly name: string; readonly onOpen: () => void }) {
  return <Button size="sm" iconRight="ArrowRight" className="ml-auto bg-secondary max-md:min-h-11" aria-label={`Open ${name} transcript`} onClick={onOpen}>Transcript</Button>;
}

export function ModelPill({ model, runner }: { readonly model: string; readonly runner: string | null | undefined }) {
  return <Chip code>{runner == null ? model : `${model} · ${runner}`}</Chip>;
}
