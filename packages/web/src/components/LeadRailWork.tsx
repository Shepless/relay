import { navigate, projectHref } from '../layouts/nav';
import { RETRY_HINT } from './HoldHints';
import { displaySubject, plainTitle } from './display-subject';
import { isInFlight, needsOwner, sliceStatusOf, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Children, isValidElement, useCallback, useEffect, useMemo, useState, type ComponentProps, type ReactElement } from 'react';
import { useMediaQuery } from '../ui/use-media-query';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RAIL_ENTER_MOTION, RAIL_EXIT_MS, RailGroup } from './lead-rail-parts';
import { playbookStepMs, spent, TRACK_STATE } from './PlaybookRunCard';
import { reviewTitle } from './ArchitectureReviewCard';
import { formatElapsed } from './update-splash-state';
import { Progress } from './relay/Form';
import type { RunningAgent } from './lead-chat-state';
import { CardError, useCardAction } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { ItemCard } from './relay/ItemCard';
import { StatusRow } from './relay/Panel';
import { SliceStatusIcon, StatusDot, StatusBadge, STEP_STATUS_TONE, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { ModelBadge, StepRunner } from './relay/StepRunner';
import { S1StepTrack, StepNode } from './StepTrack';
import { duration, RailSliceTrack, retryableStep, slotWaitLabel, StepGlyph } from './SliceStepTrack';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
export type RailPlaybook = ViewValue<'workRail'>['playbooks'][number];
export type RailGate = ViewValue<'workRail'>['gates'][number];
type RailArchitecture = NonNullable<ViewValue<'workRail'>['architecture']>;
export type RailAbTest = NonNullable<ViewValue<'workRail'>['abTests']>[number];
export interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
export interface RailWork {
  /** Waiting on the owner: shown under Needs you. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  readonly running: readonly RailSlice[];
  /** The releases waiting at their gate, as the view lists them. */
  readonly gates: readonly RailGate[];
  /** The playbook runs, grouped as the slices are: waiting at their gate or running. */
  readonly playbooks: {
    readonly owner: readonly RailPlaybook[];
    readonly running: readonly RailPlaybook[];
  };
  /** The Architecture review under way; null when none is. */
  readonly architecture: RailArchitecture | null;
  /** The open A/B tests. */
  readonly abTests: readonly RailAbTest[];
  /** The sessions the playbooks' steps, the review's pass and the A/B tests' trials run in, ended ones too: the rail shows each once, as its card, not again as an agent. */
  readonly shownSessions: ReadonlySet<SessionId>;
}

/**
 * Sorts the bounded `workRail` view by `sliceStatusOf` alone. A slice held for the system or stopped by the owner is
 * left off: the rail shows what needs the owner, and what is queued or running.
 */
function railWorkOf(value: ViewValue<'workRail'>): RailWork {
  const owner: RailSlice[] = [];
  const running: RailSlice[] = [];
  for (const slice of value.active) {
    const status = sliceStatusOf(slice);
    if (needsOwner(status)) owner.push({ slice, status });
    else if (isInFlight(status)) running.push({ slice, status });
  }
  const queued = value.queued.map((slice, index) => ({ slice, status: sliceStatusOf(slice, { queuePosition: index + 1 }) }));
  const playbooks = {
    owner: value.playbooks.filter((run) => run.state === 'awaiting_gate'),
    running: value.playbooks.filter((run) => run.state === 'running'),
  };
  const architecture = value.architecture ?? null;
  const shownSessions = new Set(value.playbooks.flatMap((run) => run.steps.flatMap((step) => (step.sessionId === null ? [] : [step.sessionId]))));
  if (architecture?.sessionId) shownSessions.add(architecture.sessionId);
  const abTests = value.abTests ?? [];
  for (const { sessionIds } of abTests) for (const id of sessionIds) shownSessions.add(id);
  return { owner, queued, running, gates: value.gates, playbooks, architecture, abTests, shownSessions };
}

/** The project's live work for the Lead rail, from the bounded `workRail` view; null until it first arrives. */
export function useRailWork(projectId: string): RailWork | null {
  const value = useLastReady(useView({ name: 'workRail', projectId }));
  return useMemo(() => (value === null ? null : railWorkOf(value)), [value]);
}

const sentence = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

type OwnerStatus = Extract<SliceStatus, { kind: 'waiting_owner' }>;

type Attention = { action: 'review' | 'retry' | 'inspect'; reason: string };
const APPROVAL: Attention = { action: 'review', reason: 'Approval required' };

function attentionFor(status: OwnerStatus, budgetCapReached: WorkRailSlice['budgetCapReached']): Attention {
  if (retryableStep(status, budgetCapReached)) return { action: 'retry', reason: status.reason };
  switch (status.code) {
    case 'waiting_owner': return { action: 'review', reason: status.reason };
    case 'escalation_exhausted':
      if (budgetCapReached) return { action: 'inspect', reason: 'Budget cap reached' };
      break;
  }
  return { action: 'inspect', reason: status.reason };
}

function RetryButton({ projectId, sliceId }: { projectId: string; sliceId: SliceId }) {
  const socket = useTransport();
  const { pending, error, run } = useCardAction();
  return <>
    <p className="caption w-full text-muted-foreground">{RETRY_HINT}</p>
    <Button size="sm" variant="toolbar" icon="rotate-ccw" loading={pending} onClick={event => {
      event.stopPropagation();
      run(() => socket.call('pipeline.retry', { target: 'slice', sliceId }, projectId));
    }}>Retry</Button>
    <CardError error={error} />
  </>;
}

function WorkCard({ attention, retry, ...card }: ComponentProps<typeof ItemCard> & {
  attention: Attention | undefined;
  retry?: ReactElement | undefined;
}) {
  if (!attention) return <ItemCard singleLine {...card} />;
  const failed = attention.action === 'retry';
  const review = attention.action === 'review';
  return (
    <div className={`rounded-xl ring-1 ring-inset ${failed ? 'ring-destructive/20' : 'ring-warning/20'}`}>
      <ItemCard singleLine {...card} indicator={<StatusDot tone={failed ? 'failed' : 'needs_user'} className="size-2 rotate-0 rounded-full ring-4 ring-current/10" />} />
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2.5">
        {failed && retry}
        <Button size="sm" className="rounded-full" variant={review ? 'primary' : 'ghost'} onClick={card.onClick}>
          {review ? 'Review →' : 'Inspect →'}
        </Button>
      </div>
    </div>
  );
}

interface SliceCardProps extends RailSlice {
  readonly projectId?: string;
  /** The right of the card's top line: a queue position, an age. */
  readonly cue?: string;
  /** Shows the live step, its elapsed time and model (an active slice). */
  readonly now?: number;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

function sliceTitle({ title, sliceCode }: WorkRailSlice) {
  const clean = plainTitle(title);
  if (!sliceCode) return clean;
  const suffix = `(${sliceCode})`;
  const body = clean.endsWith(suffix) ? clean.slice(0, -suffix.length).trimEnd() : clean;
  return body === sliceCode || body.startsWith(`${sliceCode} `) ? body : `${sliceCode} ${body}`.trimEnd();
}

const readable = (name: string) => sentence(name.replace(/[_-]/g, ' '));

interface MetadataProps {
  readonly workflow: ReactElement;
  readonly attention: Attention | undefined;
  readonly stepType?: string | undefined;
  readonly activeModel: string | undefined;
  readonly activeRunner: string | undefined;
  readonly activeEffort?: string | undefined;
  readonly waiting?: string | undefined;
}

function WorkMetadata({ workflow, attention, stepType, activeModel, activeRunner, activeEffort, waiting }: MetadataProps) {
  return (
    <div className={`flex min-w-0 items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground ${attention ? '' : 'flex-wrap'}`}>
      <span className="inline-flex max-w-full overflow-hidden text-foreground/80 *:text-inherit">
        {workflow}
      </span>
      {attention ? <span className={`min-w-0 line-clamp-2 wrap-anywhere tabular-nums font-medium ${attention.action === 'retry' ? 'text-destructive' : 'text-warning'}`}>{plainTitle(attention.reason)}</span> : waiting ? <span>{waiting}</span> : <StepRunner stepType={stepType} model={activeModel} runner={activeRunner} effort={activeEffort} />}
    </div>
  );
}

const currentStepType = ({ currentStep, stepTypes }: WorkRailSlice) => (currentStep ? stepTypes?.[currentStep] : undefined);

function sliceElapsedMs(now: number | undefined, start: number | undefined) {
  return now !== undefined && start !== undefined ? now - start : undefined;
}

export function SliceCard({ slice, status, cue, now, onOpenSlice, projectId }: SliceCardProps) {
  const attention = status.kind === 'waiting_owner' ? attentionFor(status, slice.budgetCapReached) : undefined;
  const elapsedMs = sliceElapsedMs(now, slice.stepStartedAt);
  const showSteps = (now !== undefined || attention) && slice.currentStep;
  const age = attention ? duration(Date.now() - slice.updatedAt) : cue ?? (elapsedMs === undefined ? undefined : duration(elapsedMs));
  return (
    <WorkCard kind="slice" title={sliceTitle(slice)} cue={age} onClick={() => onOpenSlice(slice.sliceId)}
      attention={attention} retry={projectId ? <RetryButton projectId={projectId} sliceId={slice.sliceId} /> : undefined}
      indicator={showSteps ? null : <SliceStatusIcon status={status} className={status.kind === 'building' ? 'text-foreground' : ''} />}>
      <WorkMetadata attention={attention} stepType={currentStepType(slice)} activeModel={slice.activeModel} activeRunner={slice.activeRunner} activeEffort={slice.activeEffort} waiting={slotWaitLabel(slice.waitingFor, status)}
        workflow={<WorkTypeLabel type={workTypeFromSlug(slice.workflowSlug)} label={readable(slice.workflowSlug)} />} />
      {showSteps && <RailSliceTrack elapsedMs={elapsedMs} slice={slice} status={status} />}
    </WorkCard>
  );
}

const STEP_WORD = { done: 'Done', active: 'Running', needs_user: 'Needs you', failed: 'Failed', pending: 'Pending' };

function railStep(name: string, outcome: keyof typeof TRACK_STATE, ms: number | null | undefined) {
  const state = TRACK_STATE[outcome];
  const label = readable(name);
  const word = STEP_WORD[state];
  return { label, state, tooltip: `${label} · ${word}${state === 'done' || state === 'active' ? spent(ms) : ''}` };
}

function playbookStep(step: RailPlaybook['steps'][number], now: number) {
  return railStep(step.name, step.status, playbookStepMs(step, now));
}

/** A playbook run as a rail card, opening its inspector. */
export function PlaybookRow({ run, now, onOpenPlaybook }: { readonly run: RailPlaybook; readonly now: number; readonly onOpenPlaybook: (runId: RunId) => void }) {
  const waiting = run.state === 'awaiting_gate';
  const active = run.steps.find(step => step.status === (waiting ? 'waiting' : 'running'));
  const since = waiting ? run.updatedAt : active?.startedAt ?? run.createdAt;
  const showSteps = run.steps.length > 1;
  const attention = waiting ? APPROVAL : undefined;
  return (
    <WorkCard attention={attention} kind="playbook" title={displaySubject(run.objective, run.title, 140)} cue={duration(now - since)}
      indicator={showSteps ? null : <StepNode state="active" label="Running" />}
      onClick={() => onOpenPlaybook(run.runId)}>
      <WorkMetadata attention={attention} stepType={active?.type} activeModel={active?.model} activeRunner={active?.runner} workflow={
        <span className="inline-flex min-w-0 items-center gap-1 font-medium">
          <StepGlyph name={run.workflowSlug} />
          <span className="truncate">{plainTitle(run.title)}</span>
        </span>
      } />
      {showSteps && <S1StepTrack steps={run.steps.map(step => playbookStep(step, now))} />}
    </WorkCard>
  );
}

interface ArchitectureRowProps {
  readonly review: RailArchitecture;
  readonly now: number;
  readonly onOpenAgent: (agent: RunningAgent) => void;
  readonly projectId: string;
}

/** The Architecture review under way: opens its current pass's transcript, or Architecture between passes. */
function ArchitectureRow({ review, now, onOpenAgent, projectId }: ArchitectureRowProps) {
  const socket = useTransport();
  const action = useCardAction();
  const onOpenArchitecture = () => navigate(projectHref(projectId, 'architecture'));
  const onCancel = () => socket.call('architecture.act', { op: 'cancel' }, projectId);
  const title = reviewTitle(review.depth);
  const { sessionId, startedAt } = review;
  const inspect = sessionId === null ? null : () => onOpenAgent({ sessionId, agent: 'Architecture', title, kind: 'worker', state: 'running', startedAt, endedAt: null });
  return (
    <ItemCard kind="architecture" singleLine title={title} cue={formatElapsed(now - startedAt)} indicator={<StepNode state="active" label="Running" />}
      onClick={inspect ?? onOpenArchitecture}
      actions={<div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant="ghost" onClick={onOpenArchitecture}>Open Architecture</Button>
        <Button size="sm" variant="ghost" icon="square" loading={action.pending} onClick={() => action.run(onCancel)}>Cancel</Button>
        <CardError error={action.error} />
      </div>}>
      {review.model !== undefined && <ModelBadge model={review.model} runner={review.runner} effort={review.effort ?? undefined} size={14} className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" />}
      <div className="caption flex items-baseline gap-2 text-muted-foreground">
        <p className="min-w-0 flex-1 truncate" title={review.label}>{review.label}</p>
        {review.depth === 'deep' && <span className="shrink-0 tabular-nums">{review.progressPct}%</span>}
      </div>
      <Progress value={review.progressPct} aria-label="Review progress" />
    </ItemCard>
  );
}

interface AbTestRowProps {
  readonly test: RailAbTest;
  readonly now: number;
  readonly onOpenAgent: (agent: RunningAgent) => void;
  readonly projectId: string;
}

/** An open A/B test: its challenger and trial progress; opens the current trial's transcript once it has one. */
function AbTestRow({ test, now, onOpenAgent, projectId }: AbTestRowProps) {
  const socket = useTransport();
  const action = useCardAction();
  const onStop = () => socket.call('pipeline.stop', { target: 'run', runId: test.runId }, projectId);
  const title = `A/B test · ${plainTitle(test.workflowTitle)} ${test.stepName}`;
  const { currentSessionId: sessionId, currentTrialTitle, challenger, startedAt, completedTrials, totalTrials } = test;
  const inspect = sessionId === null ? undefined : () => onOpenAgent({
    sessionId, agent: 'A/B test', title: currentTrialTitle === null ? title : `${title} · ${plainTitle(currentTrialTitle)}`,
    kind: 'worker', state: 'running', startedAt: test.currentTrialStartedAt ?? startedAt, endedAt: null,
  });
  // A review replay passes by giving a verdict, whatever that verdict says of the work.
  const [passed, failed] = test.stepName === 'review' ? ['with verdict', 'without'] : ['passed', 'failed'];
  const trial = `Trial ${Math.min(completedTrials + 1, totalTrials)} of ${totalTrials}`;
  return (
    <ItemCard kind="abtest" singleLine title={title} cue={formatElapsed(now - startedAt)} indicator={<Icon name="flask-conical" size={14} />}
      onClick={inspect}
      actions={<div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant="ghost" icon="square" loading={action.pending} onClick={() => action.run(onStop)}>Stop</Button>
        <CardError error={action.error} />
      </div>}>
      <ModelBadge model={challenger.model} runner={challenger.runner} effort={challenger.effort ?? undefined} size={14} className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" />
      <div className="caption flex flex-col gap-1 text-muted-foreground">
        {currentTrialTitle !== null && <p className="truncate" title={plainTitle(currentTrialTitle)}>{plainTitle(currentTrialTitle)}</p>}
        <p className="flex flex-wrap justify-between gap-x-2 tabular-nums">
          <span>{trial}</span>
          <span>{test.passedTrials} {passed} · {test.failedTrials} {failed}</span>
        </p>
      </div>
      <Progress value={totalTrials === 0 ? 0 : (completedTrials / totalTrials) * 100} aria-label="A/B test progress" />
    </ItemCard>
  );
}

type Card = { element: ReactElement; phase: 'still' | 'enter' | 'exit' };

function cardsOf(children: React.ReactNode, previous: readonly Card[], animate: boolean): Card[] {
  const elements = Children.toArray(children).filter(isValidElement);
  const known = new Map(previous.map(card => [card.element.key, card.phase]));
  const cards = elements.map((element): Card => ({
    element, phase: !animate || known.get(element.key) === 'still' ? 'still' : 'enter',
  }));
  if (!animate) return cards;
  // Keep each departure at its old position while the live rows follow the new order.
  const live = new Set(elements.map(element => element.key));
  previous.forEach(({ element }, index) => {
    if (!live.has(element.key)) cards.splice(index, 0, { element, phase: 'exit' });
  });
  return cards;
}

function PresenceCard({ element, phase, spaced, remove }: Card & { spaced: boolean; remove: (key: ReactElement['key']) => void }) {
  const exiting = phase === 'exit';
  const key = element.key;
  useEffect(() => {
    if (!exiting) return;
    const timer = window.setTimeout(() => remove(key), RAIL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [exiting, key, remove]);
  // Offset the flex gap as the row shrinks, including when the first card leaves.
  const gap = spaced ? (exiting ? '-mb-1.5' : 'starting:-mb-1.5') : '';
  const motion = exiting
    ? 'pointer-events-none grid-rows-[0fr] translate-x-[12px] opacity-0 ease-in'
    : `grid-rows-[1fr] ${RAIL_ENTER_MOTION} starting:grid-rows-[0fr] starting:translate-x-[10px] starting:opacity-0`;
  return (
    <div data-presence={phase} inert={exiting} style={exiting ? { transitionDuration: `${RAIL_EXIT_MS}ms` } : undefined}
      className={phase === 'still' ? 'grid grid-rows-[1fr]' : `grid transition-[grid-template-rows,translate,opacity,margin-bottom] ${gap} ${motion}`}>
      <div className="min-h-0 min-w-0 overflow-clip">{element}</div>
    </div>
  );
}

export function WorkGroup({ children, ...group }: Omit<ComponentProps<typeof RailGroup>, 'phase'>) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [state, setState] = useState(() => ({ children, reduced, cards: cardsOf(children, [], false) }));
  if (children !== state.children || reduced !== state.reduced) {
    setState({ children, reduced, cards: cardsOf(children, state.cards, !reduced) });
  }
  const remove = useCallback((key: ReactElement['key']) => {
    setState(old => ({ ...old, cards: old.cards.filter(card => card.element.key !== key || card.phase !== 'exit') }));
  }, []);
  if (!state.cards.length) return null;
  const phase = state.cards.every(card => card.phase === 'exit') ? 'exit'
    : state.cards.some(card => card.phase === 'still') ? 'still' : 'enter';
  return <RailGroup {...group} phase={phase}>
    {state.cards.map(card => <PresenceCard key={card.element.key} {...card} spaced={!group.queued && state.cards.length > 1} remove={remove} />)}
  </RailGroup>;
}

interface ActiveProps {
  readonly ticking: boolean;
  readonly running: readonly RailSlice[];
  readonly playbooks: readonly RailPlaybook[];
  readonly agents: readonly RunningAgent[];
  readonly architecture: RailArchitecture | null;
  readonly abTests: readonly RailAbTest[];
  readonly projectId: string;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenPlaybook: (runId: RunId) => void;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** Active: the slices in flight, the playbook runs, the A/B tests, the Architecture review, then the other agents working for Lead; a click opens the slice, the run or the agent's transcript. */
export function ActiveWork({ running, playbooks, abTests, agents, architecture, ticking, onOpenSlice, onOpenPlaybook, onOpenAgent, projectId }: ActiveProps) {
  const count = running.length + playbooks.length + abTests.length + agents.length + (architecture ? 1 : 0);
  const now = useNow(ticking);
  return (
    <WorkGroup title="Active" count={count}>
      {running.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} now={now} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} now={now} onOpenPlaybook={onOpenPlaybook} />
      ))}
      {abTests.map((test) => (
        <AbTestRow key={test.runId} test={test} now={now} onOpenAgent={onOpenAgent} projectId={projectId} />
      ))}
      {architecture && (
        <ArchitectureRow key={architecture.runId} review={architecture} now={now} onOpenAgent={onOpenAgent} projectId={projectId} />
      )}
      {agents.map((agent) => {
        const tone = STEP_STATUS_TONE[agent.state === 'done' ? 'succeeded' : agent.state];
        return <div key={agent.sessionId} className="[&_[data-tone=building]]:text-foreground">
          <StatusRow
            layout="stacked"
            tone={tone}
            title={<span className="block truncate" title={plainTitle(agent.title)}>{plainTitle(agent.title)}</span>}
            meta={agent.agent}
            cue={elapsedOf(agent, now)}
            badge={agent.state === 'running' ? undefined : <StatusBadge tone={tone} icon={false}>{agent.state}</StatusBadge>}
            onClick={() => onOpenAgent(agent)}
          />
        </div>;
      })}
    </WorkGroup>
  );
}

/** Queued, in queue order: each row opens its slice. */
export function QueuedWork({ queued, onOpenSlice }: { readonly queued: readonly RailSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <WorkGroup title="Queued" count={queued.length} queued>
      {queued.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} cue={item.status.kind === 'queued' && item.status.queuePosition !== null ? `#${item.status.queuePosition}` : item.status.label} onOpenSlice={onOpenSlice} />
      ))}
    </WorkGroup>
  );
}
