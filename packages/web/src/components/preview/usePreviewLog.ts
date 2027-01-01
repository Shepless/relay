import { useAgentScope } from '../agent-scope';
import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../../transport/react';

interface LogState {
  /** The newest lines, at most `limit`. */
  readonly lines: readonly string[];
  /** How many older lines slid out of the window, so a line's number is `offset + index + 1`. */
  readonly offset: number;
  /** Why the stream ended (by the server or the connection), until `retry`. */
  readonly ended: string | null;
}

const EMPTY: LogState = { lines: [], offset: 0, ended: null };

/** The preview's log lines as they come (one `service`'s, or all), from its scoped `previewLog` stream; a long run grows without end, what is kept does not. */
export function usePreviewLog(projectId: string, limit: number, service?: string): LogState & { readonly retry: () => void } {
  const socket = useTransport();
  const { sessionId } = useAgentScope(projectId);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LogState>(EMPTY);
  useEffect(() => {
    setState(EMPTY);
    return socket.subscribeStream(
      { name: 'previewLog', projectId, ...(sessionId && { sessionId }), ...(service === undefined ? {} : { service }) },
      {
        onChunks: (chunks) => {
          const incoming = chunks.flatMap((chunk) => (chunk.stream.name === 'previewLog' ? chunk.stream.chunk.lines : []));
          if (incoming.length === 0) return;
          setState((now) => {
            const all = [...now.lines, ...incoming];
            const dropped = Math.max(0, all.length - limit);
            return { ...now, lines: dropped === 0 ? all : all.slice(dropped), offset: now.offset + dropped };
          });
        },
        onEnd: (message) => setState((now) => ({ ...now, ended: message })),
      },
    );
  }, [socket, projectId, limit, service, sessionId, attempt]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...state, retry };
}
