/**
 * Consolidated server status & click-to-update controller for web mode (`GET /api/server/status`, `POST /api/server/update`).
 * Strictly owns update availability and apply progress — bundle reload detection lives solely in the WebSocket `hello` handler.
 */

export interface ServerStatusData {
  version: string;
  hostname?: string;
  uptimeSec: number;
  enginesUp: number;
  projects: number;
  freeDiskBytes: number | null;
  disk?: { freeBytes: number | null; totalBytes: number | null };
  cpuCount?: number;
  memory?: { rss: number; freeSystem: number; availableSystem?: number; totalSystem: number };
  loadAvg?: number[];
  updateAvailable?: boolean;
  latestTag?: string | null;
  updateInProgress?: boolean;
  updater?: { lastResult?: { ok?: boolean; message?: string; rolledBack?: boolean } | null } | null;
}

export interface WebUpdateShown {
  version: string;
  waiting?: string;
}

export interface WebServerUpdateSnapshot {
  status: ServerStatusData | null;
  checking: boolean;
  updating: boolean;
  restarting: boolean;
  note?: string;
  lastResult?: { ok?: boolean; message?: string; rolledBack?: boolean } | null;
}

export interface WebUpdateController {
  get(): WebUpdateShown | null;
  on(handler: (value: WebUpdateShown | null) => void): () => void;
  install(): Promise<{ ok: boolean; message?: string }>;
  restart(): Promise<{ ok: boolean; message?: string }>;
  check(): Promise<ServerStatusData | null>;
  status(): WebServerUpdateSnapshot;
  onStatus(handler: (snap: WebServerUpdateSnapshot) => void): () => void;
}

export function createServerUpdateController(onSay: (text: string) => void): WebUpdateController {
  let updateState: WebUpdateShown | null = null;
  let serverStatus: ServerStatusData | null = null;
  let updateChecking = false;
  let updateBusy = false;
  let restartBusy = false;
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
    updating: updateBusy || Boolean(serverStatus?.updateInProgress && !restartBusy),
    restarting: restartBusy,
    note: updateNote,
    lastResult: updateLastResult,
  });

  const notifyStatus = () => {
    const snap = snapshotOf();
    statusHandlers.forEach((h) => h(snap));
  };

  const setUpdateState = (next: WebUpdateShown | null) => {
    const prev = updateState;
    if (prev?.version === next?.version && prev?.waiting === next?.waiting) {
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
          updateBusy = false;
          restartBusy = false;
          updateTriggered = false;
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
        onSay(message);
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

  const restartServer = async (): Promise<{ ok: boolean; message?: string }> => {
    if (updateBusy || restartBusy || serverStatus?.updateInProgress) {
      return { ok: false, message: 'An update or restart is already in progress.' };
    }
    restartBusy = true;
    updateTriggered = true;
    updateNote = 'Restarting Relay server — reconnecting automatically…';
    notifyStatus();
    try {
      const res = await fetch('/api/server/restart', { method: 'POST', headers: { 'X-Relay-Action': '1' } });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (!res.ok) {
        const message = body.message || 'Relay restart failed.';
        restartBusy = false;
        updateTriggered = false;
        updateNote = message;
        onSay(message);
        notifyStatus();
        return { ok: false, message };
      }
      updateNote = body.message || 'Restarting Relay server — reconnecting shortly…';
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

  return {
    get: () => updateState,
    on(handler) {
      updateHandlers.add(handler);
      return () => updateHandlers.delete(handler);
    },
    install: installServerUpdate,
    restart: restartServer,
    check: pollServerUpdate,
    status: snapshotOf,
    onStatus(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
  };
}
