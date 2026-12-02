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
          showBanner('Session expired · reloading to sign in…');
          location.reload();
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
          const opened = window.open(parsed.url, '_blank', 'noopener');
          if (!opened) {
            mainHandlers.forEach((handler) => handler({ type: 'say', text: `Open preview: ${parsed.url}` }));
          }
        } else if (parsed.type === 'say' && typeof parsed.text === 'string') {
          mainHandlers.forEach((handler) => handler({ type: 'say', text: parsed.text }));
        } else if (parsed.type === 'resubscribe') {
          const pid = typeof parsed.projectId === 'string' ? parsed.projectId : null;
          if (!pid || pid === boot?.projectId) {
            for (const view of mainWatched) {
              sendRaw({ ch: 'main', data: { type: 'watch', view } });
            }
          }
          if (pid) {
            const extra = extraPorts.get(pid);
            if (extra) {
              for (const view of extra.watched) {
                sendRaw({ ch: 'port:msg', projectId: pid, data: { type: 'watch', view } });
              }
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

  // Register PWA service worker for offline shell caching & Web Push notifications
  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }

  // Poll `/api/server/status` for available Relay image updates (lights up Relay's built-in footer Update button)
  type WebUpdateShown = { version: string; waiting?: string };
  let updateState: WebUpdateShown | null = null;
  const updateHandlers = new Set<(value: unknown) => void>();
  const setUpdateState = (next: WebUpdateShown | null) => {
    const same = updateState?.version === next?.version && updateState?.waiting === next?.waiting;
    if (same) {
      return;
    }
    updateState = next;
    updateHandlers.forEach((h) => h(next));
  };
  const pollServerUpdate = () => {
    void fetch('/api/server/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { updateAvailable?: boolean; latestTag?: string | null; updateInProgress?: boolean } | null) => {
        if (!data) {
          return;
        }
        if (data.updateInProgress) {
          setUpdateState({ version: data.latestTag || 'latest', waiting: 'Updating Relay…' });
        } else if (data.updateAvailable) {
          setUpdateState({ version: data.latestTag || 'latest' });
        } else {
          setUpdateState(null);
        }
      })
      .catch(() => undefined);
  };
  pollServerUpdate();
  setInterval(pollServerUpdate, 5 * 60_000);

  const installServerUpdate = () => {
    setUpdateState({ version: updateState?.version || 'latest', waiting: 'Updating Relay…' });
    void fetch('/api/server/update', { method: 'POST', headers: { 'X-Relay-Action': '1' } })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { message?: string };
          mainHandlers.forEach((h) => h({ type: 'say', text: body.message || 'Relay update failed.' }));
          pollServerUpdate();
        }
      })
      .catch(() => undefined);
  };

  openSocket();

  const MAX_OFFLINE_QUEUE = 50;
  const enqueue = (queue: unknown[], message: unknown) => {
    // Watch frames are already replayed automatically from `watched` sets on reconnect
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'watch') {
      return;
    }
    if (queue.length >= MAX_OFFLINE_QUEUE) {
      queue.shift();
    }
    queue.push(message);
  };

  win.relayApp = {
    postMessage(message: unknown) {
      const tagged = tagSendRequest(message, () => `${sessionToken}-${sendSeq++}`);
      trackWatch(mainWatched, tagged);
      if (!sendRaw({ ch: 'main', data: tagged })) {
        enqueue(mainQueued, tagged);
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
        const query = open ? `?open=${encodeURIComponent(open)}` : '';
        location.assign(to === 'all' ? `/all${query}` : `/p/${encodeURIComponent(to)}${query}`);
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
              enqueue(mine.queued, tagged);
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
    update: {
      get: () => updateState,
      on(handler: (value: unknown) => void) {
        updateHandlers.add(handler);
        return () => updateHandlers.delete(handler);
      },
      install: installServerUpdate,
      now: installServerUpdate,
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

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

/** Checks whether Web Push is supported & currently subscribed on this browser/device. */
export async function getWebPushState(): Promise<{ supported: boolean; subscribed: boolean; permission: NotificationPermission | 'unsupported' }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { supported: false, subscribed: false, permission: 'unsupported' };
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return { supported: true, subscribed: Boolean(sub), permission: Notification.permission };
  } catch {
    return { supported: true, subscribed: false, permission: Notification.permission };
  }
}

/** Subscribes this browser/device PWA to `relay-server` Web Push notifications. */
export async function subscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { ok: false, message: 'Web Push is not supported in this browser (install Relay as an app or enable browser notifications).' };
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    return { ok: false, message: 'Notification permission was not granted.' };
  }
  const keyRes = await fetch('/api/push/key', { cache: 'no-store' });
  if (!keyRes.ok) {
    return { ok: false, message: 'Could not read server push key.' };
  }
  const { publicKey } = (await keyRes.json()) as { publicKey?: string };
  if (!publicKey) {
    return { ok: false, message: 'Server push key is missing.' };
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(publicKey),
    });
  }
  const save = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
    body: JSON.stringify(sub.toJSON()),
  });
  return save.ok ? { ok: true } : { ok: false, message: 'Could not save push subscription.' };
}

/** Unsubscribes this browser/device from `relay-server` Web Push notifications. */
export async function unsubscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { ok: true };
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ endpoint }),
      });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not unsubscribe.' };
  }
}
