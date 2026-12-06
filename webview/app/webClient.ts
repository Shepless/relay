/**
 * Browser WebSocket transport & host adapter for `relay-server`:
 * - Installs `window.relayApp` over one resilient WebSocket (`webClientConnection.ts`), with requests
 *   tracked, queued and retried by `webClientRequests.ts` and notifications in `webClientNotify.ts`.
 * - Delegates server status/updates to `web/serverUpdater.ts` and Web Push to `web/webPushClient.ts`.
 * - Owns bundle-update reload detection in ONE place (`shell:hello` comparing `assetTag`).
 */

import { buildCapabilities, registerHostAdapter, type HostRoute } from './hostAdapter';
import { hostCapabilities } from './hostCapabilities';
import { readOfflineSnapshot } from './web/offlineCache';
import {
  createServerUpdateController,
  type ServerStatusData,
  type WebServerUpdateSnapshot,
  type WebUpdateController,
  type WebUpdateShown,
} from './web/serverUpdater';
import { getWebPushState, subscribeWebPush, unsubscribeWebPush } from './web/webPushClient';
import { createConnection, reconnectDelayMs, type WebClientShared } from './webClientConnection';
import { registerServiceWorker } from './webClientNotify';
import { sendRaw as sendRawOn, sendTracked, tagSendRequest } from './webClientRequests';

export type { ServerStatusData, WebServerUpdateSnapshot, WebUpdateController, WebUpdateShown };
export { getWebPushState, subscribeWebPush, unsubscribeWebPush };
export { reconnectDelayMs, tagSendRequest };

const STATE_KEY = 'relay.web.state';

/** Installs `window.relayApp` over WebSocket when running inside `relay-server`'s web shell. */
export function installWebClient(boot?: { projectId?: string; everyProject?: boolean; version?: string; assetTag?: string }): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const win = window as unknown as { relayApp?: unknown; acquireVsCodeApi?: unknown };
  if (win.relayApp || typeof win.acquireVsCodeApi === 'function' || !hostCapabilities().isWeb) {
    return false;
  }

  const shared: WebClientShared = {
    ws: null,
    connectedOnce: false,
    sendSeq: 1,
    sessionToken: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    mainQueued: [],
    mainHandlers: new Set(),
    mainWatched: new Set(),
    mainInFlight: new Map(),
    extraPorts: new Map(),
    projectHandlers: new Set(),
    logHandlers: new Set(),
    projectsValue: null,
    activeLogSub: null,
    currentRoute: {
      projectId: boot?.projectId,
      everyProject: boot?.everyProject === true,
    },
  };
  const { mainQueued, mainHandlers, mainWatched, mainInFlight, extraPorts, projectHandlers, logHandlers } = shared;
  const addRequestHandlers = new Set<() => void>();
  const routeHandlers = new Set<(next: HostRoute) => void>();

  // Hydrate last known projects snapshot from IndexedDB immediately for weak-signal/offline PWA wakes
  void readOfflineSnapshot('projects').then((cached) => {
    if (cached && shared.projectsValue === null) {
      shared.projectsValue = cached;
      projectHandlers.forEach((handler) => handler(cached));
    }
  });

  let state: unknown = (() => {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })();

  const sendRaw = (payload: unknown): boolean => sendRawOn(shared, payload);

  const updateController = createServerUpdateController((text) => {
    mainHandlers.forEach((h) => h({ type: 'say', text }));
  });

  const parseSpaUrl = (rawUrl: string): { to: string; open?: string } | null => {
    try {
      const parsed = new URL(rawUrl, location.origin);
      if (parsed.origin !== location.origin) {
        return null;
      }
      const open = parsed.searchParams.get('open') || undefined;
      if (parsed.pathname === '/all' || parsed.pathname === '/') {
        return { to: 'all', open };
      }
      if (parsed.pathname.startsWith('/p/')) {
        const id = decodeURIComponent(parsed.pathname.slice(3).split('/')[0] ?? '').trim();
        if (id) {
          return { to: id, open };
        }
      }
      return null;
    } catch {
      return null;
    }
  };

  const applySpaRoute = (
    to: string,
    open?: string,
    opts: { pushHistory?: boolean; url?: string; replace?: boolean } = {},
  ) => {
    const everyProject = to === 'all';
    const projectId = everyProject ? undefined : to;
    const nextScope = everyProject ? 'all' : to;
    const prevScope = shared.currentRoute.everyProject ? 'all' : (shared.currentRoute.projectId ?? '');
    const scopeChanged = nextScope !== prevScope;
    const query = open ? `?open=${encodeURIComponent(open)}` : '';
    const targetUrl = opts.url ?? (everyProject ? `/all${query}` : `/p/${encodeURIComponent(to)}${query}`);

    if (!scopeChanged) {
      // Only update the URL when an explicit navigation target was requested (e.g. shell:navigate), never on intra-project popstate.
      if (opts.url || (opts.pushHistory && open)) {
        if (routeHandlers.size > 0) {
          const next: HostRoute = { ...shared.currentRoute, open, url: targetUrl, replace: opts.replace };
          routeHandlers.forEach((handler) => handler(next));
        } else if (typeof history !== 'undefined' && typeof history.pushState === 'function') {
          try {
            history.pushState({ to, open }, '', targetUrl);
          } catch {
            // ignore history error
          }
        }
      }
      return;
    }

    shared.currentRoute = { projectId, everyProject, open };
    for (const entry of mainInFlight.values()) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
    }
    mainInFlight.clear();
    mainQueued.length = 0;
    mainWatched.clear();
    sendRaw({ ch: 'projects:switch', to });
    if (opts.pushHistory && routeHandlers.size === 0 && typeof history !== 'undefined' && typeof history.pushState === 'function') {
      try {
        history.pushState({ to, open }, '', targetUrl);
      } catch {
        // ignore history error
      }
    }
    const next: HostRoute = {
      projectId,
      everyProject,
      open,
      ...(opts.pushHistory && routeHandlers.size > 0 ? { url: targetUrl, replace: opts.replace } : {}),
    };
    routeHandlers.forEach((handler) => handler(next));
  };

  const { openSocket, probeOnWake } = createConnection(shared, {
    bootProjectId: boot?.projectId,
    knownVersion: boot?.assetTag ?? boot?.version ?? null,
    updateController,
    parseSpaUrl,
    applySpaRoute,
  });
  document.addEventListener('visibilitychange', probeOnWake);
  window.addEventListener('online', probeOnWake);
  window.addEventListener('popstate', () => {
    const spa = parseSpaUrl(location.pathname + location.search);
    if (spa) {
      applySpaRoute(spa.to, spa.open, { pushHistory: false });
    }
  });

  registerServiceWorker();

  void updateController.check();
  const updateTimer = setInterval(() => void updateController.check(), 5 * 60_000);
  if (typeof updateTimer === 'object' && updateTimer !== null && 'unref' in updateTimer && typeof (updateTimer as { unref?: () => void }).unref === 'function') {
    (updateTimer as { unref: () => void }).unref();
  }

  openSocket();

  win.relayApp = {
    postMessage(message: unknown) {
      sendTracked(shared, mainInFlight, mainQueued, mainHandlers, mainWatched, (data) => ({ ch: 'main', data }), message);
    },
    onMessage(handler: (data: unknown) => void) {
      mainHandlers.add(handler);
    },
    projects: {
      get: () => shared.projectsValue,
      on(handler: (value: unknown) => void) {
        projectHandlers.add(handler);
        return () => projectHandlers.delete(handler);
      },
      switchTo(to: string, open?: string, opts?: { history?: boolean; replace?: boolean }) {
        applySpaRoute(to, open, { pushHistory: opts?.history !== false, replace: opts?.replace });
      },
      add() {
        addRequestHandlers.forEach((fn) => fn());
      },
      onAddRequested(handler: () => void) {
        addRequestHandlers.add(handler);
        return () => addRequestHandlers.delete(handler);
      },
      addFolder(folder: string) {
        if (folder && folder.trim()) {
          sendRaw({ ch: 'projects:add', folder: folder.trim() });
        }
      },
      addAgain(root: string) {
        sendRaw({ ch: 'projects:addAgain', root });
      },
      line(id: string) {
        let port = extraPorts.get(id);
        if (!port) {
          port = { queued: [], handlers: new Set(), watched: new Set(), inFlight: new Map() };
          extraPorts.set(id, port);
          sendRaw({ ch: 'port:open', projectId: id });
        }
        const mine = port;
        return {
          postMessage(message: unknown) {
            sendTracked(shared, mine.inFlight, mine.queued, mine.handlers, mine.watched, (data) => ({ ch: 'port:msg', projectId: id, data }), message);
          },
          onMessage(handler: (data: unknown) => void) {
            mine.handlers.add(handler);
          },
          close() {
            for (const entry of mine.inFlight.values()) {
              if (entry.timer !== null) {
                clearTimeout(entry.timer);
              }
            }
            mine.inFlight.clear();
            mine.queued.length = 0;
            mine.handlers.clear();
            mine.watched.clear();
            if (extraPorts.get(id) === mine) {
              extraPorts.delete(id);
              sendRaw({ ch: 'port:close', projectId: id });
            }
          },
          getState: () => null,
          setState: () => undefined,
        };
      },
    },
    update: updateController,
    getState: () => state,
    setState(next: unknown) {
      state = next;
      try {
        localStorage.setItem(STATE_KEY, JSON.stringify(next));
      } catch {
        // optional persistence
      }
    },
  };
  registerHostAdapter({
    kind: 'web',
    platformLabel: 'this server',
    capabilities: buildCapabilities('web'),
    isStandaloneApp: true,
    webUpdater: updateController,
    onRouteChange(handler) {
      routeHandlers.add(handler);
      return () => routeHandlers.delete(handler);
    },
    subscribeLogs(opts, onChunk) {
      logHandlers.add(onChunk);
      shared.activeLogSub = opts;
      sendRaw({ ch: 'logs:sub', ...opts });
      return () => {
        logHandlers.delete(onChunk);
        if (logHandlers.size === 0) {
          shared.activeLogSub = null;
          sendRaw({ ch: 'logs:unsub' });
        }
      };
    },
  });

  return true;
}

/** Reads the consolidated web update controller from the registered host adapter (or `window.relayApp.update`). */
export function webUpdateController(): WebUpdateController | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const api = (window as unknown as { relayApp?: { update?: Partial<WebUpdateController> } }).relayApp?.update;
  if (api && typeof api.status === 'function' && typeof api.check === 'function' && typeof api.onStatus === 'function') {
    return api as WebUpdateController;
  }
  return undefined;
}
