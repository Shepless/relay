import { displaySubject, plainTitle } from './display-subject';
import { isInFlight, needsOwner, sliceStatusOf, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Children, Fragment, isValidElement, useCallback, useEffect, useMemo, useState, type ComponentProps, type ReactElement } from 'react';
import { useMediaQuery } from '../ui/use-media-query';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RAIL_ENTER_MOTION, RAIL_EXIT_MS, RailCard, RailGroup } from './lead-rail-parts';
import { RUN_STYLE } from './PlaybookRunCard';
import type { RunningAgent } from './lead-chat-state';
import { Icon, type IconName } from './relay/Icon';
import { pressable, StatusRow } from './relay/Panel';
import { SliceStatusIcon, StatusBadge, STEP_STATUS_TONE, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { BrandIcon } from './relay/BrandIcon';
import { modelBrandOf } from './relay/brands';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { duration } from './SliceStepTrack';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
export type RailPlaybook = ViewValue<'workRail'>['playbooks'][number];
export interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
export interface RailWork {
  /** Waiting on the owner: shown under Needs you. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  readonly running: readonly RailSlice[];
  /** The playbook runs, grouped as the slices are: waiting at their gate or running. */
  readonly playbooks: {
    readonly owner: readonly RailPlaybook[];
    readonly running: readonly RailPlaybook[];
  };
  /** The sessions the playbooks' steps ran in: the rail shows each once, as its run, not again as an agent. */
  readonly playbookSessions: ReadonlySet<SessionId>;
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
  const playbookSessions = new Set(value.playbooks.flatMap((run) => run.steps.flatMap((step) => (step.sessionId === null ? [] : [step.sessionId]))));
  return { owner, queued, running, playbooks, playbookSessions };
}

/** The project's live work for the Lead rail, from the bounded `workRail` view; null until it first arrives. */
export function useRailWork(projectId: string): RailWork | null {
  const value = useLastReady(useView({ name: 'workRail', projectId }));
  return useMemo(() => (value === null ? null : railWorkOf(value)), [value]);
}

const sentence = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
const joined = (parts: readonly (string | undefined)[]): string | undefined => parts.filter(Boolean).join(' · ') || undefined;

const PLAYBOOK_STEP_ICONS = new Map<string, IconName>([
  ['architecture', 'Blueprint'], ['ui_design', 'Palette'], ['research', 'Binoculars'], ['design', 'Palette'], ['build', 'Wrench'],
  ['review', 'Eye'], ['test', 'Flask'], ['checks', 'Flask'], ['repair', 'FirstAidKit'], ['merge', 'GitMerge'],
  ['replan', 'Blueprint'], ['resolve_conflict', 'GitMerge'], ['rebase_repair', 'FirstAidKit'],
]);

function playbookStepIcon(name: string, workflowSlug?: string) {
  const key = name.toLowerCase().replace(/[ -]/g, '_');
  if (key === 'design' && (workflowSlug === 'architecture' || workflowSlug === 'ui_design')) return PLAYBOOK_STEP_ICONS.get(workflowSlug);
  if (key === 'investigate' && workflowSlug === 'research') return PLAYBOOK_STEP_ICONS.get(workflowSlug);
  return PLAYBOOK_STEP_ICONS.get(key);
}

interface SliceCardProps extends RailSlice {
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

function SliceMetadata({ workflowSlug, activeModel, activeRunner, activeEffort }: WorkRailSlice) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex max-w-full overflow-hidden rounded-md bg-edge px-1.5 py-0.5">
        <WorkTypeLabel type={workTypeFromSlug(workflowSlug)} label={readable(workflowSlug)} />
      </span>
      {activeModel && <span className="flex min-w-0 items-center gap-1">
        <BrandIcon name={modelBrandOf(activeModel, activeRunner ?? '')} />
        <span className="truncate" title={activeModel}>{activeModel}</span>
        {activeEffort && <span className="shrink-0"> · {readable(activeEffort)}</span>}
      </span>}
    </div>
  );
}

export function SliceCard({ slice, status, cue, now, onOpenSlice }: SliceCardProps) {
  const elapsed = now !== undefined && slice.stepStartedAt !== undefined ? duration(now - slice.stepStartedAt) : undefined;
  return (
    <div {...pressable(() => onOpenSlice(slice.sliceId))} data-kind="slice"
      className="flex min-w-0 cursor-pointer flex-col gap-1 p-2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      <div className="flex items-center gap-1.5">
        <SliceStatusIcon status={status} className={status.kind === 'building' ? 'text-primary' : ''} />
        <p className="line-clamp-2 text-[13px] leading-snug font-semibold wrap-anywhere">{sliceTitle(slice)}</p>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{cue ?? elapsed}</span>
      </div>
      <SliceMetadata {...slice} />
      {(now !== undefined || needsOwner(status)) && slice.currentStep && <StepTrack slice={slice} status={status} />}
      {status.kind === 'waiting_owner' && <span className="text-xs text-warning wrap-anywhere">{joined([status.label, plainTitle(status.reason)])}</span>}
    </div>
  );
}

const STEP_STYLE = {
  succeeded: { label: 'Done', node: 'bg-primary text-primary-foreground' },
  failed: { label: 'Failed', node: 'border-[1.5px] border-destructive/80 text-destructive' },
  pending: { label: 'Pending', node: 'border-[1.5px] border-muted-foreground/40' },
  waiting: { label: 'Needs you', node: 'border-[1.5px] border-warning/80' },
  active: { label: 'Running', node: 'border-[1.75px] border-primary bg-primary/12 ring-[2.5px] ring-primary/16' },
};

function StepNode({ state }: { state: keyof typeof STEP_STYLE }) {
  return (
    <span className={`inline-flex size-4 items-center justify-center rounded-full ${STEP_STYLE[state].node}`}>
      {state === 'succeeded' && <Icon name="Check" size={12} />}
      {state === 'failed' && <Icon name="x" size={12} className="stroke-[2.5]" />}
      {state === 'active' && <span className="size-[5px] rounded-full bg-primary" />}
    </span>
  );
}

function stepOutcomeOf(outcomes: WorkRailSlice['stepOutcomes'], name: string | undefined) {
  return name !== undefined && outcomes && Object.hasOwn(outcomes, name) ? outcomes[name] : undefined;
}

function spent(done: boolean, ms: number | null | undefined) {
  if (!done || ms == null) return '';
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? ` (${duration(ms)})` : ` (${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
}

function StepTrack({ slice, status }: RailSlice) {
  const { currentStep, stepNames, stepOutcomes } = slice;
  if (!currentStep) return null;
  const names = stepNames?.includes(currentStep) ? stepNames : [currentStep];
  const current = needsOwner(status) ? 'waiting' : 'active';
  return (
    <div className="flex min-w-0 items-start gap-1 overflow-x-auto p-1">
      {names.map((name, i) => {
        const state = name === currentStep ? current : stepOutcomeOf(stepOutcomes, name) ?? 'pending';
        const title = readable(name);
        const word = state === 'active' && status.kind === 'retrying' ? 'Retrying' : STEP_STYLE[state].label;
        const label = `${title} · ${word}${spent(state === 'succeeded', slice.stepDurationsMs?.[i])}`;
        const connected = names[i - 1] !== currentStep && stepOutcomeOf(stepOutcomes, names[i - 1]) === 'succeeded';
        return (
          <Fragment key={name}>
            {i > 0 && <span className={`mt-[7.25px] h-[1.5px] min-w-3 flex-1 rounded-full ${connected ? 'bg-primary/70' : 'bg-muted-foreground/40'}`} />}
            <Tooltip>
              <TooltipTrigger asChild>
                <span role="img" tabIndex={0} aria-label={label} className="flex shrink-0 flex-col items-center gap-[5px] rounded-sm focus-visible:outline-2 focus-visible:outline-primary">
                  <StepNode state={state} />
                  <span className={`text-[10.5px] whitespace-nowrap ${state === 'active' ? 'font-medium text-primary' : 'text-muted-foreground'}`}>{title}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent className="tabular-nums">{label}</TooltipContent>
            </Tooltip>
          </Fragment>
        );
      })}
    </div>
  );
}

const optionalDetail = (detail: string | undefined) => (detail === undefined ? {} : { detail });

/** A run's status line: the step it waits at or runs, then its workflow, step counter, model and elapsed time. */
function playbookStatus(run: RailPlaybook, now: number) {
  const waiting = run.steps.find((step) => step.status === 'waiting');
  const active = waiting ?? run.steps.find((step) => step.status === 'running');
  const position = active === undefined ? 0 : run.steps.indexOf(active) + 1;
  if (active === undefined || (waiting === undefined && run.state !== 'running')) return { status: { label: RUN_STYLE[run.state].word, ...optionalDetail(plainTitle(run.title)) }, position };
  const elapsed = waiting !== undefined || active.startedAt === null ? undefined : duration(now - active.startedAt);
  const label = waiting === undefined ? sentence(active.name) : 'Waiting at gate';
  const icon = waiting === undefined ? playbookStepIcon(active.name, run.workflowSlug) : undefined;
  const detail = joined([plainTitle(run.title), waiting && `${position}/${run.steps.length}`]);
  return { status: { label, icon, ...optionalDetail(detail) }, position, elapsed, model: active.model };
}

/** A playbook run as a rail card, opening its inspector; `cue` is what the group says of it (its wait, its age). */
export function PlaybookRow({ run, cue, now, onOpenPlaybook }: { readonly run: RailPlaybook; readonly cue: string; readonly now: number; readonly onOpenPlaybook: (runId: RunId) => void }) {
  const { status, position, elapsed, model } = playbookStatus(run, now);
  return (
    <RailCard
      tone={RUN_STYLE[run.state].tone}
      title={displaySubject(run.objective, run.title, 140)}
      cue={elapsed ?? cue}
      model={model}
      status={status}
      {...(run.state === 'running' && position > 0 ? { progress: { step: position, total: run.steps.length } } : {})}
      onClick={() => onOpenPlaybook(run.runId)}
    />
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
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenPlaybook: (runId: RunId) => void;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** Active: the slices in flight, the playbook runs, then the other agents working for Lead; a click opens the slice, the run or the agent's transcript. */
export function ActiveWork({ running, playbooks, agents, ticking, onOpenSlice, onOpenPlaybook, onOpenAgent }: ActiveProps) {
  const count = running.length + playbooks.length + agents.length;
  const now = useNow(ticking);
  return (
    <WorkGroup title="Active" count={count}>
      {running.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} now={now} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} cue={duration(now - run.createdAt)} now={now} onOpenPlaybook={onOpenPlaybook} />
      ))}
      {agents.map((agent) => {
        const tone = STEP_STATUS_TONE[agent.state === 'done' ? 'succeeded' : agent.state];
        return <StatusRow
          key={agent.sessionId}
          layout="stacked"
          tone={tone}
          title={plainTitle(agent.title)}
          meta={agent.agent}
          cue={elapsedOf(agent, now)}
          badge={agent.state === 'running' ? undefined : <StatusBadge tone={tone} icon={false}>{agent.state}</StatusBadge>}
          onClick={() => onOpenAgent(agent)}
        />;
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
