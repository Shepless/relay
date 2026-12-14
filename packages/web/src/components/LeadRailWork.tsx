import { isInFlight, needsOwner, sliceStatusOf, type RpcOutput, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RailCard, RailGroup, RailNote } from './lead-rail-parts';
import { RUN_STYLE } from './PlaybookRunCard';
import type { RunningAgent } from './lead-chat-state';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusBadge, type StatusTone } from './relay/Status';
import { TextLink } from './relay/Extras';
import { duration } from './SliceStepTrack';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
type Release = RpcOutput<'release.list'>['releases'][number];
export type RailPlaybook = ViewValue<'workRail'>['playbooks'][number];
export interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
export interface RailWork {
  /** Waiting on the owner: shown under Needs you. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  readonly running: readonly RailSlice[];
  readonly recent: readonly RailSlice[];
  /** The playbook runs, grouped as the slices are: waiting at their gate, running, and finished. */
  readonly playbooks: {
    readonly owner: readonly RailPlaybook[];
    readonly running: readonly RailPlaybook[];
    readonly recent: readonly RailPlaybook[];
  };
  /** The sessions the playbooks' steps ran in: the rail shows each once, as its run, not again as an agent. */
  readonly playbookSessions: ReadonlySet<SessionId>;
}

/**
 * Sorts the bounded `workRail` view by `sliceStatusOf` alone. A slice held for the system or stopped by the owner is
 * left off: the rail shows what needs the owner, and what is queued, running or just finished.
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
  const recent = value.recent.map((slice) => ({ slice, status: sliceStatusOf(slice) }));
  const playbooks = {
    owner: value.playbooks.filter((run) => run.state === 'awaiting_gate'),
    running: value.playbooks.filter((run) => run.state === 'running'),
    recent: value.playbooks.filter((run) => run.state !== 'awaiting_gate' && run.state !== 'running'),
  };
  const playbookSessions = new Set(value.playbooks.flatMap((run) => run.steps.flatMap((step) => (step.sessionId === null ? [] : [step.sessionId]))));
  return { owner, queued, running, recent, playbooks, playbookSessions };
}

/** The project's live work for the Lead rail, from the bounded `workRail` view; null until it first arrives. */
export function useRailWork(projectId: string): RailWork | null {
  const value = useLastReady(useView({ name: 'workRail', projectId }));
  return useMemo(() => (value === null ? null : railWorkOf(value)), [value]);
}

const AGENT_TONE: Readonly<Record<RunningAgent['state'], StatusTone>> = { running: 'building', done: 'completed', failed: 'failed' };

const sentence = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
const joined = (parts: readonly (string | undefined)[]): string | undefined => parts.filter(Boolean).join(' · ') || undefined;

interface SliceCardProps extends RailSlice {
  /** The right of the card's top line: a queue position, an age. */
  readonly cue?: string;
  /** Shows the live step, its elapsed time and model (an active slice). */
  readonly now?: number;
  /** What follows the status label when the slice is not live: a hold's reason, an age. */
  readonly detail?: string;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** A slice as a rail card: its milestone, a 2-line title and, when queued, no status line at all. */
export function SliceCard({ slice, status, cue, now, detail, onOpenSlice }: SliceCardProps) {
  const queued = status.kind === 'queued';
  const live = sliceLiveFacts(slice, now);
  return (
    <RailCard
      kind="slice"
      tone={SLICE_STATUS_TONE[status.kind]}
      title={slice.title}
      tags={slice.milestoneCode === null ? [] : [slice.milestoneCode]}
      {...(cue === undefined ? {} : { cue })}
      {...(queued ? { dim: true } : { status: { label: live?.label ?? status.label, ...optionalDetail(live === undefined ? detail : live.detail) } })}
      {...(live?.progress === undefined ? {} : { progress: live.progress })}
      onClick={() => onOpenSlice(slice.sliceId)}
    />
  );
}

/** An active slice's live step: its name, how long it has run and on what model, and its place in the workflow. */
function sliceLiveFacts(slice: WorkRailSlice, now: number | undefined) {
  if (now === undefined || slice.currentStep === null) return undefined;
  const elapsed = slice.stepStartedAt === undefined ? undefined : duration(now - slice.stepStartedAt);
  const progress = slice.stepIndex !== undefined && slice.stepTotal ? { step: slice.stepIndex + 1, total: slice.stepTotal } : undefined;
  return { label: sentence(slice.currentStep), detail: joined([elapsed, slice.activeModel]), progress };
}

const optionalDetail = (detail: string | undefined) => (detail === undefined ? {} : { detail });

/** The first line of a run's objective, cut to a card's two lines: the run's own subject, not the workflow's name. */
function subjectOf(run: RailPlaybook): string {
  const line = run.objective.trim().split('\n')[0] ?? '';
  return line === '' ? run.title : line.length > SUBJECT_MAX ? `${line.slice(0, SUBJECT_MAX - 1)}…` : line;
}
const SUBJECT_MAX = 140;

/** A run's status line: the step it waits at or runs, then its workflow, step counter, model and elapsed time. */
function playbookStatus(run: RailPlaybook, now: number) {
  const waiting = run.steps.find((step) => step.status === 'waiting');
  const active = waiting ?? run.steps.find((step) => step.status === 'running');
  const position = active === undefined ? 0 : run.steps.indexOf(active) + 1;
  if (active === undefined || (waiting === undefined && run.state !== 'running')) return { status: { label: RUN_STYLE[run.state].word, ...optionalDetail(run.title) }, position };
  const elapsed = waiting !== undefined || active.startedAt === null ? undefined : duration(now - active.startedAt);
  const label = waiting === undefined ? sentence(active.name) : 'Waiting at gate';
  return { status: { label, ...optionalDetail(joined([run.title, `${position}/${run.steps.length}`, active.model, elapsed])) }, position };
}

/** A playbook run as a rail card, opening its inspector; `cue` is what the group says of it (its wait, its age). */
export function PlaybookRow({ run, cue, now, onOpenPlaybook }: { readonly run: RailPlaybook; readonly cue: string; readonly now: number; readonly onOpenPlaybook: (runId: RunId) => void }) {
  const { status, position } = playbookStatus(run, now);
  return (
    <RailCard
      kind="playbook"
      tone={RUN_STYLE[run.state].tone}
      title={subjectOf(run)}
      cue={cue}
      status={status}
      {...(run.state === 'running' && position > 0 ? { progress: { step: position, total: run.steps.length } } : {})}
      onClick={() => onOpenPlaybook(run.runId)}
    />
  );
}

interface ActiveProps {
  readonly running: readonly RailSlice[];
  readonly playbooks: readonly RailPlaybook[];
  readonly agents: readonly RunningAgent[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenPlaybook: (runId: RunId) => void;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** Active: the slices in flight, the playbook runs, then the other agents working for Lead; a click opens the slice, the run or the agent's transcript. */
export function ActiveWork({ running, playbooks, agents, onOpenSlice, onOpenPlaybook, onOpenAgent }: ActiveProps) {
  const ticking = running.length > 0 || playbooks.length > 0 || agents.some((agent) => agent.state === 'running');
  const now = useNow(ticking);
  const count = running.length + playbooks.length + agents.length;
  if (count === 0) return null;
  return (
    <RailGroup title="Active" count={count}>
      {running.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} now={now} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} cue={duration(now - run.createdAt)} now={now} onOpenPlaybook={onOpenPlaybook} />
      ))}
      {agents.map((agent) => (
        <StatusRow
          key={agent.sessionId}
          layout="stacked"
          tone={AGENT_TONE[agent.state]}
          title={agent.title}
          meta={agent.agent}
          cue={elapsedOf(agent, now)}
          badge={agent.state === 'running' ? undefined : <StatusBadge tone={AGENT_TONE[agent.state]} icon={false}>{agent.state}</StatusBadge>}
          onClick={() => onOpenAgent(agent)}
        />
      ))}
    </RailGroup>
  );
}

/** Queued, in queue order: each row opens its slice. */
export function QueuedWork({ queued, onOpenSlice }: { readonly queued: readonly RailSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  if (queued.length === 0) return null;
  return (
    <RailGroup title="Queued" count={queued.length}>
      {queued.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} cue={item.status.kind === 'queued' && item.status.queuePosition !== null ? `#${item.status.queuePosition}` : item.status.label} onOpenSlice={onOpenSlice} />
      ))}
    </RailGroup>
  );
}

interface RecentProps {
  readonly recent: readonly RailSlice[];
  /** The playbook runs just finished. */
  readonly playbooks: readonly RailPlaybook[];
  /** The newest shipped releases. */
  readonly shipped: readonly Release[];
  readonly onOpenWork: () => void;
  readonly onOpenReleases: () => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenPlaybook: (runId: RunId) => void;
}

/** Recent: the slices just finished, each with its age, then the playbook runs, then the releases just shipped. */
export function RecentWork({ recent, playbooks, shipped, onOpenWork, onOpenReleases, onOpenSlice, onOpenPlaybook }: RecentProps) {
  const now = Date.now();
  const count = recent.length + playbooks.length + shipped.length;
  if (count === 0) return <RailNote text="Nothing finished yet" onOpenWork={onOpenWork} />;
  return (
    <RailGroup title="Recent" count={count} action={<TextLink onClick={onOpenWork}>Open Work</TextLink>}>
      {recent.map((item) => (
        <SliceCard key={item.slice.sliceId} {...item} detail={`${duration(now - item.slice.updatedAt)} ago`} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} cue={duration(now - run.updatedAt)} now={now} onOpenPlaybook={onOpenPlaybook} />
      ))}
      {shipped.map((release) => (
        <StatusRow
          key={release.releaseId}
          layout="stacked"
          tone="released"
          title={`${release.version ?? 'Release'} · ${release.milestoneTitle}`}
          meta={release.commitId?.slice(0, 7)}
          cue={duration(now - (release.releasedAt ?? release.updatedAt))}
          onClick={onOpenReleases}
        />
      ))}
    </RailGroup>
  );
}
