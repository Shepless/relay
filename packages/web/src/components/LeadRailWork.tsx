import { isInFlight, needsOwner, sliceStatusOf, type RpcOutput, type RunId, type SessionId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RailGroup, RailNote } from './lead-rail-parts';
import { RUN_STYLE } from './PlaybookRunCard';
import type { RunningAgent } from './lead-chat-state';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusBadge, workTypeFromSlug, type StatusTone } from './relay/Status';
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

/** A slice as a rail row: its status glyph and work type, opening it on a click. */
function SliceRow({ slice, status, meta, cue, onOpenSlice }: RailSlice & { readonly meta?: string | undefined; readonly cue?: string; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <StatusRow
      layout="stacked"
      tone={SLICE_STATUS_TONE[status.kind]}
      title={slice.title}
      workType={workTypeFromSlug(slice.workflowSlug)}
      meta={meta}
      cue={cue}
      onClick={() => onOpenSlice(slice.sliceId)}
    />
  );
}

/** A playbook run as a rail row, opening its inspector; `cue` is what the group says of it (its wait, its age). */
export function PlaybookRow({ run, cue, onOpenPlaybook }: { readonly run: RailPlaybook; readonly cue: string; readonly onOpenPlaybook: (runId: RunId) => void }) {
  const waiting = run.steps.find((step) => step.status === 'waiting');
  const active = waiting ?? run.steps.find((step) => step.status === 'running');
  return (
    <StatusRow
      layout="stacked"
      tone={RUN_STYLE[run.state].tone}
      title={run.title}
      meta={active?.name ?? RUN_STYLE[run.state].word}
      cue={cue}
      {...(waiting === undefined ? {} : { badge: <StatusBadge tone="needs_user" icon={false}>Gate</StatusBadge> })}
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
  const ticking = playbooks.length > 0 || agents.some((agent) => agent.state === 'running');
  const now = useNow(ticking);
  const count = running.length + playbooks.length + agents.length;
  if (count === 0) return null;
  return (
    <RailGroup title="Active" count={count}>
      {running.map((item) => (
        <SliceRow key={item.slice.sliceId} {...item} meta={item.slice.currentStep ?? undefined} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} cue={duration(now - run.createdAt)} onOpenPlaybook={onOpenPlaybook} />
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
        <SliceRow key={item.slice.sliceId} {...item} cue={item.status.kind === 'queued' && item.status.queuePosition !== null ? `#${item.status.queuePosition}` : item.status.label} onOpenSlice={onOpenSlice} />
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
        <SliceRow key={item.slice.sliceId} {...item} cue={duration(now - item.slice.updatedAt)} onOpenSlice={onOpenSlice} />
      ))}
      {playbooks.map((run) => (
        <PlaybookRow key={run.runId} run={run} cue={duration(now - run.updatedAt)} onOpenPlaybook={onOpenPlaybook} />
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
