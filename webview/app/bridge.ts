import type { ChangeEvent, RuntimeParams, RuntimeRequestName, RuntimeResponse } from '../../src/shared/contracts/runtimeApi';
import { hostToWebviewSchema, type HostRequestName, type UpdateTopic, type WebviewToHost, type hostRequests } from '../../src/shared/contracts/webviewProtocol';
import type { Question } from '../../src/shared/contracts/dialogs';
import { validate } from '../../src/shared/validate';
import type { z } from 'zod';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };

type HostResult<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['result']>;
type HostParams<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['params']>;
type Failure = { ok: false; error: { code: string; issues: string[] } };

/** The webview's one line to the host: requests out, answers and change events in. */
export interface Bridge {
  request<K extends RuntimeRequestName>(name: K, params: RuntimeParams<K>): Promise<RuntimeResponse<K>>;
  host<K extends HostRequestName>(name: K, params: HostParams<K>): Promise<{ ok: true; value: HostResult<K> } | Failure>;
  onChanges(listener: (events: ChangeEvent[]) => void): () => void;
  /** Called when something a screen shows changed: one topic, or any of several. */
  on(topics: UpdateTopic | UpdateTopic[], listener: () => void): () => void;
  /** Called when the file a Viewer shows changed. */
  onRefresh(listener: () => void): () => void;
  /** Called when the host asks this view to show a chat. */
  onShow(listener: (sessionId: string) => void): () => void;
  /** Called when the host asks this view to show a file (an agent has something for the owner to look at). */
  onShowFile(listener: (path: string, sessionId?: string) => void): () => void;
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
  /** Notes in Relay's log that something on this screen broke (no content: see failures.tsx). */
  failed(facts: { route: string; kind: string; where: string; fingerprint: string; fatal: boolean }): void;
}

/** What the Relay app's window offers in place of VS Code's API (src/app/main/preload.ts). */
interface RelayAppApi {
  postMessage(message: unknown): void;
  onMessage(handler: (data: unknown) => void): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export function connect(): Bridge {
  // (in the Relay app there is no VS Code: the window talks to the engine over the port the app gives it)
  const app = (window as unknown as { relayApp?: RelayAppApi }).relayApp;
  const vscode = app ?? acquireVsCodeApi();
  const waiting = new Map<number, (response: unknown) => void>();
  const listeners = new Set<(events: ChangeEvent[]) => void>();
  const topicListeners = new Set<{ topics: ReadonlySet<UpdateTopic>; listener: () => void }>();
  const refreshListeners = new Set<() => void>();
  const showListeners = new Set<(sessionId: string) => void>();
  const showFileListeners = new Set<(path: string, sessionId?: string) => void>();
  const askListeners = new Set<(id: number, question: Question) => void>();
  const settledListeners = new Set<(id: number) => void>();
  let next = 1;
  const post = (message: WebviewToHost) => vscode.postMessage(message);

  const receive = (data: unknown) => {
    // Checked like any other message that crosses a boundary
    const message = validate(hostToWebviewSchema, data);
    if (!message.ok) {
      return;
    }
    if (message.value.type === 'response') {
      waiting.get(message.value.id)?.(message.value.response);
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
      for (const listener of [...showFileListeners]) {
        listener(message.value.path, message.value.sessionId);
      }
    } else if (message.value.type === 'ask') {
      for (const listener of [...askListeners]) {
        listener(message.value.id, message.value.question);
      }
    } else if (message.value.type === 'settled') {
      for (const listener of [...settledListeners]) {
        listener(message.value.id);
      }
    } else {
      for (const listener of [...listeners]) {
        listener(message.value.events);
      }
    }
  };
  if (app) {
    app.onMessage(receive);
  } else {
    window.addEventListener('message', (event: MessageEvent) => receive(event.data));
  }
  post({ type: 'ready' });

  const ask = (name: string, params: unknown) =>
    new Promise<any>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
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
    failed(facts) {
      post({ type: 'failed', ...facts });
    },
    showing(sessionId) {
      vscode.setState({ sessionId });
      post({ type: 'session', sessionId });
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
