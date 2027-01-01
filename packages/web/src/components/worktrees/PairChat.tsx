import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { describeSurface, ownProblem } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { uploadFile } from '../../transport/uploads';
import { ChatFeed, type ChatActions, type FeedJump } from '../ChatFeed';
import { feedReads, useChatItems, useMessagePosition } from '../lead-chat-state';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { Textarea } from '../relay/Form';
import { slotLine, type Reply } from './worktree-state';

interface PairChatProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  /** Handed off: the conversation is only read. */
  readonly locked: boolean;
  readonly reply: Reply;
  readonly stream: ReturnType<typeof useChatItems>;
}

/** The conversation of one pairing workspace: the shared chat feed over a small message box that queues while the agent works. */
export function PairChat({ projectId, sessionId, locked, reply, stream }: PairChatProps) {
  const socket = useTransport();
  const reads = useMemo(() => feedReads(socket, projectId, sessionId), [socket, projectId, sessionId]);
  const actions = useMemo<ChatActions>(() => ({
    ...reads,
    upload: (file) => uploadFile(projectId, file),
    answer: (answers, cardIds) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, ...(cardIds === undefined ? {} : { cardIds }) }, projectId),
    release: () => Promise.reject(ownProblem('Releases are made from Releases')),
    move: () => Promise.reject(ownProblem('The tool is fixed for a worktree')),
  }), [socket, projectId, sessionId, reads]);
  const [jump, setJump] = useState<FeedJump | null>(null);
  const [jumpError, setJumpError] = useState<RenderedSurface | null>(null);
  useMessagePosition(projectId, 'work', stream.caughtUp, (ordinal) => {
    setJumpError(null);
    setJump({ replyAt: ordinal });
    stream.jumpToItem(ordinal).catch((failure: unknown) => setJumpError(describeSurface(failure)));
  });
  const empty = stream.caughtUp && stream.items.length === 0;
  return (
    <section aria-label="Chat with the agent" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col">
        {!stream.caughtUp && stream.items.length === 0 ? <FeedSkeleton /> : empty ? (
          <EmptyState size="panel" icon="git-branch" title="What are we changing?" description="Describe it below. The agent works on its own copy, so main stays as it is until you hand off." />
        ) : locked ? (
          <ChatFeed readOnly key={sessionId} items={stream.items} turns={stream.turns} running={false} author="Agent" actions={reads} history={stream} jump={jump} />
        ) : (
          <ChatFeed key={sessionId} items={stream.items} turns={stream.turns} running={reply !== 'idle'} author="Agent" actions={actions} history={stream} jump={jump} />
        )}
      </div>
      {jumpError && <OwnerSurface variant="inline" surface={jumpError} />}
      {!locked && <PairComposer projectId={projectId} sessionId={sessionId} reply={reply} />}
    </section>
  );
}

const FeedSkeleton = () => (
  <div role="status" aria-label="Loading chat" aria-busy="true" className="flex flex-col gap-3 p-4">
    {['w-2/3', 'w-1/2', 'w-3/5'].map((width) => <Skeleton key={width} className={`shimmer h-4 ${width}`} />)}
  </div>
);

function PairComposer({ projectId, sessionId, reply }: { readonly projectId: string; readonly sessionId: SessionId; readonly reply: Reply }) {
  const socket = useTransport();
  const [text, setText] = useState('');
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [sending, setSending] = useState(false);
  const working = reply !== 'idle';
  const send = useCallback(async (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    if (message === '' || sending) return;
    setSending(true);
    setError(null);
    try {
      await socket.call('chat.send', { kind: 'message', sessionId, text: message }, projectId);
      setText('');
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setSending(false);
  }, [socket, projectId, sessionId, text, sending]);
  const stop = () => socket.call('chat.end', { how: 'stop', sessionId }, projectId).catch((failure: unknown) => setError(describeSurface(failure)));
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };
  return (
    <form onSubmit={(event) => void send(event)} className="flex shrink-0 flex-col gap-2 border-t border-hairline p-3">
      <p role="status" className="small text-muted-foreground">{slotLine(reply)}</p>
      <Textarea rows={2} aria-label={working ? 'Queue a message for the agent' : 'Message the agent'} placeholder={working ? 'Queue a message…' : 'Ask for a change…'}
        value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKey} />
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
      <div className="flex justify-end gap-2">
        {working && <Button onClick={() => void stop()}>Stop</Button>}
        <Button type="submit" variant="primary" loading={sending} disabled={text.trim() === ''}>{working ? 'Queue' : 'Send'}</Button>
      </div>
    </form>
  );
}
