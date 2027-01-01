import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeSurface, ownProblem } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { useChatControls, useChatReadCursor, useComposerChat, useSessionRoute } from '../chat-session-controller';
import { ChatFeed, type FeedJump } from '../ChatFeed';
import { attachmentKey, attachmentStore, feedReads, useChatItems, useMessagePosition } from '../lead-chat-state';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Composer, QueuedBar, useQueueActions, useRewound } from '../Composer';
import { useReturnedText } from '../returned-text';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { slotLine, type Reply } from './worktree-state';

interface PairChatProps {
  readonly visible: boolean;
  readonly draftText: string | null;
  readonly onDraftTaken: () => void;
  readonly projectId: string;
  readonly sessionId: SessionId;
  /** With Lead or handed off: the conversation is only read. */
  readonly locked: boolean;
  /** The server has a reply the owner has not read. */
  readonly unread: boolean;
  readonly reply: Reply;
  readonly stream: ReturnType<typeof useChatItems>;
}

/** The conversation of one pairing workspace: the shared feed and composer. */
export function PairChat(props: PairChatProps) {
  const { visible, locked, projectId, sessionId, stream, reply, unread } = props;
  if (!locked) return <EditableChat {...props} />;
  return visible ? <Conversation projectId={projectId} sessionId={sessionId} stream={stream} reply={reply} unread={unread} controller={null} /> : null;
}

const releaseElsewhere = () => Promise.reject(ownProblem('Releases are made from Releases'));

function EditableChat({ visible, draftText, onDraftTaken, projectId, sessionId, unread, reply, stream }: PairChatProps) {
  const socket = useTransport();
  const [error, setError] = useState<RenderedSurface | null>(null);
  const fail = useCallback((failure: unknown) => setError(describeSurface(failure)), []);
  const clear = useCallback(() => setError(null), []);
  const selection = useSessionRoute(socket, projectId, sessionId, stream, fail);
  const sessionFor = async () => {
    await selection.picked.settle(sessionId);
    return sessionId;
  };
  const controller = useComposerChat(socket, projectId, sessionId, stream, selection, sessionFor, fail, clear, false, releaseElsewhere);
  const controls = useChatControls(controller, reply !== 'idle');
  const { hydrated } = controller;
  const [rewound, restore] = useRewound();
  useEffect(() => {
    if (!hydrated || draftText === null) return;
    restore({ text: draftText });
    onDraftTaken();
  }, [hydrated, draftText, restore, onDraftTaken]);
  const giveBack = useReturnedText(socket, projectId, sessionId, hydrated, restore, fail);
  const queue = useQueueActions(socket, projectId, sessionId, fail, clear, giveBack);
  const attachmentScope = useMemo(() => ({ store: attachmentStore(socket), key: attachmentKey(projectId, sessionId) }), [socket, projectId, sessionId]);
  return (
    <div className={visible ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}>
      {/* Preserve unsent edits while the phone shows Diff or Preview. */}
      {visible && <Conversation projectId={projectId} sessionId={sessionId} stream={stream} reply={reply} unread={unread} controller={controller} />}
      {error && <OwnerSurface variant="inline" surface={error} {...(!hydrated && { onRetry: () => { clear(); selection.picked.retry(); } })} />}
      <div className="shrink-0 p-2.5 md:p-4">
        <span role="status" className="sr-only">{slotLine(reply)}</span>
        {!hydrated ? !error && <Skeleton className="shimmer h-20" /> : (
          <Composer {...controls} recipient="the agent" placeholder="Ask for a change, paste a screenshot, or @mention a task…"
            attachmentScope={attachmentScope}
            rewound={rewound} onUnsent={giveBack}
            queued={<QueuedBar queued={stream.queued} onEdit={queue.edit} onRemove={queue.remove} onRewind={queue.rewind} onSteerNow={queue.steerNow} />}
          />
        )}
      </div>
    </div>
  );
}

function Conversation({ projectId, sessionId, stream, reply, unread, controller }: Pick<PairChatProps, 'projectId' | 'sessionId' | 'stream' | 'reply' | 'unread'> & {
  readonly controller: Pick<ReturnType<typeof useComposerChat>, 'actions' | 'feed' | 'turnActions' | 'compact'> | null;
}) {
  const socket = useTransport();
  const actions = controller?.actions;
  const reads = useMemo(() => actions ?? feedReads(socket, projectId, sessionId), [actions, socket, projectId, sessionId]);
  const feed = controller?.feed ?? stream.items;
  const [jump, setJump] = useState<FeedJump | null>(null);
  const [jumpError, setJumpError] = useState<RenderedSurface | null>(null);
  const [readError, setReadError] = useState<RenderedSurface | null>(null);
  const readFailed = useCallback((failure: unknown) => setReadError(describeSurface(failure)), []);
  // mounted only while shown
  useChatReadCursor(socket, projectId, sessionId, stream, { visible: true, unread }, readFailed);
  useMessagePosition(projectId, 'prototypes', stream.caughtUp, (ordinal) => {
    setJumpError(null);
    setJump({ replyAt: ordinal });
    stream.jumpToItem(ordinal).catch((failure: unknown) => setJumpError(describeSurface(failure)));
  });
  const empty = stream.caughtUp && feed.length === 0;
  return (
    <>
      <section aria-label="Chat with the agent" className="flex min-h-0 flex-1 flex-col">
        {!stream.caughtUp && feed.length === 0 ? <FeedSkeleton /> : empty ? (
          <EmptyState size="panel" icon="git-branch" title="What are we changing?" description="Describe it below. The agent works on its own copy, so main stays as it is until Lead lands it." />
        ) : controller === null ? (
          <ChatFeed readOnly key={sessionId} items={stream.items} turns={stream.turns} running={false} author="Agent" actions={reads} history={stream} jump={jump} />
        ) : (
          <ChatFeed key={sessionId} items={feed} turnActions={controller.turnActions} retryCompact={controller.compact} turns={stream.turns} running={reply !== 'idle'} author="Agent" actions={controller.actions} history={stream} jump={jump} />
        )}
      </section>
      {jumpError && <OwnerSurface variant="inline" surface={jumpError} />}
      {readError && <OwnerSurface variant="inline" surface={readError} />}
    </>
  );
}

const FeedSkeleton = () => (
  <div role="status" aria-label="Loading chat" aria-busy="true" className="flex flex-col gap-3 p-4">
    {['w-2/3', 'w-1/2', 'w-3/5'].map((width) => <Skeleton key={width} className={`shimmer h-4 ${width}`} />)}
  </div>
);
