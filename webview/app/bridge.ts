import type { ChangeEvent, StreamDelta, RuntimeParams, RuntimeRequestName, RuntimeResponse } from '../../src/shared/contracts/runtimeApi';
import { hostToWebviewSchema, type HostRequestName, type UpdateTopic, type WebviewToHost, type hostRequests } from '../../src/shared/contracts/webviewProtocol';
import type { Question } from '../../src/shared/contracts/dialogs';
import { applyPatch, sameValue } from '../../src/shared/patch';
import { validate } from '../../src/shared/validate';
import type { z } from 'zod';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

export type HostResult<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['result']>;
type HostParams<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['params']>;
type Failure = { ok: false; error: { code: string; issues: string[] } };

/** The webview's one line to the host: requests out, answers and change events in. */
export interface Bridge {
  request<K extends RuntimeRequestName>(name: K, params: RuntimeParams<K>): Promise<RuntimeResponse<K>>;
  host<K extends HostRequestName>(name: K, params: HostParams<K>): Promise<{ ok: true; value: HostResult<K> } | Failure>;
  onChanges(listener: (events: ChangeEvent[]) => void): () => void;
  /** The words a reply or a thought grew by, the moment they arrived (the app only: elsewhere a chat follows the store). */
  onStream?(listener: (delta: StreamDelta) => void): () => void;
  /** Called when something a screen shows changed: one topic, or any of several. */
  on(topics: UpdateTopic | UpdateTopic[], listener: () => void): () => void;
  /** Called when the file a Viewer shows changed. */
  onRefresh(listener: () => void): () => void;
  /** Called when the host asks this view to show a chat. */
  onShow(listener: (sessionId: string) => void): () => void;
  /** Called when the host asks this view to show a file (an agent has something for the owner to look at, or the owner opened one directly). */
  onShowFile(listener: (path: string, sessionId?: string, open?: boolean) => void): () => void;
  /** Called when the host asks this view to open a section directly (Git or Settings). */
  onShowSection?(listener: (section: 'git' | 'settings') => void): () => void;
  /** Closes this bridge's port when it is a cross-project line no longer shown. */
  close?(): void;
  /** Clears cached views and in-flight requests when switching projects in-place over a persistent WebSocket. */
  reset?(): void;
  /** Returns the last-known snapshot for a view synchronously (stale-while-revalidate on tab switch). */
  peekView?(view: string): unknown;
  /** Monotonic counter bumped on `reset()` so per-bridge UI caches invalidate cleanly across project switches. */
  readonly resetEpoch?: number;
  /**
   * Watches a view the host keeps current (src/runtime/views/ViewHub.ts): `listener` is called with its value now
   * (when it is already here) and each time it changes. One watch per view however many screens show it.
   */
  watchView(view: string, listener: (value: unknown) => void): () => void;
  /**
   * Lays what an action is expected to do over a view, at once, before the host has done it (A.6). `settle(true)`
   * once the host said yes: the layer goes when the view next arrives from the host (it then shows the real thing),
   * or after a few seconds. `settle(false)`: it did not happen, and the layer goes now.
   */
  layer(view: string, apply: (value: any) => unknown, shown?: (value: any) => boolean): { settle(kept: boolean): void };
  /** Called when the app asks this view to open a slice's page (a notification about it was clicked). */
  onShowSlice(listener: (specPath: string) => void): () => void;
  /** Something the engine says as a toast (an agent about to start an installed app). */
  onSay(listener: (text: string) => void): () => void;
  /** Called when the app asks the owner something in its own dialog (only the app does: VS Code uses its own). */
  onAsk(listener: (id: number, question: Question) => void): () => void;
  /** Called when a question is no longer asked (it was answered in another window): its dialog closes. */
  onSettled(listener: (id: number) => void): () => void;
  /** The owner's answer to a question: null when they cancelled. */
  answer(id: number, value: boolean | string | number | null): void;
  /** The chat this view was showing before it was last hidden or reloaded, if any. */
  readonly remembered: string | undefined;
  /** Tells the host which session this view shows now, and remembers it for when the window reopens. */
  showing(sessionId: string): void;
  /** Notes in Relay's Health that a press on this screen was slow to show what it did (the screen and how long only). */
  slow(route: string, ms: number): void;
  /**
   * A place that shows the AI tools' models was opened: the engine reads them when its last reading is old
   * (src/app/engine/readings.ts). Only Subscriptions, the Agents page and a chat's picker say it (`useWantModels`).
   */
  wantModels?(): void;
  /** Notes in Relay's log that something on this screen broke (no content: see failures.tsx). */
  failed(facts: { route: string; kind: string; where: string; fingerprint: string; fatal: boolean }): void;
}

/** What the Relay app's window offers in place of VS Code's API (src/app/main/preload.ts), or one project's line. */
export interface RelayAppApi {
  postMessage(message: unknown): void;
  onMessage(handler: (data: unknown) => void): void;
  getState(): unknown;
  setState(state: unknown): void;
  close?(): void;
}

/** The line to the engine: the window's own, or (Home across every project) one project's (webview/app/projects.ts). */
export function connect(line?: RelayAppApi): Bridge {
  // (in the Relay app there is no VS Code: the window talks to the engine over the port the app gives it)
  const app = line ?? (window as unknown as { relayApp?: RelayAppApi }).relayApp;
  const vscode = app ?? acquireVsCodeApi();
  const waiting = new Map<number, { resolve: (response: unknown) => void; reject: (error: Error) => void }>();
  const listeners = new Set<(events: ChangeEvent[]) => void>();
  const streamListeners = new Set<(delta: StreamDelta) => void>();
  const topicListeners = new Set<{ topics: ReadonlySet<UpdateTopic>; listener: () => void }>();
  const refreshListeners = new Set<() => void>();
  const showListeners = new Set<(sessionId: string) => void>();
  const showFileListeners = new Set<(path: string, sessionId?: string, open?: boolean) => void>();
  const showSectionListeners = new Set<(section: 'git' | 'settings') => void>();
  const askListeners = new Set<(id: number, question: Question) => void>();
  const sliceListeners = new Set<(specPath: string) => void>();
  const sayListeners = new Set<(text: string) => void>();
  const settledListeners = new Set<(id: number) => void>();
  /** Sessions currently read or shown over this bridge, so a WebSocket reconnect refreshes their transcripts. */
  const knownSessions = new Set<string>();
  const rememberSession = (sessionId: string) => {
    knownSessions.delete(sessionId);
    knownSessions.add(sessionId);
    if (knownSessions.size > 20) {
      const oldest = knownSessions.values().next().value;
      if (oldest) {
        knownSessions.delete(oldest);
      }
    }
  };
  let closed = false;
  let resetEpoch = 0;
  /** Each view watched: the copy here, its version, and who shows it. */
  const watchedViews = new Map<string, { value: unknown; version: number; listeners: Set<(value: unknown) => void>; layers: { apply(value: unknown): unknown; shown?(value: unknown): boolean; done?: boolean }[] }>();
  /** Last-known snapshots of recently unwatched views for 0 ms stale-while-revalidate tab switches. */
  const staleViews = new Map<string, unknown>();
  /** What the screens are shown: the view, with what actions are expected to do laid over it. */
  const shownOf = (watched: { value: unknown; layers: { apply(value: unknown): unknown }[] }) => watched.layers.reduce((value, layer) => (value === undefined ? value : layer.apply(value)), watched.value);
  const tellView = (watched: { value: unknown; listeners: Set<(value: unknown) => void>; layers: { apply(value: unknown): unknown }[] }) => {
    const shown = shownOf(watched);
    for (const listener of [...watched.listeners]) {
      listener(shown);
    }
  };
  let next = 1;
  const post = (message: WebviewToHost) => {
    if (!closed) {
      vscode.postMessage(message);
    }
  };

  const applyView = (view: string, version: number, value: unknown, patch: { path: (string | number)[]; value?: unknown; remove?: true }[] | undefined) => {
    const watched = watchedViews.get(view);
    if (!watched) {
      return;
    }
    if (patch) {
      // (a change that does not follow from the copy here: a message was missed, so the whole view is asked for again)
      if (watched.version !== version - 1 || watched.value === undefined) {
        post({ type: 'watch', view });
        return;
      }
      watched.value = applyPatch(watched.value, patch);
    } else {
      watched.value = value;
    }
    watched.version = version;
    // (a layer whose action the host has done goes once the view itself shows what it did: whichever version that
    // is. One made before the action, arriving after the answer, does not take it away early)
    const real = watched.value;
    watched.layers = watched.layers.filter((layer) => !layer.done || !(layer.shown ? layer.shown(real) : sameValue(layer.apply(real), real)));
    tellView(watched);
  };

  const receive = (data: unknown) => {
    if (closed || !data || typeof data !== 'object') {
      return;
    }
    const raw = data as Record<string, unknown>;
    // Fast-path structural validation for high-frequency streaming and view messages (avoids Zod parsing per token)
    if (raw.type === 'stream') {
      const delta = raw.delta as Record<string, unknown> | undefined;
      if (
        delta &&
        typeof delta === 'object' &&
        typeof delta.sessionId === 'string' &&
        typeof delta.itemId === 'string' &&
        (delta.kind === 'assistant_message' || delta.kind === 'reasoning') &&
        typeof delta.text === 'string' &&
        (delta.replace === undefined || typeof delta.replace === 'boolean')
      ) {
        for (const listener of [...streamListeners]) {
          listener(delta as unknown as StreamDelta);
        }
      }
      return;
    }
    if (raw.type === 'view') {
      if (typeof raw.view === 'string' && raw.view.length > 0 && typeof raw.version === 'number' && Number.isInteger(raw.version) && (raw.patch === undefined || Array.isArray(raw.patch))) {
        applyView(raw.view, raw.version, raw.value, raw.patch as { path: (string | number)[]; value?: unknown; remove?: true }[] | undefined);
      }
      return;
    }
    if (raw.type === 'response') {
      // Fast-path RPC responses (e.g. 3,000-item session.transcript) to avoid expensive synchronous Zod tree traversal
      if (typeof raw.id === 'number' && Number.isInteger(raw.id) && raw.response && typeof raw.response === 'object') {
        waiting.get(raw.id)?.resolve(raw.response);
        waiting.delete(raw.id);
      }
      return;
    }
    if (raw.type === 'showSection') {
      if (raw.section === 'git' || raw.section === 'settings') {
        for (const listener of [...showSectionListeners]) {
          listener(raw.section);
        }
      }
      return;
    }
    if (raw.type === 'reconnected') {
      // Transport reconnected after sleep/drop: nudge open chats, workers, queries & viewers to re-read missed updates
      const events: ChangeEvent[] = [
        { table: 'dispatches', op: 'update', id: 'reconnect' },
        { table: 'runs', op: 'update', id: 'reconnect' },
        { table: 'product_runs', op: 'update', id: 'reconnect' },
        ...[...knownSessions].map((sid): ChangeEvent => ({ table: 'sessions', op: 'update', id: sid, sessionId: sid })),
      ];
      for (const listener of [...listeners]) {
        listener(events);
      }
      for (const listener of [...refreshListeners]) {
        listener();
      }
      for (const entry of [...topicListeners]) {
        entry.listener();
      }
      return;
    }
    // Checked like any other message that crosses a boundary
    const message = validate(hostToWebviewSchema, data);
    if (!message.ok) {
      return;
    }
    if (message.value.type === 'response') {
      waiting.get(message.value.id)?.resolve(message.value.response);
      waiting.delete(message.value.id);
    } else if (message.value.type === 'topic') {
      const topic = message.value.topic;
      for (const entry of [...topicListeners].filter((candidate) => candidate.topics.has(topic))) {
        entry.listener();
      }
    } else if (message.value.type === 'refresh') {
      for (const listener of [...refreshListeners]) {
        listener();
      }
    } else if (message.value.type === 'show') {
      for (const listener of [...showListeners]) {
        listener(message.value.sessionId);
      }
    } else if (message.value.type === 'showFile') {
      const direct = typeof raw.open === 'boolean' ? raw.open : undefined;
      for (const listener of [...showFileListeners]) {
        listener(message.value.path, message.value.sessionId, direct);
      }
    } else if (message.value.type === 'say') {
      for (const listener of [...sayListeners]) {
        listener(message.value.text);
      }
    } else if (message.value.type === 'showSlice') {
      for (const listener of [...sliceListeners]) {
        listener(message.value.specPath);
      }
    } else if (message.value.type === 'view') {
      applyView(message.value.view, message.value.version, message.value.value, message.value.patch);
    } else if (message.value.type === 'stream') {
      for (const listener of [...streamListeners]) {
        listener(message.value.delta);
      }
    } else if (message.value.type === 'ask') {
      for (const listener of [...askListeners]) {
        listener(message.value.id, message.value.question);
      }
    } else if (message.value.type === 'settled') {
      for (const listener of [...settledListeners]) {
        listener(message.value.id);
      }
    } else if (message.value.type === 'changes') {
      for (const listener of [...listeners]) {
        listener(message.value.events);
      }
    }
  };
  const onWindowMessage = (event: MessageEvent) => receive(event.data);
  if (app) {
    app.onMessage(receive);
  } else {
    window.addEventListener('message', onWindowMessage);
  }
  post({ type: 'ready' });

  const ask = (name: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      if (closed) {
        reject(new Error('Bridge closed'));
        return;
      }
      if ((name === 'session.transcript' || name === 'session.get' || name === 'session.work' || name === 'session.workers') && params && typeof params === 'object') {
        const sid = (params as { sessionId?: unknown }).sessionId;
        if (typeof sid === 'string' && sid) {
          rememberSession(sid);
        }
      }
      const id = next++;
      waiting.set(id, { resolve, reject });
      post({ type: 'request', id, name, params });
    });

  return {
    remembered: rememberedSession(vscode.getState()),
    request: ask,
    host: ask,
    onChanges(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onStream(listener) {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    on(topics, listener) {
      const entry = { topics: new Set(Array.isArray(topics) ? topics : [topics]), listener };
      topicListeners.add(entry);
      return () => topicListeners.delete(entry);
    },
    onRefresh(listener) {
      refreshListeners.add(listener);
      return () => refreshListeners.delete(listener);
    },
    onShow(listener) {
      showListeners.add(listener);
      return () => showListeners.delete(listener);
    },
    onShowFile(listener) {
      showFileListeners.add(listener);
      return () => showFileListeners.delete(listener);
    },
    onShowSection(listener) {
      showSectionListeners.add(listener);
      return () => showSectionListeners.delete(listener);
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (!app) {
        window.removeEventListener('message', onWindowMessage);
      }
      app?.close?.();
      const err = new Error('Bridge closed');
      for (const pending of waiting.values()) {
        pending.reject(err);
      }
      waiting.clear();
      watchedViews.clear();
      staleViews.clear();
    },
    onShowSlice(listener) {
      sliceListeners.add(listener);
      return () => sliceListeners.delete(listener);
    },
    onSay(listener) {
      sayListeners.add(listener);
      return () => sayListeners.delete(listener);
    },
    get resetEpoch() {
      return resetEpoch;
    },
    peekView(view) {
      const live = watchedViews.get(view);
      if (live && live.value !== undefined) {
        return shownOf(live);
      }
      return staleViews.get(view);
    },
    watchView(view, listener) {
      let watched = watchedViews.get(view);
      if (!watched) {
        const stale = staleViews.get(view);
        watched = { value: stale, version: 0, listeners: new Set(), layers: [] };
        watchedViews.set(view, watched);
        if (stale !== undefined) {
          listener(stale);
        }
        post({ type: 'watch', view });
      } else if (watched.value !== undefined) {
        listener(shownOf(watched));
      }
      const mine = watched;
      mine.listeners.add(listener);
      return () => {
        mine.listeners.delete(listener);
        if (!mine.listeners.size) {
          if (mine.value !== undefined) {
            staleViews.set(view, mine.value);
            if (staleViews.size > 24) {
              const oldest = staleViews.keys().next().value;
              if (oldest) {
                staleViews.delete(oldest);
              }
            }
          }
          watchedViews.delete(view);
          post({ type: 'unwatch', view });
        }
      };
    },
    layer(view, apply, shown) {
      const watched = watchedViews.get(view);
      if (!watched) {
        return { settle: () => undefined };
      }
      const layer: { apply(value: unknown): unknown; shown?(value: unknown): boolean; done?: boolean } = { apply, shown };
      watched.layers.push(layer);
      tellView(watched);
      const remove = () => {
        if (watched.layers.includes(layer)) {
          watched.layers = watched.layers.filter((other) => other !== layer);
          tellView(watched);
        }
      };
      return {
        settle(kept) {
          if (!kept) {
            return remove();
          }
          // (until the view shows it; and never for long, should it not: what the engine says then is what is shown)
          layer.done = true;
          if (shown ? shown(watched.value) : sameValue(layer.apply(watched.value), watched.value)) {
            return remove();
          }
          setTimeout(remove, 4000);
        },
      };
    },
    onAsk(listener) {
      askListeners.add(listener);
      return () => askListeners.delete(listener);
    },
    onSettled(listener) {
      settledListeners.add(listener);
      return () => settledListeners.delete(listener);
    },
    answer(id, value) {
      post({ type: 'answer', id, value });
    },
    slow(route, ms) {
      post({ type: 'slow', route: route.slice(0, 40), ms: Math.round(ms) });
    },
    wantModels() {
      post({ type: 'wantModels' });
    },
    failed(facts) {
      post({ type: 'failed', ...facts });
    },
    showing(sessionId) {
      rememberSession(sessionId);
      vscode.setState({ sessionId });
      post({ type: 'session', sessionId });
    },
    reset() {
      resetEpoch += 1;
      for (const [, entry] of waiting) {
        entry.resolve({ ok: false, error: { code: 'cancelled', issues: ['Switched project.'] } });
      }
      waiting.clear();
      watchedViews.clear();
      staleViews.clear();
      knownSessions.clear();
    },
  };
}

/**
 * VS Code throws a hidden tab's page away and builds it again, from the same starting page, when the
 * tab is shown again. A chat that was started from the tab itself is not in that starting page, so
 * the view remembers it in the state VS Code keeps for the tab.
 */
export function rememberedSession(state: unknown): string | undefined {
  const sessionId = (state as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}
