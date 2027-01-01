import { OwnerSurface } from './relay/OwnerSurface';
import type { RunId } from '@relay-v3/contract';
import type { ComponentProps } from 'react';
import { Button } from './relay/Button';
import { GateControl, useAsk, type PlaybookActions } from './PlaybookRunCard';

/** Stop, disabled while asked; why it failed if it did. */
export function StopBar({ runId, stop }: { readonly runId: RunId; readonly stop: PlaybookActions['stop'] }) {
  const { busy, error, ask } = useAsk();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Button size="sm" icon="square" disabled={busy} onClick={() => ask(() => stop(runId))}>{busy ? 'Stopping…' : 'Stop'}</Button>
      {error !== null && <OwnerSurface variant="inline" surface={error.surface} onRetry={error.retry} />}
    </div>
  );
}

export function GateBar(props: Omit<ComponentProps<typeof GateControl>, 'compact'>) {
  return <GateControl compact {...props} />;
}
