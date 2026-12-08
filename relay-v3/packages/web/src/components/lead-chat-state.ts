import { effectiveUsagePercent, isValidRunnerId, quotaWindowsFor, type RpcOutput, type SessionId, type StreamDelta, type Subscription } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { mergeItems, type ChatItem, type TurnMeta } from './chat-exchanges';
import type { FeedReads } from './ChatFeed';
import type { ContextUse } from './ContextMeter';
import { sameRoute, STANDARD_EFFORTS, type LeadRoute, type Provider } from './ModelPicker';

/** An owner message waiting while Lead replies, out of the feed until it is taken. */
export type QueuedMessage = RpcOutput<'chat.queue'>['queued'][number];

interface ChatStream {
  readonly items: readonly ChatItem[];
  /** The chat's whole queue as the stream last carried it: steers first, then the rest oldest first. */
  readonly queued: readonly QueuedMessage[];
  /** Each turn's model, effort and telemetry, by turn id, as the stream last carried it: what that turn actually ran on. */
  readonly turns: ReadonlyMap<number, TurnMeta>;
  /** The catch-up items have all arrived, so an empty chat is empty, not loading. */
  readonly caughtUp: boolean;
  /** Why the stream ended (the server ended it), until `retry`. */
  readonly ended: string | null;
}

const START: ChatStream = { items: [], queued: [], turns: new Map(), caughtUp: false, ended: null };

/** How many chats' items are kept after their screen closes. */
const CACHED_CHATS = 8;
type Kept = Pick<ChatStream, 'items' | 'queued' | 'turns'>;
/**
 * The last caught-up items of the chats each connection read lately, newest last, so a chat opened again shows at once
 * where it was while its stream catches up behind it (catch-up items replace the kept ones by id, so nothing doubles).
 */
const caches = new WeakMap<RelaySocket, Map<string, Kept>>();

function cached(socket: RelaySocket, chat: string): ChatStream {
  const kept = caches.get(socket)?.get(chat);
  return kept === undefined ? START : { ...START, ...kept, caughtUp: true };
}

function remember(socket: RelaySocket, chat: string, { items, queued, turns }: ChatStream): void {
  let cache = caches.get(socket);
  if (cache === undefined) caches.set(socket, (cache = new Map()));
  cache.delete(chat);
  cache.set(chat, { items, queued, turns });
  if (cache.size > CACHED_CHATS) cache.delete(cache.keys().next().value as string);
}

type ChatDelta = Extract<StreamDelta['stream'], { name: 'chat' }>['chunk'];

/** The turns shown with each delta's `turnMeta` laid over them, by turn id; unchanged (the same map) when none carries any. */
function mergeTurns(shown: ReadonlyMap<number, TurnMeta>, deltas: readonly ChatDelta[]): ReadonlyMap<number, TurnMeta> {
  if (deltas.every((delta) => !delta.turnMeta?.length)) return shown;
  const merged = new Map(shown);
  for (const delta of deltas) for (const meta of delta.turnMeta ?? []) merged.set(meta.turnId, meta);
  return merged;
}

/**
 * Whether a kept item may still change: being written, a question still open, a proposal still pending, a tool call
 * still running, a model switch whose context is not handed over yet.
 */
const mayChange = (item: ChatItem): boolean =>
  item.streaming ||
  (item.kind === 'question' && item.state === 'open') ||
  (item.kind === 'notice' && item.state === 'pending') ||
  (item.kind === 'tool_call' && item.state === 'running') ||
  (item.kind === 'model_switch' && item.status === 'pending');

/**
 * Where a kept chat's stream resumes: past its furthest item, but just before the earliest one that may still change,
 * since the server resends only items past `after`. Nothing kept, or the very first item still changing, reads the whole chat.
 */
function resumeAfter(items: readonly ChatItem[]): number | undefined {
  let after = items.at(-1)?.ordinal;
  if (after === undefined) return undefined;
  for (const item of items) if (mayChange(item)) after = Math.min(after, item.ordinal - 1);
  return after < 0 ? undefined : after;
}

/**
 * One chat's structured items from its scoped `chat` stream, once a frame: catch-up first, then each item as it is
 * written or revised (text streaming in added as it comes), each turn's `turnMeta` as it changes, and its queue whenever a chunk carries it. They are kept with the chat they belong to, so a newly opened chat never shows the last one's.
 * A chat read before starts from its kept items, already caught up.
 */
export function useChatItems(socket: RelaySocket, projectId: string, sessionId: SessionId | null): ChatStream & { readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const chat = `${projectId}/${sessionId}`;
  const scope = `${chat}/${attempt}`;
  const [state, setState] = useState<ChatStream & { readonly scope: string }>(() => ({ ...cached(socket, chat), scope }));
  useEffect(() => {
    const start = cached(socket, chat);
    setState((now) => (now.scope === scope ? now : { ...start, scope }));
    if (sessionId === null) return undefined;
    const update = (change: (now: ChatStream) => ChatStream) => setState((now) => (now.scope === scope ? { ...change(now), scope } : now));
    const show = (deltas: readonly ChatDelta[], caughtUp: boolean, ended?: string) => {
      // each chunk that carries the queue carries all of it, so the last one is the queue as it now is
      const queued = deltas.findLast((delta) => delta.queued !== undefined)?.queued;
      update((now) => ({ ...now, items: mergeItems(now.items, deltas), turns: mergeTurns(now.turns, deltas), queued: queued ?? now.queued, caughtUp: now.caughtUp || caughtUp, ended: ended ?? now.ended }));
    };
    // Catch-up pages are held until the last one arrives and shown in one render, never as a half-read chat.
    let held: ChatDelta[] | null = [];
    const after = resumeAfter(start.items);
    return socket.subscribeStream(
      { name: 'chat', projectId, sessionId, ...(after === undefined ? {} : { after }) },
      {
        onChunks: (chunks) => {
          const deltas = chunks.flatMap((chunk) => (chunk.stream.name === 'chat' ? [chunk.stream.chunk] : []));
          if (held === null) return show(deltas, true);
          held.push(...deltas);
          if (deltas.every((delta) => delta.more)) return undefined;
          const caughtUp = held;
          held = null;
          return show(caughtUp, true);
        },
        onEnd: (message) => {
          const unshown = held ?? [];
          held = null;
          show(unshown, false, message);
        },
      },
    );
  }, [socket, projectId, sessionId, chat, scope]);
  useEffect(() => {
    if (sessionId !== null && state.scope === scope && state.caughtUp) remember(socket, chat, state);
  }, [socket, sessionId, chat, scope, state]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...(state.scope === scope ? state : cached(socket, chat)), retry };
}

/** What any chat feed reads for its cards: a project file's URL, which files exist, and a slice's plan. */
export function feedReads(socket: RelaySocket, projectId: string): FeedReads {
  return {
    fileUrl: (path) => `/api/file/${encodeURIComponent(projectId)}/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`,
    filesExist: async (paths) => (await socket.call('chat.files', { op: 'exists', paths: [...paths] }, projectId)).files.map((file) => file.path),
    loadSlicePlan: async (sliceId) => (await socket.call('roadmap.item', { target: 'slice', sliceId }, projectId)).plan,
  };
}

/** A live agent session of Lead's work (a worker, a consult or a side chat), as the `chats` view lists it under `running`. */
export type RunningAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number];
const NONE_RUNNING: readonly RunningAgent[] = [];

/**
 * The agent whose transcript is open, kept as the `chats` view last listed it: synced to each newer listing while it is
 * listed, and once it drops off (`run_finish`, or a side chat or consult ending) left as it last stood, or marked ended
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

/** Which Lead chat is open: chosen from history, a new one not started yet (`new`), or, before the list is read, `latest`. */
type Selection = { readonly kind: 'latest' } | { readonly kind: 'chosen'; readonly sessionId: SessionId } | { readonly kind: 'new' };

/**
 * The open Lead chat. It starts as the newest one, pinned the moment the chat list is first read: a dropped
 * connection, or another Lead chat becoming newest, never swaps the chat being read. `known` is false until then.
 * `runningAgents` are the agent sessions live beside it, as the same view patch carries them.
 */
export function useLeadThread(projectId: string) {
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  const leadChats = useMemo(() => (chats === null ? [] : chats.chats.filter((chat) => chat.role === 'lead')), [chats]);
  const runningAgents = chats?.running ?? NONE_RUNNING;
  const [selection, setSelection] = useState<Selection>({ kind: 'latest' });
  if (selection.kind === 'latest' && chats !== null) {
    const newest = leadChats[0]?.sessionId;
    setSelection(newest === undefined ? { kind: 'new' } : { kind: 'chosen', sessionId: newest });
  }
  const opened = selection.kind === 'chosen' ? selection.sessionId : null;
  const summary = leadChats.find((chat) => chat.sessionId === opened);
  const select = useCallback((sessionId: SessionId) => setSelection({ kind: 'chosen', sessionId }), []);
  const startNew = useCallback(() => setSelection({ kind: 'new' }), []);
  const title = summary?.title || (opened === null ? 'New chat' : 'Lead');
  return { leadChats, runningAgents, opened, known: selection.kind !== 'latest', summary, title, select, startNew };
}

/** What still waits on the owner, from the `needs` view, and their ids (the decisions still open); null until it is first read. */
export function useNeeds(projectId: string) {
  const needs = useLastReady(useView({ name: 'needs', projectId }));
  const ids = useMemo(() => (needs === null ? null : new Set(needs.needs.map((need) => need.id))), [needs]);
  return { list: needs?.needs ?? null, ids };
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
  const saved = known ? kept.route : DEFAULT_ROUTE;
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
          if (during === visit.current) setOpening({ chat: sessionId, read: { draftText: item.draftText ?? '', context: item.context ?? null } });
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
      fail(new Error("This chat's model has not loaded yet: pick again in a moment"));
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
    /** Forgets the open chat's route, so a new chat starts on the fallback route. */
    reset: () => {
      ++latest.current;
      keep({ chat: null, route: DEFAULT_ROUTE });
    },
  };
}

/** What `chat.item` says of an opened chat besides its route: the owner's unsent draft and how full its context is. */
interface ChatOpening {
  readonly draftText: string;
  readonly context: ContextUse | null;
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
