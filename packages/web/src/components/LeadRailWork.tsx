import { isInFlight, needsOwner, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { RailGroup, RailNote } from './lead-rail-parts';
import type { RunningAgent } from './lead-chat-state';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusBadge, workTypeFromSlug, type StatusTone } from './relay/Status';
import { TextLink } from './relay/Extras';
import { duration } from './SliceStepTrack';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
type Release = RpcOutput<'release.list'>['releases'][number];
export interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
interface RailWork {
  /** Waiting on the owner: shown under Needs you. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  readonly running: readonly RailSlice[];
  readonly recent: readonly RailSlice[];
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
  return { owner, queued, running, recent };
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

interface ActiveProps {
  readonly running: readonly RailSlice[];
  readonly agents: readonly RunningAgent[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** Active: the slices in flight, then the agents working for Lead; a click opens the slice or the agent's transcript. */
export function ActiveWork({ running, agents, onOpenSlice, onOpenAgent }: ActiveProps) {
  const now = useNow(agents.some((agent) => agent.state === 'running'));
  if (running.length + agents.length === 0) return null;
  return (
    <RailGroup title="Active" count={running.length + agents.length}>
      {running.map((item) => (
        <SliceRow key={item.slice.sliceId} {...item} meta={item.slice.currentStep ?? undefined} onOpenSlice={onOpenSlice} />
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
  /** The newest shipped releases. */
  readonly shipped: readonly Release[];
  readonly onOpenWork: () => void;
  readonly onOpenReleases: () => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** Recent: the slices just finished, each with its age, then the releases just shipped. */
export function RecentWork({ recent, shipped, onOpenWork, onOpenReleases, onOpenSlice }: RecentProps) {
  const now = Date.now();
  const count = recent.length + shipped.length;
  if (count === 0) return <RailNote text="Nothing finished yet" onOpenWork={onOpenWork} />;
  return (
    <RailGroup title="Recent" count={count} action={<TextLink onClick={onOpenWork}>Open Work</TextLink>}>
      {recent.map((item) => (
        <SliceRow key={item.slice.sliceId} {...item} cue={duration(now - item.slice.updatedAt)} onOpenSlice={onOpenSlice} />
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
