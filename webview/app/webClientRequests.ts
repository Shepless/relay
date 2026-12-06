/**
 * Requests over the web client's socket: tagging `session.send`, tracking in-flight requests,
 * matching replies, queueing while offline and retrying (once) after a reconnect.
 */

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

export type InFlightEntry = {
  id: number;
  msg: unknown;
  retries: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** The socket state the request part shares with the connection part. */
export type RequestShared = {
  ws: WebSocket | null;
  connectedOnce: boolean;
  sendSeq: number;
  readonly sessionToken: string;
};

export function trackWatch(set: Set<string>, message: unknown): void {
  if (!message || typeof message !== 'object') {
    return;
  }
  const msg = message as { type?: unknown; view?: unknown };
  if (msg.type === 'watch' && typeof msg.view === 'string') {
    set.add(msg.view);
  } else if (msg.type === 'unwatch' && typeof msg.view === 'string') {
    set.delete(msg.view);
  }
}

export function sendRaw(shared: RequestShared, payload: unknown): boolean {
  const ws = shared.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function failRequest(handlers: Set<(data: unknown) => void>, id: number, message: string): void {
  const payload = {
    type: 'response',
    id,
    response: { ok: false, error: { code: 'failed', issues: [message] } },
  };
  handlers.forEach((handler) => handler(payload));
}

export function clearInFlightOnResponse(inFlight: Map<number, InFlightEntry>, data: unknown): void {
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
}

const MAX_OFFLINE_QUEUE = 50;
export function enqueue(queue: unknown[], message: unknown): void {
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
}

function armTimeout(
  inFlight: Map<number, InFlightEntry>,
  queued: unknown[],
  handlers: Set<(data: unknown) => void>,
  entry: InFlightEntry,
  timeoutMs: number,
): void {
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
}

export function handleDisconnectInFlight(
  inFlight: Map<number, InFlightEntry>,
  queued: unknown[],
  handlers: Set<(data: unknown) => void>,
): void {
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
}

export function sendTracked(
  shared: RequestShared,
  inFlight: Map<number, InFlightEntry>,
  queued: unknown[],
  handlers: Set<(data: unknown) => void>,
  watched: Set<string>,
  envelope: (data: unknown) => unknown,
  message: unknown,
): void {
  const tagged = tagSendRequest(message, () => `${shared.sessionToken}-${shared.sendSeq++}`);
  trackWatch(watched, tagged);
  const reqId = requestIdOf(tagged);
  if (sendRaw(shared, envelope(tagged))) {
    if (reqId !== null) {
      inFlight.set(reqId, { id: reqId, msg: tagged, retries: 0, timer: null });
    }
    return;
  }
  if (reqId !== null && shared.connectedOnce && !isRetryableRequest(tagged)) {
    queueMicrotask(() => failRequest(handlers, reqId, 'Offline: could not reach Relay server. Please try again.'));
    return;
  }
  enqueue(queued, tagged);
  if (reqId !== null) {
    const entry: InFlightEntry = { id: reqId, msg: tagged, retries: 0, timer: null };
    inFlight.set(reqId, entry);
    armTimeout(inFlight, queued, handlers, entry, shared.connectedOnce ? 15_000 : 25_000);
  }
}
