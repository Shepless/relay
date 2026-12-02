/**
 * Browser WebSocket transport for `relay-server` (Phase 1): installs `window.relayApp` when Relay
 * is loaded in a regular browser or Home-Screen PWA (no Electron preload, no VS Code webview API).
 *
 * Uses one resilient WebSocket with exponential jittered backoff, wake-from-sleep ping probes,
 * automatic `watch` view re-subscription on reconnect, and `clientRequestId` tagging on `session.send`.
 */

const STATE_KEY = 'relay.web.state';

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

/** Installs `window.relayApp` over WebSocket when running inside `relay-server`'s web shell. */
export function installWebClient(boot?: { projectId?: string; everyProject?: boolean }): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const win = window as unknown as { relayApp?: unknown; acquireVsCodeApi?: unknown };
  if (win.relayApp || typeof win.acquireVsCodeApi === 'function') {
    return false;
  }
  if (document.documentElement.dataset.relayWeb !== '1') {
    return false;
  }

  let ws: WebSocket | null = null;
  let connectedOnce = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let sendSeq = 1;
  const sessionToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const mainQueued: unknown[] = [];
  const mainHandlers = new Set<(data: unknown) => void>();
  const mainWatched = new Set<string>();

  let projectsValue: unknown = null;
  const projectHandlers = new Set<(value: unknown) => void>();
  const extraPorts = new Map<string, { queued: unknown[]; handlers: Set<(data: unknown) => void>; watched: Set<string> }>();

  let state: unknown = (() => {
    try {
      return JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null');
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

  const wsUrl = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const proj = boot?.everyProject ? 'all' : boot?.projectId;
    return `${proto}//${location.host}/ws${proj ? `?project=${encodeURIComponent(proj)}` : ''}`;
  };

  const scheduleReconnect = () => {
    if (reconnectTimer !== null) {
      return;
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
    const socket = new WebSocket(wsUrl());
    ws = socket;

    socket.onopen = () => {
      const reconnecting = connectedOnce;
      connectedOnce = true;
      attempt = 0;
      showBanner(null);
      // Re-subscribe active views on reconnect so screens catch up cleanly
      if (reconnecting) {
        for (const view of mainWatched) {
          sendRaw({ ch: 'main', data: { type: 'watch', view } });
        }
      }
      for (const msg of mainQueued.splice(0)) {
        sendRaw({ ch: 'main', data: msg });
      }
      for (const [projectId, port] of extraPorts) {
        sendRaw({ ch: 'port:open', projectId });
        if (reconnecting) {
          for (const view of port.watched) {
            sendRaw({ ch: 'port:msg', projectId, data: { type: 'watch', view } });
          }
        }
        for (const msg of port.queued.splice(0)) {
          sendRaw({ ch: 'port:msg', projectId, data: msg });
        }
      }
    };

    socket.onmessage = (event) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.ch === 'pong') {
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        return;
      }
      if (parsed.ch === 'main') {
        mainHandlers.forEach((handler) => handler(parsed.data));
      } else if (parsed.ch === 'port' && typeof parsed.projectId === 'string') {
        extraPorts.get(parsed.projectId)?.handlers.forEach((handler) => handler(parsed.data));
      } else if (parsed.ch === 'projects') {
        projectsValue = parsed.value;
        projectHandlers.forEach((handler) => handler(parsed.value));
      } else if (parsed.ch === 'shell') {
        if (parsed.type === 'theme' && typeof parsed.theme === 'string') {
          document.documentElement.dataset.relayTheme = parsed.theme;
        } else if (parsed.type === 'openUrl' && typeof parsed.url === 'string') {
          window.open(parsed.url, '_blank', 'noopener');
        } else if (parsed.type === 'say' && typeof parsed.text === 'string') {
          mainHandlers.forEach((handler) => handler({ type: 'say', text: parsed.text }));
        }
      }
    };

    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
      }
      scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // (close event triggers reconnect)
      }
    };
  };

  // Probe existing socket on device/tab wake (mobile OS offline flags frequently lie)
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
        // (triggers reconnect)
      }
    }, 4000);
  };
  document.addEventListener('visibilitychange', probeOnWake);
  window.addEventListener('online', probeOnWake);

  openSocket();

  win.relayApp = {
    postMessage(message: unknown) {
      const tagged = tagSendRequest(message, () => `${sessionToken}-${sendSeq++}`);
      trackWatch(mainWatched, tagged);
      if (!sendRaw({ ch: 'main', data: tagged })) {
        mainQueued.push(tagged);
      }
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
      switchTo(to: string, open?: string) {
        const hash = open ? `#${encodeURIComponent(open)}` : '';
        location.assign(to === 'all' ? `/all${hash}` : `/p/${encodeURIComponent(to)}${hash}`);
      },
      add() {
        const folder = window.prompt('Enter the absolute path of the project folder on the server (e.g. /home/relay/projects/myapp):');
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
          port = { queued: [], handlers: new Set(), watched: new Set() };
          extraPorts.set(id, port);
          sendRaw({ ch: 'port:open', projectId: id });
        }
        const mine = port;
        return {
          postMessage(message: unknown) {
            const tagged = tagSendRequest(message, () => `${sessionToken}-${sendSeq++}`);
            trackWatch(mine.watched, tagged);
            if (!sendRaw({ ch: 'port:msg', projectId: id, data: tagged })) {
              mine.queued.push(tagged);
            }
          },
          onMessage(handler: (data: unknown) => void) {
            mine.handlers.add(handler);
          },
          close() {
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
    getState: () => state,
    setState(next: unknown) {
      state = next;
      try {
        localStorage.setItem(STATE_KEY, JSON.stringify(next));
      } catch {
        // (optional persistence)
      }
    },
  };
  return true;
}
