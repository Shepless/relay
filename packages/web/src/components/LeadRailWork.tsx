import { isInFlight, needsOwner, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Bot, Rocket } from 'lucide-react';
import { useMemo } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { SliceStatusDot, StatusDot } from '../ui/status-dot';
import { WorkTypeIcon } from '../ui/work-type-badge';
import { AgentStateCue, elapsedOf, useNow } from './AgentTranscriptSlideOver';
import { Cue, DisclosureRow, LinkRow, RailLinks, Section, Tile, type RailLink } from './lead-rail-parts';
import type { RunningAgent } from './lead-chat-state';
import { duration } from './SliceStepTrack';
import { ago } from './WorkBoard';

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

/** A slice's milestone and type, as its unfolded row names them. */
const sliceFact = (slice: WorkRailSlice): readonly [string, string] => ['Slice', slice.milestoneCode === null ? slice.milestoneTitle : `${slice.milestoneCode} · ${slice.milestoneTitle}`];

const sliceIcon = (slice: WorkRailSlice) => <WorkTypeIcon slug={slice.workflowSlug} size="md" />;

interface ActiveProps {
  readonly running: readonly RailSlice[];
  readonly agents: readonly RunningAgent[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenAgent: (agent: RunningAgent) => void;
}

/** Active: the slices in flight, then the agents working for Lead, each unfolding to its facts and a way on. */
export function ActiveWork({ running, agents, onOpenSlice, onOpenAgent }: ActiveProps) {
  const now = useNow(agents.some((agent) => agent.state === 'running'));
  if (running.length + agents.length === 0) return null;
  return (
    <Section title="Active" count={running.length + agents.length}>
      {running.map(({ slice, status }) => (
        <DisclosureRow
          key={slice.sliceId}
          icon={sliceIcon(slice)}
          title={slice.title}
          cue={<Cue dot={<SliceStatusDot kind={status.kind} size="xs" label={status.label} />}>{slice.currentStep ?? status.label}</Cue>}
          facts={[sliceFact(slice), ['Step', slice.currentStep ?? '—'], ['Status', status.label], ['Updated', ago(slice.updatedAt)]]}
          links={[{ label: 'Open slice', onClick: () => onOpenSlice(slice.sliceId) }]}
        />
      ))}
      {agents.map((agent) => (
        <DisclosureRow
          key={agent.sessionId}
          icon={
            <Tile tone="agent" label="Agent run">
              <Bot />
            </Tile>
          }
          title={agent.title}
          cue={<Cue dot={<AgentStateCue state={agent.state} />}>{elapsedOf(agent, now)}</Cue>}
          facts={[['Agent', agent.agent], ['Elapsed', elapsedOf(agent, now)]]}
          links={[{ label: 'View transcript', onClick: () => onOpenAgent(agent) }]}
        />
      ))}
    </Section>
  );
}

/** Queued, in queue order: each row opens its slice. */
export function QueuedWork({ queued, onOpenSlice }: { readonly queued: readonly RailSlice[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  if (queued.length === 0) return null;
  return (
    <Section title="Queued" count={queued.length}>
      {queued.map(({ slice, status }) => (
        <LinkRow
          key={slice.sliceId}
          icon={sliceIcon(slice)}
          title={slice.title}
          cue={<Cue dot={<StatusDot tone="queued" size="xs" />}>{status.kind === 'queued' && status.queuePosition !== null ? `#${status.queuePosition}` : status.label}</Cue>}
          onClick={() => onOpenSlice(slice.sliceId)}
        />
      ))}
    </Section>
  );
}

interface RecentProps {
  readonly recent: readonly RailSlice[];
  /** The newest shipped releases. */
  readonly shipped: readonly Release[];
  readonly workLink: RailLink;
  readonly releasesLink: RailLink;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/**
 * Recent: the slices just finished, each a calm dim dot and its age (never a repeated status pill), then the releases
 * just shipped, each unfolding to what it shipped.
 */
export function RecentWork({ recent, shipped, workLink, releasesLink, onOpenSlice }: RecentProps) {
  const now = Date.now();
  const sliceRows = recent.map(({ slice, status }) => (
    <LinkRow
      key={slice.sliceId}
      icon={sliceIcon(slice)}
      title={slice.title}
      cue={<Cue dot={<SliceStatusDot kind={status.kind} size="xs" label={status.label} className="opacity-60" />}>{duration(now - slice.updatedAt)}</Cue>}
      onClick={() => onOpenSlice(slice.sliceId)}
    />
  ));
  const releaseRows = shipped.map((release) => (
    <DisclosureRow
      key={release.releaseId}
      icon={
        <Tile tone="release" label="Release">
          <Rocket />
        </Tile>
      }
      title={`${release.version ?? 'Release'} · ${release.milestoneTitle}`}
      cue={<Cue dot={<StatusDot tone="released" size="xs" label="Released" className="opacity-80" />}>{duration(now - (release.releasedAt ?? release.updatedAt))}</Cue>}
      facts={[
        ['Milestone', release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`],
        ['Released', ago(release.releasedAt ?? release.updatedAt)],
        ...(release.commitId === null ? [] : [['Commit', <span key="commit" className="font-mono">{release.commitId.slice(0, 7)}</span>] as const]),
      ]}
      links={[releasesLink]}
    />
  ));
  if (sliceRows.length + releaseRows.length === 0) return <Quiet text="Nothing finished yet" link={workLink} />;
  return (
    <Section title="Recent" count={sliceRows.length + releaseRows.length} action={<RailLinks links={[workLink]} />}>
      {sliceRows}
      {releaseRows}
    </Section>
  );
}

/** One calm line in place of an empty tab, with a way on. */
export function Quiet({ text, link }: { readonly text: string; readonly link: RailLink }) {
  return (
    <div className="flex flex-col items-start gap-1.5 px-2 py-3 text-[12.5px] text-muted-foreground">
      <p>{text}</p>
      <RailLinks links={[link]} button />
    </div>
  );
}
