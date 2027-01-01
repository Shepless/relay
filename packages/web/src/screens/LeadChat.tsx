import { OwnerSurface } from '../components/relay/OwnerSurface';
import { useAuditHead } from '../components/architecture/use-audit';
import { Skeleton } from '../components/relay/Extras';
import { isId, recordUrlOf, type AbTestCard, type AbTestTrial, type RunId, type SessionId, type SliceId, type Workflow, type RenderedSurface } from '@relay-v3/contract';
import { ShellInbox } from '../layouts/AppShell';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { findAbTestRun, findPlaybookRun, type ChatItem, type PlaybookRun, type PlaybookStep } from '../components/chat-exchanges';
import type { AbTestActions } from '../components/AbTestCard';
import { runWorkflow, useChatControls, useComposerChat, useSessionRoute } from '../components/chat-session-controller';
import { AgentTranscriptSlideOver } from '../components/AgentTranscriptSlideOver';
import { isHandingOver, useLeadHandover } from '../components/LeadHandover';
import { ArchivedChatBar } from '../components/LeadHandoverCard';
import { ChatFeed, type FeedJump, type RoadmapOpens } from '../components/ChatFeed';
import type { ReleaseActions } from '../components/ChatReleaseCard';
import { ChatSearchBar } from '../components/ChatSearchBar';
import { Composer, QueuedBar, useQueueActions, useRewound } from '../components/Composer';
import { attachmentKey, attachmentStore, cardDraftStore, DEFAULT_ROUTE, saveRoute, streamFailure, useChatItems, useLeadRoute, handoverReference, useLeadThread, useMessagePosition, useWatchedAgent, type RunningAgent } from '../components/lead-chat-state';
import { LeadActivity, LeadRail, LeadShortcuts, useLeadPanel } from '../components/LeadRail';
import type { ArchitectureReviewActions } from '../components/ArchitectureReviewCard';
import { liveStepOf, playbookGateInput, stepAgentOf, type PlaybookActions } from '../components/PlaybookRunCard';
import { PlaybookSlideOver } from '../components/PlaybookSlideOver';
import { ProjectOnboardingCard, useProjectOnboarding } from '../components/ProjectOnboardingCard';
import { SliceSlideOver } from '../components/SliceSlideOver';
import { Button, IconButton } from '../components/relay/Button';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { WorkspaceSplit } from '../components/relay/Templates';
import type { ArtifactActions } from '../components/TurnArtifactsCard';
import { navigate, projectHref, useLocation, workHref } from '../layouts/nav';
import { usePendingLeadDraft } from '../components/lead-draft-handoff';
import { usePendingDiffComments } from '../components/diff/lead-handoff';
import { useLastReady, useTransport, useView } from '../transport/react';
import { useStore } from '../transport/store';
import type { RelaySocket, ViewValue } from '../transport/ws';
import { useMediaQuery, XL_UP } from '../ui/use-media-query';
import { useReturnedText } from '../components/returned-text';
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
  const [error, setError] = useState<RenderedSurface | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const fail = useCallback((failure: unknown) => setError(describeSurface(failure)), []);
  const { missing } = thread;
  const routeFailed = useCallback((failure: unknown) => {
    if (failure instanceof RpcFailure && failure.problem?.reason === 'chat_gone') missing();
    fail(failure);
  }, [missing, fail]);
  const selection = useSessionRoute(socket, projectId, opened, stream, routeFailed);
  const { picked } = selection;
  const { sessionFor, openedBySend } = useNewChat(socket, projectId, thread, picked);
  // the chat is locked while its handover is written, so a refused draft save then is expected: the text stays in the box
  const locked = isHandingOver(thread.summary);
  const chat = useComposerChat(socket, projectId, opened, stream, selection, sessionFor, fail, clearError, locked);
  const { draft, hydrated, history, activeCompact, feed, compact, actions, turnActions } = chat;
  const search = useChatSearch(socket, projectId, opened, stream.jumpToItem, fail);
  const messageJump = useMessageJump(opened, stream.caughtUp, thread.select, stream.jumpToItem, search, fail);
  useMessagePosition(projectId, 'lead', thread.known, (ordinal) => {
    if (opened !== null) messageJump.openMessage(opened, ordinal);
  });
  useWatchPresence(socket, projectId, thread, stream, fail);

  const onboarding = useLeadOnboarding(socket, projectId, thread, stream, sessionFor, history.add, fail);

  const ready = stream.caughtUp || stream.ended !== null;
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
  const workflows = useProjectWorkflows(projectId);
  const [typing, setTyping] = useState(false);
  const [away, setAway] = useState(false);
  const fresh = useLeadHandover({
    socket, projectId, thread, stream, compacting: activeCompact, hydrated, searching: search.shown, away, typing, flushDrafts: draft.flushDrafts, fail, clearError,
  });
  const controls = useChatControls(chat, running, { ...fresh, workflows });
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
                {...controls}
                attachmentScope={attachmentScope}
                queued={<QueuedBar key={opened} queued={stream.queued} onEdit={queue.edit} onRemove={queue.remove} onRewind={queue.rewind} onSteerNow={queue.steerNow} />}
                locked={locked}
                onContent={setTyping}
                openedBySend={openedBySend}
                rewound={rewound}
                onUnsent={giveBack}
                diffChips={{ chips: pendingDiff.chips, onRemove: pendingDiff.remove, onClear: pendingDiff.clear }}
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

/** The workflows in effect for the project (the host's, with its own overrides and additions); null until read. */
function useProjectWorkflows(projectId: string): readonly Workflow[] | null {
  const read = useLastReady(useView(useMemo(() => ({ name: 'projectWorkflows', projectId }) as const, [projectId])));
  return useMemo(() => read?.workflows.map(({ workflow }) => workflow) ?? null, [read]);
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
function usePlaybookSteps(socket: RelaySocket, projectId: string, items: readonly ChatItem[], sessionFor: () => Promise<SessionId>) {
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

/** The open chat's search bar, while search is open. */
function SearchBar({ search }: { readonly search: ReturnType<typeof useChatSearch> }) {
  return search.shown ? (
    <div className="mt-(--header-height) shrink-0">
      <ChatSearchBar search={search.run} focus={search.focus} onJump={search.jumpTo} onClose={search.close} />
    </div>
  ) : null;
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
        floating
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
