import { useEffect, useState, type ReactNode } from 'react';
import { TooltipProvider } from '../ui/tooltip';
import { useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { spent } from './PlaybookRunCard';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { Chip } from './relay/Extras';
import { Icon, type IconName } from './relay/Icon';
import { ModelBadge } from './relay/StepRunner';
import { isInFlight, mergeActivityLabel, RESERVED_STEP_NAMES, type MergeActivity, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { isMergeStep, isSignoffHold, SIGNOFF_WORD, stepTitle } from './roadmap-card-model';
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
  readonly detail: Pick<Detail, 'currentStep' | 'stepNames' | 'stepOutcomes' | 'loopBack' | 'steps' | 'holdDetail'> & Partial<Pick<Detail, 'checksOff' | 'mergeActivity'>>;
  /** Where the slice stands, from `sliceStatusOf`. */
  readonly status: SliceStatus;
  readonly now: number;
  readonly durations?: boolean;
  /** The slice on the live work rail, which alone knows when its step is queued for a slot. */
  readonly live?: Pick<RailSlice, 'currentStep' | 'waitingFor'> | undefined;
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
}

type TrackLoopBack = { readonly from: string; readonly to: string };

const WORD = { done: 'Done', active: 'Running', needs_user: 'Needs you', failed: 'Failed', pending: 'Pending', looped: 'Looped back' };

function recovery(step: Pick<Entry, 'name' | 'type'>) {
  return step.type === 'repair' || step.name === 'repair' || RESERVED_STEP_NAMES.some(name => name === step.name);
}

function visible(step: Entry, current: string | null) {
  if (!recovery(step) || step.name === current) return true;
  const mark = MARK_OF[step.status];
  return current === null ? mark !== 'pending' && mark !== undefined : mark === 'done' || mark === 'pending';
}

const SLOT_WAIT = { test_slot: 'Waiting for test slot', agent_slot: 'Waiting for build slot', setup: 'Setting up' };

/** What a running slice says instead of "Running" while its step is queued on the Resource Governor. */
export function slotWaitLabel(waitingFor: keyof typeof SLOT_WAIT | null | undefined, status: SliceStatus): string | undefined {
  return waitingFor && status.kind === 'building' ? SLOT_WAIT[waitingFor] : undefined;
}

/** Whether the live step still waits for a Resource Governor slot, so it is on no machine yet; a step setting up is already placed. */
export const waitsForSlot = (waitingFor: keyof typeof SLOT_WAIT | null | undefined): boolean => waitingFor === 'test_slot' || waitingFor === 'agent_slot';

/** What a track says beyond each step's own state: the merge step's live phase and whether project checks are enabled. */
interface TrackFacts {
  readonly checksOff: boolean | undefined;
  readonly mergeActivity: MergeActivity | undefined;
  /** The step the slice is on, when it is paused for the owner's sign-off to review checks. */
  readonly signoffAt: string | undefined;
  readonly current: string | null;
  readonly status: SliceStatus;
}

/** The word a step's tooltip says: its state, or for the active step a slot wait or retry, else what the merge is doing. */
function stepWord(entry: Entry, state: TrackState, activeWord: string | undefined, facts: TrackFacts): string {
  const { current, status, mergeActivity, checksOff } = facts;
  if (entry.name === current && state === 'failed' && isMergeStep(entry) && status.kind === 'waiting_owner' && status.reason) {
    return `${WORD[state]} · ${status.reason}`;
  }
  if (state !== 'active') return WORD[state];
  if (activeWord || !isMergeStep(entry)) return activeWord ?? WORD[state];
  const phase = mergeActivity ? mergeActivityLabel(mergeActivity) : WORD[state];
  return checksOff ? `${phase} · Guardrails still apply` : phase;
}

function trackStep(entry: Entry, state: TrackState, activeWord: string | undefined, durations: boolean, facts: TrackFacts) {
  const label = stepTitle(entry.name, entry.type, facts.checksOff);
  const signoff = facts.signoffAt === entry.name;
  const word = signoff ? SIGNOFF_WORD : stepWord(entry, state, activeWord, facts);
  const ms = state === 'pending' ? null : entry.ms;
  const time = state === 'done' || state === 'active' || state === 'looped' ? spent(ms) : '';
  const duration = durations && !signoff ? (ms == null ? '—' : elapsed(ms)) : undefined;
  return { label, state, tooltip: `${label} · ${word}${time}`, ...(duration === undefined ? {} : { duration }) };
}

function loopIndices(shown: readonly Entry[], loopBack: TrackLoopBack | undefined) {
  if (!loopBack) return undefined;
  const from = shown.findIndex(step => step.name === loopBack.from);
  const to = shown.findIndex(step => step.name === loopBack.to);
  return from >= 0 && to >= 0 && to < from ? { from, to } : undefined;
}

/**
 * The steps a track shows, each in the state it draws, and the optional return arrow projected by the engine.
 */
export function trackLayout(
  entries: readonly Entry[],
  current: string | null,
  status: SliceStatus,
  loopBack?: TrackLoopBack,
  projected = loopBack !== undefined,
) {
  const shown = entries.filter(step => visible(step, status.kind === 'stopped' ? null : current));
  const at = shown.findIndex(step => step.name === current);
  const arrow = loopIndices(shown, loopBack);
  const steps = shown.map((entry, index) => {
    // Raw attempts can still carry successes from before the run returned to an earlier step.
    if (!projected && at >= 0 && index > at) return { entry, state: 'pending' as const };
    const mark = index === at && isInFlight(status) ? 'active' : MARK_OF[entry.status] ?? 'pending';
    const state: TrackState = index === arrow?.from ? 'looped' : TRACK_STATE[mark];
    return { entry, state };
  });
  return { steps, loopBack: arrow };
}

export function SliceTrack({ entries, current, status, loopBack, projected, durations = false, waiting, checksOff, mergeActivity }: {
  entries: readonly Entry[]; current: string | null; status: SliceStatus; loopBack?: TrackLoopBack | undefined; projected?: boolean; durations?: boolean;
  /** Said of the active step in place of "Running" (`slotWaitLabel`). */
  waiting?: string | undefined;
  checksOff?: boolean | undefined;
  mergeActivity?: MergeActivity | undefined;
}) {
  const { steps, loopBack: arrow } = trackLayout(entries, current, status, loopBack, projected);
  // A sign-off can be recorded as a failed attempt, including in workflows without a merge step.
  const signoffAt = isSignoffHold(status) ? current ?? undefined : undefined;
  const facts: TrackFacts = { checksOff, mergeActivity, signoffAt, current, status };
  const shown = steps.map(({ entry, state }) => ({
    ...trackStep(entry, entry.name === signoffAt ? 'needs_user' : state, status.kind === 'retrying' ? 'Retrying' : waiting, durations, facts),
    inlineStatus: durations || current === null,
  }));
  return <TooltipProvider><S1StepTrack steps={shown} loopBack={arrow} /></TooltipProvider>;
}

type RailSlice = ViewValue<'workRail'>['active'][number];

/** The slice on the live work rail, for what other views lack: recovery steps, per-attempt timings and slot waits. */
export function useRailSlice(projectId: string, sliceId: SliceId): RailSlice | undefined {
  const rail = useView({ name: 'workRail', projectId });
  return rail.status === 'ready' ? rail.value.active.find(item => item.sliceId === sliceId) : undefined;
}

function retryableStep(status: SliceStatus, budgetCapReached: boolean | undefined) {
  return status.kind === 'waiting_owner' && (status.code === 'merge_failed' || status.code === 'check_did_not_run'
    || (status.code === 'escalation_exhausted' && budgetCapReached === false));
}

function currentOutcome(status: SliceStatus, budgetCapReached: boolean | undefined) {
  if (isInFlight(status)) return 'running';
  return status.kind === 'stopped' || retryableStep(status, budgetCapReached) ? 'failed' : 'waiting';
}

/** The rail's track as entries, directly matching the engine-projected step names and outcomes. */
export function railEntries(slice: RailSlice, status: SliceStatus, elapsedMs: number | undefined): Entry[] {
  const { currentStep, stepNames, stepOutcomes } = slice;
  if (!currentStep) return [];
  const names = stepNames?.includes(currentStep) ? stepNames : [currentStep];
  const at = names.indexOf(currentStep);
  const current = currentOutcome(status, slice.budgetCapReached);
  return names.map((name, i) => {
    const outcome = stepOutcomes && Object.hasOwn(stepOutcomes, name) ? stepOutcomes[name] : undefined;
    return {
      name,
      ...(slice.stepTypes?.[name] ? { type: slice.stepTypes[name] } : {}),
      status: i === at ? current : outcome ?? 'pending',
      ms: i === at ? elapsedMs : slice.stepDurationsMs?.[i],
    };
  });
}

export function RailSliceTrack({ slice, status, elapsedMs }: {
  slice: RailSlice; status: SliceStatus; elapsedMs: number | undefined;
}) {
  if (!slice.currentStep) return null;
  return <SliceTrack entries={railEntries(slice, status, elapsedMs)} current={slice.currentStep} status={status} loopBack={slice.loopBack} projected
    waiting={slotWaitLabel(slice.waitingFor, status)} checksOff={slice.checksOff} mergeActivity={slice.mergeActivity} />;
}

function detailEntryStatus(
  isCurrent: boolean,
  current: string,
  outcomes: Detail['stepOutcomes'],
  name: string,
  step: Step | undefined,
  status: SliceStatus,
): string {
  if (isCurrent) return current;
  if (outcomes !== undefined) return (Object.hasOwn(outcomes, name) ? outcomes[name] : undefined) ?? 'pending';
  return step ? markOf(step, status) : 'pending';
}

export function SliceStepTrack({ detail, status, now, durations = true, live }: SliceStepTrackProps) {
  const reached = new Map(detail.steps.map(step => [step.name, step]));
  const names = detail.stepNames ?? detail.steps.map(step => step.name);
  const budgetCapReached = detail.holdDetail?.code === 'escalation_exhausted' ? detail.holdDetail.budgetCapReached ?? false : undefined;
  const current = currentOutcome(status, budgetCapReached);
  const entries = names.map((name): Entry => {
    const step = reached.get(name);
    const isCurrent = name === detail.currentStep;
    const ms = step ? stepMs(step, now, isCurrent ? status.kind : undefined) : undefined;
    return {
      name,
      ...(step ? { type: step.type } : {}),
      status: detailEntryStatus(isCurrent, current, detail.stepOutcomes, name, step, status),
      ms,
    };
  });
  // The two views arrive separately: a wait of the step before must not be said of this one.
  const waitingFor = live?.currentStep === detail.currentStep ? live.waitingFor : undefined;
  return <SliceTrack entries={entries} current={detail.currentStep} status={status} loopBack={detail.loopBack}
    projected={detail.stepOutcomes !== undefined} durations={durations} waiting={slotWaitLabel(waitingFor, status)}
    checksOff={detail.checksOff} mergeActivity={detail.mergeActivity} />;
}

const GLYPHS = new Map<string, IconName>([
  ['architecture', 'blueprint'], ['ui_design', 'palette'], ['design', 'palette'], ['build', 'wrench'],
  ['review', 'eye'], ['test', 'flask-conical'], ['tests', 'flask-conical'], ['check', 'flask-conical'], ['repair', 'first-aid'],
  ['research', 'binoculars'], ['merge', 'git-merge'], ['release', 'rocket'],
]);

/** The neutral marker beside a slice whose workflow skips project checks. Guardrails still apply. */
export function ChecksOffChip() {
  return <Chip icon="flask-conical">Project checks off</Chip>;
}

export function StepGlyph({ name, type }: { readonly name: string; readonly type?: string }) {
  const glyph = GLYPHS.get(name.toLowerCase().replace(/[ -]/g, '_')) ?? GLYPHS.get(type ?? '') ?? 'workflow';
  return <Icon name={glyph} size={14} className="text-muted-foreground" />;
}

/** Whether a review's verdict blocks the work, so its step must never read as a pass. */
export const blocksWork = (verdict: string | null | undefined): boolean => verdict === 'changes_needed' || verdict === 'needs_decision';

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
  return <Button size="sm" iconRight="arrow-right" variant={inline ? 'ghost' : 'outline'} className={cn('ml-auto', inline ? 'shrink-0 px-1 text-xs text-primary' : 'bg-secondary')} aria-label={`Open ${name} transcript`} onClick={onOpen}>Transcript</Button>;
}

export function ModelPill({ model, runner, inline = false }: { readonly inline?: boolean; readonly model: string; readonly runner: string | null | undefined }) {
  const badge = <ModelBadge model={model} runner={runner ?? undefined} size={14} className="inline-flex min-w-0 items-center gap-1" />;
  if (inline) return badge;
  return <Chip>{badge}</Chip>;
}
