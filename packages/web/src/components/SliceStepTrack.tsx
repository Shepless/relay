import { useEffect, useState, type ReactNode } from 'react';
import { TooltipProvider } from '../ui/tooltip';
import type { ViewValue } from '../transport/ws';
import { spent } from './PlaybookRunCard';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { BrandIcon } from './relay/BrandIcon';
import { modelBrandOf } from './relay/brands';
import { Chip } from './relay/Extras';
import { Icon, type IconName } from './relay/Icon';
import { isInFlight, RESERVED_STEP_NAMES, type RpcOutput, type SliceStatus } from '@relay-v3/contract';
import { stepLabel } from './roadmap-card-model';
import { S1StepTrack, StepNode } from './StepTrack';

/**
 * A slice's latest run as the shared `StepTrack`: its whole workflow in order, each step with how it stands (done,
 * running, held, failed, still to come). `duration` is the one way a span of time is said across the work screens.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type Step = Detail['steps'][number];
type Mark = 'done' | 'active' | 'held' | 'failed' | 'pending';
type TrackState = Parameters<typeof S1StepTrack>[0]['steps'][number]['state'];

const MARK_OF: Readonly<Record<string, Mark>> = {
  pending: 'pending', skipped: 'done', succeeded: 'done', passed: 'done', ok: 'done', done: 'done', completed: 'done', approved: 'done', approved_with_fixes: 'done',
  running: 'active', active: 'active', needs_user: 'held', timed_out: 'failed',
  waiting: 'held', held: 'held', awaiting_gate: 'held', needs_decision: 'held',
  failed: 'failed', error: 'failed', stopped: 'failed', interrupted: 'failed', changes: 'failed', cancelled: 'failed',
};

/** The track's own state names: a held step is the one waiting on the owner. */
const TRACK_STATE: Readonly<Record<Mark, TrackState>> = { done: 'done', active: 'active', held: 'needs_user', failed: 'failed', pending: 'pending' };

/** Updates elapsed time once a second while work is visible, independently of view patches. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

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
export type TranscriptAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number] & { readonly stepName?: string };
export function stepTranscriptOf(title: string, step: TranscriptStep | null): TranscriptAgent | null {
  if (step === null || step.sessionId == null) return null;
  const mark = MARK_OF[step.status];
  const state = mark === 'active' ? 'running' : mark === 'done' ? 'done' : 'failed';
  return { sessionId: step.sessionId, agent: step.agent ?? step.name, title, stepName: step.name, kind: 'worker', state, startedAt: step.startedAt ?? 0, endedAt: state === 'running' ? null : step.endedAt ?? null };
}

interface SliceStepTrackProps {
  readonly detail: Pick<Detail, 'currentStep' | 'stepNames' | 'steps' | 'holdDetail'>;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  readonly now: number;
  readonly durations?: boolean;
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

function stepMs(step: Step, now: number, current: SliceStatus['kind'] | undefined) {
  // Only retry backoff keeps the previous attempt's clock while waiting for a dispatch.
  const open = step.endedAt == null && step.status === 'running';
  if (current === 'retrying' || open) return step.startedAt == null ? null : now - step.startedAt;
  if (current === 'building') return null;
  if (step.durationMs != null) return step.durationMs;
  return step.startedAt == null || step.endedAt == null ? null : step.endedAt - step.startedAt;
}

interface Entry {
  name: string;
  type?: string;
  status: string;
  ms?: number | null | undefined;
  recovery?: boolean;
}

const WORD = { done: 'Done', active: 'Running', needs_user: 'Needs you', failed: 'Failed', pending: 'Pending', looped: 'Looped back' };

function recovery(step: Pick<Entry, 'name' | 'type' | 'recovery'>) {
  return step.recovery || step.type === 'repair' || step.name === 'repair' || RESERVED_STEP_NAMES.some(name => name === step.name);
}

function visible(step: Entry, current: string | null) {
  if (!recovery(step) || step.name === current) return true;
  const mark = MARK_OF[step.status];
  return current === null ? mark !== 'pending' && mark !== undefined : mark === 'done' || mark === 'pending';
}

function trackStep(entry: Entry, state: TrackState, retrying: boolean, durations: boolean) {
  const label = stepLabel(entry.name);
  const word = state === 'active' && retrying ? 'Retrying' : WORD[state];
  const ms = state === 'pending' ? null : entry.ms;
  const time = state === 'done' || state === 'active' || state === 'looped' ? spent(ms) : '';
  return { label, state, tooltip: `${label} · ${word}${time}`, ...(durations ? { duration: ms == null ? '—' : elapsed(ms) } : {}) };
}

/** The recoveries of a failed merge. The engine lists them last (or omits them); they run just before Merge. Replan restarts the run instead. */
const isMergeRecovery = (name: string) => RESERVED_STEP_NAMES.some(reserved => reserved === name && reserved !== 'replan');
const isReview = (step: Entry) => step.type === 'review' || step.name === 'review';

/** The entries with each merge recovery moved to sit just before Merge, in the order the engine listed them. */
function beforeMerge(entries: readonly Entry[]): Entry[] {
  const moved = entries.filter(step => isMergeRecovery(step.name));
  const rest = entries.filter(step => !isMergeRecovery(step.name));
  const merge = rest.findIndex(step => step.type === 'merge' || step.name === 'merge');
  return moved.length === 0 || merge < 0 ? [...entries] : [...rest.slice(0, merge), ...moved, ...rest.slice(merge)];
}

/**
 * Where the dashed return starts: the recovery that succeeded and put the slice back on an earlier step. A repair or merge
 * recovery behind the current step, or, once checks pass again and Merge runs, a merge recovery before it. The latest merge
 * recovery wins over a repair; none while a merge recovery is itself running or a slice is stopped.
 */
function returnFrom(shown: readonly Entry[], to: number, status: SliceStatus): number {
  const current = shown[to];
  if (!current || status.kind === 'stopped' || isMergeRecovery(current.name)) return -1;
  const behind = shown.flatMap((step, index) => index > to && (recovery(step) || step.type === 'gate') && MARK_OF[step.status] === 'done' ? [index] : []);
  const merged = behind.findLast(index => isMergeRecovery(shown[index]?.name ?? ''));
  return merged ?? behind[0] ?? shown.findLastIndex((step, index) => index < to && isMergeRecovery(step.name) && MARK_OF[step.status] === 'done');
}

/**
 * The steps a track shows, each in the state it draws, and, once a repair or merge recovery succeeded, the dashed return
 * from it to where the engine restarts checks (`recheckStep`): the first check or review step. That is a fixed fact, so
 * the arrow stays on it while the current step moves on. After a merge recovery the engine goes from the re-run check
 * straight to Merge, so the steps between (Review, Repair) keep their done state; only a rebase repair that strayed out of
 * scope reviews again, so its Review stays as it stands (pending until it runs).
 */
export function trackLayout(entries: readonly Entry[], current: string | null, status: SliceStatus) {
  const shown = beforeMerge(entries).filter(step => visible(step, status.kind === 'stopped' ? null : current));
  const to = shown.findIndex(step => step.name === current);
  const from = returnFrom(shown, to, status);
  const recheck = shown.findIndex(step => step.type === 'command' || step.type === 'review');
  const target = from >= 0 && recheck >= 0 && recheck < from && recheck <= to ? recheck : to;
  // Only a merge recovery skips ahead to Merge; after an ordinary repair the engine walks every later step again.
  const recovering = from > to && isMergeRecovery(shown[from]?.name ?? '');
  // A rebase repair reviews again only when it strayed out of scope, a flag the client cannot see, so its Review stays
  // pending and may then be skipped.
  const reviewSkipped = recovering && shown[from]?.name === 'resolve_conflict';
  const skipped = (entry: Entry, index: number) => recovering && index > to && index < from && (reviewSkipped || !isReview(entry));
  const steps = shown.map((entry, index) => {
    const mark = index === to && isInFlight(status) ? 'active' : MARK_OF[entry.status] ?? 'pending';
    const state: TrackState = index === from ? 'looped' : skipped(entry, index) ? 'done' : to >= 0 && index > to ? 'pending' : TRACK_STATE[mark];
    return { entry, state };
  });
  return { steps, loopBack: from < 0 || target >= from ? undefined : { from, to: target } };
}

export function SliceTrack({ entries, current, status, durations = false }: {
  entries: readonly Entry[]; current: string | null; status: SliceStatus; durations?: boolean;
}) {
  const { steps, loopBack } = trackLayout(entries, current, status);
  const shown = steps.map(({ entry, state }) => (
    { ...trackStep(entry, state, status.kind === 'retrying', durations), inlineStatus: durations || current === null }));
  return <TooltipProvider><S1StepTrack steps={shown} loopBack={loopBack} /></TooltipProvider>;
}

type RailSlice = ViewValue<'workRail'>['active'][number];

export function retryableStep(status: SliceStatus, budgetCapReached: boolean | undefined) {
  return status.kind === 'waiting_owner' && (status.code === 'merge_failed' || status.code === 'check_did_not_run'
    || (status.code === 'escalation_exhausted' && budgetCapReached === false));
}

function currentOutcome(status: SliceStatus, budgetCapReached: boolean | undefined) {
  if (isInFlight(status)) return 'running';
  return status.kind === 'stopped' || retryableStep(status, budgetCapReached) ? 'failed' : 'waiting';
}

/** The rail's track as entries: only a success after the current step marks a recovery, so a custom recovery name still counts. */
export function railEntries(slice: RailSlice, status: SliceStatus, elapsedMs: number | undefined) {
  const { currentStep, stepNames, stepOutcomes } = slice;
  if (!currentStep) return [];
  const names = stepNames?.includes(currentStep) ? stepNames : [currentStep];
  const at = names.indexOf(currentStep);
  const current = currentOutcome(status, slice.budgetCapReached);
  return names.map((name, i) => {
    const outcome = stepOutcomes && Object.hasOwn(stepOutcomes, name) ? stepOutcomes[name] : undefined;
    // The rail omits stale downstream outcomes, so a success here identifies even a custom recovery name.
    return { name, ...(slice.stepTypes?.[name] ? { type: slice.stepTypes[name] } : {}), status: i === at ? current : outcome ?? 'pending', recovery: i > at && outcome === 'succeeded',
      ms: i === at ? elapsedMs : slice.stepDurationsMs?.[i] };
  });
}

export function RailSliceTrack({ slice, status, elapsedMs }: {
  slice: RailSlice; status: SliceStatus; elapsedMs: number | undefined;
}) {
  if (!slice.currentStep) return null;
  return <SliceTrack entries={railEntries(slice, status, elapsedMs)} current={slice.currentStep} status={status} />;
}

export function SliceStepTrack({ detail, status, now, durations = true }: SliceStepTrackProps) {
  const reached = new Map(detail.steps.map(step => [step.name, step]));
  const names = [...new Set([...(detail.stepNames ?? []), ...reached.keys()])];
  // Recovery can bypass gates and runs out of order (even as the current step), so only a later normal step proves approval.
  const progress = names.findLastIndex(name => {
    const step = reached.get(name);
    if (recovery(step ?? { name })) return false;
    return name === detail.currentStep || (step !== undefined && step.type !== 'gate');
  });
  const budgetCapReached = detail.holdDetail?.code === 'escalation_exhausted' ? detail.holdDetail.budgetCapReached ?? false : undefined;
  const current = currentOutcome(status, budgetCapReached);
  const entries = names.map((name, index) => {
    const step = reached.get(name);
    const isCurrent = name === detail.currentStep;
    if (!step) return { name, status: isCurrent ? current : index < progress ? 'done' : 'pending' };
    return { name, type: step.type, status: isCurrent ? current : markOf(step, status), ms: stepMs(step, now, isCurrent ? status.kind : undefined) };
  });
  return <SliceTrack entries={entries} current={detail.currentStep} status={status} durations={durations} />;
}

const GLYPHS = new Map<string, IconName>([
  ['architecture', 'blueprint'], ['ui_design', 'palette'], ['design', 'palette'], ['build', 'wrench'],
  ['review', 'eye'], ['test', 'flask-conical'], ['tests', 'flask-conical'], ['check', 'flask-conical'], ['repair', 'first-aid'],
  ['research', 'binoculars'], ['merge', 'git-merge'], ['release', 'rocket'],
]);

export function StepGlyph({ name, type }: { readonly name: string; readonly type?: string }) {
  const glyph = GLYPHS.get(name.toLowerCase().replace(/[ -]/g, '_')) ?? GLYPHS.get(type ?? '') ?? 'workflow';
  return <Icon name={glyph} size={14} className="text-muted-foreground" />;
}

export function TimelineRow({ name, status, label = status, children }: {
  readonly name: string; readonly status: string; readonly label?: string; readonly children: ReactNode;
}) {
  return (
    <li data-step={name} className="relative flex min-w-0 flex-col gap-1.5 pb-5 pl-7 wrap-anywhere tabular-nums last:pb-0 before:absolute before:top-6 before:-bottom-1 before:left-2 before:w-px before:bg-hairline [&:not(:has(+[data-step]))]:before:hidden">
      <span className="absolute top-1.5 left-0 inline-flex"><StepNode state={TRACK_STATE[MARK_OF[status] ?? 'pending']} label={label} /></span>
      {children}
    </li>
  );
}

export function TranscriptButton({ name, onOpen, inline = false }: { readonly inline?: boolean; readonly name: string; readonly onOpen: () => void }) {
  return <Button size="sm" iconRight="arrow-right" variant={inline ? 'ghost' : 'outline'} className={cn('ml-auto max-md:min-h-11', inline ? 'shrink-0 px-1 text-xs text-primary' : 'bg-secondary')} aria-label={`Open ${name} transcript`} onClick={onOpen}>Transcript</Button>;
}

export function ModelPill({ model, runner, inline = false }: { readonly inline?: boolean; readonly model: string; readonly runner: string | null | undefined }) {
  if (inline) return <span className="inline-flex min-w-0 items-center gap-1">
    <BrandIcon name={modelBrandOf(model, runner ?? '')} size={14} />
    <span className="truncate" title={model}>{model}</span>
  </span>;
  return <Chip code>{runner == null ? model : `${model} · ${runner}`}</Chip>;
}
