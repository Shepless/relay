import { isId, effectiveUsagePercent, isValidRunnerId, quotaWindowsFor, type RpcOutput, type SessionId, type StreamDelta, type Subscription, type RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { mayChange, opensExchange } from '../transport/chat-resume';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { AttachmentStore } from './attachments';
import { CardDraftStore } from './card-draft-store';
import { draftChannel } from './draft-transfer';
import { trackedHandover, useHandoverLookup, useTrackedHandover } from './handover-state';
import { moveReturnedText } from './returned-text';
import { mergeItems, type ChatItem, type ModelSwitchItem, type TurnMeta } from './chat-exchanges';
import { ChatTailCache, chatKey, tailOf, type ChatTail } from './chat-tail-cache';
import type { FeedHistory, FeedReads } from './ChatFeed';
import type { HandoverReference } from './LeadHandoverCard';
import type { ContextUse, ThreadUsage } from './ContextMeter';
import { sameRoute, STANDARD_EFFORTS, type LeadRoute, type Provider } from './ModelPicker';
import { describeSurface, ownProblem } from '../transport/error';

/** An owner message waiting while Lead replies, out of the feed until it is taken. */
export type QueuedMessage = RpcOutput<'chat.queue'>['queued'][number];

/** A page of a chat's items as `chat.transcript` reads it, or a `chat` stream delta (the same shape). */
type ChatDelta = Extract<StreamDelta['stream'], { name: 'chat' }>['chunk'];

/** Unread position and composer state follow the live tail even while the feed shows a search result. */
function liveState(tail: ChatTail | null) {
  const items = tail?.items ?? [];
  const compacted = items.findLast((row): row is ModelSwitchItem => row.kind === 'model_switch' && row.reason === 'compacted' && row.status === 'switched');
  const activeCompact = items.some((row) => row.streaming && row.kind === 'model_switch' && row.reason === 'compacted' && row.status === 'pending');
  return { newest: items.at(-1), compacted, activeCompact };
}

/** One chat's loaded items: a window onto its transcript, at its newest end unless `hasGapAfter`. */
interface ChatStream extends ReturnType<typeof liveState> {
  readonly items: readonly ChatItem[];
  /** The chat's whole queue as the stream last carried it: steers first, then the rest oldest first. */
  readonly queued: readonly QueuedMessage[];
  /** Each turn's model, effort and telemetry, by turn id, as the stream last carried it: what that turn actually ran on. */
  readonly turns: ReadonlyMap<number, TurnMeta>;
  /** The opening items have all arrived, so an empty chat is empty, not loading. */
  readonly caughtUp: boolean;
  /** Why the stream ended (the server ended it), until `retry`. */
  readonly ended: string | null;
  /** Older items lie before the first loaded one. */
  readonly hasMoreBefore: boolean;
  /** Newer items lie past the last loaded one (the window was moved back), so live items wait beyond it. */
  readonly hasGapAfter: boolean;
  readonly loadingOlder: boolean;
  readonly loadingNewer: boolean;
  /** Why the last page of older or newer items could not be read, until one is. */
  readonly pageError: RenderedSurface | null;
}

/** What a feed pages a chat with, and a search jump: the items around a match loaded in place of the window. */
export interface ChatHistory extends FeedHistory {
  /** Loads the items around ordinal `ordinal` in place of the window, unless it is loaded already. */
  readonly jumpToItem: (ordinal: number) => Promise<void>;
}

const START: ChatStream = {
  items: [], queued: [], turns: new Map(), caughtUp: false, ended: null,
  hasMoreBefore: false, hasGapAfter: false, loadingOlder: false, loadingNewer: false, pageError: null, ...liveState(null),
};

/** How many items the stream opens with, and how many a page reads. */
const PAGE_ITEMS = 100;
/** How many exchanges stay loaded: past it, those furthest from where the reader is are dropped (and read again if wanted). */
const WINDOW_EXCHANGES = 300;

/** Each connection's chat tails: the socket is one per app, and tests' sockets keep their own. */
const caches = new WeakMap<RelaySocket, ChatTailCache>();
function tailCache(socket: RelaySocket): ChatTailCache {
  let cache = caches.get(socket);
  if (cache === undefined) caches.set(socket, (cache = new ChatTailCache()));
  return cache;
}

/** Each connection's unsent attachments per chat, kept across page navigation on the same socket. */
const attachmentStores = new WeakMap<RelaySocket, AttachmentStore>();
export function attachmentStore(socket: RelaySocket): AttachmentStore {
  let store = attachmentStores.get(socket);
  if (store === undefined) attachmentStores.set(socket, (store = new AttachmentStore()));
  return store;
}

/** The `AttachmentStore` scope of a chat's box; null is a chat not opened yet. */
export const attachmentKey = (projectId: string, chat: SessionId | null): string => `${projectId}:${chat ?? 'new'}`;

/** Moves what this tab holds only for chat `from` (files, unsaved and returned text) to the chat that took over. */
function carryOver(socket: RelaySocket, projectId: string, from: SessionId, to: SessionId): void {
  attachmentStore(socket).move(attachmentKey(projectId, from), attachmentKey(projectId, to));
  draftChannel(socket, projectId).move(from, to);
  moveReturnedText(socket, projectId, from, to);
}

/** Each connection's interactive chat card drafts, kept across chat switches, navigation, and virtualized unmounts. */
const cardDraftStores = new WeakMap<RelaySocket, CardDraftStore>();
export function cardDraftStore(socket: RelaySocket): CardDraftStore {
  let store = cardDraftStores.get(socket);
  if (store === undefined) cardDraftStores.set(socket, (store = new CardDraftStore()));
  return store;
}

/** Each connection's last settled Lead chat selection per project, so returning to Lead Chat reopens it. */
const selections = new WeakMap<RelaySocket, Map<string, Selection>>();
function projectSelections(socket: RelaySocket): Map<string, Selection> {
  let map = selections.get(socket);
  if (map === undefined) selections.set(socket, (map = new Map()));
  return map;
}

const turnsOf = (meta: readonly TurnMeta[]): Map<number, TurnMeta> => new Map(meta.map((turn) => [turn.turnId, turn]));

/** A chat opening on its kept tail (already caught up, so it paints at once), or on nothing yet. */
const opening = (tail: ChatTail | undefined): ChatStream =>
  tail === undefined ? START : { ...START, items: tail.items, turns: turnsOf(tail.turnMeta), hasMoreBefore: tail.hasMoreBefore, caughtUp: true, ...liveState(tail) };

/** `now` emptied for a stream that opens on the chat's own tail: what was kept is replaced by it, never joined to it. */
/** Why the thread stopped or a page of it could not be read; null while it is well. */
export const streamFailure = ({ ended, pageError }: Pick<ChatStream, 'ended' | 'pageError'>): RenderedSurface | null =>
  (ended === null ? pageError : describeSurface(ownProblem(ended)));

const reopened = (now: ChatStream): ChatStream => ({ ...opening(undefined), queued: now.queued, caughtUp: now.caughtUp, ended: now.ended });

/** The turns shown with each delta's `turnMeta` laid over them, by turn id; unchanged (the same map) when none carries any. */
function mergeTurns(shown: ReadonlyMap<number, TurnMeta>, deltas: readonly ChatDelta[]): ReadonlyMap<number, TurnMeta> {
  if (deltas.every((delta) => !delta.turnMeta?.length)) return shown;
  const merged = new Map(shown);
  for (const delta of deltas) for (const meta of delta.turnMeta ?? []) merged.set(meta.turnId, meta);
  return merged;
}

/** The tail `live` with the stream's `deltas` added; with no `live`, the deltas are the stream's own tail and say whether older items remain. */
function advance(live: ChatTail | null, deltas: readonly ChatDelta[]): ChatTail {
  const hasMoreBefore = live?.hasMoreBefore ?? deltas.find((delta) => delta.hasMoreBefore !== undefined)?.hasMoreBefore ?? false;
  return tailOf(mergeItems(live?.items ?? [], deltas), mergeTurns(turnsOf(live?.turnMeta ?? []), deltas), hasMoreBefore);
}

/**
 * Where a kept chat's stream resumes: past its furthest item, but just before the earliest one that may still change,
 * since the server resends only items past `after`. Nothing kept, or the very first item still changing, opens on the tail.
 */
function resumeAfter(items: readonly ChatItem[]): number | undefined {
  let after = items.at(-1)?.ordinal;
  if (after === undefined) return undefined;
  for (const item of items) if (mayChange(item)) after = Math.min(after, item.ordinal - 1);
  return after < 0 ? undefined : after;
}

/** `deltas` cut to revisions of items up to ordinal `newest`: what a window moved back takes of the live stream. */
const revisionsUpTo = (deltas: readonly ChatDelta[], newest: number): ChatDelta[] =>
  deltas.map((delta) => ({ ...delta, items: (delta.items ?? []).filter((item) => item.ordinal <= newest) }));

/** Where to cut `items` to keep its newest `max` exchanges (0: all of them). */
function newestExchangesFrom(items: readonly ChatItem[], max: number): number {
  for (let index = items.length - 1, starts = 0; index > 0; index -= 1) {
    if (opensExchange(items[index] as ChatItem) && ++starts === max) return index;
  }
  return 0;
}

/** Where to cut `items` to keep its oldest `max` exchanges (its length: all of them). */
function oldestExchangesTo(items: readonly ChatItem[], max: number): number {
  for (let index = 0, starts = 0; index < items.length; index += 1) {
    if (opensExchange(items[index] as ChatItem) && ++starts > max) return index;
  }
  return items.length;
}

/** `turns` cut to those of `items` and of the live tail, so paging never keeps every turn it passed. */
function keptTurns(turns: ReadonlyMap<number, TurnMeta>, items: readonly ChatItem[], live: ChatTail | null): ReadonlyMap<number, TurnMeta> {
  const used = new Set([...items, ...(live?.items ?? [])].flatMap((item) => (item.turnId === null ? [] : [item.turnId])));
  return used.size === turns.size ? turns : new Map([...turns].filter(([turnId]) => used.has(turnId)));
}

/** The window reading back: its oldest exchanges past the window dropped, so it says older items remain. */
function dropOldest(now: ChatStream, live: ChatTail | null): ChatStream {
  const from = newestExchangesFrom(now.items, WINDOW_EXCHANGES);
  if (from === 0) return now;
  const items = now.items.slice(from);
  return { ...now, items, turns: keptTurns(now.turns, items, live), hasMoreBefore: true };
}

/** The window reading forward: its newest exchanges past the window dropped, so live items wait past a gap. */
function dropNewest(now: ChatStream, live: ChatTail | null): ChatStream {
  const to = oldestExchangesTo(now.items, WINDOW_EXCHANGES);
  if (to === now.items.length) return now;
  const items = now.items.slice(0, to);
  return { ...now, items, turns: keptTurns(now.turns, items, live), hasGapAfter: true };
}

/** `now` with the live tail's items past its last joined on, closing the gap: the window is at the newest end again. */
function joinLive(now: ChatStream, live: ChatTail | null): ChatStream {
  const last = now.items.at(-1)?.ordinal ?? -1;
  const newer = (live?.items ?? []).filter((item) => item.ordinal > last);
  const turns = mergeTurns(now.turns, [{ more: false, turnMeta: [...(live?.turnMeta ?? [])] }]);
  return dropOldest({ ...now, items: newer.length === 0 ? now.items : [...now.items, ...newer], turns, hasGapAfter: false }, live);
}

/** The page before the window put in front of it. */
function prepend(now: ChatStream, page: ChatDelta, live: ChatTail | null): ChatStream {
  const first = now.items[0]?.ordinal ?? Number.POSITIVE_INFINITY;
  const older = (page.items ?? []).filter((item) => item.ordinal < first);
  const items = [...older, ...now.items];
  return dropNewest({ ...now, items, turns: mergeTurns(now.turns, [page]), hasMoreBefore: page.hasMoreBefore ?? false, pageError: null }, live);
}

/** The page past the window put after it, reaching the live tail when the page reaches the newest end. */
function append(now: ChatStream, page: ChatDelta, live: ChatTail | null): ChatStream {
  const last = now.items.at(-1)?.ordinal ?? -1;
  const newer = (page.items ?? []).filter((item) => item.ordinal > last);
  const next = { ...now, items: [...now.items, ...newer], turns: mergeTurns(now.turns, [page]), pageError: null };
  return page.hasMoreAfter === true ? dropOldest(next, live) : joinLive(next, live);
}

/** A page around a search match in place of the window. */
function around(now: ChatStream, page: ChatDelta, live: ChatTail | null): ChatStream {
  const items = page.items ?? [];
  const next = { ...now, items, turns: keptTurns(mergeTurns(now.turns, [page]), items, live), hasMoreBefore: page.hasMoreBefore ?? false, hasGapAfter: true, pageError: null };
  return page.hasMoreAfter === true ? next : joinLive(next, live);
}

/** The newest items, as the live tail keeps them, in place of the window. */
function latest(now: ChatStream, live: ChatTail | null): ChatStream {
  if (live === null) return { ...now, hasGapAfter: false };
  const turns = keptTurns(mergeTurns(now.turns, [{ more: false, turnMeta: [...live.turnMeta] }]), live.items, live);
  return { ...now, items: live.items, turns, hasMoreBefore: live.hasMoreBefore, hasGapAfter: false, loadingOlder: false, loadingNewer: false };
}

/** The stream's `deltas` shown: added at the newest end, or only as revisions when the window was moved back. */
function showLive(now: ChatStream, deltas: readonly ChatDelta[], live: ChatTail | null, caughtUp: boolean, ended: string | undefined): ChatStream {
  // each chunk that carries the queue carries all of it, so the last one is the queue as it now is
  const queued = deltas.findLast((delta) => delta.queued !== undefined)?.queued ?? now.queued;
  const next = { ...now, ...liveState(live), turns: mergeTurns(now.turns, deltas), queued, caughtUp: now.caughtUp || caughtUp, ended: ended ?? now.ended };
  if (now.hasGapAfter) return { ...next, items: mergeItems(now.items, revisionsUpTo(deltas, now.items.at(-1)?.ordinal ?? -1)) };
  // a chat opening on the stream's own tail learns from it whether older items remain
  const hasMoreBefore = now.items.length === 0 ? (live?.hasMoreBefore ?? now.hasMoreBefore) : now.hasMoreBefore;
  return dropOldest({ ...next, items: mergeItems(now.items, deltas), hasMoreBefore }, live);
}

/** Per chat opened: whether a page is being read each way, and which window a page is for (a jump starts a new one). */
interface Paging {
  readonly scope: string;
  older: boolean;
  newer: boolean;
  window: number;
}


/**
 * One chat's structured items from its scoped `chat` stream, once a frame: it opens on the chat's tail (the newest
 * `PAGE_ITEMS`, or the tail kept from a visit before, shown at once while the stream resumes past it), then each item as
 * it is written or revised (text streaming in added as it comes), each turn's `turnMeta` as it changes, and its queue
 * whenever a chunk carries it. Older and newer pages are read with `chat.transcript`, one at a time each way, and at most
 * `WINDOW_EXCHANGES` exchanges stay loaded. They are kept with the chat they belong to, so a newly opened chat never shows the last one's.
 */
export function useChatItems(socket: RelaySocket, projectId: string, sessionId: SessionId | null): ChatStream & ChatHistory & { readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const chat = chatKey(projectId, sessionId);
  const scope = `${chat}/${attempt}`;
  const cache = tailCache(socket);
  const [state, setState] = useState<ChatStream & { readonly scope: string }>(() => ({ ...opening(cache.peek(chat)), scope }));
  /** The chat's newest items as the stream carries them, whatever the window shows. */
  const live = useRef<ChatTail | null>(null);
  const paging = useRef<Paging>({ scope, older: false, newer: false, window: 0 });
  if (paging.current.scope !== scope) paging.current = { scope, older: false, newer: false, window: 0 };
  const shown = state.scope === scope ? state : { ...opening(cache.peek(chat)), scope };
  const now = useRef(shown);
  now.current = shown;
  const update = useCallback(
    (change: (now: ChatStream) => ChatStream) => setState((was) => (was.scope === scope ? { ...change(was), scope } : was)),
    [scope],
  );
  /** A new window: pages read for the one it replaces are dropped when they come. */
  const replaceWindow = useCallback(() => {
    paging.current = { ...paging.current, older: false, newer: false, window: paging.current.window + 1 };
  }, []);
  useEffect(() => {
    const kept = cache.peek(chat);
    setState((was) => (was.scope === scope ? was : { ...opening(kept), scope }));
    live.current = kept ?? null;
    if (sessionId === null) return undefined;
    let stop: (() => void) | null = null;
    let left = false;
    const follow = (tail: ChatTail | undefined) => {
      if (left) return;
      live.current = tail ?? null;
      if (tail !== undefined && kept === undefined) update(() => opening(tail));
      const after = tail === undefined ? undefined : resumeAfter(tail.items);
      // a stream that cannot resume past the kept tail opens on the chat's own: its first items replace what was kept
      let replaces = after === undefined;
      stop = followChat(socket, projectId, sessionId, after, {
        show: (deltas, caughtUp, ended) => {
          const replacing = replaces && deltas.length > 0;
          if (replacing) {
            replaces = false;
            replaceWindow();
          }
          const next = deltas.length === 0 ? live.current : advance(replacing ? null : live.current, deltas);
          live.current = next;
          if (next !== null && deltas.length > 0) cache.write(chat, next, !next.items.some((item) => item.streaming));
          update((was) => showLive(replacing ? reopened(was) : was, deltas, next, caughtUp, ended));
        },
      });
    };
    if (kept !== undefined || !cache.persists) follow(kept);
    else void cache.read(chat).then(follow, () => follow(undefined));
    return () => {
      left = true;
      stop?.();
      if (live.current !== null) cache.write(chat, live.current, true);
    };
  }, [socket, cache, projectId, sessionId, chat, scope, update, replaceWindow]);

  const page = useCallback(
    (way: 'older' | 'newer', input: { readonly before: number } | { readonly after: number }, put: (was: ChatStream, page: ChatDelta) => ChatStream) => {
      if (sessionId === null || paging.current[way]) return;
      const flight = paging.current;
      const window = flight.window;
      flight[way] = true;
      const loading = way === 'older' ? 'loadingOlder' : 'loadingNewer';
      update((was) => ({ ...was, [loading]: true }));
      // the way is free again before the page shows, so the list settling on it may read the next one at once
      const land = (change: (was: ChatStream) => ChatStream) => {
        if (paging.current !== flight || flight.window !== window) return;
        flight[way] = false;
        update(change);
      };
      socket.call('chat.transcript', { sessionId, ...input, limit: PAGE_ITEMS }, projectId).then(
        (read) => land((was) => ({ ...put(was, read), [loading]: false })),
        (failure: unknown) => land((was) => ({ ...was, [loading]: false, pageError: describeSurface(failure) })),
      );
    },
    [socket, projectId, sessionId, update],
  );
  const loadOlder = useCallback(() => {
    const first = now.current.items[0];
    if (now.current.hasMoreBefore && first !== undefined) page('older', { before: first.ordinal }, (was, read) => prepend(was, read, live.current));
  }, [page]);
  const loadNewer = useCallback(() => {
    const last = now.current.items.at(-1);
    if (!now.current.hasGapAfter || last === undefined) return;
    // the live tail reaches back into the window: nothing to read
    if ((live.current?.items[0]?.ordinal ?? Number.POSITIVE_INFINITY) <= last.ordinal) update((was) => joinLive(was, live.current));
    else page('newer', { after: last.ordinal }, (was, read) => append(was, read, live.current));
  }, [page, update]);
  const jumpToItem = useCallback(
    async (ordinal: number) => {
      if (sessionId === null) return;
      // every jump supersedes the one before, even one to a message already loaded
      replaceWindow();
      const window = paging.current.window;
      update((was) => ({ ...was, loadingOlder: false, loadingNewer: false }));
      if (now.current.items.some((item) => item.ordinal === ordinal)) return;
      const read = await socket.call('chat.transcript', { sessionId, around: ordinal, limit: PAGE_ITEMS }, projectId);
      if (paging.current.window === window) update((was) => around(was, read, live.current));
    },
    [socket, projectId, sessionId, update, replaceWindow],
  );
  const showLatest = useCallback(() => {
    if (!now.current.hasGapAfter) return;
    replaceWindow();
    update((was) => latest(was, live.current));
  }, [update, replaceWindow]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...shown, loadOlder, loadNewer, jumpToItem, showLatest, retry };
}

interface FollowListener {
  /** Deltas to show; `caughtUp` once the opening ones are all in, `ended` when the server ended the stream. */
  readonly show: (deltas: readonly ChatDelta[], caughtUp: boolean, ended?: string) => void;
}

/**
 * Follows chat `sessionId`'s stream: past ordinal `after` (where a kept tail resumes), or, without one, from the chat's
 * own tail. Catch-up pages are held until the last one arrives and shown in one render, never as a half-read chat.
 */
function followChat(socket: RelaySocket, projectId: string, sessionId: SessionId, after: number | undefined, listener: FollowListener): () => void {
  let held: ChatDelta[] | null = [];
  return socket.subscribeStream(
    { name: 'chat', projectId, sessionId, ...(after === undefined ? { tail: PAGE_ITEMS } : { after }) },
    {
      onChunks: (chunks) => {
        const deltas = chunks.flatMap((chunk) => (chunk.stream.name === 'chat' ? [chunk.stream.chunk] : []));
        if (held === null) return listener.show(deltas, true);
        held.push(...deltas);
        if (deltas.every((delta) => delta.more)) return undefined;
        const caughtUp = held;
        held = null;
        return listener.show(caughtUp, true);
      },
      onEnd: (message) => {
        const unshown = held ?? [];
        held = null;
        listener.show(unshown, false, message);
      },
    },
  );
}

/** What chat `sessionId`'s feed reads for its cards: a project file's URL, which files exist, a slice's plan and a cut-short tool output. */
export function feedReads(socket: RelaySocket, projectId: string, sessionId: SessionId | null): FeedReads {
  return {
    fileUrl: (path) => `/api/file/${encodeURIComponent(projectId)}/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`,
    filesExist: async (paths) => (await socket.call('chat.files', { op: 'exists', paths: [...paths] }, projectId)).files.map((file) => file.path),
    loadSlicePlan: async (sliceId) => (await socket.call('roadmap.item', { target: 'slice', sliceId }, projectId)).plan,
    loadItemBlob: async (itemId) => {
      if (sessionId === null) throw ownProblem('This chat has not started yet');
      return (await socket.call('chat.itemBlob', { sessionId, itemId }, projectId)).text;
    },
  };
}

/**
 * Chat `sessionId`'s handover brief as its card names it. Its item is the chat's first, read here when the feed does not
 * hold it: a short brief comes whole on the item, a long one from `blobs/`.
 */
export function handoverReference(socket: RelaySocket, projectId: string, sessionId: SessionId | null, incoming: ChatOpening['incoming']): HandoverReference | undefined {
  if (sessionId === null || incoming === undefined) return undefined;
  const load = async () => {
    const { items = [] } = await socket.call('chat.transcript', { sessionId, around: 1, limit: 2 }, projectId);
    const brief = items.find((item) => item.id === incoming.itemId);
    if (brief?.kind !== 'lead_handover') throw ownProblem('The handover brief was not found');
    return brief.text ?? feedReads(socket, projectId, sessionId).loadItemBlob(brief.id);
  };
  return { ...incoming, load };
}

/** A live agent session of Lead's work (a worker, a consult or a side chat), as the `chats` view lists it under `running`. */
export type RunningAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number];
const NONE_RUNNING: readonly RunningAgent[] = [];

/**
 * The agent whose transcript is open, kept as the `chats` view last listed it: synced to each newer listing while it is
 * listed, and once it drops off (`workers` `finish_run`, or a side chat or consult ending) left as it last stood, or marked ended
 * now if it was last listed running. Null while no transcript is open.
 */
export function useWatchedAgent(runningAgents: readonly RunningAgent[]) {
  const [watched, setWatched] = useState<RunningAgent | null>(null);
  if (watched !== null) {
    const listed = runningAgents.find((agent) => agent.sessionId === watched.sessionId);
    if (listed !== undefined && listed !== watched) setWatched(listed);
    else if (listed === undefined && watched.state === 'running') setWatched({ ...watched, state: 'done', endedAt: Date.now() });
  }
  const close = useCallback(() => setWatched(null), []);
  return { watched, open: setWatched, close };
}

/**
 * Which Lead chat is open: chosen (`listed` once the `chats` view has listed it), a new one not started yet (`new`), or,
 * before the list is read, `latest`.
 */
type Selection =
  | { readonly kind: 'latest' }
  | { readonly kind: 'chosen'; readonly sessionId: SessionId; readonly listed: boolean; readonly primary?: boolean }
  | { readonly kind: 'new' };

type LeadChatSummary = RpcOutput<'chat.list'>['chats'][number];
const NO_CHATS: readonly LeadChatSummary[] = [];

/** Where the owner lands when the open chat goes: the newest Lead chat (never an older primary one), else a new chat. */
function fallbackOf(leadChats: readonly LeadChatSummary[]): Selection {
  const home = leadChats[0];
  return home === undefined ? { kind: 'new' } : { kind: 'chosen', sessionId: home.sessionId, listed: true };
}

/** `selection` once the chat list has been read (the same object when it stands as it is). */
function reconciled(selection: Selection, leadChats: readonly LeadChatSummary[]): Selection {
  if (selection.kind === 'latest') {
    const newest = leadChats[0]?.sessionId;
    return newest === undefined ? { kind: 'new' } : { kind: 'chosen', sessionId: newest, listed: true };
  }
  if (selection.kind !== 'chosen') return selection;
  const found = leadChats.find((chat) => chat.sessionId === selection.sessionId);
  if (found !== undefined) {
    const primary = found.isPrimaryLead === true;
    return selection.listed && selection.primary === primary ? selection : { ...selection, listed: true, primary };
  }
  // the primary chat is never archived or deleted, so one gone from the list was handed over: it stays until asked where
  return !selection.listed || selection.primary === true ? selection : fallbackOf(leadChats);
}

/** The selection a tab starts on: the one it last had on this connection, else the chat whose handover it was following. */
function startingSelection(saved: Selection | undefined, projectId: string): Selection {
  if (saved !== undefined) return saved;
  const tracked = trackedHandover(projectId);
  return tracked === null ? { kind: 'latest' } : { kind: 'chosen', sessionId: tracked.sourceId, listed: true, primary: true };
}

/**
 * Moves the open selection, and what this tab holds for a chat, to the chat that took over from it. `read` is the Lead
 * chat list, null until it is first read.
 */
function useFollowHandover(
  socket: RelaySocket,
  projectId: string,
  selection: Selection,
  setSelection: Dispatch<SetStateAction<Selection>>,
  read: readonly LeadChatSummary[] | null,
): void {
  const leadChats = read ?? NO_CHATS;
  const opened = selection.kind === 'chosen' ? selection.sessionId : null;
  const summary = leadChats.find((chat) => chat.sessionId === opened);
  useTrackedHandover(projectId, opened, summary, read !== null && selection.kind !== 'latest');
  const leaving = read !== null && selection.kind === 'chosen' && selection.listed && summary === undefined ? selection.sessionId : null;
  const listing = useRef(leadChats);
  listing.current = leadChats;
  const follow = useCallback(
    (from: SessionId, successor: SessionId | null) => {
      if (successor !== null) carryOver(socket, projectId, from, successor);
      setSelection((now) => {
        // the owner picked another chat while this one was looked up
        if (now.kind !== 'chosen' || now.sessionId !== from) return now;
        if (successor === null) return fallbackOf(listing.current);
        return { kind: 'chosen', sessionId: successor, listed: listing.current.some((chat) => chat.sessionId === successor) };
      });
    },
    [socket, projectId, setSelection],
  );
  useHandoverLookup(socket, projectId, leaving, leadChats, follow);
  // a handover of a chat not open here still hands on what this tab held for it
  useEffect(() => {
    for (const chat of leadChats) {
      const from = chat.handover?.incoming?.from;
      if (from !== undefined && from !== opened) carryOver(socket, projectId, from, chat.sessionId);
    }
  }, [socket, projectId, leadChats, opened]);
}

function useRequestedChat(projectId: string, ready: boolean): SessionId | null {
  const location = useLocation();
  const requested = location.params.get('chat');
  const target = ready && requested !== null && isId('session', requested) ? requested : null;
  // Consume the shortcut so picking another chat locally doesn't leave a stale link.
  useEffect(() => {
    if (!ready || requested === null || location.settings) return;
    const params = new URLSearchParams(location.params);
    params.delete('chat');
    if (target === null) params.delete('at');
    navigate(projectHref(projectId, 'lead', Object.fromEntries(params)), { replace: true });
  }, [ready, requested, target, location, projectId]);
  return target;
}

/**
 * The open Lead chat. It starts as the newest one, pinned the moment the chat list is first read: a dropped
 * connection, or another Lead chat becoming newest, never swaps the chat being read. `known` is false until then.
 * Once listed, a chat that leaves the list (archived or deleted, here or by Lead) falls back to the newest Lead chat;
 * one not listed yet (just opened, or opened from the archive) is kept. A primary chat that leaves was handed over: it
 * stays open until the server names its successor, which then takes its place along with what this tab held for it.
 * `runningAgents` are the agent sessions live beside it, as the same view patch carries them.
 */
export function useLeadThread(projectId: string) {
  const socket = useTransport();
  const savedSelections = projectSelections(socket);
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  const leadChats = useMemo(() => (chats === null ? [] : chats.chats.filter((chat) => chat.role === 'lead')), [chats]);
  const runningAgents = chats?.running ?? NONE_RUNNING;
  const [selection, setSelection] = useState<Selection>(() => startingSelection(savedSelections.get(projectId), projectId));
  const target = useRequestedChat(projectId, chats !== null);
  const settled = chats === null ? selection : reconciled(selection, leadChats);
  if (target && (settled.kind !== 'chosen' || settled.sessionId !== target)) {
    // Archived chats are absent from the list. Open them as unlisted until chat.item arrives.
    setSelection({ kind: 'chosen', sessionId: target, listed: false });
  } else if (settled !== selection) setSelection(settled);
  useEffect(() => {
    if (selection.kind !== 'latest') savedSelections.set(projectId, selection);
  }, [savedSelections, projectId, selection]);
  const opened = selection.kind === 'chosen' ? selection.sessionId : null;
  /** The open chat was in the `chats` view when last read, which lists no archived chat. */
  const listed = selection.kind === 'chosen' && selection.listed;
  const summary = leadChats.find((chat) => chat.sessionId === opened);
  useFollowHandover(socket, projectId, selection, setSelection, chats === null ? null : leadChats);
  const select = useCallback((sessionId: SessionId) => setSelection({ kind: 'chosen', sessionId, listed: false }), []);
  const backToLead = () => {
    const current = leadChats.find((chat) => chat.isPrimaryLead) ?? leadChats[0];
    if (current === undefined) setSelection({ kind: 'new' });
    else select(current.sessionId);
  };
  const missing = useCallback(() => setSelection({ kind: 'latest' }), []);
  return { leadChats, runningAgents, opened, missing, known: selection.kind !== 'latest', listed, summary, select, backToLead };
}

/** Consume a message link only once its chat has been selected. */
export function useMessagePosition(projectId: string, screen: 'lead' | 'prototypes', ready: boolean, jump: (ordinal: number) => void) {
  const { params, settings } = useLocation();
  useEffect(() => {
    if (!ready || settings || !params.has('at')) return;
    if (screen === 'lead' && (params.has('chat') || params.has('run'))) return;
    const ordinal = Number(params.get('at'));
    if (Number.isSafeInteger(ordinal) && ordinal > 0) jump(ordinal);
    const rest = new URLSearchParams(params);
    rest.delete('at');
    navigate(projectHref(projectId, screen, Object.fromEntries(rest)), { replace: true });
  }, [params, settings, projectId, screen, ready, jump]);
}

/**
 * The route Lead runs on in the open chat, read from its saved options. `change` saves a route on the open chat in place
 * (a new model moves it, keeping its thread; the screen only calls it on a started chat once the owner presses Switch),
 * or, before a chat is opened, keeps it for the one the first message opens; if a save fails the saved route is read
 * back. A chat with nothing in it yet and no model shows the fallback route (the Lead default, else the first model
 * found), so a message can go at once.
 * The saved route is kept with the chat it was read for: until an opened chat's own route is read, it is not known,
 * so nothing is filled in or saved on it.
 */
export function useLeadRoute(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  started: boolean,
  providers: readonly Provider[],
  fail: (failure: unknown) => void,
) {
  const [kept, keep] = useState<{ readonly chat: SessionId | null; readonly route: LeadRoute }>({ chat: null, route: DEFAULT_ROUTE });
  const known = opened === null || kept.chat === opened;
  const saved = kept.chat === opened ? kept.route : DEFAULT_ROUTE;
  const fallback = useFallbackRoute(socket, providers);
  const route = known && !started && saved.model === '' && fallback !== null ? { ...saved, ...fallback } : saved;
  // the open chat's kept draft and context use, as `chat.item` read them on this visit to it: forgotten the moment the
  // chat changes, so coming back never shows what an earlier visit read
  const [opening, setOpening] = useState<{ readonly chat: SessionId | null; readonly read: ChatOpening | null }>({ chat: opened, read: null });
  if (opening.chat !== opened) setOpening({ chat: opened, read: null });
  // each visit to a chat: a read answered after its visit ended is not this visit's
  const visit = useRef(0);
  // Only the latest change, read or save may set the route: an earlier one's late answer describes a route no longer chosen.
  const latest = useRef(0);
  const read = useCallback(
    (sessionId: SessionId) => {
      const request = ++latest.current;
      const during = visit.current;
      socket.call('chat.item', { sessionId }, projectId).then(
        (item) => {
          if (during === visit.current) setOpening({ chat: sessionId, read: { draftText: item.draftText ?? '', draftRevision: item.draftRevision, context: item.context ?? null, threadUsage: item.threadUsage, archived: item.chat?.archivedAt != null, incoming: item.chat?.handover?.incoming } });
          if (request === latest.current) keep({ chat: sessionId, route: routeOf(item.options) });
        },
        (failure: unknown) => request === latest.current && fail(failure),
      );
    },
    [socket, projectId, fail],
  );
  // A chat opened is read; a new chat keeps the route it was started on.
  useEffect(() => {
    ++visit.current;
    if (opened === null) return undefined;
    read(opened);
    return () => void ++latest.current;
  }, [opened, read]);
  const change = (next: LeadRoute) => {
    if (!known) {
      fail(ownProblem("This chat's model has not loaded yet: pick again in a moment"));
      return;
    }
    const request = ++latest.current;
    keep({ chat: opened, route: next });
    if (opened === null) return;
    saveRoute(socket, projectId, opened, saved, next).catch((failure: unknown) => {
      fail(failure);
      if (request === latest.current) read(opened);
    });
  };
  /** Applies a route change the server has already made on the chat shown. */
  const update = useCallback((change: (route: LeadRoute) => LeadRoute) => keep((now) => ({ ...now, route: change(now.route) })), []);
  return {
    route,
    /** The open chat's saved draft and context use; null until it is read. */
    item: opening.chat === opened ? opening.read : null,
    retry: () => { if (opened !== null) read(opened); },
    update,
    change,
    /** Saves a filled-in route on the open chat before its first message, so it runs on what the picker showed. */
    settle: async (sessionId: SessionId) => {
      if (!known || sameRoute(saved, route)) return;
      const request = ++latest.current;
      await saveRoute(socket, projectId, sessionId, saved, route);
      if (request === latest.current) keep({ chat: sessionId, route });
    },
    /** Takes a chat just opened on `chosen` as already read, so its route shows while it is read back. */
    adopt: (sessionId: SessionId, chosen: LeadRoute) => keep({ chat: sessionId, route: chosen }),
  };
}

/** What `chat.item` says of an opened chat besides its route: the owner's unsent draft and how full its context is. */
interface ChatOpening {
  readonly draftText: string;
  readonly draftRevision: number | undefined;
  readonly context: ContextUse | null;
  readonly threadUsage: ThreadUsage | undefined;
  /** An archived chat is only read. */
  readonly archived: boolean;
  /** What it took over from the chat before it, when it was handed over to. */
  readonly incoming: NonNullable<LeadChatSummary['handover']>['incoming'];
}

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;

/** What Lead can run on as `subscription` offers it: its models, efforts and fast mode as its tool advertised them, and its quota in force. */
function providerOf(subscription: Subscription, now: number): Provider {
  const efforts = subscription.options.find((option) => option.category === 'thought_level')?.values ?? [];
  return {
    runner: subscription.id,
    providerKey: subscription.providerKey,
    label: subscription.label,
    models: subscription.models,
    reading: subscription.status === 'probing',
    usedPercent: effectiveUsagePercent(quotaWindowsFor(subscription.providerKey, subscription.quotaWindows), now),
    efforts: efforts.length > 0 ? efforts : STANDARD_EFFORTS,
    fast: subscription.options.some((option) => /fast|speed/i.test(option.id)),
    steer: subscription.capabilities.steer,
  };
}

/**
 * The subscriptions Lead can run on: every signed-in one, from the `subscriptions` view, so a probe, sign-in or usage
 * read anywhere shows at once. The server asks each tool what it offers; opening the picker asks again any that found
 * no models and is not being asked already.
 */
export function useProviders(socket: RelaySocket): { readonly providers: readonly Provider[]; readonly onOpenChange: (open: boolean) => void } {
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const providers = useMemo(() => {
    const now = Date.now();
    return (subscriptions ?? []).filter((subscription) => subscription.auth.signedIn).map((subscription) => providerOf(subscription, now));
  }, [subscriptions]);
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) return;
      for (const provider of providers) {
        // what a probe finds, or why it failed, comes back on the subscription itself through the view
        if (!provider.reading && provider.models.length === 0) socket.call('global.subscriptions.probe', { id: provider.runner }).catch(() => undefined);
      }
    },
    [socket, providers],
  );
  return { providers, onOpenChange };
}

/**
 * The route a chat with no model yet is filled with: the owner's Lead default (`leadDefault`, read once), else the
 * first model any provider lists; null while neither is known. Settings that cannot be read, or name no model, leave
 * the first model found in place: the chat still works, so nothing is reported.
 */
function useFallbackRoute(socket: RelaySocket, providers: readonly Provider[]): Partial<LeadRoute> | null {
  const [leadDefault, setLeadDefault] = useState<Partial<LeadRoute> | null>(null);
  useEffect(() => {
    let live = true;
    socket.call('global.settings.get', {}).then(
      ({ settings }) => {
        const slot = settings.leadDefault;
        if (live && slot != null && slot.model !== '') setLeadDefault({ runner: slot.runner, model: slot.model, ...(slot.effort === undefined ? {} : { effort: slot.effort }) });
      },
      () => undefined,
    );
    return () => void (live = false);
  }, [socket]);
  if (leadDefault !== null) return leadDefault;
  const first = providers.find((provider) => provider.models.length > 0);
  return first === undefined ? null : { runner: first.runner, model: first.models[0]?.id ?? '' };
}

/** No subscription, model or effort chosen yet: the chat runs on what the engine picks until one is. */
export const DEFAULT_ROUTE: LeadRoute = { runner: '', model: '', effort: 'medium' };

/** The route a chat's saved options name (`runner`, `model`, `effort`), with the default for what they leave out. */
function routeOf(options: Readonly<Record<string, string>>): LeadRoute {
  const runner = options['runner'];
  return {
    runner: isValidRunnerId(runner) ? runner : DEFAULT_ROUTE.runner,
    model: options['model'] ?? DEFAULT_ROUTE.model,
    effort: options['effort'] || DEFAULT_ROUTE.effort,
  };
}

/**
 * Saves a route change on a chat (the owner's click, never by itself) as one move of its runner, model and effort, so a
 * chat under way switches in place all at once. With no runner chosen yet there is nothing to move to: only its effort is kept.
 */
export async function saveRoute(socket: RelaySocket, projectId: string, sessionId: SessionId, from: LeadRoute, to: LeadRoute): Promise<void> {
  if (sameRoute(from, to)) return;
  if (to.runner === '') {
    await socket.call('chat.update', { set: 'option', sessionId, key: 'effort', value: to.effort }, projectId);
    return;
  }
  await socket.call('chat.update', { set: 'move', sessionId, runner: to.runner, ...(to.model === '' ? {} : { model: to.model }), effort: to.effort }, projectId);
}
