import type { SessionId, SliceId, Workflow } from '@relay-v3/contract';
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import type { ModelSwitchItem, TurnMeta } from './chat-exchanges';
import type { ChatActions, TurnActions } from './ChatFeed';
import { type Composer, useDraftSaver, useSentHistory, useMentionSource, type EditingMessage } from './Composer';
import { feedReads, useChatItems, useLeadRoute, useProviders } from './lead-chat-state';
import { ShellInbox } from '../layouts/AppShell';
import { navigate, openSettings, projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import { useStore } from '../transport/store';
import type { RelaySocket } from '../transport/ws';
import { ownProblem } from '../transport/error';
import { AbTestPickerCard, type AbTestStart } from './AbTestPickerCard';
import { BtwCard, useBtwAnswer, type BtwQuestion } from './BtwCard';
import { withReferences, type Mention } from './composer-trigger';
import { ContextMeter, latestContext, type ThreadUsage } from './ContextMeter';
import { mergeThreadUsage } from './thread-usage';
import { ModelPicker, type LeadRoute, type Provider } from './ModelPicker';
import type { SlashCommand } from './slash-commands';
import type { Playbook, SlashSource } from './SlashCommandMenu';
import { StatusCard } from './StatusCard';
import { UsageCard } from './UsageCard';
import { uploadFile } from '../transport/uploads';

type Stream = ReturnType<typeof useChatItems>;
type DraftProps = Pick<ComponentProps<typeof Composer>, 'savedDraft' | 'onDraft' | 'transfer'>;
type Fail = (failure: unknown) => void;

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}
const tabVisible = (): boolean => document.visibilityState === 'visible';
const isOpen = (status: string): boolean => status === 'open';

/**
 * Watch chat `sessionId` while it is `visible`, this tab is shown and no Inbox sheet covers it, so it raises no alert.
 * A watched chat that may be `unread` is marked read up to the newest item received, so a reply still on its way stays
 * unread; the server only ever moves the cursor forward.
 */
export function useChatReadCursor(
  socket: RelaySocket,
  projectId: string,
  sessionId: SessionId | null,
  { caughtUp, newest }: Pick<Stream, 'caughtUp' | 'newest'>,
  { visible, unread }: { readonly visible: boolean; readonly unread: boolean },
  fail: Fail,
) {
  const received = caughtUp ? newest?.ordinal : undefined;
  const tabShown = useSyncExternalStore(subscribeVisibility, tabVisible, () => true);
  const watching = !useContext(ShellInbox).open && tabShown && visible;
  const online = useStore(socket.connection, isOpen);
  useEffect(() => {
    socket.setWatching(watching ? projectId : null, watching ? sessionId : null);
  }, [socket, projectId, sessionId, watching]);
  useEffect(() => () => socket.setWatching(null, null), [socket]);
  // offline, the read waits for the reconnect, which runs this again; a read lost to a dropped connection is no error to show
  useEffect(() => {
    if (!online || !watching || !unread || sessionId === null || received === undefined) return;
    socket.call('chat.update', { set: 'read', sessionId, upToOrdinal: received }, projectId).catch((failure: unknown) => {
      if (socket.connection.get() === 'open') fail(failure);
    });
  }, [socket, projectId, sessionId, online, watching, unread, received, fail]);
}

export function useSessionRoute(socket: RelaySocket, projectId: string, opened: SessionId | null, stream: Stream, fail: Fail): ReturnType<typeof useProviders> & { picked: ReturnType<typeof useLeadRoute>; started: boolean } {
  const { providers, onOpenChange } = useProviders(socket);
  // A chat counts as started unless it is known to be empty: until its catch-up arrives (or after its stream ended
  // before it did) a pick waits for Switch, never applied by itself to a chat that may have history.
  const started = opened !== null && (!stream.caughtUp || stream.items.length > 0);
  const picked = useLeadRoute(socket, projectId, opened, started, providers, fail);
  return { picked, providers, onOpenChange, started };
}

export function useComposerChat(
  socket: RelaySocket, projectId: string, opened: SessionId | null, stream: Stream,
  selection: ReturnType<typeof useSessionRoute>, sessionFor: () => Promise<SessionId>,
  fail: Fail, clearError: () => void, locked: boolean, release?: ChatActions['release'],
) {
  const { picked } = selection;
  const state = useComposerState(socket, projectId, opened, picked, stream, fail, clearError, locked);
  const { draft, history } = state;
  const editing = useEditing(opened, stream.turns);
  const actions = useChatActions(socket, projectId, opened, picked.update, release);
  const turnActions = useTurnActions(socket, projectId, opened, editing, fail, clearError);
  const mentionSource = useMentionSource(socket, projectId);
  const send = async (text: string, attachments: readonly string[], steer: boolean, mentions: readonly Mention[]) => {
    clearError();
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

  const stop = () => {
    if (opened !== null) socket.call('chat.end', { how: 'stop', sessionId: opened }, projectId).catch(fail);
  };

  return { ...state, socket, projectId, opened, selection, sessionFor, fail, clearError, editing, actions, turnActions, mentionSource, send, stop };
}

interface LeadCommands {
  readonly ask: () => void;
  readonly card: ReactNode;
  readonly meter: ComponentProps<typeof ContextMeter>['handover'];
}

/** The workflows in effect for the project (the host's, with its own overrides and additions); null until read. */
function useProjectWorkflows(projectId: string): readonly Workflow[] | null {
  const read = useLastReady(useView(useMemo(() => ({ name: 'projectWorkflows', projectId }) as const, [projectId])));
  return useMemo(() => read?.workflows.map(({ workflow }) => workflow) ?? null, [read]);
}

/** Both composers use the same toolbar slots and send path. Only Lead can start another chat or an A/B test. */
export function useChatControls(chat: ReturnType<typeof useComposerChat>, running: boolean, lead?: LeadCommands): Omit<ComponentProps<typeof Composer>, 'queued'> {
  const { socket, projectId, opened, selection, sessionFor, fail, clearError, editing, actions, mentionSource, send, stop,
    draft, draftProps, history, context, statusContext, activeCompact, compactHeld, threadUsage, compact, startCompact } = chat;
  const { picked, providers, onOpenChange, started } = selection;
  const cards = useComposerCards(socket, projectId, fail);
  const workflows = useProjectWorkflows(projectId);
  const abTestPicker = useAbTestPicker(socket, projectId, sessionFor, cards.closeAbTest);
  const slash = useSlashSource(socket, projectId, opened, cards, workflows, {
    // a command clears the box like a send, so a draft of it still waiting to be saved is dropped first
    before: () => {
      clearError();
      draft.drop();
    },
    sessionFor,
    askHandover: lead?.ask,
    compact: startCompact,
    fail,
  });
  return {
    chat: opened, running, onSend: send, onStop: stop, upload: actions.upload,
    ...draftProps, history: history.messages,
    editing: editing.shown, onCancelEdit: editing.cancel, mentionSource, slash, onEscape: cards.close,
    ...steeringOf(providers, picked.route.runner),
    picker: <ModelPicker providers={providers} route={picked.route} switching={started} onChange={picked.change} onOpenChange={onOpenChange} />,
    meter: <ContextMeter key={opened} context={context} activeCompact={activeCompact} running={running} onCompact={compact} threadUsage={threadUsage} onOpenUsage={openUsageBurn} handover={lead?.meter} />,
    cards: (
      <>
        {lead?.card}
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
    ),
  };
}

const ignore = (): void => undefined;

/** Whose tool a steer goes to (the chat's own route's), and whether it joins the reply rather than interrupting it. */
function steeringOf(providers: readonly Provider[], runner: string): { readonly provider?: string; readonly canSteer: boolean } {
  const active = providers.find((provider) => provider.runner === runner);
  return active === undefined ? { canSteer: false } : { provider: active.label, canSteer: active.steer === true };
}

/**
 * What the composer keeps of the open chat: its draft, saved as the owner types and given back once read; the messages they sent, for Up and
 * Down; its context use, from the latest turn that reported one (else as the chat was read); and Compact on it.
 */
function useComposerState(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  { item, route }: ReturnType<typeof useLeadRoute>,
  stream: Stream,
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
  const draftProps: DraftProps = { savedDraft, onDraft: draft.change, transfer: draft.transfer };
  return { draft: { drop: draft.drop, sent: draft.sent, flushDrafts: draft.flushDrafts }, draftProps, hydrated: opened === null || savedDraft !== null, history, context, statusContext: typeof context === 'string' ? null : context, activeCompact, compactHeld: activeCompact || locked, feed, threadUsage, compact, startCompact };
}

/** Whether the server's compaction past ordinal `since` is in: it may already have settled (or failed) by the time it is drawn. */
function compactionArrived({ activeCompact, compacted, items }: Stream, since: number): boolean {
  return activeCompact || (compacted?.ordinal ?? 0) > since || items.some((row) => row.kind === 'model_switch' && row.reason === 'compacted' && row.ordinal > since);
}

/**
 * Compacting the open chat, shown at once: a stand-in pending divider ends the feed until the server's own item arrives,
 * the call fails or the chat changes. A feed moved back is returned to its newest end, where the divider is.
 */
function useCompaction(socket: RelaySocket, projectId: string, opened: SessionId | null, route: LeadRoute, stream: Stream) {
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

/** What the feed's cards do in this chat; the same object while the chat is the same, so rows are not redrawn. */
function useChatActions(socket: RelaySocket, projectId: string, sessionId: SessionId | null, setRoute: (change: (route: LeadRoute) => LeadRoute) => void, release?: ChatActions['release']): ChatActions {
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
      release: release ?? ((milestoneId) => socket.call('release.decide', { milestoneId, decision: 'go' }, projectId)),
      move: async (to) => {
        await socket.call('chat.update', { set: 'move', sessionId: open(), runner: to.runner, model: to.model }, projectId);
        setRoute((route) => ({ ...route, ...to }));
      },
    };
  }, [socket, projectId, sessionId, upload, setRoute, release]);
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

export async function runWorkflow(socket: RelaySocket, projectId: string, sessionFor: SlashRuns['sessionFor'], slug: string, objective: string) {
  const sessionId = await sessionFor();
  return socket.call('pipeline.runWorkflow', { slug, objective, sessionId, initiatedBy: 'owner' }, projectId);
}

interface SlashRuns {
  readonly before: () => void;
  readonly sessionFor: () => Promise<SessionId>;
  readonly askHandover: (() => void) | undefined;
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
  const supports = (name: SlashCommand['name']) => runs.askHandover !== undefined || name === 'workflow' || name === 'compact' || name === 'btw' || name === 'status' || name === 'usage';
  const run = async (command: SlashCommand, mentions: readonly Mention[]): Promise<void> => {
    try {
      if (!supports(command.name)) throw ownProblem(`Use /${command.name} in Lead Chat.`);
      runs.before();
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
          runs.askHandover?.();
      }
    } catch (failure) {
      runs.fail(failure);
      throw failure;
    }
  };
  return { playbooks, run, supports };
}
