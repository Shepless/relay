import { navigate, projectHref, prototypeHref } from '../layouts/nav';
import { displaySubject, plainTitle } from './display-subject';
import { isInFlight, mergeActivityLabel, needsOwner, sliceStatusOf, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Children, isValidElement, useCallback, useEffect, useMemo, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { useMediaQuery } from '../ui/use-media-query';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RAIL_ENTER_MOTION, RAIL_EXIT_MS, RailGroup } from './lead-rail-parts';
import { LaneList, laneStepOf, playbookStepMs, prototypeLabel, spent, stepAgentOf, TRACK_STATE } from './PlaybookRunCard';
import { reviewTitle } from './ArchitectureReviewCard';
import { Progress } from './relay/Form';
import type { RunningAgent } from './lead-chat-state';
import { CardError, useCardAction } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { ItemCard } from './relay/ItemCard';
import { StatusRow } from './relay/Panel';
import { SliceStatusIcon, STEP_STATUS_TONE, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { HostBadge, ModelBadge, StepRunner } from './relay/StepRunner';
import { S1StepTrack, StepNode } from './StepTrack';
import { ChecksOffChip, duration, RailSliceTrack, slotWaitLabel, StepGlyph, waitsForSlot } from './SliceStepTrack';
import { useMachineName, useWorkerNames } from './worker-names';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
type RailPlaybook = ViewValue<'workRail'>['playbooks'][number];
type RailArchitecture = NonNullable<ViewValue<'workRail'>['architecture']>;
type RailAbTest = NonNullable<ViewValue<'workRail'>['abTests']>[number];
interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
export interface RailWork {
  /** Waiting on the owner: listed in the Inbox, counted by `/status`. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  /** The whole queue's size; `queued` lists its start. */
  readonly queuedTotal: number;
  readonly running: readonly RailSlice[];
  /** The playbook runs under way; one waiting at its gate is in the Inbox. */
  readonly playbooks: readonly RailPlaybook[];
  /** The Architecture review under way; null when none is. */
  readonly architecture: RailArchitecture | null;
  /** The open A/B tests. */
  readonly abTests: readonly RailAbTest[];
  /** The sessions the playbooks' steps, the review's pass and the A/B tests' trials run in, ended ones too: the rail shows each once, as its card, not again as an agent. */
  readonly shownSessions: ReadonlySet<SessionId>;
}

/**
 * Sorts the bounded `workRail` view by `sliceStatusOf` alone. A slice held for the system or stopped by the owner is
 * left off: the rail shows only what is queued or running, and what needs the owner is in the Inbox.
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
  const playbooks = value.playbooks.filter((run) => run.state === 'running');
  const architecture = value.architecture ?? null;
  const shownSessions = new Set(value.playbooks.flatMap((run) => run.steps.flatMap((step) => [step.sessionId, ...(step.lanes?.map((lane) => lane.sessionId) ?? [])].filter((id) => id !== null))));
  if (architecture?.sessionId) shownSessions.add(architecture.sessionId);
  const abTests = value.abTests ?? [];
  for (const { sessionIds } of abTests) for (const id of sessionIds) shownSessions.add(id);
  return { owner, queued, queuedTotal: value.queuedTotal ?? queued.length, running, playbooks, architecture, abTests, shownSessions };
}

/** The project's live work for the Lead rail, from the bounded `workRail` view; null until it first arrives. */
export function useRailWork(projectId: string): RailWork | null {
  const value = useLastReady(useView({ name: 'workRail', projectId }));
  return useMemo(() => (value === null ? null : railWorkOf(value)), [value]);
}

const sentence = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

interface SliceCardProps extends RailSlice {
  /** The right of the card's top line: a queue position. */
  readonly cue?: string;
  /** Shows the live step, its elapsed time and model (an active slice). */
  readonly now?: number;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  /** The remote worker running the live step. */
  readonly worker?: string | undefined;
  /** The main Relay machine, which runs the step when no remote worker does. */
  readonly machineName?: string | undefined;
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
  /** The machine badge, beside the work type. */
  readonly host?: ReactNode;
  readonly stepType?: string | undefined;
  readonly activeModel: string | undefined;
  readonly activeRunner: string | undefined;
  readonly activeEffort?: string | undefined;
  readonly waiting?: string | undefined;
  /** Parallel lanes list every running model below, so no single model is named here. */
  readonly hideRunner?: boolean;
}

function WorkMetadata({ workflow, host, stepType, activeModel, activeRunner, activeEffort, waiting, hideRunner }: MetadataProps) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex max-w-full overflow-hidden text-foreground/80 *:text-inherit">
        {workflow}
      </span>
      {host}
      {waiting ? <span className="ml-auto">{waiting}</span> : hideRunner ? null : <StepRunner stepType={stepType} model={activeModel} runner={activeRunner} effort={activeEffort} className="ml-auto flex min-w-0 items-center gap-1" />}
    </div>
  );
}

const currentStepType = ({ currentStep, stepTypes }: WorkRailSlice) => (currentStep ? stepTypes?.[currentStep] : undefined);

function sliceTiming(slice: WorkRailSlice, now: number | undefined) {
  const elapsedMs = now !== undefined && slice.stepStartedAt !== undefined ? now - slice.stepStartedAt : undefined;
  const active = slice.currentStep ? slice.stepNames?.indexOf(slice.currentStep) : undefined;
  let total = elapsedMs;
  slice.stepDurationsMs?.forEach((ms, index) => {
    // The live step's own time replaces its last attempt's; between steps that attempt still counts.
    if (ms !== null && (index !== active || elapsedMs === undefined)) total = (total ?? 0) + ms;
  });
  // With no step timed yet, the run's own age is the total.
  if (total === undefined && now !== undefined && slice.runStartedAt !== undefined) total = now - slice.runStartedAt;
  return { elapsedMs, totalMs: total };
}

/** Said of the live step in place of the runner: a slot it still waits for, else what the merge is doing. */
function waitingWords(slice: WorkRailSlice, status: SliceStatus): string | undefined {
  return slotWaitLabel(slice.waitingFor, status) ?? (slice.mergeActivity && status.kind === 'building' ? mergeActivityLabel(slice.mergeActivity) : undefined);
}

function SliceCard({ slice, status, cue, now, onOpenSlice, worker, machineName }: SliceCardProps) {
  const { elapsedMs, totalMs } = sliceTiming(slice, now);
  const showSteps = now !== undefined && slice.currentStep;
  const waiting = waitingWords(slice, status);
  return (
    <ItemCard singleLine kind="slice" title={sliceTitle(slice)} cue={cue ?? (totalMs === undefined ? undefined : duration(totalMs))} onClick={() => onOpenSlice(slice.sliceId)}
      indicator={showSteps ? null : <SliceStatusIcon status={status} className={status.kind === 'building' ? 'text-foreground' : ''} />}>
      <WorkMetadata stepType={currentStepType(slice)} activeModel={slice.activeModel} activeRunner={slice.activeRunner} activeEffort={slice.activeEffort} waiting={waiting}
        workflow={<WorkTypeLabel type={workTypeFromSlug(slice.workflowSlug)} label={readable(slice.workflowSlug)} />}
        // Between retries or queued for a slot, the step is on no machine yet.
        host={<>{slice.checksOff && <ChecksOffChip />}{showSteps && status.kind === 'building' && !waitsForSlot(slice.waitingFor) && <HostBadge worker={worker} machineName={machineName} />}</>} />
      {showSteps && <RailSliceTrack elapsedMs={elapsedMs} slice={slice} status={status} />}
    </ItemCard>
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

interface PlaybookActionsProps {
  readonly projectId: string;
  readonly run: RailPlaybook;
  readonly active: RailPlaybook['steps'][number] | undefined;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** The card itself opens the run; a lane opens its own model's transcript and the badge its Prototype. Null when it has neither. */
function playbookActions({ projectId, run, active, onOpenAgent }: PlaybookActionsProps) {
  const { prototype } = run;
  const lanes = active?.lanes === undefined ? null : (
    <LaneList name={active.name} lanes={active.lanes} onOpen={(lane) => {
      const agent = stepAgentOf(displaySubject(run.objective, run.title, 140), laneStepOf(active, lane));
      if (agent !== null) onOpenAgent(agent);
    }} />
  );
  if (prototype === undefined) return lanes;
  return (
    <>
      <Button size="sm" variant="outline" icon="git-branch" className="max-w-full" title="Open Prototype"
        onClick={() => navigate(prototypeHref(projectId, prototype.sessionId))}>
        <span className="truncate">{prototypeLabel(prototype)}</span>
      </Button>
      {lanes}
    </>
  );
}

/** A playbook run as a rail card, opening its inspector. */
function PlaybookRow({ projectId, run, now, onOpenPlaybook, onOpenAgent }: { readonly projectId: string; readonly run: RailPlaybook; readonly now: number; readonly onOpenPlaybook: (runId: RunId) => void; readonly onOpenAgent: (agent: RunningAgent) => void }) {
  const active = run.steps.find(step => step.status === 'running');
  const showSteps = run.steps.length > 1;
  return (
    <ItemCard singleLine kind="playbook" title={displaySubject(run.objective, run.title, 140)} cue={duration(now - run.createdAt)}
      indicator={showSteps ? null : <StepNode state="active" label="Running" />}
      onClick={() => onOpenPlaybook(run.runId)}
      actions={playbookActions({ projectId, run, active, onOpenAgent })}>
      <WorkMetadata stepType={active?.type} activeModel={active?.model} activeRunner={active?.runner} hideRunner={active?.lanes !== undefined} workflow={
        <span className="inline-flex min-w-0 items-center gap-1 font-medium">
          <StepGlyph name={run.workflowSlug} />
          <span className="truncate">{plainTitle(run.title)}</span>
        </span>
      } />
      {showSteps && <S1StepTrack steps={run.steps.map(step => playbookStep(step, now))} />}
    </ItemCard>
  );
}

interface ArchitectureRowProps {
  readonly review: RailArchitecture;
  readonly now: number;
  readonly onOpenAgent: (agent: RunningAgent) => void;
  readonly projectId: string;
}

/** The System Architecture review under way: opens Architecture or its active pass transcript. */
function ArchitectureRow({ review, now, onOpenAgent, projectId }: ArchitectureRowProps) {
  const onOpenArchitecture = () => navigate(projectHref(projectId, 'architecture', { mode: 'architecture' }));
  const title = reviewTitle();
  const { sessionId, startedAt } = review;
  const inspect = sessionId === null ? null : () => onOpenAgent({ sessionId, agent: 'Architecture', title, kind: 'worker', state: 'running', startedAt, endedAt: null });
  return (
    <ItemCard kind="architecture" singleLine title={title} cue={duration(now - startedAt)} indicator={<StepNode state={review.state === 'paused' ? 'needs_user' : 'active'} label={review.state === 'paused' ? 'Paused' : 'Running'} />}
      onClick={inspect ?? onOpenArchitecture}
      actions={<div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant="ghost" onClick={onOpenArchitecture}>Open Architecture</Button>
      </div>}>
      {review.model !== undefined && <ModelBadge model={review.model} runner={review.runner} size={14} className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" />}
      <div className="caption flex items-baseline gap-2 text-muted-foreground">
        <p className="min-w-0 flex-1 truncate" title={review.label}>{review.label}</p>
        <span className="shrink-0 tabular-nums">
          {review.checkedAreas}{review.totalAreas !== null ? ` / ${review.totalAreas}` : ''}
        </span>
      </div>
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
    <ItemCard kind="abtest" singleLine title={title} cue={duration(now - startedAt)} indicator={<Icon name="flask-conical" size={14} />}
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

function WorkGroup({ children, ...group }: Omit<ComponentProps<typeof RailGroup>, 'phase'>) {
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
  const workers = useWorkerNames(running.map((item) => item.slice.activeWorkerId));
  const machineName = useMachineName();
  return (
    <WorkGroup title="Active" count={count}>
      {running.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} now={now} onOpenSlice={onOpenSlice} worker={workers.get(item.slice.activeWorkerId ?? '')} machineName={machineName} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} projectId={projectId} run={run} now={now} onOpenPlaybook={onOpenPlaybook} onOpenAgent={onOpenAgent} />
      ))}
      {abTests.map((test) => (
        <AbTestRow key={test.runId} test={test} now={now} onOpenAgent={onOpenAgent} projectId={projectId} />
      ))}
      {architecture && (
        <ArchitectureRow key={architecture.runId} review={architecture} now={now} onOpenAgent={onOpenAgent} projectId={projectId} />
      )}
      {agents.map((agent) => (
        <div key={agent.sessionId} className="[&_[data-tone=building]]:text-foreground">
          <StatusRow
            layout="stacked"
            tone={STEP_STATUS_TONE[agent.state === 'done' ? 'succeeded' : agent.state]}
            title={<span className="block truncate" title={plainTitle(agent.title)}>{plainTitle(agent.title)}</span>}
            meta={agent.agent}
            cue={elapsedOf(agent, now)}
            onClick={() => onOpenAgent(agent)}
          />
        </div>
      ))}
    </WorkGroup>
  );
}

/** Queued, in queue order: each row opens its slice. */
export function QueuedWork({ queued, total, onOpenSlice }: { readonly queued: readonly RailSlice[]; readonly total: number; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <WorkGroup title="Queued" count={total} queued>
      {queued.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} cue={item.status.kind === 'queued' && item.status.queuePosition !== null ? `#${item.status.queuePosition}` : item.status.label} onOpenSlice={onOpenSlice} />
      ))}
      {total > queued.length && <p className="caption px-2 py-1 text-muted-foreground tabular-nums">Showing the next {queued.length} of {total}</p>}
    </WorkGroup>
  );
}
