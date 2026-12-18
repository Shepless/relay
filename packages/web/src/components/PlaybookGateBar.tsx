import type { RunId } from '@relay-v3/contract';
import type { ComponentProps } from 'react';
import { StatusIcon } from './relay/Status';
import { Button } from './relay/Button';
import { GateControl, RUN_STYLE, useAsk, type PlaybookActions } from './PlaybookRunCard';

/** Stop, disabled while asked; why it failed if it did. */
export function StopBar({ runId, stop }: { readonly runId: RunId; readonly stop: PlaybookActions['stop'] }) {
  const { busy, error, ask } = useAsk();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Button size="sm" icon="square" disabled={busy} onClick={() => ask(() => stop(runId))}>{busy ? 'Stopping…' : 'Stop'}</Button>
      {error !== null && <span role="alert" className="small min-w-0 break-words text-destructive">{error}</span>}
    </div>
  );
}

export function GateBar(props: Omit<ComponentProps<typeof GateControl>, 'compact'>) {
  return (
    <section className="flex items-start gap-2 rounded-xl bg-card p-3">
      <StatusIcon tone={RUN_STYLE.awaiting_gate.tone} />
      <div className="min-w-0 flex-1">
        <h3 className="mb-2 font-semibold">Human gate</h3>
        <GateControl compact {...props} />
      </div>
    </section>
  );
}
