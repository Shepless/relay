import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';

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

/** The body of the Preview's Sheet: the preview's live log. */
export function PreviewDrawer({ projectId }: { readonly projectId: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 md:px-6">
      <PreviewLog projectId={projectId} />
    </div>
  );
}

function PreviewLog({ projectId }: { readonly projectId: string }) {
  const log = usePreviewLog(projectId);
  return (
    <section aria-label="Logs" className="flex min-w-0 flex-col gap-2">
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

