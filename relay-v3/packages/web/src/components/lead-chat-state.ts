import { EFFORTS, RUNNERS, type RunnerKind, type SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { mergeItems, type ChatItem } from './chat-exchanges';
import type { LeadRoute, Provider } from './ModelPicker';

interface ChatStream {
  readonly items: readonly ChatItem[];
  /** The catch-up items have all arrived, so an empty chat is empty, not loading. */
  readonly caughtUp: boolean;
  /** Why the stream ended (the server ended it), until `retry`. */
  readonly ended: string | null;
}

const START: ChatStream = { items: [], caughtUp: false, ended: null };

/**
 * One chat's structured items from its scoped `chat` stream, once a frame: catch-up first, then each item as it is
 * written or revised. They are kept with the chat they belong to, so a newly opened chat never shows the last one's.
 */
export function useChatItems(socket: RelaySocket, projectId: string, sessionId: SessionId | null): ChatStream & { readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const scope = `${projectId}/${sessionId}/${attempt}`;
  const [state, setState] = useState<ChatStream & { readonly scope: string }>({ ...START, scope });
  useEffect(() => {
    setState({ ...START, scope });
    if (sessionId === null) return undefined;
    const update = (change: (now: ChatStream) => ChatStream) => setState((now) => (now.scope === scope ? { ...change(now), scope } : now));
    return socket.subscribeStream(
      { name: 'chat', projectId, sessionId },
      {
        onChunks: (chunks) => {
          const deltas = chunks.flatMap((chunk) => (chunk.stream.name === 'chat' ? [chunk.stream.chunk] : []));
          const incoming = deltas.flatMap((delta) => delta.items ?? []);
          const caughtUp = deltas.some((delta) => !delta.more);
          update((now) => ({ ...now, items: mergeItems(now.items, incoming), caughtUp: now.caughtUp || caughtUp }));
        },
        onEnd: (message) => update((now) => ({ ...now, ended: message })),
      },
    );
  }, [socket, projectId, sessionId, scope]);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...(state.scope === scope ? state : START), retry };
}

/** Which Lead chat is open: chosen from history, a new one not started yet (`new`), or, before the list is read, `latest`. */
type Selection = { readonly kind: 'latest' } | { readonly kind: 'chosen'; readonly sessionId: SessionId } | { readonly kind: 'new' };

/**
 * The open Lead chat. It starts as the newest one, pinned the moment the chat list is first read: a dropped
 * connection, or another Lead chat becoming newest, never swaps the chat being read. `known` is false until then.
 */
export function useLeadThread(projectId: string) {
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  const leadChats = useMemo(() => (chats === null ? [] : chats.chats.filter((chat) => chat.role === 'lead')), [chats]);
  const sideChats = useMemo(() => (chats === null ? [] : chats.chats.filter((chat) => chat.role !== 'lead')), [chats]);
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
  return { leadChats, sideChats, opened, known: selection.kind !== 'latest', summary, title, select, startNew };
}

/** What still waits on the owner, from the `needs` view, and their ids (the decisions still open); null until it is first read. */
export function useNeeds(projectId: string) {
  const needs = useLastReady(useView({ name: 'needs', projectId }));
  const ids = useMemo(() => (needs === null ? null : new Set(needs.needs.map((need) => need.id))), [needs]);
  return { list: needs?.needs ?? null, ids };
}

/**
 * The route Lead runs on in the open chat, read from its saved options, and a route the owner has picked but not yet
 * applied. A chat that has started never changes model or effort under its own thread: a pick is only staged, and
 * applied by `startFresh`, which the screen pairs with opening a new chat. On a chat with nothing in it yet (or one not
 * yet opened) a pick applies at once and is saved; if a save fails the saved route is read back.
 */
export function useLeadRoute(socket: RelaySocket, projectId: string, opened: SessionId | null, started: boolean, fail: (failure: unknown) => void) {
  const [route, setRoute] = useState<LeadRoute>(DEFAULT_ROUTE);
  const [staged, setStaged] = useState<LeadRoute | null>(null);
  // Only the latest change or read may set the route: an earlier one's late answer describes a route no longer chosen.
  const latest = useRef(0);
  const read = useCallback(
    (sessionId: SessionId, then: (saved: LeadRoute) => void) => {
      const request = ++latest.current;
      socket.call('chat.item', { sessionId }, projectId).then(
        (item) => request === latest.current && then(routeOf(item.options)),
        (failure: unknown) => request === latest.current && fail(failure),
      );
    },
    [socket, projectId, fail],
  );
  // A chat opened is read; a new chat keeps the route it was started on.
  useEffect(() => {
    setStaged(null);
    if (opened === null) return undefined;
    read(opened, setRoute);
    return () => void ++latest.current;
  }, [opened, read]);
  const change = (next: LeadRoute) => {
    if (opened !== null && started) {
      setStaged(sameRoute(next, route) ? null : next);
      return;
    }
    const request = ++latest.current;
    setRoute(next);
    if (opened === null) return;
    saveRoute(socket, projectId, opened, route, next).catch((failure: unknown) => {
      fail(failure);
      if (request === latest.current) read(opened, setRoute);
    });
  };
  return {
    route,
    /** What the picker shows: the staged route, else the chat's own. */
    shown: staged ?? route,
    staged,
    setRoute,
    change,
    discard: () => setStaged(null),
    /** Makes the staged route the one a fresh chat starts on. */
    startFresh: () => {
      if (staged !== null) setRoute(staged);
      setStaged(null);
    },
  };
}

const sameRoute = (a: LeadRoute, b: LeadRoute): boolean => a.runner === b.runner && a.model === b.model && a.effort === b.effort;

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;

/**
 * The AI tools Lead can run on: one per runner with a signed-in subscription, since a chat moves by runner and model
 * (a second account of one runner adds no choice). Each runner's models are read while the picker is open, once; a
 * failed read is forgotten, so opening the picker again retries it.
 */
export function useProviders(socket: RelaySocket): { readonly providers: readonly Provider[]; readonly setReading: (open: boolean) => void } {
  const view = useView(SUBSCRIPTIONS);
  const [reading, setReading] = useState(false);
  const [models, setModels] = useState<Partial<Record<RunnerKind, readonly string[] | null>>>({});
  const asked = useRef(new Set<RunnerKind>());
  const subscriptions = view.status === 'ready' ? view.value.subscriptions : null;
  const firsts = useMemo(() => {
    const byRunner = new Map<RunnerKind, { readonly id: string; readonly runner: RunnerKind; readonly label: string; readonly usage: { readonly usedPercent: number } | null }>();
    for (const subscription of subscriptions ?? []) if (subscription.signedIn && !byRunner.has(subscription.runner)) byRunner.set(subscription.runner, subscription);
    return [...byRunner.values()];
  }, [subscriptions]);
  useEffect(() => {
    if (!reading) return;
    for (const { id, runner } of firsts) {
      if (asked.current.has(runner)) continue;
      asked.current.add(runner);
      setModels((all) => ({ ...all, [runner]: null }));
      socket.call('global.subscriptions.probe', { id }).then(
        (answer) => setModels((all) => ({ ...all, [runner]: answer.models })),
        () => {
          asked.current.delete(runner);
          setModels((all) => ({ ...all, [runner]: [] }));
        },
      );
    }
  }, [socket, reading, firsts]);
  const providers = useMemo(
    () => firsts.map(({ runner, label, usage }) => ({ runner, label, models: models[runner] ?? null, usedPercent: usage?.usedPercent ?? null })),
    [firsts, models],
  );
  return { providers, setReading };
}

export const DEFAULT_ROUTE: LeadRoute = { runner: 'claude', model: '', effort: 'medium' };

/** The route a chat's saved options name (`runner`, `model`, `effort`), with the default for what they leave out. */
function routeOf(options: Readonly<Record<string, string>>): LeadRoute {
  const effort = EFFORTS.find((known) => known === options['effort']) ?? DEFAULT_ROUTE.effort;
  const runner = RUNNERS.find((known) => known === options['runner']) ?? DEFAULT_ROUTE.runner;
  return { runner, model: options['model'] ?? DEFAULT_ROUTE.model, effort };
}

/** Saves a route change on a chat: a new runner or model moves the chat (the owner's click, never by itself); a new effort is its option. */
export async function saveRoute(socket: RelaySocket, projectId: string, sessionId: SessionId, from: LeadRoute, to: LeadRoute): Promise<void> {
  if (from.runner !== to.runner || from.model !== to.model) {
    await socket.call('chat.update', { set: 'move', sessionId, runner: to.runner, ...(to.model === '' ? {} : { model: to.model }) }, projectId);
  }
  if (from.effort !== to.effort) await socket.call('chat.update', { set: 'option', sessionId, key: 'effort', value: to.effort }, projectId);
}
