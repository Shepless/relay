import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { useStore, type Store } from '../transport/store';
import { cn } from '../ui/cn';
import { messageOf } from '../transport/error';
import { Button } from './relay/Button';
import { Divider, Text } from './relay/Layout';
import { Panel, PanelRow } from './relay/Panel';

/** The most log lines kept on screen: a long-running preview's log grows without end, what is shown does not. */
const KEEP_LINES = 1000;

interface LogState {
  readonly lines: readonly string[];
  /** Why the stream ended (by the server or the connection), until `retry`. */
  readonly ended: string | null;
}

/** The preview's log lines as they come, from its scoped `previewLog` stream, once a frame; followed only while shown. */
function usePreviewLog(projectId: string): LogState & { readonly retry: () => void } {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LogState>({ lines: [], ended: null });
  useEffect(() => {
    setState({ lines: [], ended: null });
    return socket.subscribeStream(
      { name: 'previewLog', projectId },
      {
        onChunks: (chunks) => {
          const incoming = chunks.flatMap((chunk) => (chunk.stream.name === 'previewLog' ? chunk.stream.chunk.lines : []));
          if (incoming.length > 0) setState((now) => ({ ...now, lines: [...now.lines, ...incoming].slice(-KEEP_LINES) }));
        },
        onEnd: (message) => setState((now) => ({ ...now, ended: message })),
      },
    );
  }, [socket, projectId, attempt]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...state, retry };
}

/** The data backups made from this screen, newest first: the server answers each with its id, which a restore names. */
export type BackupList = Store<readonly string[]>;

const all = (ids: readonly string[]) => ids;

/** The body of the Preview's Sheet: its live log and its data backups. */
export function PreviewDrawer({ projectId, backups }: { readonly projectId: string; readonly backups: BackupList }) {
  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 md:px-6">
      <PreviewLog projectId={projectId} />
      <Divider />
      <Backups projectId={projectId} backups={backups} />
    </div>
  );
}

function PreviewLog({ projectId }: { readonly projectId: string }) {
  const log = usePreviewLog(projectId);
  return (
    <section aria-label="Logs" className="flex min-w-0 flex-col gap-2">
      <Text variant="heading" as="h3">Logs</Text>
      <pre role="log" aria-live="polite" className="code max-h-[50vh] min-h-24 overflow-auto rounded-md border border-border bg-card p-3 whitespace-pre-wrap break-all">
        {log.lines.length === 0 ? <span className="text-muted-foreground">No log lines yet.</span> : log.lines.join('\n')}
      </pre>
      {log.ended !== null && (
        <div role="alert" className="small flex items-center justify-between gap-2 text-destructive">
          <span className="min-w-0">{log.ended}</span>
          <Button size="sm" icon="rotate-cw" onClick={log.retry}>Reconnect</Button>
        </div>
      )}
    </section>
  );
}


function Backups({ projectId, backups }: { readonly projectId: string; readonly backups: BackupList }) {
  const socket = useTransport();
  const ids = useStore(backups, all);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ readonly text: string; readonly failed: boolean } | null>(null);
  const run = (input: { op: 'backup' } | { op: 'restore'; backupId: string }) => {
    setBusy(true);
    setNote(null);
    socket.call('preview.backup', input, projectId).then(
      ({ backupId }) => {
        if (input.op === 'backup') backups.update((now) => [backupId, ...now]);
        setNote({ text: input.op === 'backup' ? `Backed up as ${backupId}.` : `Restored ${backupId}.`, failed: false });
      },
      (failure: unknown) => setNote({ text: messageOf(failure), failed: true }),
    ).finally(() => setBusy(false));
  };
  return (
    <section aria-label="Backups" className="flex min-w-0 flex-col gap-2">
      <Panel
        title="Backups"
        actions={<Button size="sm" icon="database-backup" disabled={busy} onClick={() => run({ op: 'backup' })}>Back up data</Button>}
      >
        {ids.length === 0 ? (
          <PanelRow><Text variant="small" muted>Back up the preview’s data before a risky change; restore it here.</Text></PanelRow>
        ) : (
          ids.map((id) => (
            <PanelRow key={id}>
              <span className="caption min-w-0 flex-1 truncate">{id}</span>
              <Button size="sm" variant="ghost" icon="rotate-ccw" disabled={busy} aria-label={`Restore ${id}`} onClick={() => run({ op: 'restore', backupId: id })}>Restore</Button>
            </PanelRow>
          ))
        )}
      </Panel>
      {note !== null && (
        <p role={note.failed ? 'alert' : 'status'} className={cn('small', note.failed ? 'text-destructive' : 'text-muted-foreground')}>
          {note.text}
        </p>
      )}
    </section>
  );
}
