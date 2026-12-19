import type { MilestoneId } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';
import type { Milestone, PlanIndex } from './work-index';

/** Queues every ready slice (of one milestone, when given); shown only while there is one. */
export function BuildReady({ projectId, count, milestoneId, quiet = false }: { readonly projectId: string; readonly count: number; readonly milestoneId?: MilestoneId; readonly quiet?: boolean }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (count === 0) return null;
  const build = async () => {
    setBusy(true);
    setError(null);
    await socket.call('pipeline.build', { target: 'ready', ...(milestoneId === undefined ? {} : { milestoneId }) }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return (
    <>
      {error !== null && <span role="alert" className="small text-destructive">{error}</span>}
      <Button variant={quiet ? 'ghost' : 'primary'} size={quiet ? 'sm' : 'md'} icon="play" disabled={busy} onClick={() => void build()}>Build ready · {count}</Button>
    </>
  );
}

/** What a milestone's `Build ready` would queue: every planned slice in it, each wave behind the one it waits on. */
export const plannedIn = (milestone: Milestone, index: PlanIndex): number => milestone.slices.filter((slice) => index.entries.get(slice.sliceId)?.status.kind === 'planned').length;
