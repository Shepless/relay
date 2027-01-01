import { OwnerSurface } from '../components/relay/OwnerSurface';
import { useAuditHead } from '../components/architecture/use-audit';
import { Skeleton } from '../components/relay/Extras';
import { isId, recordUrlOf, type AbTestCard, type AbTestTrial, type RunId, type SessionId, type SliceId, type Workflow, type RenderedSurface } from '@relay-v3/contract';
import { ShellInbox } from '../layouts/AppShell';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { findAbTestRun, findPlaybookRun, type ChatItem, type ModelSwitchItem, type PlaybookRun, type PlaybookStep, type TurnMeta } from '../components/chat-exchanges';
import type { AbTestActions } from '../components/AbTestCard';
import { AbTestPickerCard, type AbTestStart } from '../components/AbTestPickerCard';
import { AgentTranscriptSlideOver } from '../components/AgentTranscriptSlideOver';
import { BtwCard, useBtwAnswer, type BtwQuestion } from '../components/BtwCard';
import { isHandingOver, useLeadHandover } from '../components/LeadHandover';
import { ArchivedChatBar } from '../components/LeadHandoverCard';
import { ChatFeed, type ChatActions, type FeedJump, type RoadmapOpens, type TurnActions } from '../components/ChatFeed';
import type { ReleaseActions } from '../components/ChatReleaseCard';
import { ChatSearchBar } from '../components/ChatSearchBar';
import { Composer, QueuedBar, useDraftSaver, useSentHistory, type EditingMessage } from '../components/Composer';
import { withReferences, type Mention } from '../components/composer-trigger';
import type { MentionSource } from '../components/MentionPicker';
import { ContextMeter, latestContext, type ThreadUsage } from '../components/ContextMeter';
import { mergeThreadUsage } from '../components/thread-usage';
import { attachmentKey, attachmentStore, cardDraftStore, DEFAULT_ROUTE, feedReads, saveRoute, streamFailure, useChatItems, useLeadRoute, handoverReference, useLeadThread, useMessagePosition, useProviders, useWatchedAgent, type RunningAgent } from '../components/lead-chat-state';
import { LeadActivity, LeadRail, LeadShortcuts, useLeadPanel } from '../components/LeadRail';
import type { ArchitectureReviewActions } from '../components/ArchitectureReviewCard';
import { ModelPicker, type LeadRoute, type Provider } from '../components/ModelPicker';
import { liveStepOf, playbookGateInput, stepAgentOf, type PlaybookActions } from '../components/PlaybookRunCard';
import type { SlashCommand } from '../components/slash-commands';
import type { Playbook, SlashSource } from '../components/SlashCommandMenu';
import { PlaybookSlideOver } from '../components/PlaybookSlideOver';
import { ProjectOnboardingCard, useProjectOnboarding } from '../components/ProjectOnboardingCard';
import { SliceSlideOver } from '../components/SliceSlideOver';
import { Button, IconButton } from '../components/relay/Button';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { WorkspaceSplit } from '../components/relay/Templates';
import { StatusCard } from '../components/StatusCard';
import { UsageCard } from '../components/UsageCard';
import type { ArtifactActions } from '../components/TurnArtifactsCard';
import { navigate, openSettings, projectHref, useLocation, workHref } from '../layouts/nav';
import { usePendingLeadDraft } from '../components/lead-draft-handoff';
import { usePendingDiffComments } from '../components/diff/lead-handoff';
import { useLastReady, useTransport, useView } from '../transport/react';
import { useStore } from '../transport/store';
import { uploadFile } from '../transport/uploads';
import type { RelaySocket, ViewValue } from '../transport/ws';
import { useMediaQuery, XL_UP } from '../ui/use-media-query';
import { useReturnedText, type RewoundMessage } from '../components/returned-text';
import { RpcFailure } from '../transport/rpc';
import { describeSurface, ownProblem } from '../transport/error';

/** The Lead chat of `projectId`; remounted per project so no thread state crosses over. */
export function LeadChat({ projectId }: { readonly projectId: string }) {
  return <ProjectLeadChat key={projectId} projectId={projectId} />;
}

function ProjectLeadChat({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const thread = useLeadThread(projectId);
  const { opened } = thread;
  const running = thread.summary?.state === 'running';
  const stream = useChatItems(socket, projectId, opened);
  const { providers, onOpenChange } = useProviders(socket);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const fail = useCallback((failure: unknown) => setError(describeSurface(failure)), []);
  // A chat counts as started unless it is known to be empty: until its catch-up arrives (or after its stream ended
  // before it did) a pick waits for Switch, never applied by itself to a chat that may have history.
  const started = opened !== null && (!stream.caughtUp || stream.items.length > 0);
  const { missing } = thread;
  const routeFailed = useCallback((failure: unknown) => {
    if (failure instanceof RpcFailure && failure.problem?.reason === 'chat_gone') missing();
    fail(failure);
  }, [missing, fail]);
  const picked = useLeadRoute(socket, projectId, opened, started, providers, routeFailed);
  const { sessionFor, openedBySend } = useNewChat(socket, projectId, thread, picked);
  // the chat is locked while its handover is written, so a refused draft save then is expected: the text stays in the box
  const locked = isHandingOver(thread.summary);
  const { draft, savedDraft, hydrated, history, context, statusContext, activeCompact, compactHeld, feed, threadUsage, compact, startCompact } = useComposerChat(socket, projectId, opened, picked, stream, fail, clearError, locked);
  const editing = useEditing(opened, stream.turns);
  const search = useChatSearch(socket, projectId, opened, stream.jumpToItem, fail);
  const messageJump = useMessageJump(opened, stream.caughtUp, thread.select, stream.jumpToItem, search, fail);
  useMessagePosition(projectId, 'lead', thread.known, (ordinal) => {
    if (opened !== null) messageJump.openMessage(opened, ordinal);
  });
  useWatchPresence(socket, projectId, thread, stream, fail);

  // while Lead replies a message is queued, and taken once it is done; a steer interrupts the reply; an edit replaces the last message
  const send = async (text: string, attachments: readonly string[], steer: boolean, mentions: readonly Mention[]) => {
    setError(null);
    const withFiles = attachments.length > 0 ? { attachments: [...attachments] } : {};
    const withMentions = mentions.length > 0 ? { mentions: [...mentions] } : {};
    // sending clears the chat's draft on the server, so one still waiting to be saved is dropped first; an edit leaves it
    if (editing.shown === null) draft.drop();
    try {
      const sessionId = await sessionFor();
      const edit = editing.shown;
      if (edit === null) {
        await socket.call('chat.send', { kind: steer ? 'steer' : 'message', sessionId, text, ...withFiles, ...withMentions }, projectId);
        draft.sent(text);
      } else await socket.call('chat.edit', { sessionId, turnId: edit.turnId, text, attachments: [...edit.attachments, ...attachments], ...withMentions }, projectId);
      editing.cancel();
      history.add(sessionId, text);
    } catch (failure) {
      fail(failure);
      throw failure;
    }
  };

  const onboarding = useLeadOnboarding(socket, projectId, thread, stream, sessionFor, history.add, fail);

  const stop = () => {
    if (opened !== null) socket.call('chat.end', { how: 'stop', sessionId: opened }, projectId).catch(fail);
  };

  const ready = stream.caughtUp || stream.ended !== null;
  const actions = useChatActions(socket, projectId, opened, picked.update);
  const { archived, boxReady, handover, back } = useHandedOver(socket, projectId, thread, picked.item, hydrated, openedBySend);
  const attachmentScope = useMemo(
    () => ({ store: attachmentStore(socket), key: thread.known ? attachmentKey(projectId, opened) : null }),
    [socket, projectId, thread.known, opened],
  );
  const draftScope = useMemo(
    () => ({ store: cardDraftStore(socket), attachments: attachmentStore(socket), chatKey: attachmentKey(projectId, opened), projectId }),
    [socket, projectId, opened],
  );
  const artifactActions = useArtifactActions(projectId);
  const releases = useReleaseActions(socket, projectId);
  const turnActions = useTurnActions(socket, projectId, opened, editing, fail, clearError);
  const [rewound, setRewound] = useRewound();
  const giveBack = useReturnedText(socket, projectId, opened, boxReady, setRewound, fail);
  const queue = useQueueActions(socket, projectId, opened, fail, clearError, giveBack);
  const slice = useSliceOpener(projectId);
  const pendingDiff = usePendingDiffComments(projectId);
  const pendingDraft = usePendingLeadDraft(projectId);
  // comments handed over from a slice opened over this chat: close it so the chips show
  useEffect(() => {
    if (pendingDiff.chips.length > 0) slice.close();
  }, [pendingDiff.chips, slice.close]);
  // wait until the Lead thread settles and its saved draft is read, so a handoff brief neither is wiped nor replaces it
  useEffect(() => {
    if (!thread.known || !boxReady || pendingDraft.draft === null) return;
    const text = pendingDraft.consume();
    if (text === null) return;
    slice.close();
    setRewound({ text });
  }, [thread.known, boxReady, pendingDraft.draft, pendingDraft.consume, slice.close, setRewound]);
  const agent = useWatchedAgent(thread.runningAgents);
  const playbook = usePlaybookSteps(socket, projectId, stream.items, sessionFor);
  const shownRun = useShownRun(projectId);
  const abTest = useAbTestTrials(socket, projectId, stream.items);
  const architecture = useArchitectureReview(projectId, stream.items);
  const mentionSource = useMentionSource(socket, projectId);
  const cards = useComposerCards(socket, projectId, fail);
  const workflows = useProjectWorkflows(projectId);
  const abTestPicker = useAbTestPicker(socket, projectId, sessionFor, cards.closeAbTest);
  const [typing, setTyping] = useState(false);
  const [away, setAway] = useState(false);
  const fresh = useLeadHandover({
    socket, projectId, thread, stream, compacting: activeCompact, hydrated, searching: search.shown, away, typing, flushDrafts: draft.flushDrafts, fail, clearError,
  });
  const slash = useSlashSource(socket, projectId, opened, cards, workflows, {
    // a command clears the box like a send, so a draft of it still waiting to be saved is dropped first
    before: () => {
      setError(null);
      draft.drop();
    },
    sessionFor,
    askHandover: fresh.ask,
    compact: startCompact,
    fail,
  });
  const rail = {
    projectId,
    leadChats: thread.leadChats,
    runningAgents: thread.runningAgents,
    onOpenMessage: messageJump.openMessage,
    onOpenAgent: agent.open,
    onOpenSlice: slice.roadmap.openSlice,
    onOpenPlaybook: shownRun.open,
  };
  return (
    <>
      <ChatHeader rail={rail} onSearch={search.open} />
      <WorkspaceSplit
        selfScrolling
        inspector={<LeadRail {...rail} />}
        footer={
          <>
            <ChatAlert surface={error ?? streamFailure(stream)} onReconnect={stream.ended === null ? null : stream.retry} />
            <ArchivedOr archived={archived} onBack={back}>
              <ProjectOnboardingCard card={onboarding} />
              <Composer
                running={running}
                onSend={send}
                onStop={stop}
                upload={actions.upload}
                attachmentScope={attachmentScope}
                picker={<ModelPicker providers={providers} route={picked.route} switching={started} onChange={picked.change} onOpenChange={onOpenChange} />}
                queued={<QueuedBar key={opened} queued={stream.queued} onEdit={queue.edit} onRemove={queue.remove} onRewind={queue.rewind} onSteerNow={queue.steerNow} />}
                meter={<ContextMeter key={opened} context={context} activeCompact={activeCompact} running={running} onCompact={compact} threadUsage={threadUsage} onOpenUsage={openUsageBurn} handover={fresh.meter} />}
                locked={locked}
                onContent={setTyping}
                chat={opened}
                openedBySend={openedBySend}
                savedDraft={savedDraft}
                onDraft={draft.change}
                transfer={draft.transfer}
                history={history.messages}
                editing={editing.shown}
                onCancelEdit={editing.cancel}
                rewound={rewound}
                onUnsent={giveBack}
                {...steeringOf(providers, picked.route.runner)}
                mentionSource={mentionSource}
                slash={slash}
                onEscape={cards.close}
                diffChips={{ chips: pendingDiff.chips, onRemove: pendingDiff.remove, onClear: pendingDiff.clear }}
                cards={
                  <>
                    {fresh.card}
                    <ComposerCards
                      cards={cards}
                      projectId={projectId}
                      context={statusContext}
                      threadUsage={threadUsage}
                      running={running}
                      providers={providers}
                      route={picked.route}
                      opened={opened}
                      compact={compact}
                      compacting={compactHeld}
                      workflows={workflows}
                      abTestPicker={abTestPicker}
                      onProvidersOpen={onOpenChange}
                    />
                  </>
                }
              />
            </ArchivedOr>
          </>
        }
      >
        <SearchBar search={search} />
        {/* catch-up pages are held until the last arrives, so the feed opens once, at the bottom, never walking down */}
        {!ready || feed.length === 0 ? (
          <LeadEmpty loading={!thread.known || (opened !== null && !ready)} />
        ) : (
          <ChatFeed retryCompact={compact} key={opened} items={feed} turns={stream.turns} running={running} actions={actions} turnActions={turnActions} artifactActions={artifactActions} playbook={playbook.actions} abTest={abTest.actions} architecture={architecture} jump={messageJump.jump} roadmap={slice.roadmap} releases={releases} history={stream} onAwayChange={setAway} draftScope={draftScope} readOnly={archived} handover={handover} onOpenChat={thread.select} />
        )}
      </WorkspaceSplit>
      {fresh.dialog}
      <SliceSlideOver projectId={projectId} sliceId={slice.shown} onClose={slice.close} onOpenSlice={slice.roadmap.openSlice} />
      <PlaybookSlideOver projectId={projectId} runId={shownRun.shown} actions={playbook.actions} onClose={shownRun.close} />
      <AgentTranscriptSlideOver projectId={projectId} agent={agent.watched} onClose={agent.close} />
      <AgentTranscriptSlideOver projectId={projectId} agent={playbook.watched} onClose={playbook.close} />
      <AgentTranscriptSlideOver projectId={projectId} agent={abTest.watched} onClose={abTest.close} />
    </>
  );
}

/** Text on its way to the box, for one render: a box drawn again later (back from an archived chat) must not take it twice. */
function useRewound() {
  const [rewound, setRewound] = useState<RewoundMessage | null>(null);
  // the box's own effect has run by now; text given meanwhile is kept for the next render
  useEffect(() => {
    if (rewound !== null) setRewound((now) => (now === rewound ? null : now));
  }, [rewound]);
  return [rewound, setRewound] as const;
}

/**
 * What the open chat's handover changes: an archived chat is only read, and leads back to the current one. Until a chat
 * is read, one that is neither listed nor just opened by a message is taken as archived, so it is never written to by mistake.
 */
function useHandedOver(
  socket: RelaySocket,
  projectId: string,
  thread: ReturnType<typeof useLeadThread>,
  item: ReturnType<typeof useLeadRoute>['item'],
  hydrated: boolean,
  openedBySend: SessionId | null,
) {
  const { opened, listed } = thread;
  const incoming = item?.incoming;
  const handover = useMemo(() => handoverReference(socket, projectId, opened, incoming), [socket, projectId, opened, incoming]);
  const archived = item?.archived ?? (opened !== null && !listed && opened !== openedBySend);
  // an archived chat has no box, so text for one waits
  return { archived, boxReady: hydrated && !archived, handover, back: thread.backToLead };
}

/** An archived chat has the way back where the composer would be. */
function ArchivedOr({ archived, onBack, children }: { readonly archived: boolean; readonly onBack: () => void; readonly children: ReactNode }) {
  return archived ? <ArchivedChatBar onBack={onBack} /> : children;
}

/**
 * The first-run card of an empty chat. Its brief goes to the chat beside the composer, so a draft typed there is left
 * alone.
 */
function useLeadOnboarding(
  socket: RelaySocket,
  projectId: string,
  { known, opened }: ReturnType<typeof useLeadThread>,
  { caughtUp, items }: ReturnType<typeof useChatItems>,
  sessionFor: () => Promise<SessionId>,
  remember: (sessionId: SessionId, text: string) => void,
  fail: (failure: unknown) => void,
) {
  const empty = known && (opened === null || (caughtUp && items.length === 0));
  const deliver = async (text: string) => {
    const sessionId = await sessionFor();
    await socket.call('chat.send', { kind: 'message', sessionId, text }, projectId);
    remember(sessionId, text);
  };
  return useProjectOnboarding(projectId, empty, deliver, fail);
}

const ignore = (): void => undefined;

/**
 * What the composer keeps of the open chat: its draft, saved as the owner types and given back once read; the messages they sent, for Up and
 * Down; its context use, from the latest turn that reported one (else as the chat was read); and Compact on it.
 */
/** Whose tool a steer goes to (the chat's own route's), and whether it joins the reply rather than interrupting it. */
function steeringOf(providers: readonly Provider[], runner: string): { readonly provider?: string; readonly canSteer: boolean } {
  const active = providers.find((provider) => provider.runner === runner);
  return active === undefined ? { canSteer: false } : { provider: active.label, canSteer: active.steer === true };
}

function useComposerChat(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  { item, route }: ReturnType<typeof useLeadRoute>,
  stream: ReturnType<typeof useChatItems>,
  fail: (failure: unknown) => void,
  clearError: () => void,
  locked: boolean,
) {
  const { turns, compacted } = stream;
  const draft = useDraftSaver(socket, projectId, opened, locked ? ignore : fail, item);
  const history = useSentHistory(socket, projectId, opened, fail);
  const read = item === null ? null : item.context;
  const context = useMemo(() => latestContext(turns, read, compacted), [turns, read, compacted]);
  const readUsage = item === null ? undefined : item.threadUsage;
  const threadUsage = useMemo(() => mergeThreadUsage(readUsage, turns), [turns, readUsage]);
  const { activeCompact, feed, start: startCompact } = useCompaction(socket, projectId, opened, route, stream);
  const compact = async () => {
    if (opened === null) return;
    clearError();
    await startCompact(opened).catch(fail);
  };
  const savedDraft = item === null ? null : item.draftText;
  // until the open chat's saved draft is read, text put in the box would replace it
  return { draft, savedDraft, hydrated: opened === null || savedDraft !== null, history, context, statusContext: typeof context === 'string' ? null : context, activeCompact, compactHeld: activeCompact || locked, feed, threadUsage, compact, startCompact };
}

/** Whether the server's compaction past ordinal `since` is in: it may already have settled (or failed) by the time it is drawn. */
function compactionArrived({ activeCompact, compacted, items }: ReturnType<typeof useChatItems>, since: number): boolean {
  return activeCompact || (compacted?.ordinal ?? 0) > since || items.some((row) => row.kind === 'model_switch' && row.reason === 'compacted' && row.ordinal > since);
}

/**
 * Compacting the open chat, shown at once: a stand-in pending divider ends the feed until the server's own item arrives,
 * the call fails or the chat changes. A feed moved back is returned to its newest end, where the divider is.
 */
function useCompaction(socket: RelaySocket, projectId: string, opened: SessionId | null, route: LeadRoute, stream: ReturnType<typeof useChatItems>) {
  const { items, newest, hasGapAfter, showLatest } = stream;
  const [pending, setPending] = useState<{ readonly chat: SessionId; readonly since: number; readonly item: ModelSwitchItem } | null>(null);
  const arrived = pending !== null && compactionArrived(stream, pending.since);
  if (pending !== null && (pending.chat !== opened || arrived)) setPending(null);
  const waiting = pending !== null && pending.chat === opened && !arrived ? pending.item : null;
  const feed = useMemo(() => (waiting === null || hasGapAfter ? items : [...items, waiting]), [items, waiting, hasGapAfter]);
  const start = async (chat: SessionId): Promise<void> => {
    if (waiting !== null) return;
    const since = newest?.ordinal ?? 0;
    const mine = {
      chat,
      since,
      item: {
        kind: 'model_switch', id: -1, ordinal: since + 1, turnId: null, at: Date.now(), streaming: true, reason: 'compacted', status: 'pending',
        fromRunner: route.runner, fromModel: route.model, toRunner: route.runner, toModel: route.model,
      } satisfies ModelSwitchItem,
    };
    setPending(mine);
    showLatest();
    try {
      await socket.call('chat.compact', { sessionId: chat }, projectId);
    } catch (failure) {
      setPending((now) => (now === mine ? null : now));
      throw failure;
    }
  };
  return { activeCompact: stream.activeCompact || waiting !== null, feed, start };
}

/**
 * The owner's last message of chat `opened` being edited in the composer, until it is sent or cancelled, the chat changes
 * or its turn is replaced (retried), so a send never edits a turn the engine no longer takes.
 */
function useEditing(opened: SessionId | null, turns: ReadonlyMap<number, TurnMeta>) {
  const [editing, setEditing] = useState<(EditingMessage & { readonly chat: SessionId; readonly turnId: number }) | null>(null);
  if (editing !== null && (editing.chat !== opened || turns.get(editing.turnId)?.replacedKind != null)) setEditing(null);
  const start = useCallback(
    (turnId: number, prompt: { readonly text: string; readonly attachments: readonly string[]; readonly mentions?: readonly Mention[] }) => {
      if (opened !== null) setEditing({ chat: opened, turnId, text: prompt.text, attachments: prompt.attachments, mentions: prompt.mentions ?? [] });
    },
    [opened],
  );
  const cancel = useCallback(() => setEditing(null), []);
  return { shown: editing?.chat === opened ? editing : null, start, cancel };
}

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}
const tabVisible = (): boolean => document.visibilityState === 'visible';
const isOpen = (status: string): boolean => status === 'open';

/**
 * Watch the open chat while this tab is visible and no Inbox sheet covers it.
 * An unread chat watched is marked read up to the newest item received, so a
 * reply still on its way stays unread; the server only ever moves it forward.
 */
function useWatchPresence(
  socket: RelaySocket,
  projectId: string,
  { opened, summary }: ReturnType<typeof useLeadThread>,
  { caughtUp, newest }: ReturnType<typeof useChatItems>,
  fail: (failure: unknown) => void,
) {
  const panel = useLeadPanel(projectId);
  const unread = summary?.unread === true;
  const received = caughtUp ? newest?.ordinal : undefined;
  const tabShown = useSyncExternalStore(subscribeVisibility, tabVisible, () => true);
  const visible = !useContext(ShellInbox).open && tabShown && panel.tab !== 'inbox';
  const online = useStore(socket.connection, isOpen);
  useEffect(() => {
    socket.setWatching(visible ? projectId : null, visible ? opened : null);
  }, [socket, projectId, opened, visible]);
  useEffect(() => () => socket.setWatching(null, null), [socket]);
  // offline, the read waits for the reconnect, which runs this again; a read lost to a dropped connection is no error to show
  useEffect(() => {
    if (!online || !visible || !unread || opened === null || received === undefined) return;
    socket.call('chat.update', { set: 'read', sessionId: opened, upToOrdinal: received }, projectId).catch((failure: unknown) => {
      if (socket.connection.get() === 'open') fail(failure);
    });
  }, [socket, projectId, opened, online, visible, unread, received, fail]);
}

/**
 * Search in the open chat: Ctrl/Cmd + F (or the header's Search) opens it, or puts the cursor back in its box when open;
 * each query is one `chat.search`, and a match picked is the feed's jump, the items around it loaded first when they are
 * not (`jumpToItem`, never the whole history before it). Leaving the chat closes it.
 */
function useChatSearch(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  jumpToItem: (ordinal: number) => Promise<void>,
  fail: (failure: unknown) => void,
) {
  const [state, setState] = useState<{ readonly chat: SessionId; readonly jump: FeedJump | null; readonly focus: number } | null>(null);
  if (state !== null && state.chat !== opened) setState(null);
  const open = useMemo(
    () => (opened === null ? null : () => setState((now) => (now?.chat === opened ? { ...now, focus: now.focus + 1 } : { chat: opened, jump: null, focus: 0 }))),
    [opened],
  );
  useEffect(() => {
    if (open === null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return;
      event.preventDefault();
      open();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const run = useCallback(
    (query: string) => {
      if (opened === null) return Promise.reject(ownProblem('This chat has not started yet'));
      return socket.call('chat.search', { sessionId: opened, query }, projectId);
    },
    [socket, projectId, opened],
  );
  const shown = state !== null && state.chat === opened ? state : null;
  return {
    shown: shown !== null,
    jump: shown?.jump ?? null,
    focus: shown?.focus ?? 0,
    open,
    run,
    jumpTo: ({ itemId, ordinal }: { readonly itemId: number; readonly ordinal: number }) => {
      setState((now) => (now === null ? now : { ...now, jump: { itemId } }));
      jumpToItem(ordinal).catch(fail);
    },
    close: useCallback(() => setState(null), []),
  };
}

/**
 * Jumps from an Inbox card to the reply it is about: immediately when that chat is open and caught up, or once switching
 * chats finishes catching up.
 */
function useMessageJump(
  opened: SessionId | null,
  caughtUp: boolean,
  select: (sessionId: SessionId) => void,
  jumpToItem: (ordinal: number) => Promise<void>,
  search: Pick<ReturnType<typeof useChatSearch>, 'jump' | 'close'>,
  fail: (failure: unknown) => void,
) {
  const { close: closeSearch } = search;
  const [jump, setJump] = useState<{ readonly chat: SessionId; readonly feed: FeedJump } | null>(null);
  const [pending, setPending] = useState<{ readonly sessionId: SessionId; readonly ordinal: number } | null>(null);
  if (jump !== null && jump.chat !== opened) setJump(null);
  // The newest jump wins: a search jump replaces a card's jump for good, so closing search never scrolls back to it.
  if (search.jump !== null && (jump !== null || pending !== null)) {
    setJump(null);
    setPending(null);
  }
  const go = useCallback(
    (sessionId: SessionId, ordinal: number) => {
      setPending(null);
      setJump({ chat: sessionId, feed: { replyAt: ordinal } });
      jumpToItem(ordinal).catch(fail);
    },
    [jumpToItem, fail],
  );
  useEffect(() => {
    if (pending === null) return;
    if (opened !== pending.sessionId) setPending(null);
    else if (caughtUp) go(pending.sessionId, pending.ordinal);
  }, [pending, opened, caughtUp, go]);
  const openMessage = useCallback(
    (sessionId: SessionId, ordinal: number) => {
      select(sessionId);
      closeSearch();
      if (opened === sessionId && caughtUp) go(sessionId, ordinal);
      else setPending({ sessionId, ordinal });
    },
    [opened, caughtUp, select, closeSearch, go],
  );
  return { jump: search.jump ?? (jump !== null && jump.chat === opened ? jump.feed : null), openMessage };
}

/**
 * Wait for the chat list before opening the primary Lead. Concurrent sends share one request.
 * Select the returned chat even if saving its route fails.
 */
function useNewChat(socket: RelaySocket, projectId: string, thread: ReturnType<typeof useLeadThread>, picked: ReturnType<typeof useLeadRoute>) {
  const opening = useRef<Promise<SessionId> | null>(null);
  const [openedBySend, setOpenedBySend] = useState<SessionId | null>(null);
  const { opened, known, select } = thread;
  const { route } = picked;
  if (openedBySend !== null && openedBySend !== opened) setOpenedBySend(null);
  const sessionFor = async (): Promise<SessionId> => {
    if (opened !== null) {
      await picked.settle(opened);
      return opened;
    }
    if (!known) throw ownProblem('The chat list has not loaded yet: send again in a moment');
    const open = async () => {
      setOpenedBySend(null);
      const { sessionId } = await socket.call('chat.open', { kind: 'lead' }, projectId);
      try {
        await saveRoute(socket, projectId, sessionId, DEFAULT_ROUTE, route);
      } finally {
        picked.adopt(sessionId, route);
        setOpenedBySend(sessionId);
        select(sessionId);
      }
      return sessionId;
    };
    opening.current ??= open().finally(() => {
      opening.current = null;
    });
    return opening.current;
  };
  return { sessionFor, openedBySend };
}

function ChatAlert({ surface, onReconnect }: { readonly surface: RenderedSurface | null; readonly onReconnect: (() => void) | null }) {
  if (surface === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 pb-2">
      <OwnerSurface variant="inline" className="flex-1" surface={surface} />
      {onReconnect !== null && (
        <Button size="sm" onClick={onReconnect}>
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
      if (sessionId === null) throw ownProblem('This chat has not started yet');
      return sessionId;
    };
    return {
      ...feedReads(socket, projectId, sessionId),
      upload,
      answer: (answers, cardIds) => socket.call('chat.send', { kind: 'answer', sessionId: open(), answers: { ...answers }, ...(cardIds === undefined ? {} : { cardIds }) }, projectId),
      release: (milestoneId) => socket.call('release.decide', { milestoneId, decision: 'go' }, projectId),
      move: async (to) => {
        await socket.call('chat.update', { set: 'move', sessionId: open(), runner: to.runner, model: to.model }, projectId);
        setRoute((route) => ({ ...route, ...to }));
      },
    };
  }, [socket, projectId, sessionId, upload, setRoute]);
}

/** What the feed's release cards do: decide, retry and set the version as the Releases screen does, and go to it; the same object while the project is the same. */
function useReleaseActions(socket: RelaySocket, projectId: string): ReleaseActions {
  return useMemo<ReleaseActions>(
    () => ({
      projectId,
      decide: (releaseId, decision, note) => socket.call('release.decide', { releaseId, decision, ...(note === undefined || note === '' ? {} : { note }) }, projectId),
      setVersion: (releaseId, version) => socket.call('release.setVersion', { releaseId, version }, projectId),
      openReleases: () => navigate(projectHref(projectId, 'releases')),
    }),
    [socket, projectId],
  );
}

/**
 * The cards a command opens above the composer: one `/btw` answer (a new question stops the one still being answered),
 * the `/status` and `/usage` summaries and the `/abtest` picker, each until dismissed. Closing an answer still being written stops it; one finished is left
 * as it ended.
 */
function useComposerCards(socket: RelaySocket, projectId: string, fail: (failure: unknown) => void) {
  const [btw, setBtw] = useState<BtwQuestion | null>(null);
  const [status, setStatus] = useState(false);
  const [usage, setUsage] = useState(false);
  // the picker is keyed by how often it was opened, so `/abtest` again starts it over with its new mentions
  const [abTest, setAbTest] = useState<{ readonly opened: number; readonly mentioned: readonly SliceId[] } | null>(null);
  const answer = useBtwAnswer(projectId, btw?.sessionId ?? null);
  const stopBtw = () => {
    if (btw !== null) socket.call('chat.end', { how: 'stop', sessionId: btw.sessionId }, projectId).catch(fail);
  };
  const closeBtw = () => {
    if (answer.answering) stopBtw();
    setBtw(null);
  };
  return {
    btw,
    answer,
    status,
    usage,
    stopBtw,
    closeBtw,
    askBtw: async (sessionId: SessionId, question: string) => {
      const { btwSessionId } = await socket.call('chat.btw', { sessionId, question }, projectId);
      const next = { sessionId: btwSessionId, question, parent: sessionId };
      if (answer.answering) stopBtw();
      setBtw(next);
    },
    showStatus: () => setStatus(true),
    closeStatus: () => setStatus(false),
    showUsage: () => setUsage(true),
    closeUsage: () => setUsage(false),
    abTest,
    openAbTest: (mentioned: readonly SliceId[]) => setAbTest((now) => ({ opened: (now?.opened ?? 0) + 1, mentioned })),
    closeAbTest: () => setAbTest(null),
    close: () => {
      setStatus(false);
      setUsage(false);
      setAbTest(null);
      closeBtw();
    },
  };
}

type ComposerCardsProps = Omit<ComponentProps<typeof StatusCard>, 'onDismiss' | 'onCompact'> & {
  readonly cards: ReturnType<typeof useComposerCards>;
  readonly opened: SessionId | null;
  readonly compact: () => Promise<unknown>;
  readonly threadUsage: ThreadUsage | undefined;
  readonly workflows: readonly Workflow[] | null;
  readonly abTestPicker: ReturnType<typeof useAbTestPicker>;
  /** A model picker in a card was opened or closed. */
  readonly onProvidersOpen: (open: boolean) => void;
};

const openUsageBurn = () => openSettings('subscriptions', 'usage');

/** Above the composer: the `/btw` answer, the `/status` summary (with Quick Compact once a chat is open) and the `/abtest` picker, each while open. */
function ComposerCards({ cards, opened, compact, threadUsage, workflows, abTestPicker, onProvidersOpen, ...status }: ComposerCardsProps) {
  return (
    <>
      {cards.abTest !== null && (
        <AbTestPickerCard
          key={cards.abTest.opened}
          workflows={workflows}
          providers={status.providers}
          onPickerOpenChange={onProvidersOpen}
          mentioned={cards.abTest.mentioned}
          loadCandidates={abTestPicker.loadCandidates}
          onStart={abTestPicker.start}
          onDismiss={cards.closeAbTest}
        />
      )}
      {cards.btw !== null && <BtwCard key={cards.btw.sessionId} btw={cards.btw} answer={cards.answer} onRetry={cards.askBtw} onStop={cards.stopBtw} onDismiss={cards.closeBtw} />}
      {cards.status && <StatusCard {...status} onCompact={opened === null ? null : compact} onDismiss={cards.closeStatus} />}
      {cards.usage && <UsageCard threadUsage={threadUsage} onOpenUsage={openUsageBurn} onDismiss={cards.closeUsage} />}
    </>
  );
}

/** The workflows in effect for the project (the host's, with its own overrides and additions); null until read. */
function useProjectWorkflows(projectId: string): readonly Workflow[] | null {
  const read = useLastReady(useView(useMemo(() => ({ name: 'projectWorkflows', projectId }) as const, [projectId])));
  return useMemo(() => read?.workflows.map(({ workflow }) => workflow) ?? null, [read]);
}

/** The thinking workflows as `/workflow` offers them. */
const playbooksOf = (workflows: readonly Workflow[] | null): readonly Playbook[] | null =>
  workflows?.flatMap((workflow) => {
    if (workflow.kind !== 'thinking') return [];
    const steps = workflow.steps.filter((step) => step.enabled);
    return [{ slug: workflow.slug, title: workflow.title, kind: workflow.kind, steps: steps.length, description: steps.map((step) => step.step_name).join(' → ') }];
  }) ?? null;

/** What the `/abtest` picker reads and does in this project: the slices a workflow step can replay, and starting a replay into the chat (opening it, if new). */
function useAbTestPicker(socket: RelaySocket, projectId: string, sessionFor: () => Promise<SessionId>, close: () => void) {
  const loadCandidates = useCallback(
    async (workflowSlug: string, stepName: AbTestStart['stepName']) => {
      const answer = await socket.call('pipeline.abTest', { op: 'candidates', workflowSlug, stepName }, projectId);
      if (answer.op !== 'candidates') throw ownProblem('Unexpected answer to the slices that can be replayed');
      return answer.slices;
    },
    [socket, projectId],
  );
  const start = async (replay: AbTestStart) => {
    const sessionId = await sessionFor();
    await socket.call('pipeline.abTest', { op: 'start', ...replay, sessionId, initiatedBy: 'owner' }, projectId);
    close();
  };
  return { loadCandidates, start };
}

// The notice is clipped. Read the named run even when it has fallen off the recent list.
async function originalPlaybook(socket: RelaySocket, projectId: string, runId: RunId) {
  const sub = socket.subscribeView({ name: 'workRail', projectId, runId });
  try {
    return await new Promise<NonNullable<ViewValue<'workRail'>['run']>>((resolve, reject) => {
      const read = () => {
        const entry = socket.views.get()[sub];
        if (!entry || entry.status === 'loading') return;
        clearTimeout(timer);
        unsubscribe();
        if (entry.status === 'error') return reject(entry.failure);
        const { run } = entry.value as ViewValue<'workRail'>;
        if (run?.runId !== runId) return reject(ownProblem('The original run is no longer available.'));
        resolve(run);
      };
      const unsubscribe = socket.views.subscribe(read);
      const timer = setTimeout(() => {
        unsubscribe();
        reject(ownProblem('Loading the original run took too long.'));
      }, 15_000);
      read();
    });
  } finally {
    socket.unsubscribeView(sub);
  }
}

async function runWorkflow(socket: RelaySocket, projectId: string, sessionFor: SlashRuns['sessionFor'], slug: string, objective: string) {
  const sessionId = await sessionFor();
  return socket.call('pipeline.runWorkflow', { slug, objective, sessionId, initiatedBy: 'owner' }, projectId);
}

interface SlashRuns {
  readonly before: () => void;
  readonly sessionFor: () => Promise<SessionId>;
  readonly askHandover: () => void;
  /** Compacts chat `sessionId`, showing its divider at once. */
  readonly compact: (sessionId: SessionId) => Promise<void>;
  readonly fail: (failure: unknown) => void;
}

/**
 * The `/` commands in this chat: a playbook run once on its brief into the chat (opening it, if new), the A/B test
 * picker, a side question, the status card, Compact, the Preview screen and a new chat. A failure is shown, and keeps the command in the box.
 */
function useSlashSource(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  cards: ReturnType<typeof useComposerCards>,
  workflows: readonly Workflow[] | null,
  runs: SlashRuns,
): SlashSource {
  const playbooks = useMemo(() => playbooksOf(workflows), [workflows]);
  const started = (what: string): SessionId => {
    if (opened === null) throw ownProblem(`This chat has not started yet: ${what}`);
    return opened;
  };
  const run = async (command: SlashCommand, mentions: readonly Mention[]): Promise<void> => {
    runs.before();
    try {
      switch (command.name) {
        case 'workflow': {
          await runWorkflow(socket, projectId, runs.sessionFor, command.slug, withReferences(command.objective, mentions));
          return;
        }
        case 'abtest':
          cards.openAbTest(mentions.flatMap((mention) => (mention.kind === 'slice' ? [mention.sliceId] : [])));
          return;
        case 'btw': {
          const sessionId = started('/btw asks about its conversation');
          await cards.askBtw(sessionId, command.question);
          return;
        }
        case 'compact':
          await runs.compact(started('there is nothing to compact'));
          return;
        case 'status':
          cards.showStatus();
          return;
        case 'usage':
          cards.showUsage();
          return;
        case 'preview':
          navigate(projectHref(projectId, 'preview'));
          return;
        case 'new':
          runs.askHandover();
      }
    } catch (failure) {
      runs.fail(failure);
      throw failure;
    }
  };
  return { playbooks, run };
}

/** The composer's `@` picker searching this project's roadmap. */
function useMentionSource(socket: RelaySocket, projectId: string): MentionSource {
  return useMemo(
    () => ({ projectId, search: (query: string) => socket.call('roadmap.search', { query }, projectId).then(({ candidates }) => candidates) }),
    [socket, projectId],
  );
}

/** Shared slice and Roadmap navigation for feed cards and the rail. */
function useSliceOpener(projectId: string) {
  const [shown, setShown] = useState<SliceId | null>(null);
  const close = useCallback(() => setShown(null), []);
  const roadmap = useMemo<RoadmapOpens>(
    () => ({ projectId, openSlice: setShown, openRoadmap: (target) => navigate(workHref(target, projectId)) }),
    [projectId],
  );
  return { shown, close, roadmap };
}

/** The playbook opened from the rail or a one-time Inbox link. */
function useShownRun(projectId: string) {
  const [shown, setShown] = useState<RunId | null>(null);
  const close = useCallback(() => setShown(null), []);
  const { params, settings } = useLocation();
  useEffect(() => {
    const run = params.get('run');
    if (settings || params.has('chat') || run === null) return;
    if (isId('run', run)) setShown(run);
    const rest = new URLSearchParams(params);
    rest.delete('run');
    navigate(projectHref(projectId, 'lead', Object.fromEntries(rest)), { replace: true });
  }, [params, settings, projectId]);
  return { shown, open: setShown, close };
}

/** A turn card's reports and designs, opened from the project's records folder. */
function useArtifactActions(projectId: string): ArtifactActions {
  return useMemo<ArtifactActions>(
    () => ({
      recordUrl: (path) => recordUrlOf(projectId, path),
    }),
    [projectId],
  );
}

interface OpenedStep {
  readonly runId: RunId;
  readonly title: string;
  readonly step: PlaybookStep;
}

/** What a chat's Architecture review card can do. */
function useArchitectureReview(projectId: string, items: readonly ChatItem[]): ArchitectureReviewActions {
  const latest = items.findLast(item => item.kind === 'notice' && item.noticeKind === 'architecture_review');
  const active = latest?.kind === 'notice' && (latest.state === 'paused' || latest.state === 'failed');
  const { head, pending, write, error, refresh } = useAuditHead(projectId, active);
  return useMemo(
    () => ({
      open: () => navigate(projectHref(projectId, 'architecture', { mode: 'architecture' })),
      projectId,
      ...(active && { failure: error, refresh }),
      ...(active && head && { recovery: { projectId, head, pending, onWrite: write } }),
    }),
    [projectId, active, head, pending, write, error, refresh],
  );
}

/**
 * Stop and step transcripts on the open chat's playbook cards. The step shown follows its card as the engine rewrites it;
 * once the step moves on to another attempt's session (or its card leaves the items shown), it stays as it was opened, a
 * running attempt then read as failed, since only a failed one is retried.
 */
function usePlaybookSteps(socket: RelaySocket, projectId: string, items: readonly ChatItem[], sessionFor: SlashRuns['sessionFor']) {
  const session = useRef(sessionFor);
  useEffect(() => { session.current = sessionFor; }, [sessionFor]);
  const [opened, setOpened] = useState<OpenedStep | null>(null);
  const actions = useMemo<PlaybookActions>(
    () => ({
      stop: (runId) => socket.call('pipeline.stop', { target: 'run', runId }, projectId),
      resolveGate: (runId, approve, note, revise) => socket.call('pipeline.resolve', playbookGateInput(runId, approve, note, revise), projectId),
      projectId,
      runAgain: async ({ runId, triggerId }) => {
        const sessionForRun = session.current;
        const original = triggerId === undefined ? await originalPlaybook(socket, projectId, runId) : null;
        const origin = original ? original.triggerId : triggerId;
        if (origin) return socket.call('triggers.test', { triggerId: origin }, projectId);
        if (!original || origin === null) throw ownProblem('The original trigger is no longer available.');
        return runWorkflow(socket, projectId, sessionForRun, original.workflowSlug, original.objective);
      },
      openStep: (run: PlaybookRun, step) => setOpened({ runId: run.runId, title: run.title, step }),
    }),
    [socket, projectId],
  );
  const watched = useMemo(() => {
    if (opened === null) return null;
    const { runId, title, step } = opened;
    const live = liveStepOf(findPlaybookRun(items, runId)?.steps, step);
    return stepAgentOf(title, live ?? (step.status === 'running' ? { ...step, status: 'failed' } : step));
  }, [opened, items]);
  const close = useCallback(() => setOpened(null), []);
  return { actions, watched, close };
}

const TRIAL_AGENT_STATE: Readonly<Record<AbTestTrial['status'], RunningAgent['state']>> = {
  pending: 'running', running: 'running', completed: 'done', failed: 'failed', stopped: 'failed',
};

/** A trial's Challenger session as the transcript slide-over shows an agent; null before it has one. */
function trialAgentOf(run: AbTestCard, trial: AbTestTrial): RunningAgent | null {
  const sessionId = trial.challenger?.sessionId;
  if (sessionId === null || sessionId === undefined) return null;
  const state = TRIAL_AGENT_STATE[trial.status];
  const name = trial.code ?? trial.title;
  return { sessionId, agent: 'challenger', title: `${run.workflowTitle} · ${name} · challenger`, kind: 'worker', state, startedAt: trial.startedAt ?? 0, endedAt: state === 'running' ? null : trial.endedAt };
}

/**
 * Stop, Apply and trial transcripts on the open chat's A/B test cards. The trial shown follows its card as the engine
 * rewrites it; once its card leaves the items shown it stays as it was opened.
 */
function useAbTestTrials(socket: RelaySocket, projectId: string, items: readonly ChatItem[]) {
  const [opened, setOpened] = useState<{ readonly run: AbTestCard; readonly trial: AbTestTrial } | null>(null);
  const actions = useMemo<AbTestActions>(
    () => ({
      stop: (runId) => socket.call('pipeline.stop', { target: 'run', runId }, projectId),
      apply: (runId, target) => socket.call('pipeline.abTest', { op: 'apply', runId, target }, projectId),
      openTrial: (run, trial) => setOpened({ run, trial }),
    }),
    [socket, projectId],
  );
  const watched = useMemo(() => {
    if (opened === null) return null;
    const run = findAbTestRun(items, opened.run.runId) ?? opened.run;
    return trialAgentOf(run, run.trials.find((each) => each.sliceId === opened.trial.sliceId) ?? opened.trial);
  }, [opened, items]);
  const close = useCallback(() => setOpened(null), []);
  return { actions, watched, close };
}

/**
 * Retry and Edit on the open chat's newest exchange: Retry runs its turn again (leaving any edit, whose turn it replaces);
 * Edit puts its message in the composer.
 */
function useTurnActions(
  socket: RelaySocket,
  projectId: string,
  sessionId: SessionId | null,
  editing: Pick<ReturnType<typeof useEditing>, 'start' | 'cancel'>,
  fail: (failure: unknown) => void,
  clearError: () => void,
): TurnActions | null {
  const { start, cancel } = editing;
  return useMemo(() => {
    if (sessionId === null) return null;
    const retry = (turnId: number) => {
      clearError();
      cancel();
      socket.call('chat.retry', { sessionId, turnId }, projectId).catch(fail);
    };
    return { retry, edit: start };
  }, [socket, projectId, sessionId, start, cancel, fail, clearError]);
}

/** The open chat's search bar, while search is open. */
function SearchBar({ search }: { readonly search: ReturnType<typeof useChatSearch> }) {
  return search.shown ? (
    <div className="mt-(--header-height) shrink-0">
      <ChatSearchBar search={search.run} focus={search.focus} onJump={search.jumpTo} onClose={search.close} />
    </div>
  ) : null;
}

/**
 * What the Queued bar's rows do in this chat. Each change is answered by the `chat` stream carrying the new queue, so
 * the bar is drawn from the stream alone; a failure is shown, and an edit's failure keeps its editor open.
 */
function useQueueActions(socket: RelaySocket, projectId: string, sessionId: SessionId | null, fail: (failure: unknown) => void, clear: () => void, restore: (chat: SessionId, message: RewoundMessage) => void) {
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
      rewind: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.rewind', { sessionId, turnId }, projectId).then(({ text }) => restore(sessionId, { text }), fail);
      },
      steerNow: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.queue', { op: 'steerNow', sessionId, turnId }, projectId).catch(fail);
      },
    }),
    [socket, projectId, sessionId, fail, clear, restore],
  );
}

interface ChatHeaderProps {
  readonly onSearch: (() => void) | null;
  /** What the sheet's tabs hold, below `xl` where the rail is not docked. */
  readonly rail: ComponentProps<typeof LeadRail>;
}

/**
 * Whether the sheet is open: below `xl`, while the address names a tab. One named while the panel was docked is no
 * request for the sheet, so narrowing the window drops it rather than covering the chat.
 */
function useSheetOpen(docked: boolean, { tab, close }: ReturnType<typeof useLeadPanel>): boolean {
  // The global Inbox links here for older project items, including on desktop.
  const dockable = tab !== null && tab !== 'inbox';
  const [wasDocked, setWasDocked] = useState(docked);
  if (docked && !wasDocked) setWasDocked(true);
  if (!docked && wasDocked && !dockable) setWasDocked(false);
  const left = !docked && wasDocked && dockable;
  useEffect(() => {
    if (left) close();
  }, [left, close]);
  return tab === 'inbox' || (!docked && !wasDocked && tab !== null);
}

function ChatHeader({ onSearch, rail }: ChatHeaderProps) {
  const docked = useMediaQuery(XL_UP);
  const panel = useLeadPanel(rail.projectId);
  const inbox = useContext(ShellInbox);
  const sheetOpen = useSheetOpen(docked, panel);
  return (
    <>
      <PageHeader
        floating={!inbox.strip}
        title={<h1 className="sr-only">Lead</h1>}
        actions={
          <div className="flex shrink-0 items-center gap-1.5">
            {onSearch && <IconButton variant="toolbar" icon="search" label="Search this chat" size="sm" onClick={onSearch} />}
            {docked ? inbox.trigger : <LeadShortcuts inbox={inbox.trigger} projectId={rail.projectId} runningAgents={rail.runningAgents} onPick={panel.show} />}
          </div>
        }
      />
      <LeadActivity {...rail} open={sheetOpen} onOpenChange={(open) => !open && panel.close()} />
    </>
  );
}

function LeadEmpty({ loading }: { readonly loading: boolean }) {
  if (loading) return (
    <div role="region" aria-label="Loading chat" aria-busy="true" className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden px-[13px] md:px-6">
      <div className="mx-auto flex w-full flex-col gap-[22px] py-[11px] [max-inline-size:41rem]">
        <Skeleton className="shimmer h-9 w-2/3 self-end rounded-[18px] motion-safe:animate-none" />
        <div className="flex flex-col gap-2.5">
          <Skeleton className="shimmer h-4 w-24 motion-safe:animate-none" />
          <Skeleton className="shimmer h-5 motion-safe:animate-none" />
          <Skeleton className="shimmer h-5 w-3/4 motion-safe:animate-none" />
        </div>
      </div>
    </div>
  );
  return (
    <div className="chat-scroll flex min-h-0 flex-1 flex-col justify-center overflow-y-auto">
      <EmptyState icon="sparkles" title="Talk to Lead" description="Plans, decisions and releases show up here as cards." />
    </div>
  );
}
