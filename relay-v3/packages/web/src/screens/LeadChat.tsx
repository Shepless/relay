import type { SessionId } from '@relay-v3/contract';
import { PanelRight, Plus, Sparkles } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { TurnMeta } from '../components/chat-exchanges';
import { ChatFeed, type ChatActions } from '../components/ChatFeed';
import { Composer, QueuedBar, useDraftSaver, useSentHistory } from '../components/Composer';
import { ContextMeter, latestContext } from '../components/ContextMeter';
import { DEFAULT_ROUTE, saveRoute, useChatItems, useLeadRoute, useLeadThread, useNeeds, useProviders } from '../components/lead-chat-state';
import { LeadRail, useLeadRail } from '../components/LeadRail';
import { ModelPicker, StartFreshNotice, type LeadRoute } from '../components/ModelPicker';
import { useTransport } from '../transport/react';
import { useStore } from '../transport/store';
import { uploadFile } from '../transport/uploads';
import type { RelaySocket } from '../transport/ws';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

/** The Lead chat of the chosen project; with none chosen, it says to choose one. */
export function LeadChat({ projectId }: { readonly projectId: string | null }) {
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Lead</CardTitle>
            <CardDescription>Choose a project in the sidebar to talk to its Lead.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return <ProjectLeadChat key={projectId} projectId={projectId} />;
}

const whole = <T,>(value: T): T => value;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function ProjectLeadChat({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const thread = useLeadThread(projectId);
  const { opened } = thread;
  const running = thread.summary?.state === 'running';
  const stream = useChatItems(socket, projectId, opened);
  const needs = useNeeds(projectId);
  const rail = useLeadRail();
  const { providers, onOpenChange } = useProviders(socket);
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const fail = useCallback((failure: unknown) => setError(messageOf(failure)), []);
  // A chat counts as started unless it is known to be empty: until its catch-up arrives (or after its stream ended
  // before it did) a pick is only staged, never applied to a chat that may have history.
  const started = opened !== null && (!stream.caughtUp || stream.items.length > 0);
  const picked = useLeadRoute(socket, projectId, opened, started, providers, fail);
  const sessionFor = useNewChat(socket, projectId, thread, picked);
  const { draft, savedDraft, history, context, compact } = useComposerChat(socket, projectId, opened, picked.item, stream.turns, fail, clearError);

  // while Lead replies a message is queued, and taken once it is done; a steer interrupts the reply
  const send = async (text: string, attachments: readonly string[], steer: boolean) => {
    setError(null);
    const withFiles = attachments.length > 0 ? { attachments: [...attachments] } : {};
    // sending clears the chat's draft on the server, so one still waiting to be saved is dropped first
    draft.drop();
    try {
      const sessionId = await sessionFor();
      await socket.call('chat.send', { kind: steer ? 'steer' : 'message', sessionId, text, ...withFiles }, projectId);
      history.add(sessionId, text);
    } catch (failure) {
      fail(failure);
      throw failure;
    }
  };

  const stop = () => {
    if (opened !== null) socket.call('chat.end', { how: 'stop', sessionId: opened }, projectId).catch(fail);
  };

  const startFresh = () => {
    picked.startFresh();
    thread.startNew();
  };

  const newChat = () => {
    picked.reset();
    thread.startNew();
  };

  const ready = stream.caughtUp || stream.ended !== null;
  const actions = useChatActions(socket, projectId, opened, picked.update);
  const queue = useQueueActions(socket, projectId, opened, fail, clearError);
  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <ChatHeader title={thread.title} railOpen={rail.open} onToggleRail={rail.toggle} onNewChat={newChat} />
        {/* catch-up pages are held until the last arrives, so the feed opens once, at the bottom, never walking down */}
        {!ready || stream.items.length === 0 ? (
          <EmptyState loading={!thread.known || (opened !== null && !ready)} />
        ) : (
          <ChatFeed key={opened} items={stream.items} turns={stream.turns} running={running} openNeeds={needs.ids} actions={actions} />
        )}
        <ChatAlert message={error ?? stream.ended} onReconnect={stream.ended === null ? null : stream.retry} />
        <Composer
          running={running}
          onSend={send}
          onStop={stop}
          upload={actions.upload}
          picker={<ModelPicker providers={providers} route={picked.shown} staged={picked.staged !== null} onChange={picked.change} onOpenChange={onOpenChange} />}
          notice={picked.staged === null ? null : <StartFreshNotice providers={providers} route={picked.staged} onStartFresh={startFresh} onDiscard={picked.discard} />}
          queued={<QueuedBar key={opened} queued={stream.queued} onEdit={queue.edit} onRemove={queue.remove} onSteerNow={queue.steerNow} />}
          meter={<ContextMeter key={opened} context={context} running={running} onCompact={compact} />}
          chat={opened}
          savedDraft={savedDraft}
          onDraft={draft.change}
          history={history.messages}
        />
      </div>
      <LeadRail
        projectId={projectId}
        rail={rail}
        needs={needs.list}
        leadChats={thread.leadChats}
        sideChats={thread.sideChats}
        opened={opened}
        onOpenChat={thread.select}
        loadSlicePlan={actions.loadSlicePlan}
      />
    </div>
  );
}

/**
 * What the composer keeps of the open chat: its draft, saved as the owner types and given back once read; the messages they sent, for Up and
 * Down; its context use, from the latest turn that reported one (else as the chat was read); and Compact on it.
 */
function useComposerChat(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  item: ReturnType<typeof useLeadRoute>['item'],
  turns: ReadonlyMap<number, TurnMeta>,
  fail: (failure: unknown) => void,
  clearError: () => void,
) {
  const draft = useDraftSaver(socket, projectId, opened, fail);
  const history = useSentHistory(socket, projectId, opened, fail);
  const read = item === null ? null : item.context;
  const context = useMemo(() => latestContext(turns, read), [turns, read]);
  const compact = async () => {
    if (opened === null) return;
    clearError();
    await socket.call('chat.compact', { sessionId: opened }, projectId).catch(fail);
  };
  return { draft, savedDraft: item === null ? null : item.draftText, history, context, compact };
}

/**
 * The chat a message goes to: the open one (its filled-in route saved first, if it has none), or, in a new chat, a Lead chat opened once on the chosen route (a second
 * message sent while it opens waits for the same one). The project's first Lead chat is its primary one; once one
 * exists, a new chat is a fresh Lead session (`{ kind: 'lead' }` would return the primary chat, under way). Nothing is
 * opened before the chat list is read, so a message never starts a new chat just because the list had not arrived. The
 * new chat is opened in the screen even if saving its route fails.
 */
function useNewChat(socket: RelaySocket, projectId: string, thread: ReturnType<typeof useLeadThread>, picked: ReturnType<typeof useLeadRoute>) {
  const opening = useRef<Promise<SessionId> | null>(null);
  const { opened, known, select, leadChats } = thread;
  const { route } = picked;
  return async (): Promise<SessionId> => {
    if (opened !== null) {
      await picked.settle(opened);
      return opened;
    }
    if (!known) throw new Error('The chat list has not loaded yet: send again in a moment');
    const open = async () => {
      const fresh = leadChats.length === 0 ? ({ kind: 'lead' } as const) : ({ kind: 'agent', agent: 'Lead' } as const);
      const { sessionId } = await socket.call('chat.open', fresh, projectId);
      try {
        await saveRoute(socket, projectId, sessionId, DEFAULT_ROUTE, route);
      } finally {
        picked.adopt(sessionId, route);
        select(sessionId);
      }
      return sessionId;
    };
    opening.current ??= open().finally(() => {
      opening.current = null;
    });
    return opening.current;
  };
}

function ChatAlert({ message, onReconnect }: { readonly message: string | null; readonly onReconnect: (() => void) | null }) {
  if (message === null) return null;
  return (
    <div role="alert" className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-4 pb-2 text-xs text-destructive md:px-6">
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onReconnect !== null && (
        <Button variant="outline" size="sm" className="h-7" onClick={onReconnect}>
          Reconnect
        </Button>
      )}
    </div>
  );
}

/** What the feed's cards do in this chat; the same object while the chat is the same, so rows are not redrawn. */
function useChatActions(socket: RelaySocket, projectId: string, sessionId: SessionId | null, setRoute: (change: (route: LeadRoute) => LeadRoute) => void): ChatActions {
  const upload = useCallback((file: File) => uploadFile(projectId, file), [projectId]);
  return useMemo<ChatActions>(() => {
    const open = (): SessionId => {
      if (sessionId === null) throw new Error('This chat has not started yet');
      return sessionId;
    };
    return {
      upload,
      fileUrl: (path) => `/api/file/${encodeURIComponent(projectId)}/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`,
      filesExist: async (paths) => (await socket.call('chat.files', { op: 'exists', paths: [...paths] }, projectId)).files.map((file) => file.path),
      answer: (answers) => socket.call('chat.send', { kind: 'answer', sessionId: open(), answers: { ...answers } }, projectId),
      loadSlicePlan: async (sliceId) => (await socket.call('roadmap.item', { target: 'slice', sliceId }, projectId)).plan,
      release: (milestoneId) => socket.call('release.decide', { milestoneId, decision: 'go' }, projectId),
      move: async (to) => {
        await socket.call('chat.update', { set: 'move', sessionId: open(), runner: to.runner, model: to.model }, projectId);
        setRoute((route) => ({ ...route, ...to }));
      },
    };
  }, [socket, projectId, sessionId, upload, setRoute]);
}

/**
 * What the Queued bar's rows do in this chat. Each change is answered by the `chat` stream carrying the new queue, so
 * the bar is drawn from the stream alone; a failure is shown, and an edit's failure keeps its editor open.
 */
function useQueueActions(socket: RelaySocket, projectId: string, sessionId: SessionId | null, fail: (failure: unknown) => void, clear: () => void) {
  return useMemo(
    () => ({
      edit: async (turnId: number, text: string) => {
        if (sessionId === null) return;
        clear();
        try {
          await socket.call('chat.queue', { op: 'edit', sessionId, turnId, text }, projectId);
        } catch (failure) {
          fail(failure);
          throw failure;
        }
      },
      remove: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.queue', { op: 'remove', sessionId, turnId }, projectId).catch(fail);
      },
      steerNow: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.queue', { op: 'steerNow', sessionId, turnId }, projectId).catch(fail);
      },
    }),
    [socket, projectId, sessionId, fail, clear],
  );
}

interface ChatHeaderProps {
  readonly title: string;
  readonly railOpen: boolean;
  readonly onToggleRail: () => void;
  readonly onNewChat: () => void;
}

function ChatHeader({ title, railOpen, onToggleRail, onNewChat }: ChatHeaderProps) {
  const socket = useTransport();
  const connection = useStore(socket.connection, whole);
  const online = connection === 'open';
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 className="truncate text-sm font-semibold">{title}</h1>
        <Badge variant={online ? 'success' : 'warning'} className="hidden sm:inline-flex">
          <span className={online ? 'size-1.5 rounded-full bg-success' : 'size-1.5 rounded-full bg-warning'} /> {online ? 'Connected' : 'Reconnecting'}
        </Badge>
        <span className={online ? 'size-2 shrink-0 rounded-full bg-success sm:hidden' : 'size-2 shrink-0 rounded-full bg-warning sm:hidden'} aria-label={online ? 'Connected' : 'Reconnecting'} />
      </div>
      <Button variant="outline" size="sm" onClick={onNewChat} aria-label="New chat">
        <Plus /> <span className="hidden sm:inline">New chat</span>
      </Button>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="Lead panel" aria-pressed={railOpen} onClick={onToggleRail}>
            <PanelRight />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{railOpen ? 'Hide the Lead panel' : 'Show the Lead panel'}</TooltipContent>
      </Tooltip>
    </header>
  );
}

function EmptyState({ loading }: { readonly loading: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-4 py-16 text-center">
      <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
        <Sparkles className="size-5" />
      </span>
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">{loading ? 'Loading the chat…' : 'Talk to Lead'}</h2>
        {!loading && <p className="text-sm text-muted-foreground">Plans, decisions and releases show up here as cards.</p>}
      </div>
    </div>
  );
}
