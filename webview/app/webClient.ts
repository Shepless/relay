/**
 * Browser WebSocket transport for `relay-server` (Phase 1): installs `window.relayApp` when Relay
 * is loaded in a regular browser or Home-Screen PWA (no Electron preload, no VS Code webview API).
 *
 * Uses one resilient WebSocket with exponential jittered backoff, wake-from-sleep ping probes,
 * automatic `watch` view re-subscription on reconnect, `clientRequestId` tagging + retry on
 * `session.send`, consolidated server update controller, and Web Push helpers.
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

/** Server status payload returned by `GET /api/server/status`. */
export interface ServerStatusData {
  version: string;
  assetTag?: string;
  hostname?: string;
  uptimeSec: number;
  enginesUp: number;
  projects: number;
  freeDiskBytes: number | null;
  updateAvailable?: boolean;
  latestTag?: string | null;
  updateInProgress?: boolean;
  updater?: { lastResult?: { ok?: boolean; message?: string; rolledBack?: boolean } | null } | null;
}

/** Minimal update indicator shared with Electron's `Shell.tsx` footer/header bar. */
export interface WebUpdateShown {
  version: string;
  waiting?: string;
}

/** Full server status & update state consumed by `Settings › Relay server`. */
export interface WebServerUpdateSnapshot {
  status: ServerStatusData | null;
  checking: boolean;
  updating: boolean;
  note?: string;
  lastResult: { ok?: boolean; message?: string; rolledBack?: boolean } | null;
}

/** Consolidated server update controller exposed on `window.relayApp.update`. */
export interface WebUpdateController {
  get(): WebUpdateShown | null;
  on(handler: (value: WebUpdateShown | null) => void): () => void;
  install(): Promise<{ ok: boolean; message?: string }>;
  check(): Promise<ServerStatusData | null>;
  status(): WebServerUpdateSnapshot;
  onStatus(handler: (snap: WebServerUpdateSnapshot) => void): () => void;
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
  if (win.relayApp || typeof win.acquireVsCodeApi === 'function') {
    return false;
  }
  if (document.documentElement.dataset.relayWeb !== '1') {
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

  const RELOAD_GUARD_KEY = 'relay.web.lastReload';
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
    // Watch frames are already replayed automatically from `watched` sets on reconnect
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

  // Consolidated server status & self-update controller (shared by Shell footer/header + Settings › Relay server)
  let updateState: WebUpdateShown | null = null;
  let serverStatus: ServerStatusData | null = null;
  let updateChecking = false;
  let updateBusy = false;
  let updateTriggered = false;
  let updateNote: string | undefined;
  let updateLastResult: { ok?: boolean; message?: string; rolledBack?: boolean } | null = null;
  let updatePollTimer: ReturnType<typeof setTimeout> | null = null;
  let activeCheck: Promise<ServerStatusData | null> | null = null;
  const updateHandlers = new Set<(value: WebUpdateShown | null) => void>();
  const statusHandlers = new Set<(snap: WebServerUpdateSnapshot) => void>();

  const snapshotOf = (): WebServerUpdateSnapshot => ({
    status: serverStatus,
    checking: updateChecking,
    updating: updateBusy || Boolean(serverStatus?.updateInProgress),
    note: updateNote,
    lastResult: updateLastResult,
  });

  const notifyStatus = () => {
    const snap = snapshotOf();
    statusHandlers.forEach((h) => h(snap));
  };

  const setUpdateState = (next: WebUpdateShown | null) => {
    const same = updateState?.version === next?.version && updateState?.waiting === next?.waiting;
    if (same) {
      return;
    }
    updateState = next;
    updateHandlers.forEach((h) => h(next));
  };

  const clearUpdatePoll = () => {
    if (updatePollTimer !== null) {
      clearTimeout(updatePollTimer);
      updatePollTimer = null;
    }
  };

  const scheduleUpdatePoll = (delayMs: number) => {
    clearUpdatePoll();
    updatePollTimer = setTimeout(() => {
      updatePollTimer = null;
      void pollServerUpdate();
    }, delayMs);
  };

  const pollServerUpdate = (): Promise<ServerStatusData | null> => {
    if (activeCheck) {
      return activeCheck;
    }
    updateChecking = true;
    notifyStatus();
    activeCheck = fetch('/api/server/status', { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<ServerStatusData>) : null))
      .then((data) => {
        if (!data) {
          return null;
        }
        const incomingTag = data.assetTag || data.version;
        if (knownVersion && incomingTag && incomingTag !== knownVersion) {
          triggerReload('Relay updated · reloading…', incomingTag);
          return data;
        }
        if (!knownVersion && incomingTag) {
          knownVersion = incomingTag;
        }
        serverStatus = data;
        if (data.updater?.lastResult !== undefined) {
          updateLastResult = data.updater.lastResult ?? null;
        }
        if (data.updateInProgress) {
          updateBusy = true;
          updateTriggered = true;
          setUpdateState({ version: data.latestTag || 'latest', waiting: 'Updating Relay…' });
          scheduleUpdatePoll(4000);
        } else {
          clearUpdatePoll();
          const succeeded = updateTriggered && data.updater?.lastResult?.ok === true;
          updateBusy = false;
          updateTriggered = false;
          if (succeeded) {
            triggerReload('Relay updated · reloading…');
            return data;
          }
          if (data.updater?.lastResult?.ok === false && data.updater.lastResult.message) {
            updateNote = data.updater.lastResult.message;
          } else if (!data.updateAvailable) {
            updateNote = undefined;
          }
          setUpdateState(data.updateAvailable ? { version: data.latestTag || 'latest' } : null);
        }
        return data;
      })
      .catch(() => {
        if (updateTriggered) {
          // Server is likely mid-restart: keep checking until it returns
          scheduleUpdatePoll(3000);
        }
        return null;
      })
      .finally(() => {
        activeCheck = null;
        updateChecking = false;
        notifyStatus();
      });
    return activeCheck;
  };

  const installServerUpdate = async (): Promise<{ ok: boolean; message?: string }> => {
    if (updateBusy || serverStatus?.updateInProgress) {
      return { ok: false, message: 'An update is already in progress.' };
    }
    updateBusy = true;
    updateTriggered = true;
    updateNote = 'Backing up relay.db and applying update…';
    setUpdateState({ version: serverStatus?.latestTag || updateState?.version || 'latest', waiting: 'Updating Relay…' });
    notifyStatus();
    try {
      const res = await fetch('/api/server/update', { method: 'POST', headers: { 'X-Relay-Action': '1' } });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; rolledBack?: boolean };
      if (!res.ok) {
        const message = body.message || 'Relay update failed.';
        updateBusy = false;
        updateTriggered = false;
        updateLastResult = { ok: false, message, ...(typeof body.rolledBack === 'boolean' ? { rolledBack: body.rolledBack } : {}) };
        updateNote = message;
        mainHandlers.forEach((h) => h({ type: 'say', text: message }));
        notifyStatus();
        void pollServerUpdate();
        return { ok: false, message };
      }
      updateNote = body.message || 'Update started — reconnecting…';
      notifyStatus();
      scheduleUpdatePoll(3000);
      return { ok: true, message: updateNote };
    } catch {
      updateNote = 'Server restarting — reconnecting automatically…';
      notifyStatus();
      scheduleUpdatePoll(3000);
      return { ok: true, message: updateNote };
    }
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
      // Refresh server status immediately on open/reconnect (detects completed updates & clears stale progress)
      void pollServerUpdate();
      // Subscribe active views on EVERY open (initial connect AND reconnect): `enqueue()`
      // intentionally skips `watch` frames so `mainWatched` / `port.watched` is the single
      // source of truth whenever views are registered while the socket is still connecting.
      for (const view of mainWatched) {
        sendRaw({ ch: 'main', data: { type: 'watch', view } });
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
      // Notify bridges to re-read open transcripts / non-view queries after wake or reconnect
      if (reconnecting) {
        mainHandlers.forEach((handler) => handler({ type: 'reconnected' }));
        for (const port of extraPorts.values()) {
          port.handlers.forEach((handler) => handler({ type: 'reconnected' }));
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
        clearPongTimer();
        return;
      }
      if (parsed.ch === 'main') {
        clearInFlightOnResponse(mainInFlight, parsed.data);
        mainHandlers.forEach((handler) => handler(parsed.data));
      } else if (parsed.ch === 'port' && typeof parsed.projectId === 'string') {
        const port = extraPorts.get(parsed.projectId);
        if (port) {
          clearInFlightOnResponse(port.inFlight, parsed.data);
          port.handlers.forEach((handler) => handler(parsed.data));
        }
      } else if (parsed.ch === 'projects') {
        projectsValue = parsed.value;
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
          location.assign(parsed.url);
        } else if (parsed.type === 'theme' && typeof parsed.theme === 'string') {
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

  void pollServerUpdate();
  setInterval(() => void pollServerUpdate(), 5 * 60_000);

  openSocket();

  const updateController: WebUpdateController = {
    get: () => updateState,
    on(handler: (value: WebUpdateShown | null) => void) {
      updateHandlers.add(handler);
      return () => updateHandlers.delete(handler);
    },
    install: installServerUpdate,
    check: pollServerUpdate,
    status: snapshotOf,
    onStatus(handler: (snap: WebServerUpdateSnapshot) => void) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
  };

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
      switchTo(to: string, open?: string) {
        const query = open ? `?open=${encodeURIComponent(open)}` : '';
        location.assign(to === 'all' ? `/all${query}` : `/p/${encodeURIComponent(to)}${query}`);
      },
      add() {
        window.dispatchEvent(new CustomEvent('relay:open-add-project'));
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
        // (optional persistence)
      }
    },
  };
  return true;
}

/** Reads the consolidated web update controller installed on `window.relayApp.update`, if present. */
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

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) {
    return false;
  }
  const view = new Uint8Array(a);
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function serviceWorkerReady(timeoutMs = 5000): Promise<ServiceWorkerRegistration> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Service worker is not ready yet. Reload and try again.')), timeoutMs);
    navigator.serviceWorker.ready.then(
      (reg) => {
        clearTimeout(timer);
        resolve(reg);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Checks whether Web Push is supported & currently subscribed on this browser/device (verifying VAPID key match). */
export async function getWebPushState(): Promise<{ supported: boolean; subscribed: boolean; permission: NotificationPermission | 'unsupported' }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { supported: false, subscribed: false, permission: 'unsupported' };
  }
  try {
    const reg = await serviceWorkerReady(5000);
    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      return { supported: true, subscribed: false, permission: Notification.permission };
    }
    try {
      const keyRes = await fetch('/api/push/key', { cache: 'no-store' });
      if (keyRes.ok) {
        const { publicKey } = (await keyRes.json()) as { publicKey?: string };
        if (publicKey && sub.options?.applicationServerKey && !sameBytes(sub.options.applicationServerKey, base64UrlToUint8Array(publicKey))) {
          return { supported: true, subscribed: false, permission: Notification.permission };
        }
      }
    } catch {
      // Offline or transient error: fall back to local subscription presence
    }
    return { supported: true, subscribed: true, permission: Notification.permission };
  } catch {
    return { supported: true, subscribed: false, permission: Notification.permission };
  }
}

/** Subscribes this browser/device PWA to `relay-server` Web Push notifications. */
export async function subscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { ok: false, message: 'Web Push is not supported in this browser (install Relay as an app or enable browser notifications).' };
  }
  try {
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
    const appKey = base64UrlToUint8Array(publicKey);
    const reg = await serviceWorkerReady(5000);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options?.applicationServerKey && !sameBytes(sub.options.applicationServerKey, appKey)) {
      // Server VAPID key rotated: drop stale browser subscription and re-subscribe with current key
      await sub.unsubscribe().catch(() => undefined);
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey,
      });
    }
    const save = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
      body: JSON.stringify(sub.toJSON()),
    });
    if (!save.ok) {
      const body = (await save.json().catch(() => ({}))) as { message?: string };
      return { ok: false, message: body.message || 'Could not save push subscription.' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not enable push notifications.' };
  }
}

/** Unsubscribes this browser/device from `relay-server` Web Push notifications. */
export async function unsubscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { ok: true };
  }
  try {
    const reg = await serviceWorkerReady(5000);
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      try {
        await fetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
          body: JSON.stringify({ endpoint }),
        });
      } catch {
        // Local browser subscription is already removed; server will prune dead endpoint automatically
        return { ok: true, message: 'Push notifications disabled on this device.' };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not unsubscribe.' };
  }
}
