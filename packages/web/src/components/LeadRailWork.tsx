import { displaySubject, plainTitle } from './display-subject';
import { isInFlight, needsOwner, sliceStatusOf, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Fragment, useMemo } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RailCard, RailGroup } from './lead-rail-parts';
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

const STEP_ICONS = new Map<string, IconName>([
  ['architecture', 'Blueprint'], ['ui_design', 'Palette'], ['research', 'Binoculars'], ['design', 'Palette'], ['build', 'Wrench'],
  ['review', 'Eye'], ['test', 'Flask'], ['checks', 'Flask'], ['repair', 'FirstAidKit'], ['merge', 'GitMerge'],
  ['replan', 'Blueprint'], ['resolve_conflict', 'GitMerge'], ['rebase_repair', 'FirstAidKit'],
]);

function stepIcon(name: string, workflowSlug?: string) {
  const key = name.toLowerCase().replace(/[ -]/g, '_');
  if (key === 'design' && (workflowSlug === 'architecture' || workflowSlug === 'ui_design')) return STEP_ICONS.get(workflowSlug);
  if (key === 'investigate' && workflowSlug === 'research') return STEP_ICONS.get(workflowSlug);
  return STEP_ICONS.get(key);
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
      className="flex min-w-0 cursor-pointer flex-col gap-1 p-2.5 focus-visible:outline-2 focus-visible:outline-primary">
      <div className="flex items-center gap-1.5">
        <SliceStatusIcon status={status} size={16} />
        <p className="line-clamp-2 text-[13px] leading-snug font-semibold wrap-anywhere">{sliceTitle(slice)}</p>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{cue ?? elapsed}</span>
      </div>
      <SliceMetadata {...slice} />
      {now !== undefined && slice.currentStep && <StepTrack slice={slice} status={status} />}
      {status.kind === 'waiting_owner' && <span className="text-xs text-warning wrap-anywhere">{joined([status.label, plainTitle(status.reason)])}</span>}
    </div>
  );
}

const STEP_OUTCOME_APPEARANCE = {
  succeeded: { label: 'Done', tone: 'text-success' },
  failed: { label: 'Failed', tone: 'text-destructive' },
  pending: { label: 'Pending', tone: 'text-muted-foreground' },
};

function stepOutcomeOf(outcomes: WorkRailSlice['stepOutcomes'], name: string | undefined) {
  return name !== undefined && outcomes && Object.hasOwn(outcomes, name) ? outcomes[name] : undefined;
}

function StepTrack({ slice, status }: RailSlice) {
  const { currentStep, stepIndex, stepTotal, stepNames, stepOutcomes, workflowSlug } = slice;
  if (!currentStep) return null;
  const current = status.kind === 'retrying' ? 'Retrying' : 'Running';
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
      <div className="flex min-w-0 max-w-[63%] flex-1 items-center gap-1 overflow-x-auto p-1">
        {stepNames?.map((name, i) => {
          const active = name === currentStep;
          const outcome = stepOutcomeOf(stepOutcomes, name) ?? 'pending';
          const done = !active && outcome === 'succeeded';
          const appearance = active ? { label: current, tone: 'text-info' } : STEP_OUTCOME_APPEARANCE[outcome];
          const label = `${readable(name)} · ${appearance.label}`;
          const connected = (active || done) && stepOutcomeOf(stepOutcomes, stepNames[i - 1]) === 'succeeded';
          return (
            <Fragment key={name}>
              {i > 0 && <span className={`h-px min-w-1 flex-1 ${connected ? 'bg-success' : 'bg-field-edge'}`} />}
              <Tooltip>
                <TooltipTrigger asChild>
                  <span role="img" tabIndex={0} aria-label={label} className={`relative shrink-0 rounded-sm focus-visible:outline-2 focus-visible:outline-primary ${appearance.tone}`}>
                    <Icon name={stepIcon(name, workflowSlug) ?? 'FlowArrow'} size={16} />
                    {done && <Icon name="Check" size={12} className="absolute -right-1 -bottom-1 rounded-full bg-card" />}
                    {active && <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-info ring-2 ring-card" />}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            </Fragment>
          );
        })}
      </div>
      <span className="flex min-w-0 gap-1 font-medium text-info tabular-nums">
        <span className="truncate">{readable(currentStep)}</span>
        {stepIndex && stepTotal ? <span className="shrink-0"> · {stepIndex}/{stepTotal}</span> : null}
      </span>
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
  const icon = waiting === undefined ? stepIcon(active.name, run.workflowSlug) : undefined;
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
  if (count === 0) return null;
  return (
    <RailGroup title="Active" count={count}>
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
    </RailGroup>
  );
}

/** Queued, in queue order: each row opens its slice. */
export function QueuedWork({ queued, onOpenSlice }: { readonly queued: readonly RailSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  if (queued.length === 0) return null;
  return (
    <RailGroup title="Queued" count={queued.length} queued>
      {queued.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} cue={item.status.kind === 'queued' && item.status.queuePosition !== null ? `#${item.status.queuePosition}` : item.status.label} onOpenSlice={onOpenSlice} />
      ))}
    </RailGroup>
  );
}
