import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeSurface, ownProblem } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { uploadFile } from '../../transport/uploads';
import { ChatFeed, type ChatActions, type FeedJump } from '../ChatFeed';
import { attachmentKey, attachmentStore, feedReads, useChatItems, useMessagePosition } from '../lead-chat-state';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Composer, QueuedBar, useDraftSaver, useSentHistory, useQueueActions, useMentionSource, useRewound } from '../Composer';
import { useReturnedText } from '../returned-text';
import { Badge } from '../relay/Badge';
import { Icon } from '../relay/Icon';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { slotLine, type Reply } from './worktree-state';

interface PairChatProps {
  readonly visible: boolean;
  readonly draftText: string | null;
  readonly onDraftTaken: () => void;
  readonly projectId: string;
  readonly sessionId: SessionId;
  /** Handed off: the conversation is only read. */
  readonly locked: boolean;
  readonly branch: string;
  readonly files: number | null;
  readonly reply: Reply;
  readonly stream: ReturnType<typeof useChatItems>;
}

/** The conversation of one pairing workspace: the shared feed and composer. */
export function PairChat({ visible, draftText, onDraftTaken, projectId, sessionId, locked, branch, files, reply, stream }: PairChatProps) {
  const socket = useTransport();
  const reads = useMemo(() => feedReads(socket, projectId, sessionId), [socket, projectId, sessionId]);
  const actions = useMemo<ChatActions>(() => ({
    ...reads,
    upload: (file) => uploadFile(projectId, file),
    answer: (answers, cardIds) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, ...(cardIds === undefined ? {} : { cardIds }) }, projectId),
    release: () => Promise.reject(ownProblem('Releases are made from Releases')),
    move: () => Promise.reject(ownProblem('The tool is fixed for a worktree')),
  }), [socket, projectId, sessionId, reads]);
  const chat = locked ? null : sessionId;
  const [error, setError] = useState<RenderedSurface | null>(null);
  const fail = useCallback((failure: unknown) => setError(describeSurface(failure)), []);
  const clear = useCallback(() => setError(null), []);
  const [attempt, retry] = useState(0);
  const [read, setRead] = useState<{ draftText: string; draftRevision: number | undefined } | null>(null);
  useEffect(() => {
    if (chat === null) return;
    clear();
    let live = true;
    socket.call('chat.item', { sessionId: chat }, projectId).then(
      (item) => live && setRead({ draftText: item.draftText ?? '', draftRevision: item.draftRevision }),
      (failure: unknown) => live && fail(failure),
    );
    return () => void (live = false);
  }, [socket, projectId, chat, fail, attempt, clear]);
  const draft = useDraftSaver(socket, projectId, chat, fail, read);
  const history = useSentHistory(socket, projectId, chat, fail);
  const [rewound, restore] = useRewound();
  useEffect(() => {
    if (read === null || draftText === null || locked) return;
    restore({ text: draftText });
    onDraftTaken();
  }, [read, draftText, locked, restore, onDraftTaken]);
  const giveBack = useReturnedText(socket, projectId, chat, read !== null, restore, fail);
  const queue = useQueueActions(socket, projectId, chat, fail, clear, giveBack);
  const mentionSource = useMentionSource(socket, projectId);
  const attachmentScope = useMemo(() => ({ store: attachmentStore(socket), key: attachmentKey(projectId, sessionId) }), [socket, projectId, sessionId]);
  return (
    <div className={visible ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}>
      {/* Preserve unsent edits while the phone shows Diff or Preview. */}
      {visible && <Conversation projectId={projectId} sessionId={sessionId} stream={stream} reply={reply} locked={locked} reads={reads} actions={actions} />}
      {error && <OwnerSurface variant="inline" surface={error} {...(read === null && { onRetry: () => retry((n) => n + 1) })} />}
      {!locked && <div className="shrink-0 p-2.5 md:p-4">
        <span role="status" className="sr-only">{slotLine(reply)}</span>
        {read === null ? !error && <Skeleton className="shimmer h-20" /> : (
          <Composer chat={sessionId} recipient="the agent" placeholder="Ask for a change, paste a screenshot, or @mention a task…" running={reply !== 'idle'}
            savedDraft={read.draftText} onDraft={draft.change} transfer={draft.transfer} history={history.messages}
            upload={actions.upload} attachmentScope={attachmentScope} mentionSource={mentionSource} meter={null}
            rewound={rewound} onUnsent={giveBack}
            queued={<QueuedBar queued={stream.queued} onEdit={queue.edit} onRemove={queue.remove} onRewind={queue.rewind} onSteerNow={queue.steerNow} />}
            picker={<Badge className="mr-auto min-w-0 shrink rounded-full" title={branch}><Icon name="git-branch" size={12} /><span className="truncate">{branch}</span>{files !== null && <span className="shrink-0">· {files} {files === 1 ? 'file' : 'files'}</span>}</Badge>}
            onStop={() => socket.call('chat.end', { how: 'stop', sessionId }, projectId).catch(fail)}
            onSend={async (text, attachments, steer, mentions) => {
              clear();
              draft.drop();
              try {
                await socket.call('chat.send', { kind: steer ? 'steer' : 'message', sessionId, text,
                  ...(attachments.length ? { attachments: [...attachments] } : {}),
                  ...(mentions.length ? { mentions: [...mentions] } : {}),
                }, projectId);
                draft.sent(text);
                history.add(sessionId, text);
              } catch (failure) {
                fail(failure);
                throw failure;
              }
            }}
          />
        )}
      </div>}
    </div>
  );
}

function Conversation({ projectId, sessionId, stream, reply, locked, reads, actions }: Omit<PairChatProps, 'visible' | 'branch' | 'files' | 'draftText' | 'onDraftTaken'> & {
  readonly reads: ReturnType<typeof feedReads>;
  readonly actions: ChatActions;
}) {
  const [jump, setJump] = useState<FeedJump | null>(null);
  const [jumpError, setJumpError] = useState<RenderedSurface | null>(null);
  useMessagePosition(projectId, 'work', stream.caughtUp, (ordinal) => {
    setJumpError(null);
    setJump({ replyAt: ordinal });
    stream.jumpToItem(ordinal).catch((failure: unknown) => setJumpError(describeSurface(failure)));
  });
  const empty = stream.caughtUp && stream.items.length === 0;
  return (
    <>
      <section aria-label="Chat with the agent" className="flex min-h-0 flex-1 flex-col">
        {!stream.caughtUp && stream.items.length === 0 ? <FeedSkeleton /> : empty ? (
          <EmptyState size="panel" icon="git-branch" title="What are we changing?" description="Describe it below. The agent works on its own copy, so main stays as it is until you hand off." />
        ) : locked ? (
          <ChatFeed readOnly key={sessionId} items={stream.items} turns={stream.turns} running={false} author="Agent" actions={reads} history={stream} jump={jump} />
        ) : (
          <ChatFeed key={sessionId} items={stream.items} turns={stream.turns} running={reply !== 'idle'} author="Agent" actions={actions} history={stream} jump={jump} />
        )}
      </section>
      {jumpError && <OwnerSurface variant="inline" surface={jumpError} />}
    </>
  );
}

const FeedSkeleton = () => (
  <div role="status" aria-label="Loading chat" aria-busy="true" className="flex flex-col gap-3 p-4">
    {['w-2/3', 'w-1/2', 'w-3/5'].map((width) => <Skeleton key={width} className={`shimmer h-4 ${width}`} />)}
  </div>
);
