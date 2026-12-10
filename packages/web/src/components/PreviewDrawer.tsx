import { ArchiveRestore, DatabaseBackup, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { useStore, type Store } from '../transport/store';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Separator } from '../ui/separator';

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

/** The Preview's slide-over: its live log and its data backups. */
export function PreviewDrawer({ projectId, backups }: { readonly projectId: string; readonly backups: BackupList }) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PreviewLog projectId={projectId} />
      <Separator />
      <Backups projectId={projectId} backups={backups} />
    </div>
  );
}

function PreviewLog({ projectId }: { readonly projectId: string }) {
  const log = usePreviewLog(projectId);
  return (
    <section aria-label="Logs" className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-medium">Logs</h3>
      <pre role="log" aria-live="polite" className="max-h-[50vh] min-h-24 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap break-all">
        {log.lines.length === 0 ? <span className="text-muted-foreground">No log lines yet.</span> : log.lines.join('\n')}
      </pre>
      {log.ended !== null && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive">
          <span className="min-w-0">{log.ended}</span>
          <Button size="sm" variant="outline" onClick={log.retry}>
            <RotateCw /> Reconnect
          </Button>
        </div>
      )}
    </section>
  );
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Backups</h3>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => run({ op: 'backup' })}>
          <DatabaseBackup /> Back up data
        </Button>
      </div>
      {ids.length === 0 ? (
        <p className="text-sm text-muted-foreground">Back up the preview’s data before a risky change; restore it here.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {ids.map((id) => (
            <li key={id} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 truncate font-mono text-xs">{id}</span>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Restore ${id}`} onClick={() => run({ op: 'restore', backupId: id })}>
                <ArchiveRestore /> Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
      {note !== null && (
        <p role={note.failed ? 'alert' : 'status'} className={cn('text-sm', note.failed ? 'text-destructive' : 'text-muted-foreground')}>
          {note.text}
        </p>
      )}
    </section>
  );
}
