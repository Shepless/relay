import { OwnerSurface } from './relay/OwnerSurface';
import type { MilestoneId, RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';
import type { Milestone, PlanIndex } from './work-index';

/** Queues every ready slice (of one milestone, when given); shown only while there is one. */
export function BuildReady({ projectId, count, milestoneId }: { readonly projectId: string; readonly count: number; readonly milestoneId?: MilestoneId }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  if (count === 0) return null;
  const build = async () => {
    setBusy(true);
    setError(null);
    await socket.call('pipeline.build', { target: 'ready', ...(milestoneId === undefined ? {} : { milestoneId }) }, projectId).catch((failure: unknown) => setError(describeSurface(failure)));
    setBusy(false);
  };
  return (
    <>
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
      <Button variant="primary" size="md" icon="play" disabled={busy} onClick={() => void build()}>Build ready · {count}</Button>
    </>
  );
}

/** What a milestone's `Build ready` would queue: every planned slice in it, each wave behind the one it waits on. */
export const plannedIn = (milestone: Milestone, index: PlanIndex): number => milestone.slices.filter((slice) => index.entries.get(slice.sliceId)?.status.kind === 'planned').length;
