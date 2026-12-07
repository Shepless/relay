import { EFFORTS, RUNNERS, type RunnerKind, type SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import type { ChatTurn } from './ChatFeed';
import { cacheCueFor, type LeadRoute, type Provider } from './ModelPicker';

/**
 * A view's last value read: a dropped connection marks every view `error`, then `loading` until its first patch, and
 * what the screen shows must not blank out meanwhile. Null until the view has been read once.
 */
function useLastReady<V>(entry: { readonly status: string; readonly value?: V }): V | null {
  const [last, setLast] = useState<V | null>(null);
  const now = entry.status === 'ready' ? (entry.value ?? null) : null;
  if (now !== null && now !== last) setLast(now);
  return now ?? last;
}

/**
 * Adds a delta's turns to those shown: a new turn goes on the end, one already shown (revised while it streams) is
 * replaced where it is. Turns arrive in id order, so only a revision looks back, and only from the end.
 */
function mergeTurns(shown: readonly ChatTurn[], incoming: readonly ChatTurn[]): readonly ChatTurn[] {
  if (incoming.length === 0) return shown;
  const merged = [...shown];
  for (const turn of incoming) {
    const lastId = merged.at(-1)?.id ?? -1;
    if (turn.id > lastId) {
      merged.push(turn);
      continue;
    }
    const at = merged.findLastIndex((each) => each.id === turn.id);
    if (at !== -1) merged[at] = turn;
  }
  return merged;
}

interface ChatStream {
  readonly turns: readonly ChatTurn[];
  /** The catch-up turns have all arrived, so an empty chat is empty, not loading. */
  readonly caughtUp: boolean;
  /** Why the stream ended (the server ended it), until `retry`. */
  readonly ended: string | null;
}

const START: ChatStream = { turns: [], caughtUp: false, ended: null };

/**
 * One chat's turns from its scoped `chat` stream, once a frame: catch-up first, then each turn as it comes. The turns
 * are kept with the chat they belong to, so a newly opened chat never shows the last one's turns for a render.
 */
export function useChatTurns(socket: RelaySocket, projectId: string, sessionId: SessionId | null): ChatStream & { readonly retry: () => void } {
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
          const incoming = deltas.flatMap((delta) => delta.turns);
          const caughtUp = deltas.some((delta) => !delta.more);
          update((now) => ({ ...now, turns: mergeTurns(now.turns, incoming), caughtUp: now.caughtUp || caughtUp }));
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
  return { leadChats, opened, known: selection.kind !== 'latest', summary, title, select, startNew };
}

/** The ids of the decisions still waiting on the owner, from the `needs` view; null until it is first read. */
export function useOpenNeeds(projectId: string): ReadonlySet<string> | null {
  const needs = useLastReady(useView({ name: 'needs', projectId }));
  return useMemo(() => (needs === null ? null : new Set(needs.needs.map((need) => need.id))), [needs]);
}

/**
 * The route Lead runs on in the open chat, read from its saved options. A change shows at once and is saved on the
 * chat; if a save fails the saved route is read back. The prompt-cache cue is derived, never stored: mid-thread, it
 * is what differs between the route the thread last sent on and the route now chosen.
 */
export function useLeadRoute(socket: RelaySocket, projectId: string, opened: SessionId | null, midThread: boolean, fail: (failure: unknown) => void) {
  const [route, setRoute] = useState<LeadRoute>(DEFAULT_ROUTE);
  const [sentOn, setSentOn] = useState<LeadRoute | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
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
  useEffect(() => {
    setRoute(DEFAULT_ROUTE);
    setSentOn(null);
    if (opened === null) return undefined;
    read(opened, (saved) => {
      setRoute(saved);
      setSentOn(saved);
    });
    return () => void ++latest.current;
  }, [opened, read]);
  const change = (next: LeadRoute) => {
    const request = ++latest.current;
    setRoute(next);
    if (opened === null) return;
    saveRoute(socket, projectId, opened, route, next).catch((failure: unknown) => {
      fail(failure);
      if (request === latest.current) read(opened, setRoute);
    });
  };
  const cue = midThread && sentOn !== null ? cacheCueFor(sentOn, route) : null;
  return {
    route,
    setRoute,
    cue: cue === dismissed ? null : cue,
    change,
    dismissCue: () => setDismissed(cue),
    /** A message went out on the route now chosen: the cache is now built on it. */
    sent: () => setSentOn(route),
  };
}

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
    const byRunner = new Map<RunnerKind, { readonly id: string; readonly runner: RunnerKind; readonly label: string }>();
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
  const providers = useMemo(() => firsts.map(({ runner, label }) => ({ runner, label, models: models[runner] ?? null })), [firsts, models]);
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
