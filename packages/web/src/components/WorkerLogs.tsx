import type { RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { CopyButton } from './CodeBlock';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { EmptyState } from './relay/Panel';
import { Sheet } from './relay/Templates';

type Logs = NonNullable<RpcOutput<'global.workers'>['logs']>;

/** A worker daemon's recent log lines, read when opened and again on Refresh. */
export function WorkerLogs({ workerId, name, onClose }: { readonly workerId: Logs['workerId']; readonly name: string; readonly onClose: () => void }) {
  const socket = useTransport();
  const [logs, setLogs] = useState<Logs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const read = useCallback(() => {
    setLoading(true);
    setError(null);
    void socket.call('global.workers', { op: 'logs', workerId })
      .then((state) => setLogs(state.logs ?? null), (failure: unknown) => setError(messageOf(failure)))
      .finally(() => setLoading(false));
  }, [socket, workerId]);
  useEffect(read, [read]);
  const text = logs?.lines.join('\n') ?? '';
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="inspector"
      title={`Logs from ${name}`}
      footer={
        <>
          <Button size="md" icon="refresh-cw" loading={loading} onClick={read}>Refresh</Button>
          {text !== '' && <CopyButton text={text} label="Copy log" />}
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
        {error !== null && <p role="alert" className="small wrap-anywhere text-destructive">Could not read the log: {error}</p>}
        {logs === null && loading && <Skeleton className="h-40 w-full rounded-lg" />}
        {logs !== null && text === '' && <EmptyState size="panel" icon="scroll-text" description="The worker has not logged anything yet." />}
        {logs?.truncated && <p className="small text-muted-foreground">Showing the latest lines only.</p>}
        {text !== '' && <pre aria-label="Daemon log" className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">{text}</pre>}
      </div>
    </Sheet>
  );
}
