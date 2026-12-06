/**
 * The web client's one resilient WebSocket: opening it, exponential jittered backoff with the
 * "Reconnecting…" pill, wake-from-sleep ping probes, re-sending `watch` frames and queued messages
 * on every open, routing incoming frames, and bundle-update reload detection (`shell:hello`).
 */

import type { HostRoute } from './hostAdapter';
import { writeOfflineSnapshot } from './web/offlineCache';
import type { WebUpdateController } from './web/serverUpdater';
import { showShellNotify } from './webClientNotify';
import {
  clearInFlightOnResponse,
  enqueue,
  handleDisconnectInFlight,
  sendRaw,
  type InFlightEntry,
  type RequestShared,
} from './webClientRequests';

const RELOAD_GUARD_KEY = 'relay.web.lastReload';

/** Pure helper computing jittered exponential reconnect delay (500ms .. 10s). */
export function reconnectDelayMs(attempt: number, random = Math.random()): number {
  const base = Math.min(10_000, 500 * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.round(base * 0.25 * random);
  return base + jitter;
}

export type ExtraPort = {
  queued: unknown[];
  handlers: Set<(data: unknown) => void>;
  watched: Set<string>;
  inFlight: Map<number, InFlightEntry>;
};

export type LogChunk = { kind: 'snapshot' | 'append'; lines: string[] };
export type LogSub = { source: 'server' | 'project'; projectId?: string; lines?: number };

/** The state `installWebClient` keeps for its parts to share. */
export type WebClientShared = RequestShared & {
  readonly mainQueued: unknown[];
  readonly mainHandlers: Set<(data: unknown) => void>;
  readonly mainWatched: Set<string>;
  readonly mainInFlight: Map<number, InFlightEntry>;
  readonly extraPorts: Map<string, ExtraPort>;
  readonly projectHandlers: Set<(value: unknown) => void>;
  readonly logHandlers: Set<(chunk: LogChunk) => void>;
  projectsValue: unknown;
  activeLogSub: LogSub | null;
  currentRoute: HostRoute;
};

export type ConnectionDeps = {
  bootProjectId: string | undefined;
  knownVersion: string | null;
  updateController: WebUpdateController;
  parseSpaUrl(rawUrl: string): { to: string; open?: string } | null;
  applySpaRoute(to: string, open?: string, opts?: { pushHistory?: boolean; url?: string; replace?: boolean }): void;
};

/** Builds the socket's open/re-open/watch logic; nothing happens until `openSocket` is called. */
export function createConnection(shared: WebClientShared, deps: ConnectionDeps): { openSocket(): void; probeOnWake(): void } {
  const { mainQueued, mainHandlers, mainWatched, mainInFlight, extraPorts, projectHandlers, logHandlers } = shared;
  const { updateController } = deps;
  let knownVersion = deps.knownVersion;
  let reloading = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;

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

  const wsUrl = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const proj = shared.currentRoute.everyProject ? 'all' : shared.currentRoute.projectId;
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
    if (shared.connectedOnce) {
      showBanner(navigator.onLine === false ? 'Offline · showing saved view' : 'Reconnecting to Relay server…');
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openSocket();
    }, delay);
  };

  const openSocket = () => {
    if (shared.ws && (shared.ws.readyState === WebSocket.CONNECTING || shared.ws.readyState === WebSocket.OPEN)) {
      return;
    }
    clearPongTimer();
    const socket = new WebSocket(wsUrl());
    shared.ws = socket;

    socket.onopen = () => {
      const reconnecting = shared.connectedOnce;
      shared.connectedOnce = true;
      attempt = 0;
      consecutiveFailures = 0;
      clearPongTimer();
      showBanner(null);
      void updateController.check();
      // Subscribe active views on EVERY open (initial connect AND reconnect)
      for (const view of mainWatched) {
        sendRaw(shared, { ch: 'main', data: { type: 'watch', view } });
      }
      if (shared.activeLogSub) {
        sendRaw(shared, { ch: 'logs:sub', ...shared.activeLogSub });
      }
      for (const msg of mainQueued.splice(0)) {
        if (!sendRaw(shared, { ch: 'main', data: msg })) {
          enqueue(mainQueued, msg);
        }
      }
      for (const [projectId, port] of extraPorts) {
        sendRaw(shared, { ch: 'port:open', projectId });
        for (const view of port.watched) {
          sendRaw(shared, { ch: 'port:msg', projectId, data: { type: 'watch', view } });
        }
        for (const msg of port.queued.splice(0)) {
          if (!sendRaw(shared, { ch: 'port:msg', projectId, data: msg })) {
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
        if (maybeView?.type === 'view' && (maybeView.view === 'plan' || maybeView.view === 'dashboard') && shared.currentRoute.projectId) {
          writeOfflineSnapshot(`view:${shared.currentRoute.projectId}:${maybeView.view}`, maybeView.value);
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
        shared.projectsValue = parsed.value;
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
          const spa = deps.parseSpaUrl(parsed.url);
          if (spa) {
            deps.applySpaRoute(spa.to, spa.open, { pushHistory: true, url: parsed.url });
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
          showShellNotify(parsed, () => {
            navigating = true;
          });
        } else if (parsed.type === 'resubscribe') {
          const pid = typeof parsed.projectId === 'string' ? parsed.projectId : null;
          if (!pid || pid === deps.bootProjectId) {
            for (const view of mainWatched) {
              sendRaw(shared, { ch: 'main', data: { type: 'watch', view } });
            }
            mainHandlers.forEach((handler) => handler({ type: 'reconnected' }));
          }
          if (pid) {
            const extra = extraPorts.get(pid);
            if (extra) {
              for (const view of extra.watched) {
                sendRaw(shared, { ch: 'port:msg', projectId: pid, data: { type: 'watch', view } });
              }
              extra.handlers.forEach((handler) => handler({ type: 'reconnected' }));
            }
          }
        }
      }
    };

    socket.onclose = () => {
      clearPongTimer();
      if (shared.ws === socket) {
        shared.ws = null;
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
    if (!shared.ws || shared.ws.readyState !== WebSocket.OPEN) {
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
    sendRaw(shared, { ch: 'ping' });
    pongTimer = setTimeout(() => {
      pongTimer = null;
      try {
        shared.ws?.close();
      } catch {
        // triggers reconnect
      }
    }, 4000);
  };

  return { openSocket, probeOnWake };
}
