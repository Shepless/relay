/**
 * Browser WebSocket transport & host adapter for `relay-server`:
 * - Installs `window.relayApp` over a single resilient WebSocket with exponential jittered backoff,
 *   wake-from-sleep ping probes, automatic `watch` flushing on initial open & reconnect, and
 *   `clientRequestId` tagging + retry on `session.send`.
 * - Delegates server status/updates to `web/serverUpdater.ts` and Web Push to `web/webPushClient.ts`.
 * - Owns bundle-update reload detection in ONE place (`shell:hello` comparing `assetTag`).
 */

import { buildCapabilities, registerHostAdapter, type HostRoute } from './hostAdapter';
import { hostCapabilities } from './hostCapabilities';
import { readOfflineSnapshot, writeOfflineSnapshot } from './web/offlineCache';
import {
  createServerUpdateController,
  type ServerStatusData,
  type WebServerUpdateSnapshot,
  type WebUpdateController,
  type WebUpdateShown,
} from './web/serverUpdater';
import { getWebPushState, subscribeWebPush, unsubscribeWebPush } from './web/webPushClient';

export type { ServerStatusData, WebServerUpdateSnapshot, WebUpdateController, WebUpdateShown };
export { getWebPushState, subscribeWebPush, unsubscribeWebPush };

const STATE_KEY = 'relay.web.state';
const RELOAD_GUARD_KEY = 'relay.web.lastReload';
const NOTIFY_DEDUPE_KEY = 'relay.web.recentNotify';

/** Pure helper computing jittered exponential reconnect delay (500ms .. 10s). */
export function reconnectDelayMs(attempt: number, random = Math.random()): number {
  const base = Math.min(10_000, 500 * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.round(base * 0.25 * random);
  return base + jitter;
}

/** Ensures outgoing `session.send` requests carry an idempotent `clientRequestId`. */
export function tagSendRequest(message: unknown, nextId: () => string): unknown {
  if (!message || typeof message !== 'object') {
    return message;
  }
  const msg = message as { type?: unknown; name?: unknown; params?: unknown };
  if (msg.type === 'request' && msg.name === 'session.send' && msg.params && typeof msg.params === 'object') {
    const params = msg.params as Record<string, unknown>;
    if (!params.clientRequestId) {
      return { ...msg, params: { ...params, clientRequestId: nextId() } };
    }
  }
  return message;
}

const RETRYABLE_READ_REQUESTS = new Set([
  'host.folders',
  'host.window.get',
  'host.viewer.read',
  'host.viewer.inRelay',
  'session.transcript',
  'session.workers',
  'session.work',
  'session.item',
  'job.view',
  'worktree.changes',
  'git.view',
  'git.commit',
  'git.graph',
  'git.preview',
  'git.job',
  'slice.changes',
  'slice.activity',
  'slice.steps',
  'file.history',
]);

function isRetryableRequest(message: unknown): boolean {
  if (!message || typeof message !== 'object') {
    return false;
  }
  const msg = message as { type?: unknown; name?: unknown };
  if (msg.type !== 'request' || typeof msg.name !== 'string') {
    return false;
  }
  if (msg.name === 'session.send') {
    return true;
  }
  return msg.name.endsWith('.get') || msg.name.endsWith('.list') || RETRYABLE_READ_REQUESTS.has(msg.name);
}

function requestIdOf(message: unknown): number | null {
  if (!message || typeof message !== 'object') {
    return null;
  }
  const msg = message as { type?: unknown; id?: unknown };
  return msg.type === 'request' && typeof msg.id === 'number' && Number.isInteger(msg.id) ? msg.id : null;
}

type InFlightEntry = {
  id: number;
  msg: unknown;
  retries: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** Installs `window.relayApp` over WebSocket when running inside `relay-server`'s web shell. */
export function installWebClient(boot?: { projectId?: string; everyProject?: boolean; version?: string; assetTag?: string }): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const win = window as unknown as { relayApp?: unknown; acquireVsCodeApi?: unknown };
  if (win.relayApp || typeof win.acquireVsCodeApi === 'function' || !hostCapabilities().isWeb) {
    return false;
  }

  let ws: WebSocket | null = null;
  let connectedOnce = false;
  let knownVersion = boot?.assetTag ?? boot?.version ?? null;
  let reloading = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let sendSeq = 1;
  const sessionToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const mainQueued: unknown[] = [];
  const mainHandlers = new Set<(data: unknown) => void>();
  const mainWatched = new Set<string>();
  const mainInFlight = new Map<number, InFlightEntry>();

  let projectsValue: unknown = null;
  const projectHandlers = new Set<(value: unknown) => void>();
  const addRequestHandlers = new Set<() => void>();
  const routeHandlers = new Set<(next: HostRoute) => void>();
  const logHandlers = new Set<(chunk: { kind: 'snapshot' | 'append'; lines: string[] }) => void>();
  let activeLogSub: { source: 'server' | 'project'; projectId?: string; lines?: number } | null = null;
  let currentRoute: HostRoute = {
    projectId: boot?.projectId,
    everyProject: boot?.everyProject === true,
  };

  // Hydrate last known projects snapshot from IndexedDB immediately for weak-signal/offline PWA wakes
  void readOfflineSnapshot('projects').then((cached) => {
    if (cached && projectsValue === null) {
      projectsValue = cached;
      projectHandlers.forEach((handler) => handler(cached));
    }
  });
  const extraPorts = new Map<
    string,
    {
      queued: unknown[];
      handlers: Set<(data: unknown) => void>;
      watched: Set<string>;
      inFlight: Map<number, InFlightEntry>;
    }
  >();

  let state: unknown = (() => {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })();

  let banner: HTMLDivElement | null = null;
  const showBanner = (text: string | null) => {
    if (!text) {
      banner?.remove();
      banner = null;
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'k-conn-pill';
      banner.setAttribute('role', 'status');
      document.body.appendChild(banner);
    }
    banner.textContent = text;
  };

  const triggerReload = (bannerText: string, reasonKey?: string) => {
    if (reloading) {
      return;
    }
    try {
      const prevRaw = sessionStorage.getItem(RELOAD_GUARD_KEY);
      if (prevRaw) {
        const prev = JSON.parse(prevRaw) as { key?: string; at?: number };
        if (typeof prev.at === 'number' && Date.now() - prev.at < 8_000 && (!reasonKey || prev.key === reasonKey)) {
          return;
        }
      }
      sessionStorage.setItem(RELOAD_GUARD_KEY, JSON.stringify({ key: reasonKey ?? bannerText, at: Date.now() }));
    } catch {
      // sessionStorage unavailable
    }
    reloading = true;
    showBanner(bannerText);
    location.reload();
  };

  const trackWatch = (set: Set<string>, message: unknown) => {
    if (!message || typeof message !== 'object') {
      return;
    }
    const msg = message as { type?: unknown; view?: unknown };
    if (msg.type === 'watch' && typeof msg.view === 'string') {
      set.add(msg.view);
    } else if (msg.type === 'unwatch' && typeof msg.view === 'string') {
      set.delete(msg.view);
    }
  };

  const sendRaw = (payload: unknown): boolean => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const failRequest = (handlers: Set<(data: unknown) => void>, id: number, message: string) => {
    const payload = {
      type: 'response',
      id,
      response: { ok: false, error: { code: 'failed', issues: [message] } },
    };
    handlers.forEach((handler) => handler(payload));
  };

  const clearInFlightOnResponse = (inFlight: Map<number, InFlightEntry>, data: unknown) => {
    if (!data || typeof data !== 'object') {
      return;
    }
    const msg = data as { type?: unknown; id?: unknown };
    if (msg.type === 'response' && typeof msg.id === 'number') {
      const entry = inFlight.get(msg.id);
      if (entry) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        inFlight.delete(msg.id);
      }
    }
  };

  const MAX_OFFLINE_QUEUE = 50;
  const enqueue = (queue: unknown[], message: unknown) => {
    // Watch frames are flushed authoritatively from `watched` sets on every socket open
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'watch') {
      return;
    }
    if (queue.includes(message)) {
      return;
    }
    if (queue.length >= MAX_OFFLINE_QUEUE) {
      queue.shift();
    }
    queue.push(message);
  };

  const armTimeout = (
    inFlight: Map<number, InFlightEntry>,
    queued: unknown[],
    handlers: Set<(data: unknown) => void>,
    entry: InFlightEntry,
    timeoutMs: number,
  ) => {
    if (entry.timer !== null) {
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (inFlight.get(entry.id) !== entry) {
        return;
      }
      inFlight.delete(entry.id);
      const idx = queued.indexOf(entry.msg);
      if (idx !== -1) {
        queued.splice(idx, 1);
      }
      failRequest(handlers, entry.id, 'Connection to Relay server was lost. Please try again.');
    }, timeoutMs);
  };

  const handleDisconnectInFlight = (
    inFlight: Map<number, InFlightEntry>,
    queued: unknown[],
    handlers: Set<(data: unknown) => void>,
  ) => {
    for (const [id, entry] of [...inFlight.entries()]) {
      if (isRetryableRequest(entry.msg) && entry.retries < 1) {
        entry.retries += 1;
        enqueue(queued, entry.msg);
        armTimeout(inFlight, queued, handlers, entry, 15_000);
      } else {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        inFlight.delete(id);
        const idx = queued.indexOf(entry.msg);
        if (idx !== -1) {
          queued.splice(idx, 1);
        }
        failRequest(handlers, id, 'Connection to Relay server was interrupted. Please try again.');
      }
    }
  };

  const sendTracked = (
    inFlight: Map<number, InFlightEntry>,
    queued: unknown[],
    handlers: Set<(data: unknown) => void>,
    watched: Set<string>,
    envelope: (data: unknown) => unknown,
    message: unknown,
  ) => {
    const tagged = tagSendRequest(message, () => `${sessionToken}-${sendSeq++}`);
    trackWatch(watched, tagged);
    const reqId = requestIdOf(tagged);
    if (sendRaw(envelope(tagged))) {
      if (reqId !== null) {
        inFlight.set(reqId, { id: reqId, msg: tagged, retries: 0, timer: null });
      }
      return;
    }
    if (reqId !== null && connectedOnce && !isRetryableRequest(tagged)) {
      queueMicrotask(() => failRequest(handlers, reqId, 'Offline: could not reach Relay server. Please try again.'));
      return;
    }
    enqueue(queued, tagged);
    if (reqId !== null) {
      const entry: InFlightEntry = { id: reqId, msg: tagged, retries: 0, timer: null };
      inFlight.set(reqId, entry);
      armTimeout(inFlight, queued, handlers, entry, connectedOnce ? 15_000 : 25_000);
    }
  };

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
    const prevScope = currentRoute.everyProject ? 'all' : (currentRoute.projectId ?? '');
    const scopeChanged = nextScope !== prevScope;
    const query = open ? `?open=${encodeURIComponent(open)}` : '';
    const targetUrl = opts.url ?? (everyProject ? `/all${query}` : `/p/${encodeURIComponent(to)}${query}`);

    if (!scopeChanged) {
      // Only update the URL when an explicit navigation target was requested (e.g. shell:navigate), never on intra-project popstate.
      if (opts.url || (opts.pushHistory && open)) {
        if (routeHandlers.size > 0) {
          const next: HostRoute = { ...currentRoute, open, url: targetUrl, replace: opts.replace };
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

    currentRoute = { projectId, everyProject, open };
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

  const wsUrl = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const proj = currentRoute.everyProject ? 'all' : currentRoute.projectId;
    return `${proto}//${location.host}/ws${proj ? `?project=${encodeURIComponent(proj)}` : ''}`;
  };

  let consecutiveFailures = 0;
  let checkingAuth = false;
  const checkAuthExpired = () => {
    if (checkingAuth) {
      return;
    }
    checkingAuth = true;
    void fetch('/api/health', { cache: 'no-store', redirect: 'manual' })
      .then((res) => {
        if (res.status === 401 || res.status === 403 || res.type === 'opaqueredirect') {
          triggerReload('Session expired · reloading to sign in…');
        }
      })
      .catch(() => undefined)
      .finally(() => {
        checkingAuth = false;
      });
  };

  const clearPongTimer = () => {
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer !== null) {
      return;
    }
    consecutiveFailures++;
    if (consecutiveFailures >= 2 && navigator.onLine !== false) {
      checkAuthExpired();
    }
    const delay = reconnectDelayMs(attempt++);
    if (connectedOnce) {
      showBanner(navigator.onLine === false ? 'Offline · showing saved view' : 'Reconnecting to Relay server…');
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openSocket();
    }, delay);
  };

  const openSocket = () => {
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      return;
    }
    clearPongTimer();
    const socket = new WebSocket(wsUrl());
    ws = socket;

    socket.onopen = () => {
      const reconnecting = connectedOnce;
      connectedOnce = true;
      attempt = 0;
      consecutiveFailures = 0;
      clearPongTimer();
      showBanner(null);
      void updateController.check();
      // Subscribe active views on EVERY open (initial connect AND reconnect)
      for (const view of mainWatched) {
        sendRaw({ ch: 'main', data: { type: 'watch', view } });
      }
      if (activeLogSub) {
        sendRaw({ ch: 'logs:sub', ...activeLogSub });
      }
      for (const msg of mainQueued.splice(0)) {
        if (!sendRaw({ ch: 'main', data: msg })) {
          enqueue(mainQueued, msg);
        }
      }
      for (const [projectId, port] of extraPorts) {
        sendRaw({ ch: 'port:open', projectId });
        for (const view of port.watched) {
          sendRaw({ ch: 'port:msg', projectId, data: { type: 'watch', view } });
        }
        for (const msg of port.queued.splice(0)) {
          if (!sendRaw({ ch: 'port:msg', projectId, data: msg })) {
            enqueue(port.queued, msg);
          }
        }
      }
      if (reconnecting) {
        mainHandlers.forEach((handler) => handler({ type: 'reconnected' }));
        for (const port of extraPorts.values()) {
          port.handlers.forEach((handler) => handler({ type: 'reconnected' }));
        }
      }
    };

    let navigating = false;
    socket.onmessage = (event) => {
      if (navigating) {
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.ch === 'pong') {
        clearPongTimer();
        return;
      }
      if (parsed.ch === 'main') {
        clearInFlightOnResponse(mainInFlight, parsed.data);
        const maybeView = parsed.data as { type?: unknown; view?: unknown; value?: unknown } | null;
        if (maybeView?.type === 'view' && (maybeView.view === 'plan' || maybeView.view === 'dashboard') && currentRoute.projectId) {
          writeOfflineSnapshot(`view:${currentRoute.projectId}:${maybeView.view}`, maybeView.value);
        }
        mainHandlers.forEach((handler) => handler(parsed.data));
      } else if (parsed.ch === 'port' && typeof parsed.projectId === 'string') {
        const port = extraPorts.get(parsed.projectId);
        if (port) {
          clearInFlightOnResponse(port.inFlight, parsed.data);
          port.handlers.forEach((handler) => handler(parsed.data));
        }
      } else if (parsed.ch === 'logs' && Array.isArray(parsed.lines)) {
        const kind = parsed.kind === 'append' ? 'append' : 'snapshot';
        const lines = (parsed.lines as unknown[]).filter((l): l is string => typeof l === 'string');
        logHandlers.forEach((handler) => handler({ kind, lines }));
      } else if (parsed.ch === 'projects') {
        projectsValue = parsed.value;
        writeOfflineSnapshot('projects', parsed.value);
        const desktop = (window as unknown as {
          relayDesktop?: {
            reportStatus?(payload: { totalNeeds: number; working: number; projects: unknown[] }): void;
          };
        }).relayDesktop;
        if (desktop?.reportStatus && parsed.value && typeof parsed.value === 'object') {
          const rows = Array.isArray((parsed.value as { projects?: unknown }).projects)
            ? ((parsed.value as { projects: { needs?: number | null; working?: number }[] }).projects)
            : [];
          const totalNeeds = rows.reduce((sum, r) => sum + (typeof r.needs === 'number' ? r.needs : 0), 0);
          const working = rows.reduce((sum, r) => sum + (typeof r.working === 'number' ? r.working : 0), 0);
          desktop.reportStatus({ totalNeeds, working, projects: rows });
        }
        projectHandlers.forEach((handler) => handler(parsed.value));
      } else if (parsed.ch === 'shell') {
        if (parsed.type === 'hello') {
          const incomingTag = typeof parsed.assetTag === 'string' ? parsed.assetTag : typeof parsed.version === 'string' ? parsed.version : null;
          if (incomingTag) {
            if (knownVersion && incomingTag !== knownVersion) {
              triggerReload('Relay updated · reloading…', incomingTag);
              return;
            }
            if (!knownVersion) {
              knownVersion = incomingTag;
            }
          }
        } else if (parsed.type === 'navigate' && typeof parsed.url === 'string' && parsed.url.startsWith('/') && !parsed.url.startsWith('//')) {
          const spa = parseSpaUrl(parsed.url);
          if (spa) {
            applySpaRoute(spa.to, spa.open, { pushHistory: true, url: parsed.url });
          } else {
            navigating = true;
            location.assign(parsed.url);
          }
          return;
        } else if (parsed.type === 'theme' && typeof parsed.theme === 'string') {
          document.documentElement.dataset.relayTheme = parsed.theme;
        } else if (parsed.type === 'openUrl' && typeof parsed.url === 'string') {
          const opened = window.open(parsed.url, '_blank', 'noopener');
          if (!opened) {
            mainHandlers.forEach((handler) => handler({ type: 'say', text: `Open preview: ${parsed.url}` }));
          }
        } else if (parsed.type === 'say' && typeof parsed.text === 'string') {
          mainHandlers.forEach((handler) => handler({ type: 'say', text: parsed.text }));
        } else if (parsed.type === 'notify' && typeof parsed.title === 'string') {
          const title = parsed.title;
          const body = typeof parsed.body === 'string' ? parsed.body : '';
          const rawUrl = typeof parsed.url === 'string' && parsed.url.startsWith('/') && !parsed.url.startsWith('//') ? parsed.url : '/';
          const tag = typeof parsed.tag === 'string' ? parsed.tag : undefined;
          const dedupeKey = tag || `${title}\n${body}`;
          const claimNotify = (): boolean => {
            try {
              const now = Date.now();
              const raw = localStorage.getItem(NOTIFY_DEDUPE_KEY);
              const prev = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
              const next: Record<string, number> = {};
              for (const [k, ts] of Object.entries(prev)) {
                if (typeof ts === 'number' && now - ts < 15_000) {
                  next[k] = ts;
                }
              }
              if (typeof next[dedupeKey] === 'number') {
                localStorage.setItem(NOTIFY_DEDUPE_KEY, JSON.stringify(next));
                return false;
              }
              next[dedupeKey] = now;
              localStorage.setItem(NOTIFY_DEDUPE_KEY, JSON.stringify(next));
              return true;
            } catch {
              return true;
            }
          };
          if (!claimNotify()) {
            return;
          }
          const desktop = (window as unknown as {
            relayDesktop?: {
              notify?(payload: { title: string; body: string; url?: string }): void;
            };
          }).relayDesktop;
          if (desktop?.notify) {
            desktop.notify({ title, body, url: rawUrl });
            return;
          }
          const showWindowNotification = () => {
            if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
              return;
            }
            try {
              const n = new Notification(title, { body, ...(tag ? { tag } : {}) });
              n.onclick = () => {
                window.focus();
                try {
                  n.close();
                } catch {
                  // ignore close error
                }
                navigating = true;
                location.assign(rawUrl);
              };
            } catch {
              // Mobile browsers with Service Worker throw TypeError on `new Notification(...)`
            }
          };
          void getWebPushState()
            .then(async (state) => {
              if (state.subscribed || state.permission !== 'granted') {
                return;
              }
              if ('serviceWorker' in navigator) {
                const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
                if (reg && typeof reg.showNotification === 'function') {
                  try {
                    await reg.showNotification(title, {
                      body,
                      icon: '/resources/icon-192.png',
                      tag: tag || 'relay-needs',
                      data: { url: rawUrl },
                    });
                    return;
                  } catch {
                    // Fall back to window Notification below
                  }
                }
              }
              showWindowNotification();
            })
            .catch(() => undefined);
        } else if (parsed.type === 'resubscribe') {
          const pid = typeof parsed.projectId === 'string' ? parsed.projectId : null;
          if (!pid || pid === boot?.projectId) {
            for (const view of mainWatched) {
              sendRaw({ ch: 'main', data: { type: 'watch', view } });
            }
            mainHandlers.forEach((handler) => handler({ type: 'reconnected' }));
          }
          if (pid) {
            const extra = extraPorts.get(pid);
            if (extra) {
              for (const view of extra.watched) {
                sendRaw({ ch: 'port:msg', projectId: pid, data: { type: 'watch', view } });
              }
              extra.handlers.forEach((handler) => handler({ type: 'reconnected' }));
            }
          }
        }
      }
    };

    socket.onclose = () => {
      clearPongTimer();
      if (ws === socket) {
        ws = null;
      }
      handleDisconnectInFlight(mainInFlight, mainQueued, mainHandlers);
      for (const port of extraPorts.values()) {
        handleDisconnectInFlight(port.inFlight, port.queued, port.handlers);
      }
      scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // close event triggers reconnect
      }
    };
  };

  const probeOnWake = () => {
    if (document.visibilityState === 'hidden') {
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      attempt = 0;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      openSocket();
      return;
    }
    if (pongTimer !== null) {
      return;
    }
    sendRaw({ ch: 'ping' });
    pongTimer = setTimeout(() => {
      pongTimer = null;
      try {
        ws?.close();
      } catch {
        // triggers reconnect
      }
    }, 4000);
  };
  document.addEventListener('visibilitychange', probeOnWake);
  window.addEventListener('online', probeOnWake);
  window.addEventListener('popstate', () => {
    const spa = parseSpaUrl(location.pathname + location.search);
    if (spa) {
      applySpaRoute(spa.to, spa.open, { pushHistory: false });
    }
  });

  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }

  void updateController.check();
  const updateTimer = setInterval(() => void updateController.check(), 5 * 60_000);
  if (typeof updateTimer === 'object' && updateTimer !== null && 'unref' in updateTimer && typeof (updateTimer as { unref?: () => void }).unref === 'function') {
    (updateTimer as { unref: () => void }).unref();
  }

  openSocket();

  win.relayApp = {
    postMessage(message: unknown) {
      sendTracked(mainInFlight, mainQueued, mainHandlers, mainWatched, (data) => ({ ch: 'main', data }), message);
    },
    onMessage(handler: (data: unknown) => void) {
      mainHandlers.add(handler);
    },
    projects: {
      get: () => projectsValue,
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
            sendTracked(mine.inFlight, mine.queued, mine.handlers, mine.watched, (data) => ({ ch: 'port:msg', projectId: id, data }), message);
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
      activeLogSub = opts;
      sendRaw({ ch: 'logs:sub', ...opts });
      return () => {
        logHandlers.delete(onChunk);
        if (logHandlers.size === 0) {
          activeLogSub = null;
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
