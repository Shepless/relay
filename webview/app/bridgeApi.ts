import type { ChangeEvent, StreamDelta, RuntimeParams, RuntimeRequestName, RuntimeResponse } from '../../src/shared/contracts/runtimeApi';
import type { HostRequestName, UpdateTopic, hostRequests } from '../../src/shared/contracts/webviewProtocol';
import type { Question } from '../../src/shared/contracts/dialogs';
import type { z } from 'zod';

export type HostResult<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['result']>;
export type HostParams<K extends HostRequestName> = z.infer<(typeof hostRequests)[K]['params']>;
export type Failure = { ok: false; error: { code: string; issues: string[] } };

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

/**
 * VS Code throws a hidden tab's page away and builds it again, from the same starting page, when the
 * tab is shown again. A chat that was started from the tab itself is not in that starting page, so
 * the view remembers it in the state VS Code keeps for the tab.
 */
export function rememberedSession(state: unknown): string | undefined {
  const sessionId = (state as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}
