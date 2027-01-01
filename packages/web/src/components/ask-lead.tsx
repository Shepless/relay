import type { RenderedSurface } from '@relay-v3/contract';
import { useCallback, useState } from 'react';
import { OwnerSurface } from './relay/OwnerSurface';
import { projectHref } from '../layouts/nav';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';

interface Ask {
  readonly phase: 'idle' | 'sending' | 'sent';
  readonly error: RenderedSurface | null;
}

/** Sends `text` to the project's primary Lead chat, the way the chat's own composer does (never as a console annotation). */
export function useAskLead(projectId: string) {
  const socket = useTransport();
  const [state, setState] = useState<Ask>({ phase: 'idle', error: null });
  const ask = useCallback(
    (text: string) => {
      if (state.phase === 'sending') return;
      setState({ phase: 'sending', error: null });
      socket
        .call('chat.open', { kind: 'lead' }, projectId)
        .then(({ sessionId }) => socket.call('chat.send', { kind: 'message', sessionId, text }, projectId))
        .then(() => setState({ phase: 'sent', error: null }))
        .catch((failure: unknown) => setState({ phase: 'idle', error: describeSurface(failure) }));
    },
    [socket, projectId, state.phase],
  );
  return { ask, ...state };
}

/** What asking Lead did: sent (with the way to its chat) or why not. */
export function LeadNote({ projectId, ask }: { readonly projectId: string; readonly ask: Ask }) {
  if (ask.error !== null) return <OwnerSurface variant="inline" surface={ask.error} />;
  if (ask.phase !== 'sent') return null;
  return (
    <p role="status" className="small text-muted-foreground">
      Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a>
    </p>
  );
}
