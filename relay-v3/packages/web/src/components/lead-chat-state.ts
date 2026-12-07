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
 * yet opened) a pick applies at once and is saved; if a save fails the saved route is read back. Such a chat with no
 * model yet shows the fallback route (the Lead default, else the first model found), so a message can go at once.
 * The saved route is kept with the chat it was read for: until an opened chat's own route is read, it is not known,
 * so nothing is filled in, applied or saved on it.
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
  const [staged, setStaged] = useState<LeadRoute | null>(null);
  // Only the latest change, read or save may set the route: an earlier one's late answer describes a route no longer chosen.
  const latest = useRef(0);
  const read = useCallback(
    (sessionId: SessionId) => {
      const request = ++latest.current;
      socket.call('chat.item', { sessionId }, projectId).then(
        (item) => request === latest.current && keep({ chat: sessionId, route: routeOf(item.options) }),
        (failure: unknown) => request === latest.current && fail(failure),
      );
    },
    [socket, projectId, fail],
  );
  // A chat opened is read; a new chat keeps the route it was started on.
  useEffect(() => {
    setStaged(null);
    if (opened === null) return undefined;
    read(opened);
    return () => void ++latest.current;
  }, [opened, read]);
  const change = (next: LeadRoute) => {
    if (opened !== null && (started || !known)) {
      setStaged(sameRoute(next, route) ? null : next);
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
    /** What the picker shows: the staged route, else the chat's own. */
    shown: staged ?? route,
    staged,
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
    discard: () => setStaged(null),
    /** Makes the staged route the one a fresh chat starts on. */
    startFresh: () => {
      if (staged !== null) keep({ chat: null, route: staged });
      setStaged(null);
    },
    /** Forgets the open chat's route, so a new chat starts on the fallback route. */
    reset: () => {
      ++latest.current;
      keep({ chat: null, route: DEFAULT_ROUTE });
      setStaged(null);
    },
  };
}

const sameRoute = (a: LeadRoute, b: LeadRoute): boolean => a.runner === b.runner && a.model === b.model && a.effort === b.effort;

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;

/** The name the owner knows each runner by, whatever its subscriptions are called. */
const RUNNER_LABELS: Readonly<Record<RunnerKind, string>> = { claude: 'Claude Code', agy: 'Antigravity', codex: 'Codex' };

type Subscription = { readonly id: string; readonly runner: RunnerKind; readonly signedIn: boolean; readonly usage: { readonly usedPercent: number; readonly resetsAt: number | null } | null };

/** The most of a quota used across a runner's windows still running; a window already reset says nothing about now. */
function highestActive(rows: readonly Subscription[], now: number): number | null {
  const active = rows.flatMap(({ usage }) => (usage === null || (usage.resetsAt !== null && usage.resetsAt <= now) ? [] : [usage.usedPercent]));
  return active.length === 0 ? null : Math.max(...active);
}

/**
 * The AI tools Lead can run on: one per runner with a signed-in subscription, named for the runner, since a chat moves
 * by runner and model (a second account adds no choice). Each runner's models are read once, as soon as it signs in;
 * opening the picker reads again any runner whose read failed or found none, unless one is under way.
 */
export function useProviders(socket: RelaySocket): { readonly providers: readonly Provider[]; readonly onOpenChange: (open: boolean) => void } {
  const view = useView(SUBSCRIPTIONS);
  const [models, setModels] = useState<Partial<Record<RunnerKind, readonly string[] | null>>>({});
  const seen = useRef(new Set<RunnerKind>());
  const reading = useRef(new Set<RunnerKind>());
  const subscriptions = view.status === 'ready' ? view.value.subscriptions : null;
  const runners = useMemo(() => {
    const byRunner = new Map<RunnerKind, Subscription[]>();
    for (const subscription of subscriptions ?? []) if (subscription.signedIn) byRunner.set(subscription.runner, [...(byRunner.get(subscription.runner) ?? []), subscription]);
    const now = Date.now();
    return [...byRunner].map(([runner, rows]) => ({ runner, probeId: rows[0]?.id ?? '', usedPercent: highestActive(rows, now) }));
  }, [subscriptions]);
  const probe = useCallback(
    (runner: RunnerKind, probeId: string) => {
      reading.current.add(runner);
      setModels((all) => ({ ...all, [runner]: null }));
      const found = (list: readonly string[]) => {
        reading.current.delete(runner);
        setModels((all) => ({ ...all, [runner]: list }));
      };
      socket.call('global.subscriptions.probe', { id: probeId }).then((answer) => found(answer.models), () => found([]));
    },
    [socket],
  );
  // A runner is read when it first signs in; one that signs out is forgotten, so signing in again reads it afresh.
  useEffect(() => {
    const present = new Set(runners.map(({ runner }) => runner));
    for (const runner of seen.current) if (!present.has(runner)) seen.current.delete(runner);
    for (const { runner, probeId } of runners) {
      if (seen.current.has(runner)) continue;
      seen.current.add(runner);
      probe(runner, probeId);
    }
  }, [runners, probe]);
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) return;
      for (const { runner, probeId } of runners) if (!reading.current.has(runner) && (models[runner]?.length ?? 0) === 0) probe(runner, probeId);
    },
    [runners, models, probe],
  );
  const providers = useMemo(
    () => runners.map(({ runner, usedPercent }) => ({ runner, label: RUNNER_LABELS[runner], models: models[runner] ?? null, usedPercent })),
    [runners, models],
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
  const first = providers.find((provider) => (provider.models?.length ?? 0) > 0);
  return first === undefined ? null : { runner: first.runner, model: first.models?.[0] ?? '' };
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
