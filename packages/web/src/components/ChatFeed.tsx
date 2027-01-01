import { ownProblem } from '../transport/error';
import type { MilestoneId, SessionId, SliceId } from '@relay-v3/contract';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from 'react';
import type { WorkTarget } from '../layouts/nav';
import { cn } from '../ui/cn';
import { VirtualList, type VirtualListHandle } from '../ui/virtual-list';
import { ApprovalCard, shownAnswer, wizardQuestion, type WizardQuestion } from './ApprovalCard';
import { AnnotationCard } from './AnnotationCard';
import { parseAnnotation, type AnnotationView } from './annotation-card-parse';
import { attachmentUrl, AttachmentStore, kindOfName, SentAttachments, type Upload } from './attachments';
import { CardDraftStore, type CardDraftScope } from './card-draft-store';
import { mentionSpans, type Mention } from './composer-trigger';
import { groupExchanges, writingEntry, type ChatItem, type HandoverItem, type Exchange, type ExchangeEntry, type QuestionItem, type RoadmapItem, type TurnMeta } from './chat-exchanges';
import type { ChatCard, ModelRoute } from './chat-text';
import { ChatMarkdown, replyFilePaths, type FileLinks } from './ChatMarkdown';
import { ChatReleaseCard, UnlessNamed, type ReleaseActions } from './ChatReleaseCard';
import { AbTestCard, type AbTestActions } from './AbTestCard';
import { ArchitectureReviewCard, type ArchitectureReviewActions } from './ArchitectureReviewCard';
import { ActivityDivider, TurnRetry, WorkGroup } from './ChatWork';
import { CopyButton } from './CodeBlock';
import { useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import { HandoffCard, ReplanCard } from './InlineCard';
import { LeadHandoverCard, type HandoverReference } from './LeadHandoverCard';
import { LiveRoadmapCard } from './LiveRoadmapCard';
import { ModelSwitchDivider } from './ModelSwitchDivider';
import { ReplyFooter } from './ReplyFooter';
import { SendToProjectButton, useSendTargets, type SendTargets } from './SendToProject';
import { PlaybookRunCard, type PlaybookActions } from './PlaybookRunCard';
import { Badge } from './relay/Badge';
import { OwnerSurface } from './relay/OwnerSurface';
import { IconButton, Button } from './relay/Button';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { StatusDot } from './relay/Status';
import { netChanges, scopeIds } from './roadmap-card-model';
import { SliceCard } from './SliceCard';
import { TurnArtifactsCard, type ArtifactActions } from './TurnArtifactsCard';

/** What any feed's cards read: a slice's plan, a project file's URL and which files exist. */
export interface FeedReads {
  readonly loadSlicePlan: (sliceId: SliceId) => Promise<string>;
  /** The file route's URL for a project file, by its path from the project's root. */
  readonly fileUrl: (path: string) => string;
  /** Which of `paths` (from the project's root) exist: one batched `chat.files { op: 'exists' }` call. */
  readonly filesExist: (paths: readonly string[]) => Promise<readonly string[]>;
  /** The full output of a tool call the transcript cut short: one `chat.itemBlob` call, made when its row is opened. */
  readonly loadItemBlob: (itemId: number) => Promise<string>;
}

/** What the feed's cards do, given by the screen that knows the chat and the project. */
export interface ChatActions extends FeedReads {
  /** `cardIds`: the question items answered; absent for a card held only in an answer's text. */
  readonly answer: (answers: Readonly<Record<string, string>>, cardIds?: readonly number[]) => Promise<unknown>;
  readonly release: (milestoneId: MilestoneId) => Promise<unknown>;
  readonly move: (route: ModelRoute) => Promise<unknown>;
  readonly upload: Upload;
}

const unoffered = (): Promise<never> => Promise.reject(ownProblem('This chat is read-only'));
/** A read-only feed draws every card settled, so none of these is ever offered: they stand in only for the cards' types. */
const UNOFFERED: Omit<ChatActions, keyof FeedReads> = { answer: unoffered, release: unoffered, move: unoffered, upload: unoffered };

/** What the newest exchange's Retry and Edit do, given by the screen that can send and edit. */
export interface TurnActions {
  /** Runs turn `turnId` again as a new turn (`chat.retry`); the old reply stays, marked "Retried". */
  readonly retry: (turnId: number) => void;
  /** Puts the owner's message of turn `turnId` in the composer, to be sent edited (`chat.edit`). */
  readonly edit: (turnId: number, prompt: { readonly text: string; readonly attachments: readonly string[]; readonly mentions?: readonly Mention[] }) => void;
}

/** What a turn's live roadmap card opens, given by the screen that holds the slice slide-over and knows the project. */
export interface RoadmapOpens {
  readonly projectId: string;
  /** Opens a slice in the screen's live slice slide-over: from the live card, its rows and a static slice card alike. */
  readonly openSlice: (sliceId: SliceId) => void;
  /** Goes to the Roadmap on exactly the items a card names. */
  readonly openRoadmap: (target: WorkTarget) => void;
}

/**
 * Paging a long chat as the reader scrolls: what lies past the items loaded, and how to read it. Older items are read
 * ahead of the reader (two viewports before the top, and once on idle after opening); newer ones when a window moved
 * back (a search jump) is read forward.
 */
export interface FeedHistory {
  readonly hasMoreBefore: boolean;
  /** Newer items lie past the last loaded one: the feed is not at the chat's newest end. */
  readonly hasGapAfter: boolean;
  readonly loadingOlder: boolean;
  readonly loadOlder: () => void;
  readonly loadNewer: () => void;
  /** The chat's newest item, whatever is loaded: anything newer than when the reader left the end is unread. */
  readonly newest: ChatItem | undefined;
  /** Puts the feed back on the chat's newest items. */
  readonly showLatest: () => void;
}

/**
 * A jump to one message: a new object for each jump, so the same message can be gone to again. A search names the item;
 * an Inbox card knows only the position its reply ended at.
 */
export type FeedJump = { readonly itemId: number } | { readonly replyAt: number };

interface FeedProps {
  readonly items: readonly ChatItem[];
  /** Each turn's `turnMeta` by turn id: a reply's footer shows the turn it ran on, never the route picked now. */
  readonly turns: ReadonlyMap<number, TurnMeta>;
  /** Lead is replying: the newest exchange shows it even before its first item arrives. */
  readonly running: boolean;
  /** Who replies in this chat, named over each reply. */
  readonly author?: string;
  /** Retry and Edit on the newest exchange; without them, neither is offered. */
  readonly turnActions?: TurnActions | null;
  readonly retryCompact?: () => void;
  /** Opening kept reports and designs, and answering proposals, from a turn's card; without them, neither is offered. */
  readonly artifactActions?: ArtifactActions | null;
  /** Stopping a playbook run and opening its steps' transcripts from its card; without them, its card only shows the run. */
  readonly playbook?: PlaybookActions | null;
  /** Stopping, settling and opening trial transcripts from an A/B test's card; without them, its card only shows the run. */
  readonly abTest?: AbTestActions | null;
  /** Cancelling a background Architecture review and opening Architecture from its card; without them, its card only shows the review. */
  readonly architecture?: ArchitectureReviewActions | null;
  /** The message a search or Inbox card last went to: scrolled to the middle of the feed and pulsed once. */
  readonly jump?: FeedJump | null;
  /** Each turn's roadmap changes as one live card, and slices opened live; without it, neither is drawn. */
  readonly roadmap?: RoadmapOpens | null;
  /** Older and newer pages read as the reader scrolls; without it, the feed shows only the items it is given. */
  readonly history?: FeedHistory | null;
  /** Told when the reader scrolls up or is moved back from the newest messages, and when they return or the feed closes. */
  readonly onAwayChange?: (away: boolean) => void;
  /** Release cards follow the `releases` view and decide there; without it, a release card is the plain offer. */
  readonly releases?: ReleaseActions | null;
  /** Persists interactive chat card state across chat switches, navigation, and virtualized unmounts. */
  readonly draftScope?: CardDraftScope;
  /** The brief this chat took over with, named even while its item lies outside the items loaded. */
  readonly handover?: HandoverReference | undefined;
  /** Opens the chat a handover brief came from; without it, its card offers no link. */
  readonly onOpenChat?: ((sessionId: SessionId) => void) | undefined;
}

/** A feed the owner acts in, given what its cards do; or a read-only one, given only what they read, its cards all settled. */
type ChatFeedProps = FeedProps & ({ readonly readOnly?: false; readonly actions: ChatActions } | { readonly readOnly: true; readonly actions: FeedReads });

/**
 * What the owner did on a card in this feed, by a key stable for the card, so a row scrolled out of view and back still
 * shows it. Only a hint for what was just done: whether a card can still be acted on comes from the server (decisions,
 * questions) or from the chat (a release or handoff is offered only in Lead's newest answer), never from this.
 */
type Resolved = Readonly<Record<string, string>>;

interface FeedContext {
  /** Nothing in the feed can be acted on: every question, decision, release and handoff shows settled. */
  readonly readOnly: boolean;
  readonly author: string;
  readonly resolved: Resolved;
  readonly onResolve: (key: string, choice: string) => void;
  readonly draftStore: CardDraftStore;
  readonly attachStore: AttachmentStore;
  readonly chatKey: string;
  readonly projectId: string | undefined;
  readonly actions: ChatActions;
  readonly files: FileLinks;
  /** Asks once which of `paths` exist, skipping any already asked: the answer lands in `files.existing`. */
  readonly checkFiles: (paths: readonly string[]) => void;
  /** Opens a file a sent message carried in the viewer. */
  readonly openAttachment: (path: string) => void;
  /** The file route's URL for a kept record, used for live image thumbnails. */
  readonly recordUrl: ((path: string) => string) | undefined;
  readonly openPrototype: ArtifactActions['openPrototype'] | undefined;
  /** Opens a kept report or design in the viewer; null without `artifactActions`. */
  readonly openRecord: ((path: string) => void) | null;
  readonly roadmap: RoadmapOpens | null;
  readonly playbook: PlaybookActions | null;
  readonly abTest: AbTestActions | null;
  readonly architecture: ArchitectureReviewActions | null;
  /** Live release actions; null in a read-only feed or without a transport. */
  readonly releases: ReleaseActions | null;
  /** Other projects a finished reply can be drafted into; null in a read-only feed or with no other project. */
  readonly sendTargets: SendTargets | null;
}

/** A file opened in the viewer: a project file a reply referenced, at its line, or a sent attachment. */
interface OpenedFile {
  readonly path: string;
  readonly url: string;
  readonly line: number | null;
}

interface FeedAccess {
  readonly readOnly: boolean;
  /** What the feed's cards do; null in a read-only feed. */
  readonly writes: ChatActions | null;
  readonly turnActions: TurnActions | null;
  readonly playbook: PlaybookActions | null;
  readonly abTest: AbTestActions | null;
  readonly architecture: ArchitectureReviewActions | null;
}

/** What a feed lets the owner do: nothing beyond reading in a read-only one. */
function feedAccess(props: ChatFeedProps): FeedAccess {
  if (props.readOnly === true) return { readOnly: true, writes: null, turnActions: null, playbook: null, abTest: null, architecture: null };
  const { actions, turnActions = null, playbook = null, abTest = null, architecture = null } = props;
  return { readOnly: false, writes: actions, turnActions, playbook, abTest, architecture };
}

const LOCAL_CHAT_KEY = '__local__';
const gateDraftKey = (projectId: string | undefined, runId: string) => (projectId === undefined ? `gate:${runId}` : `gate:${projectId}:${runId}`);

/** Provides the feed's draft and attachment stores, falling back to isolated per-feed stores when none are passed. */
function useFeedDrafts(draftScope: CardDraftScope | undefined) {
  const fallbackDrafts = useRef<CardDraftStore | null>(null);
  const fallbackAttachments = useRef<AttachmentStore | null>(null);
  const hasExternal = draftScope !== undefined;
  if (!hasExternal && fallbackDrafts.current === null) fallbackDrafts.current = new CardDraftStore();
  if (!hasExternal && fallbackAttachments.current === null) fallbackAttachments.current = new AttachmentStore();
  const draftStore = draftScope?.store ?? (fallbackDrafts.current as CardDraftStore);
  const attachStore = draftScope?.attachments ?? (fallbackAttachments.current as AttachmentStore);
  const chatKey = draftScope?.chatKey ?? LOCAL_CHAT_KEY;
  useEffect(() => () => {
    if (!hasExternal) fallbackAttachments.current?.disposeAll();
  }, [hasExternal]);
  const getResolved = useCallback(() => draftStore.getResolved(chatKey), [draftStore, chatKey]);
  const resolved = useSyncExternalStore(draftStore.subscribe, getResolved);
  const onResolve = useCallback((key: string, choice: string) => draftStore.setResolved(chatKey, key, choice), [draftStore, chatKey]);
  return { draftStore, attachStore, chatKey, projectId: draftScope?.projectId, resolved, onResolve };
}

/** How a turn's artifact cards open: kept records in the feed's viewer, Prototypes in their own screen. */
function useArtifactOpens(artifactActions: ChatFeedProps['artifactActions'], open: (file: OpenedFile) => void) {
  const recordUrl = artifactActions?.recordUrl;
  const openRecord = useMemo(() => (recordUrl === undefined ? null : (path: string) => open({ path, url: recordUrl(path), line: null })), [recordUrl, open]);
  return { recordUrl, openRecord, openPrototype: artifactActions?.openPrototype };
}

/**
 * The chat as one row per exchange, virtualized: a 10,000-item thread draws only the exchanges in view, and follows the
 * end. Scrolled up, a "Scroll to latest" button floats above the composer, marked once anything new arrives.
 */
export function ChatFeed(props: ChatFeedProps) {
  const { items, turns, running, author = 'Lead', jump = null, roadmap = null, history = null } = props;
  const releaseActions = props.releases ?? null;
  const list = useRef<VirtualListHandle>(null);
  const paging = useFeedPaging(history, items, list);
  // a feed moved back from the newest end (a search jump) shows none of the newest exchange's live state or offers
  const { atLive } = paging;
  useAwayReport(paging.latest !== null, props.onAwayChange);
  const { readOnly, writes, turnActions, playbook, abTest, architecture } = feedAccess(props);
  const reads = props.actions;
  const actions = useMemo<ChatActions>(() => writes ?? { ...reads, ...UNOFFERED }, [writes, reads]);
  const { draftStore, attachStore, chatKey, projectId, resolved, onResolve } = useFeedDrafts(props.draftScope);
  const { sendTargets, sendTargetsReader } = useSendTargets(projectId, readOnly);
  const grouped = useRef<readonly Exchange[]>([]);
  const exchanges = useMemo(() => {
    // Let the usual grouping split submitted questions from any still waiting.
    const shown = items.map((item): ChatItem => {
      if (item.kind !== 'question' || item.state !== 'open' || item.answer !== null) return item;
      const hint = resolved[`q:${item.id}`];
      const prefix = `${item.at}:`;
      return hint?.startsWith(prefix) ? { ...item, state: 'answered', answer: hint.slice(prefix.length) } : item;
    });
    return (grouped.current = groupExchanges(shown, grouped.current));
  }, [items, resolved]);
  const { brief, rows } = useFeedRows(props, exchanges);
  // the exchange holding Lead's newest answer: the only one whose release and handoff cards are offered
  const newestExchange = useMemo(() => (atLive ? exchanges.findLast((exchange) => exchange.entries.some(isAnswer)) : undefined), [exchanges, atLive]);
  const [opened, setOpened] = useState<OpenedFile | null>(null);
  const { existing, checkFiles } = useFileChecks(actions.filesExist);
  const { fileUrl } = actions;
  const files = useMemo<FileLinks>(() => ({ existing, openFile: (path, line) => setOpened({ path, url: fileUrl(path), line }) }), [existing, fileUrl]);
  const openAttachment = useCallback((path: string) => setOpened({ path, url: attachmentUrl(path, fileUrl), line: null }), [fileUrl]);
  const { recordUrl, openRecord, openPrototype } = useArtifactOpens(props.artifactActions, setOpened);
  const context = useMemo<FeedContext>(
    () => ({ readOnly, author, resolved, onResolve, draftStore, attachStore, chatKey, projectId, actions, files, checkFiles, openAttachment, recordUrl, openRecord, openPrototype, roadmap, playbook, abTest, architecture, releases: readOnly ? null : releaseActions, sendTargets }),
    [readOnly, author, resolved, onResolve, draftStore, attachStore, chatKey, projectId, actions, files, checkFiles, openAttachment, recordUrl, openRecord, openPrototype, roadmap, playbook, abTest, architecture, releaseActions, sendTargets],
  );
  const last = exchanges.at(-1);
  // Card answers are visible prompts, but only ordinary messages can be edited or retried.
  // A retry of that prompt hides its own message, so its reply can follow a card answer in a later exchange.
  const actionableAt = useMemo(() => exchanges.findLastIndex(({ prompt }) => prompt !== null && prompt.answers === undefined), [exchanges]);
  const actionable = exchanges[actionableAt];
  const offers = useMemo(
    () => (turnActions === null || !atLive || actionableAt < 0 ? null : offersFor(exchanges.slice(actionableAt), turns, running, turnActions)),
    [exchanges, actionableAt, turns, running, turnActions, atLive],
  );
  const retryTurn = useMemo(() => {
    if (!atLive || running || readOnly) return null;
    const id = items.findLast(item => item.turnId !== null)?.turnId;
    if (id != null && props.retryCompact && turns.get(id)?.state === 'failed' &&
        items.some(item => item.turnId === id && item.kind === 'model_switch' && item.reason === 'compacted')) {
      return { id, retry: props.retryCompact };
    }
    return offers?.retry ? { id: offers.turnId, retry: offers.retry } : null;
  }, [atLive, running, readOnly, items, props.retryCompact, turns, offers]);
  const feed = useRef<HTMLDivElement>(null);
  const jumped = useJumpScroll(jump, exchanges, rows.length - exchanges.length, atLive, list, feed);
  return (
    // A pinned search bar already clears the header when it precedes the feed.
    <div ref={feed} className={cn('relative flex min-h-0 flex-1 flex-col bg-background', !readOnly && 'first:[--feed-inset:calc(var(--header-height,0px)+--spacing(6))]')}>
      {paging.outrun && <LoadingOlder />}
      {sendTargetsReader}
      <VirtualList
        ref={list}
        label="Chat"
        className="chat-scroll min-h-0 flex-1 scroll-pt-(--feed-inset)"
        {...paging.edges}
        items={rows}
        estimateSize={160}
        getKey={(exchange) => exchange?.key ?? 'handover-brief'}
        renderItem={(exchange) => (
          <div className={cn('mx-auto w-full max-w-[44rem] min-w-0 px-[13px] py-[11px] md:px-6', !readOnly && exchange === rows[0] && 'pt-[var(--feed-inset,11px)]')}>
            {exchange === null ? (
              brief !== null && <BriefRow key={brief.itemId} handover={brief} onOpenChat={props.onOpenChat} ready={exchanges.length === 0 && !running} />
            ) : (
              <TurnRetry value={retryTurn}><ExchangeView
                exchange={exchange}
                turns={turns}
                live={exchange.streaming || (running && atLive && exchange === last)}
                offers={exchange === actionable ? offers : null}
                highlight={exchange === exchanges[jumped.index] ? jumped.target : null}
                isNewest={exchange === newestExchange}
                context={context}
              /></TurnRetry>
            )}
          </div>
        )}
      />
      {paging.latest !== null && <ScrollToLatest unread={paging.latest.unread} onClick={paging.latest.go} />}
      {opened !== null && <OpenedFileViewer key={`${opened.url}:${opened.line ?? ''}`} file={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}

/** The feed's rows: its exchanges, after the handover brief's own row (`null`) when the chat took over with one. */
function useFeedRows({ items, history, handover, actions }: ChatFeedProps, exchanges: readonly Exchange[]) {
  const carried = useMemo(() => items.find((item): item is HandoverItem => item.kind === 'lead_handover'), [items]);
  // the brief opens the thread, so it is a row only once the thread's start is loaded
  const brief = history?.hasMoreBefore === true ? null : briefOf(carried, handover, actions.loadItemBlob);
  const briefed = brief !== null;
  const rows = useMemo<readonly (Exchange | null)[]>(() => (briefed ? [null, ...exchanges] : exchanges), [briefed, exchanges]);
  return { brief, rows };
}

/** The brief to show: the loaded item's own text, else as the chat names it, read only when its card is opened. */
function briefOf(item: HandoverItem | undefined, named: HandoverReference | undefined, loadItemBlob: FeedReads['loadItemBlob']) {
  if (item === undefined) return named ?? null;
  const { id: itemId, from, capturedAt, sourceMode, text } = item;
  return { itemId, from, capturedAt, sourceMode, text, load: () => loadItemBlob(itemId) };
}

/** The handover brief's row; in a chat with nothing said yet (`ready`), the invitation to carry on sits under it. */
function BriefRow({ handover, onOpenChat, ready }: { readonly handover: HandoverReference; readonly onOpenChat: FeedProps['onOpenChat']; readonly ready: boolean }) {
  return (
    <>
      <LeadHandoverCard handover={handover} onOpenChat={onOpenChat} />
      {ready && (
        <div className="flex flex-col items-center gap-1 px-4 pt-10 text-center">
          <p className="body font-semibold text-foreground">Lead is ready to carry on</p>
          <p className="small text-muted-foreground">Ask anything, or pick up where you left off.</p>
        </div>
      )}
    </>
  );
}

/**
 * Which paths named in the feed's replies exist, kept for the feed's life: each path is asked about once (a failed
 * call forgets its paths, to be asked again), so an exchange scrolled out of view and back asks nothing.
 */
function useFileChecks(filesExist: ChatActions['filesExist']) {
  const [existing, setExisting] = useState<ReadonlySet<string>>(() => new Set());
  const asked = useRef(new Set<string>());
  const checkFiles = useCallback(
    (paths: readonly string[]) => {
      const fresh = paths.filter((path) => !asked.current.has(path));
      if (fresh.length === 0) return;
      for (const path of fresh) asked.current.add(path);
      filesExist(fresh).then(
        (found) => found.length > 0 && setExisting((known) => new Set([...known, ...found])),
        () => fresh.forEach((path) => asked.current.delete(path)),
      );
    },
    [filesExist],
  );
  return { existing, checkFiles };
}

/** The viewer for an opened file: its type read by one `HEAD`, then shown (at its line); a failure is said. */
function OpenedFileViewer({ file, onClose }: { readonly file: OpenedFile; readonly onClose: () => void }) {
  const { url } = file;
  const state = useFileMeta(url);
  if (state.status === 'failed') {
    return (
      <div className="caption mx-auto w-full max-w-[44rem] px-4 pb-2 md:px-6">
        <OwnerSurface variant="inline" surface={state.error} />
        <button type="button" onClick={onClose} className="underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-primary">
          Dismiss
        </button>
      </div>
    );
  }
  if (state.status === 'loading') return null;
  return <FileViewerModal open onOpenChange={(open) => !open && onClose()} path={file.path} url={url} meta={state.meta} line={file.line} />;
}

/**
 * The item a jump goes to: the question or reminder at its position, else Lead's last message up to there; null until that position
 * is loaded. A position kept from a turn that ended on an update no chat shows may lie past every item, so at the chat's
 * newest end (`atLive`) the last message is the one meant.
 */
function jumpedItem(jump: FeedJump, exchanges: readonly Exchange[], atLive: boolean): number | null {
  if ('itemId' in jump) return jump.itemId;
  let reply: number | null = null;
  for (const exchange of exchanges) {
    for (const item of exchange.items) {
      if (item.ordinal > jump.replyAt) return reply;
      if (item.ordinal === jump.replyAt && (item.kind === 'question' || (item.kind === 'notice' && item.noticeKind === 'reminder'))) return item.id;
      if (item.kind === 'assistant_message') reply = item.id;
      if (item.ordinal === jump.replyAt) return reply;
    }
  }
  return atLive ? reply : null;
}

/**
 * The exchange jumped to, by index (-1 until its message is loaded), and the message in it; `leading` is how many rows
 * come before the first exchange. Only a new jump scrolls, once its message is loaded (at once, or when the page around
 * it arrives), or again when its reply arrives after an earlier one stood in for it: the feed growing afterwards leaves
 * the reader where the jump put them. Before paint, so the feed never shows elsewhere first.
 */
function useJumpScroll(
  jump: FeedJump | null, exchanges: readonly Exchange[], leading: number, atLive: boolean,
  list: RefObject<VirtualListHandle | null>, feed: RefObject<HTMLDivElement | null>,
) {
  const itemId = useMemo(() => (jump === null ? null : jumpedItem(jump, exchanges, atLive)), [jump, exchanges, atLive]);
  const index = useMemo(() => (itemId === null ? -1 : exchanges.findIndex((exchange) => exchange.items.some((item) => item.id === itemId))), [itemId, exchanges]);
  const scrolledTo = useRef<{ readonly jump: FeedJump; readonly itemId: number | null } | null>(null);
  useLayoutEffect(() => {
    if (jump === null || index === -1 || (scrolledTo.current?.jump === jump && scrolledTo.current.itemId === itemId)) return;
    list.current?.scrollToIndex(index + leading, 'center');
    // A row holds a whole exchange. Its measurement can move the card after mount.
    let remaining = 20;
    let previous: Element | null = null;
    let center: number | undefined;
    const align = () => {
      const target = feed.current?.querySelector(`[data-item-id="${itemId}"]`) ?? null;
      if (target === null) {
        list.current?.scrollToIndex(index + leading, 'center');
      } else {
        const { top, height } = target.getBoundingClientRect();
        const next = top + height / 2;
        if (previous === target && center === next) {
          scrolledTo.current = { jump, itemId };
          return;
        }
        target.scrollIntoView?.({ block: 'center' });
        center = next;
      }
      previous = target;
      if (--remaining > 0) frame = requestAnimationFrame(align);
    };
    let frame = requestAnimationFrame(align);
    return () => cancelAnimationFrame(frame);
  }, [jump, itemId, index, leading, list, feed]);
  // The pulse is lit from the moment a jump finds its message and goes out on its own; a new jump lights it again.
  const pulse = useMemo(() => ({ jump, itemId }), [jump, itemId]);
  const [faded, setFaded] = useState<typeof pulse | null>(null);
  useEffect(() => {
    if (pulse.itemId === null) return;
    const timer = setTimeout(() => setFaded(pulse), JUMP_PULSE_MS);
    return () => clearTimeout(timer);
  }, [pulse]);
  const lit = faded !== pulse;
  // Keep the selection with the feed so remounting a virtual row cannot undo a manual step change.
  const selected = useRef<FeedJump | null>(null);
  const target = useMemo(() => jump === null || itemId === null ? null : {
    itemId,
    litId: lit ? itemId : null,
    claimStep() {
      if (selected.current === jump) return false;
      selected.current = jump;
      return true;
    },
  }, [jump, itemId, lit]);
  return { index, target };
}

/**
 * How the feed follows and pages the chat: it follows the end only at the chat's newest end (`atLive`), reads older
 * pages near the top and newer ones near the end of a window moved back, shows the loading row only once the reader
 * has outrun the older page being read, and offers Scroll to latest while scrolled up or moved back.
 */
function useFeedPaging(history: FeedHistory | null, items: readonly ChatItem[], list: RefObject<VirtualListHandle | null>) {
  const atLive = history?.hasGapAfter !== true;
  useIdlePrefetch(history?.loadOlder);
  const [atStart, setAtStart] = useState(false);
  // The chat's newest item (not the window's, which paging trims and moves) as it was when the reader scrolled up (null
  // at the end): anything newer, or it revised, is unread; older items read in above, or newer ones let go, are not.
  const newest = history === null ? items.at(-1) : history.newest;
  const [leftAt, setLeftAt] = useState<{ readonly newest: ChatItem | undefined } | null>(null);
  // moved back, the newest items replace the window and the list, following again, opens at their end at once
  const go = () => (atLive ? list.current?.scrollToEnd() : history?.showLatest());
  return {
    atLive,
    outrun: history?.loadingOlder === true && atStart,
    edges: {
      followEnd: atLive,
      onAtEndChange: (atEnd: boolean) => setLeftAt(atEnd ? null : { newest }),
      onAtStartChange: setAtStart,
      onNearStart: history?.loadOlder,
      onNearEnd: atLive ? undefined : history?.loadNewer,
    },
    latest: leftAt === null && atLive ? null : { unread: leftAt !== null && leftAt.newest !== newest, go },
  };
}

function useAwayReport(away: boolean, onAwayChange: ((away: boolean) => void) | undefined) {
  useEffect(() => {
    if (!away || onAwayChange === undefined) return undefined;
    onAwayChange(true);
    return () => onAwayChange(false);
  }, [away, onAwayChange]);
}

/** Reads the page before the first loaded item once the browser is idle after the feed opens, ahead of any scroll. */
function useIdlePrefetch(loadOlder: (() => void) | undefined) {
  useEffect(() => {
    if (loadOlder === undefined) return undefined;
    if (typeof window.requestIdleCallback === 'function') {
      const idle = window.requestIdleCallback(loadOlder);
      return () => window.cancelIdleCallback(idle);
    }
    const soon = window.setTimeout(loadOlder, 0);
    return () => window.clearTimeout(soon);
  }, [loadOlder]);
}

/** Shown over the top of the feed only while the reader has outrun the older items being read: it takes no row, so nothing moves. */
function LoadingOlder() {
  return (
    <div role="status" className="pointer-events-none absolute top-2 left-1/2 z-10 mt-(--feed-inset) flex -translate-x-1/2 items-center gap-1.5 caption rounded-full border border-border bg-card px-3 py-1 text-muted-foreground">
      <Spinner size={14} />
      Loading earlier messages
    </div>
  );
}

/** A round down-arrow tucked into the feed's bottom right corner, clear of the text; a dot marks what arrived while scrolled up. */
function ScrollToLatest({ unread, onClick }: { readonly unread: boolean; readonly onClick: () => void }) {
  return (
    <span className="absolute right-2.5 bottom-3 md:right-1.5">
      <IconButton icon="chevron-down" label="Scroll to latest" variant="outline" onClick={onClick} className="size-9 rounded-full bg-card" />
      {unread && <StatusDot tone="primary" label="New messages" role="status" className="absolute -top-0.5 -right-0.5 size-2.5 ring-2 ring-background" />}
    </span>
  );
}

/** What the newest exchange offers, on its current turn: Retry on its finished reply and Edit on its message. */
interface Offers {
  readonly turnId: number;
  readonly retry: (() => void) | null;
  readonly edit: (() => void) | null;
}

const finished = (meta: TurnMeta | undefined): boolean => meta !== undefined && meta.state !== 'queued' && meta.state !== 'running';

/**
 * Retry and Edit for the newest ordinary prompt's exchange (first of `exchanges`, followed by any card-answer exchanges
 * after it) while Lead is idle, on its current turn (a retry's, once retried) unless that turn was replaced: Retry once
 * its turn is finished, Edit when it has the owner's message. The engine still checks that the turn is the latest asked.
 */
function offersFor(exchanges: readonly Exchange[], turns: ReadonlyMap<number, TurnMeta>, running: boolean, actions: TurnActions): Offers | null {
  const prompt = exchanges[0]?.prompt ?? null;
  if (running || exchanges.some((exchange) => exchange.streaming) || prompt === null || prompt.turnId === null) return null;
  const turnId = currentTurn(exchanges.flatMap((exchange) => exchange.items), prompt.turnId, turns);
  const meta = turns.get(turnId);
  if (meta?.replacedKind != null) return null;
  return { turnId, retry: finished(meta) ? () => actions.retry(turnId) : null, edit: () => actions.edit(turnId, prompt) };
}

/**
 * The turn a message stands on now: its own, or the newest retry chained back to it through `items` (its exchange and
 * those after it). A turn of another kind (a compaction run after the reply) is not the message's, so it is never offered.
 */
function currentTurn(items: readonly ChatItem[], promptTurn: number, turns: ReadonlyMap<number, TurnMeta>): number {
  let current = promptTurn;
  for (const item of items) {
    if (item.turnId !== null && item.turnId !== current && turns.get(item.turnId)?.supersedesTurnId === current) current = item.turnId;
  }
  return current;
}

/** One reply in an exchange: its turn (whose `replacedKind` mutes it) and the turn of its last answer (whose footer it shows). */
interface Reply {
  turn: number | null;
  answerTurn: number | null;
  readonly entries: ExchangeEntry[];
}

const entryTurn = (entry: ExchangeEntry): number | null => ('item' in entry ? entry.item.turnId : (entry.items[0]?.turnId ?? null));

/**
 * A run of work or questions split where its turn changes: a turn stopped mid-work and then retried leaves the retry's
 * first steps in the same run, and they belong to the retry's reply.
 */
function byTurn(entry: ExchangeEntry): readonly ExchangeEntry[] {
  if (entry.type !== 'work' && entry.type !== 'questions') return [entry];
  const at = entry.items.findIndex((item) => item.turnId !== entry.items[0]?.turnId);
  const next = entry.items[at];
  if (next === undefined) return [entry];
  const head = { ...entry, items: entry.items.slice(0, at) } as ExchangeEntry;
  const rest = { ...entry, key: next.id, items: entry.items.slice(at) } as ExchangeEntry;
  return [head, ...byTurn(rest)];
}

/** An exchange's entries as replies: a retry's turn starts a reply of its own below the one it replaced. */
function repliesOf(entries: readonly ExchangeEntry[], turns: ReadonlyMap<number, TurnMeta>): readonly Reply[] {
  const replies: Reply[] = [];
  for (const entry of entries) {
    const turn = entryTurn(entry);
    let reply = replies.at(-1);
    if (reply === undefined || (turn !== null && turn !== reply.turn && turns.get(turn)?.supersedesTurnId != null)) {
      reply = { turn, answerTurn: null, entries: [] };
      replies.push(reply);
    }
    reply.entries.push(entry);
    reply.turn ??= turn;
    if (entry.type === 'answer' && turn !== null) reply.answerTurn = turn;
  }
  return replies;
}

interface ExchangeViewProps {
  readonly exchange: Exchange;
  /** Each turn's `turnMeta`: a reply's footer, and whether its turn was retried or edited. */
  readonly turns: ReadonlyMap<number, TurnMeta>;
  readonly live: boolean;
  /** The newest exchange's Retry and Edit, when offered; null on every other. */
  readonly offers: Offers | null;
  /** The message a search went to, when it is in this exchange. */
  readonly highlight: ReturnType<typeof useJumpScroll>['target'];
  /** Holds Lead's newest answer: a primitive, so a new answer redraws only this exchange and the one that held it. */
  readonly isNewest: boolean;
  readonly context: FeedContext;
}

const isAnswer = (entry: ExchangeEntry) => entry.type === 'answer';
/** The id of Lead's newest answer, when the exchange holds it: its last answer. */
const newestAnswerIn = (entries: readonly ExchangeEntry[], isNewest: boolean) => (isNewest ? entries.findLast(isAnswer)?.key : undefined);
/** Whether the exchange's prompt or any of its replies was replaced by an edit. */
const wasEdited = (promptTurnId: number | null | undefined, replies: readonly Reply[], turns: ReadonlyMap<number, TurnMeta>): boolean =>
  [promptTurnId ?? null, ...replies.map((reply) => reply.turn)].some((turn) => turn !== null && turns.get(turn)?.replacedKind === 'edited');

function waitingForReply(replies: readonly Reply[], turns: ReadonlyMap<number, TurnMeta>) {
  const last = replies.at(-1);
  return !last || turns.get(last.turn ?? -1)?.replacedKind != null;
}

const ExchangeView = memo(function ExchangeView({ exchange, turns, live, offers, highlight, isNewest, context }: ExchangeViewProps) {
  // Once a reply is finished, the paths its answers name are checked in one batched call (none while its text changes)
  const paths = useMemo(() => (live ? [] : replyFilePaths(exchange.entries.flatMap((entry) => (entry.type === 'answer' ? [entry.item.text] : [])))), [live, exchange.entries]);
  const { checkFiles } = context;
  useEffect(() => checkFiles(paths), [checkFiles, paths]);
  // a switch after the reply (the chat moving on once it is done) is drawn below the reply's footer, where it happened
  const entries = useMemo(() => exchange.entries.flatMap(byTurn), [exchange.entries]);
  const replyEnd = entries.findLastIndex((entry) => entry.type !== 'switch') + 1;
  const replies = useMemo(() => repliesOf(entries.slice(0, replyEnd), turns), [entries, replyEnd, turns]);
  // an exchange holding only a switch (a turn stopped before it replied) draws no empty Lead header above it
  // so does a retry not yet heard from: its reply is drawn live below the one it replaced
  const waiting = live && waitingForReply(replies, turns);
  const shown = waiting ? [...replies, { turn: null, answerTurn: null, entries: [] }] : replies;
  const writing = useMemo(() => writingEntry(entries), [entries]);
  const newestAnswer = newestAnswerIn(exchange.entries, isNewest);
  const inLiveCards = useMemo(() => (context.roadmap === null ? NO_LIVE_SLICES : liveSlicesByTurn(exchange.entries)), [context.roadmap, exchange.entries]);
  const boundReleases = useMemo(() => boundReleasesByTurn(exchange.entries), [exchange.entries]);
  const entryView = (entry: ExchangeEntry) => (
    <Entry key={`${entry.type}:${entry.key}`} entry={entry} live={live && entry === writing} highlight={highlight} inLiveCards={inLiveCards} boundReleases={boundReleases} newestAnswer={newestAnswer} context={context} />
  );
  const { prompt } = exchange;
  const edited = wasEdited(prompt?.turnId, replies, turns);
  return (
    <article className="flex min-w-0 flex-col gap-[22px]">
      {prompt !== null && (
        <Prompt
          message={prompt}
          roadmap={context.readOnly ? null : context.roadmap}
          fileUrl={context.actions.fileUrl}
          onOpenAttachment={context.openAttachment}
          edited={edited}
          steered={prompt.steered === true}
          highlighted={highlight?.litId === prompt.id}
          onEdit={offers?.edit ?? null}
        />
      )}
      {shown.map((reply, index) => {
        const newest = index === shown.length - 1;
        const replaced = reply.turn === null ? null : (turns.get(reply.turn)?.replacedKind ?? null);
        return (
          <ReplyView
            key={reply.entries[0]?.key ?? 'live'}
            replaced={replaced}
            author={context.author}
            live={live && newest}
            meta={reply.answerTurn === null ? undefined : turns.get(reply.answerTurn)}
            entries={reply.entries}
            entryView={entryView}
            onRetry={(newest && offers?.retry) || null}
            sendTargets={context.sendTargets}
          />
        );
      })}
      {entries.slice(replyEnd).map(entryView)}
    </article>
  );
});

type LiveSlices = ReadonlyMap<number | null, ReadonlySet<SliceId>>;
const NO_LIVE_SLICES: LiveSlices = new Map();

/** The slices each turn's live roadmap card names, by turn: a static slice card of the same turn would say it twice. */
function liveSlicesByTurn(entries: readonly ExchangeEntry[]): LiveSlices {
  const byTurn = new Map<number | null, ReadonlySet<SliceId>>();
  for (const entry of entries) {
    if (entry.type === 'roadmap') byTurn.set(entry.items[0]?.turnId ?? null, new Set(scopeIds(netChanges(entry.items)).sliceIds));
  }
  return byTurn;
}

type BoundReleases = ReadonlyMap<number | null, ReadonlySet<string>>;
const NO_BOUND_RELEASES: BoundReleases = new Map();

/** The releases (or, on earlier cards, milestones) each turn's tool-posted release cards name, by turn: a markdown release card of the same turn would say it twice. */
function boundReleasesByTurn(entries: readonly ExchangeEntry[]): BoundReleases {
  let named: Map<number | null, Set<string>> | null = null;
  for (const entry of entries) {
    if (entry.type !== 'release') continue;
    named ??= new Map();
    const turn = entry.item.turnId;
    named.set(turn, (named.get(turn) ?? new Set()).add(entry.releaseRef));
  }
  return named ?? NO_BOUND_RELEASES;
}

interface ReplyViewProps {
  /** How its turn was replaced: a retried reply says so; an edited one is muted under its "Edited" message. */
  readonly replaced: 'retried' | 'edited' | null;
  readonly author: string;
  readonly live: boolean;
  readonly meta: TurnMeta | undefined;
  readonly entries: readonly ExchangeEntry[];
  readonly entryView: (entry: ExchangeEntry) => ReactNode;
  readonly onRetry: (() => void) | null;
  readonly sendTargets: SendTargets | null;
}

/** A reply under its author's header, then, once finished, Copy (with Send to project, and Retry on the newest) and its footer. */
function ReplyView({ replaced, author, live, meta, entries, entryView, onRetry, sendTargets }: ReplyViewProps) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-2.5', replaced !== null && 'opacity-75')}>
      <div className="caption flex items-center gap-2 tabular-nums text-muted-foreground">
        <span className="flex size-5 items-center justify-center rounded-md bg-primary/15 text-primary">
          <Icon name="sparkles" size={12} />
        </span>
        <span className="font-medium text-foreground">{author}</span>
        {live && entries.length === 0 && (
          <span role="status" aria-label="Waiting for reply" className="flex items-center gap-1">
            {['0s', '0.14s', '0.28s'].map((animationDelay) => (
              <span
                key={animationDelay}
                className="size-[3.5px] animate-[lead-dot-wave_1.2s_ease-in-out_infinite_both] rounded-full bg-muted-foreground motion-reduce:animate-none"
                style={{ animationDelay }}
              />
            ))}
          </span>
        )}
        {replaced === 'retried' && <Badge>Retried</Badge>}
      </div>
      {entries.map(entryView)}
      {!live && <ReplyTools entries={entries} onRetry={onRetry} sendTargets={sendTargets} />}
      {!live && <ReplyFooter meta={meta} />}
    </div>
  );
}

/** Under a finished reply: Copy and Send to project, the Markdown of its answers exactly as Lead wrote them, and Retry when offered. */
function ReplyTools({ entries, onRetry, sendTargets }: Pick<ReplyViewProps, 'entries' | 'onRetry' | 'sendTargets'>) {
  const markdown = entries.flatMap((entry) => (entry.type === 'answer' ? [entry.item.text] : [])).join('\n\n');
  if (markdown === '' && onRetry === null) return null;
  return (
    <div className="caption flex min-w-0 flex-wrap items-center gap-1 text-muted-foreground">
      {markdown !== '' && <CopyButton text={markdown} label="Copy reply" />}
      {markdown !== '' && sendTargets !== null && <SendToProjectButton markdown={markdown} targets={sendTargets} />}
      {onRetry !== null && <QuietAction label="Retry" icon="rotate-ccw" onClick={onRetry} />}
    </div>
  );
}

function QuietAction({ label, icon, onClick }: { readonly label: string; readonly icon: IconName; readonly onClick: () => void }) {
  return (
    <Button variant="ghost" size="sm" icon={icon} className="min-w-0" onClick={onClick}>
      {label}
    </Button>
  );
}

interface PromptProps {
  readonly message: NonNullable<Exchange['prompt']>;
  /** What a pill opens; null where the feed opens nothing (a read-only transcript), whose pills only name. */
  readonly roadmap: RoadmapOpens | null;
  readonly fileUrl: (path: string) => string;
  readonly onOpenAttachment: (path: string) => void;
  /** Replaced by an edited message: kept, muted and marked. */
  readonly edited: boolean;
  /** Sent as a steer, or promoted with Steer now: marked quietly under the bubble. */
  readonly steered: boolean;
  readonly highlighted: boolean;
  readonly onEdit: (() => void) | null;
}

/** A web annotation that took a screenshot docks it (always its first file) in the card; any other file stays below. */
function splitAnnotationFiles(annotation: AnnotationView | null, attachments: readonly string[]): { readonly docked: string | null; readonly rest: readonly string[] } {
  const first = attachments[0];
  if (annotation?.kind === 'web' && annotation.noScreenshot === null && first !== undefined && kindOfName(first) === 'image') {
    return { docked: first, rest: attachments.slice(1) };
  }
  return { docked: null, rest: attachments };
}

/** The owner's message: right-aligned, with the files it carried, and Edit while it is the newest. */
function Prompt(props: PromptProps) {
  const { message, fileUrl, onOpenAttachment, edited, steered, highlighted, onEdit } = props;
  const { text, attachments, answers } = message;
  const annotation = useMemo(() => answers?.length ? null : parseAnnotation(text), [answers, text]);
  const { docked, rest } = splitAnnotationFiles(annotation, attachments);
  return (
    <div data-item-id={message.id} className={cn('flex min-w-0 flex-col items-end gap-1.5', edited && 'opacity-75')}>
      {annotation === null ? (
        <PromptBubble {...props} />
      ) : (
        <AnnotationCard annotation={annotation} screenshot={docked} fileUrl={fileUrl} onOpenAttachment={onOpenAttachment} className={cn(highlighted && cn('rounded-xl', HIGHLIGHT))} />
      )}
      {rest.length > 0 && <SentAttachments paths={rest} fileUrl={fileUrl} onOpen={onOpenAttachment} className="max-w-[85%] justify-end" />}
      {edited && <Badge>Edited</Badge>}
      {steered && (
        <span className="caption flex items-center gap-1 px-1 text-muted-foreground">
          <Icon name="zap" size={12} /> steered
        </span>
      )}
      {onEdit !== null && <QuietAction label="Edit" icon="pen-line" onClick={onEdit} />}
    </div>
  );
}

function PromptBubble({ message, roadmap, highlighted, fileUrl, onOpenAttachment }: PromptProps) {
  const { text, mentions, answers } = message;
  return (
    <div className={cn('max-w-[94%] min-w-0 rounded-[18px] bg-secondary px-3.5 py-[7px] md:max-w-[91%] body whitespace-pre-wrap', WRAP, highlighted && HIGHLIGHT)}>
      {answers?.length ? (
        <dl className="m-0 flex flex-col gap-2">
          {answers.map(({ question, answer, files }, index) => (
            <div key={index} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-xs font-medium text-muted-foreground">{question}</dt>
              <dd className="m-0">
                {answer}
                {files && files.length > 0 && <SentAttachments paths={files} fileUrl={fileUrl} onOpen={onOpenAttachment} />}
              </dd>
            </div>
          ))}
        </dl>
      ) : mentions === undefined || mentions.length === 0
        ? text
        : mentionSpans(text, mentions).map((span, index) => (typeof span === 'string' ? span : <MentionPill key={index} mention={span.mention} label={span.label} roadmap={roadmap} />))}
    </div>
  );
}

/**
 * An `@` label the message named a roadmap item by, titled in full: a slice opens in the slide-over, a milestone on the
 * Roadmap; read-only, it only names.
 */
function MentionPill({ mention, label, roadmap }: { readonly mention: Mention; readonly label: string; readonly roadmap: RoadmapOpens | null }) {
  const title = `${mention.kind === 'slice' ? 'Slice' : 'Milestone'} · ${mention.title}`;
  const pill = 'caption mx-px align-baseline';
  if (roadmap === null) {
    return (
      <Badge variant="outline" title={title} className={pill}>
        {label}
      </Badge>
    );
  }
  const open = () => (mention.kind === 'slice' ? roadmap.openSlice(mention.sliceId) : roadmap.openRoadmap({ sliceIds: [], milestoneIds: [mention.milestoneId] }));
  return (
    <button
      type="button"
      title={title}
      aria-label={`${label.slice(1)} · ${mention.title}`}
      onClick={open}
      className={cn(pill, 'inline-flex h-5 cursor-pointer items-center rounded-sm px-1.5 text-muted-foreground shadow-[inset_0_0_0_1px_var(--input)] hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary')}
    >
      {label}
    </button>
  );
}

/** The one-shot pulse on the message jumped to (`.jump-pulse` in tokens.css), and how long it stays lit. */
const HIGHLIGHT = 'jump-pulse';
const JUMP_PULSE_MS = 2000;

/**
 * Breaks a long word (a URL, a path) anywhere rather than widening the feed. Only for plain text and cards: Markdown
 * answers use `break-words`, which keeps a table's or code block's natural width so it scrolls inside its own box.
 */
const WRAP = '[overflow-wrap:anywhere]';

/** A card's frame in the feed: never wider than the column, its long words wrapped. */
function CardFrame({ children, itemId, highlight }: { readonly children: ReactNode; readonly itemId?: number; readonly highlight?: number | null }) {
  const highlighted = itemId !== undefined && itemId === highlight;
  return <div data-item-id={itemId} {...(highlighted ? { 'data-highlighted': '' } : {})} className={cn('max-w-full min-w-0', WRAP, highlighted && cn('rounded-xl', HIGHLIGHT))}>{children}</div>;
}

interface EntryProps {
  readonly entry: ExchangeEntry;
  readonly live: boolean;
  readonly highlight: ReturnType<typeof useJumpScroll>['target'];
  /** The slices the exchange's live roadmap cards name, by turn. */
  readonly inLiveCards: LiveSlices;
  /** What the exchange's tool-posted release cards name, by turn. */
  readonly boundReleases: BoundReleases;
  /** The id of Lead's newest answer when it is in this exchange. */
  readonly newestAnswer: number | undefined;
  readonly context: FeedContext;
}

/** A turn's roadmap changes as one live card; nothing where slices cannot be opened live. */
function RoadmapEntry({ items, roadmap, readOnly }: { readonly readOnly: boolean; readonly items: readonly RoadmapItem[]; readonly roadmap: RoadmapOpens | null }) {
  if (roadmap === null) return null;
  return (
    <CardFrame>
      <LiveRoadmapCard readOnly={readOnly} projectId={roadmap.projectId} items={items} onOpenSlice={roadmap.openSlice} onOpenRoadmap={roadmap.openRoadmap} />
    </CardFrame>
  );
}

/** The card of work running beside the chat: an A/B test or an Architecture review. */
function BackgroundEntry({ entry, context }: { readonly entry: Extract<ExchangeEntry, { type: 'abtest' | 'archreview' }>; readonly context: FeedContext }) {
  return (
    <CardFrame>
      {entry.type === 'abtest'
        ? <AbTestCard run={entry.run} actions={context.abTest} />
        : <ArchitectureReviewCard review={entry.review} actions={context.architecture} />}
    </CardFrame>
  );
}

/** One entry of an exchange; `live` only for the last entry of a live exchange, as the turn has moved past the others. */
function Entry({ entry, live, highlight: target, inLiveCards, boundReleases, newestAnswer, context }: EntryProps) {
  const highlight = target?.litId ?? null;
  switch (entry.type) {
    case 'roadmap':
      return <RoadmapEntry readOnly={context.readOnly} items={entry.items} roadmap={context.roadmap} />;
    case 'work':
      return <WorkGroup items={entry.items} live={live} loadOutput={context.actions.loadItemBlob} />;
    case 'switch':
      return <ModelSwitchDivider item={entry.item} loadItemBlob={context.actions.loadItemBlob} openRecord={context.openRecord} />;
    case 'activity':
      return <CardFrame itemId={entry.item.id} highlight={highlight}><ActivityDivider item={entry.item} /></CardFrame>;
    case 'artifacts':
      return (
        <CardFrame>
          <TurnArtifactsCard
            artifacts={entry.artifacts}
            ids={entry.items.map((item) => item.id)}
            fileUrl={context.actions.fileUrl}
            recordUrl={context.recordUrl}
            openFile={context.files.openFile}
            openRecord={context.openRecord}
            openPrototype={context.openPrototype}
          />
        </CardFrame>
      );
    case 'playbook':
      return (
        <CardFrame>
          <PlaybookRunCard
            run={entry.run}
            actions={context.playbook}
            recordUrl={context.recordUrl}
            openRecord={context.openRecord}
            draftStore={context.draftStore}
            draftKey={gateDraftKey(context.projectId, entry.run.runId)}
          />
        </CardFrame>
      );
    case 'release':
      return (
        <CardFrame itemId={entry.item.id} highlight={highlight}>
          <ReleaseEntry item={entry.item} releaseRef={entry.releaseRef} context={context} />
        </CardFrame>
      );
    case 'questions':
      return <QuestionsEntry entry={entry} target={target} context={context} />;
    case 'answer': {
      const shownLive = inLiveCards.get(entry.item.turnId);
      return (
        <AnswerFrame itemId={entry.item.id} highlight={highlight}>
          <ChatMarkdown
            text={entry.item.text}
            streaming={live}
            files={context.files}
            renderCard={(card, index) => {
              const named = card.type === 'release' ? boundReleases.get(entry.item.turnId) : undefined;
              if ((card.type === 'slice' && shownLive?.has(card.sliceId) === true) || (card.type === 'release' && named?.has(card.milestoneId) === true)) return null;
              const shown = (
                <CardFrame>
                  <InlineChatCard card={card} newest={entry.item.id === newestAnswer} resolveKey={`${entry.item.id}:${index}`} context={context} />
                </CardFrame>
              );
              return card.type === 'release' && named !== undefined && context.releases !== null
                ? <UnlessNamed releases={context.releases} milestoneId={card.milestoneId} named={named}>{shown}</UnlessNamed>
                : shown;
            }}
          />
        </AnswerFrame>
      );
    }
    default:
      return <BackgroundEntry entry={entry} context={context} />;
  }
}

function QuestionsEntry({ entry, target, context }: {
  readonly entry: Extract<ExchangeEntry, { type: 'questions' }>;
  readonly target: EntryProps['highlight'];
  readonly context: FeedContext;
}) {
  const highlight = target?.litId ?? null;
  const step = target === null ? -1 : entry.items.findIndex(item => item.id === target.itemId);
  const stepJump = target && step >= 0 ? { step, claim: target.claimStep } : undefined;
  return (
    <CardFrame itemId={entry.items[step]?.id ?? entry.key} highlight={highlight}>
      <Questions items={entry.items} stepJump={stepJump} context={context} resolveKey={`q:${entry.key}`} />
    </CardFrame>
  );
}

function AnswerFrame({ children, itemId, highlight }: { readonly children: ReactNode; readonly itemId: number; readonly highlight: number | null }) {
  const highlighted = itemId === highlight;
  return <div data-item-id={itemId} data-highlighted={highlighted ? '' : undefined} className={cn('min-w-0 rounded-md break-words', highlighted && cn('-mx-2 -my-1.5 px-2 py-1.5', HIGHLIGHT))}>{children}</div>;
}

/**
 * Questions Lead asked through its tools: open until each is answered in the chat. Each answer is sent under its
 * question's title, since the engine hands Lead every answer as `<key>\n<answer>`.
 */
function Questions({ items, stepJump, context, resolveKey }: {
  readonly items: readonly QuestionItem[];
  readonly stepJump: ComponentProps<typeof ApprovalCard>['stepJump'];
  readonly context: FeedContext;
  readonly resolveKey: string;
}) {
  const questions = useMemo(() => items.map(wizardQuestion), [items]);
  const open = !context.readOnly && items.some((item) => item.answer === null && item.state === 'open');
  const submitted = useRef<readonly { id: number; hint: string }[]>([]);
  const answers = useMemo(() => {
    const entries = items.flatMap((item, index) => (item.answer === null || questions[index] === undefined ? [] : [[questions[index].key, item.answer] as const]));
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
  }, [items, questions]);
  const answered = items.flatMap((item, index) => (item.answer === null || questions[index] === undefined ? [] : [shownAnswer(questions[index], item.answer)])).join(' · ');
  // the engine settled every question because its target changed elsewhere: the card says how, as history
  const settledExternally = items.every((item) => item.state === 'settled');
  const draftScope = useMemo(
    () => ({ store: context.draftStore, attachments: context.attachStore, key: `${context.chatKey}:${resolveKey}` }),
    [context.draftStore, context.attachStore, context.chatKey, resolveKey],
  );
  return (
    <ApprovalCard
      questions={questions}
      stepJump={stepJump}
      open={open}
      settledExternally={settledExternally}
      skipped={items.every((item) => item.state === 'skipped')}
      resolved={open ? undefined : answered}
      answers={answers}
      onResolved={() => {
        for (const { id, hint } of submitted.current) context.onResolve(`q:${id}`, hint);
      }}
      answer={(all) => {
        submitted.current = answeredCards(items, questions, all);
        return context.actions.answer(all, submitted.current.map(({ id }) => id));
      }}
      upload={context.actions.upload}
      draftScope={draftScope}
    />
  );
}

/** The item behind each question `answers` names; a card holds each title once (`groupExchanges`), so a key names one item. */
const answeredCards = (items: readonly QuestionItem[], questions: readonly WizardQuestion[], answers: Readonly<Record<string, string>>) =>
  items.flatMap((item, index) => {
    const key = questions[index]?.key;
    return key === undefined || (answers[key] === undefined && answers[`${key}.files`] === undefined) ? [] : [{ id: item.id, hint: `${item.at}:${answers[key] ?? ''}` }];
  });

/** A release approval Lead's tool posted: it follows that release live, and can be dismissed if none is open. */
function ReleaseEntry({ item, releaseRef, context }: { readonly item: QuestionItem; readonly releaseRef: string; readonly context: FeedContext }) {
  const live = !context.readOnly && item.state === 'open' && item.answer === null;
  return (
    <ChatReleaseCard
      releaseRef={releaseRef}
      title={item.title}
      cardAt={item.at}
      settledAnswer={item.answer}
      releaseOutcome={item.releaseOutcome}
      releases={context.releases}
      live={live}
      onDismiss={live ? () => context.actions.answer({ [item.title]: 'Dismissed' }, [item.id]) : undefined}
      draftStore={context.draftStore}
    />
  );
}

function InlineChatCard({ card, newest, resolveKey, context }: { readonly card: ChatCard; readonly newest: boolean; readonly resolveKey: string; readonly context: FeedContext }) {
  const { actions, readOnly } = context;
  const live = newest && !readOnly;
  const resolved = context.resolved[resolveKey];
  const onResolved = (choice: string) => context.onResolve(resolveKey, choice);
  const draftScope = useMemo(
    () => ({ store: context.draftStore, attachments: context.attachStore, key: `${context.chatKey}:${resolveKey}` }),
    [context.draftStore, context.attachStore, context.chatKey, resolveKey],
  );
  switch (card.type) {
    case 'slice':
      return <SliceCard projectId={readOnly ? undefined : context.roadmap?.projectId} card={card} loadPlan={actions.loadSlicePlan} onOpen={context.roadmap?.openSlice} />;
    case 'decision':
      return (
        <ApprovalCard
          questions={[{ key: card.id, title: card.question, options: card.options }]}
          // A decision block in a reply holds nothing open: only an `ask_user` or approval card waits on the owner.
          open={false}
          resolved={resolved}
          onResolved={onResolved}
          answer={actions.answer}
          upload={actions.upload}
          draftScope={draftScope}
        />
      );
    case 'replan':
      return <ReplanCard card={card} />;
    case 'release':
      return (
        <ChatReleaseCard
          releaseRef={card.milestoneId}
          title={card.title}
          stats={card.stats}
          live={live}
          resolved={resolved}
          onResolved={onResolved}
          fallbackRelease={() => actions.release(card.milestoneId)}
          draftStore={context.draftStore}
        />
      );
    case 'handoff':
      return <HandoffCard card={card} live={live} resolved={resolved} onResolved={onResolved} move={actions.move} />;
  }
}
