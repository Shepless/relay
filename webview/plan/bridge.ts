/**
 * The page's link to the extension, through `window.RelayUI.pane('plan')` (resources/common/
 * webview.js): standalone (the board editor) it is the whole page and `#root`; in the Cockpit
 * it is `#plan-root`, with messages tagged `pane: 'plan'`. The latest state the extension sent
 * is kept here, so React can subscribe to it (`useSyncExternalStore`).
 */
import type { BoardModel } from '../../src/roadmap/BoardModel';

export interface PaneApi {
  root: HTMLElement | null;
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
  onMessage(fn: (e: { data: unknown }) => void): void;
}

interface RelayUIGlobal {
  pane(name: string): PaneApi;
  askUntil(api: PaneApi, hasState: () => boolean): void;
}

declare global {
  interface Window { RelayUI?: RelayUIGlobal }
}

/** What the extension last sent: undefined before it answers; `board: null` without a folder. */
export interface PlanSnapshot { loaded: boolean; board: BoardModel | null; standalone: boolean }

/** The board page's requests, as RoadmapBoard.ts reads them. */
export type PlanRequest =
  | { type: 'runSlice'; spec: string }
  | { type: 'planMilestone'; id?: string }
  | { type: 'tickSlice'; roadmap: string; specFile: string }
  | { type: 'openTheater'; run?: string }
  | { type: 'openBoard' }
  | { type: 'openSpec'; path: string }
  | { type: 'editMarkdown'; path: string }
  | { type: 'openReceipt'; path: string };

/** What the page keeps across reloads (VS Code's webview state). */
export interface PlanViewState { expanded?: string[]; touched?: boolean }

export function createBridge(api: PaneApi) {
  let snapshot: PlanSnapshot = { loaded: false, board: null, standalone: false };
  const listeners = new Set<() => void>();
  api.onMessage(e => {
    const d = e.data as { type?: unknown; board?: unknown; standalone?: unknown } | undefined;
    if (d?.type !== 'state') { return; }
    snapshot = { loaded: true, board: (d.board ?? null) as BoardModel | null, standalone: !!d.standalone };
    listeners.forEach(l => l());
  });
  return {
    root: api.root,
    subscribe(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; },
    get: (): PlanSnapshot => snapshot,
    send: (m: PlanRequest): void => api.postMessage(m),
    viewState: (): PlanViewState => (api.getState() ?? {}) as PlanViewState,
    saveViewState: (s: PlanViewState): void => api.setState({ ...((api.getState() ?? {}) as object), ...s }),
  };
}

export type Bridge = ReturnType<typeof createBridge>;
