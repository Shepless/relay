/**
 * Transport shim allowing `src/app/engine/main.ts` to run identically under either:
 * 1. Electron `utilityProcess` (`process.parentPort` + transferred `MessagePort`s), OR
 * 2. Plain Node `child_process.fork()` (`process.send` / `process.on('message')` with multiplexed virtual ports).
 */

export interface MessagePortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  postMessage(message: unknown): void;
  start(): void;
}

export interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown; ports: MessagePortLike[] }) => void): void;
  postMessage(message: unknown): void;
}

/** Envelope sent over Node IPC (`child_process.fork`) for virtual client ports. */
export type VirtualPortEnvelope =
  | { __vport: 'open'; portId: string }
  | { __vport: 'msg'; portId: string; data: unknown }
  | { __vport: 'close'; portId: string };

export function isVirtualPortEnvelope(value: unknown): value is VirtualPortEnvelope {
  return !!value && typeof value === 'object' && typeof (value as { __vport?: unknown }).__vport === 'string';
}

interface NodeIpcChannel {
  send(message: unknown): boolean;
  on(event: 'message', listener: (message: unknown) => void): void;
}

/** Creates a `ParentPort` over Node `child_process.fork` IPC (`process.send` / `process.on('message')`). */
export function createNodeIpcParentPort(ipc: NodeIpcChannel): ParentPort {
  const messageListeners = new Set<(event: { data: unknown; ports: MessagePortLike[] }) => void>();
  const ports = new Map<
    string,
    {
      started: boolean;
      closed: boolean;
      queued: unknown[];
      onMessage: Set<(event: { data: unknown }) => void>;
      onClose: Set<() => void>;
    }
  >();

  ipc.on('message', (raw) => {
    if (isVirtualPortEnvelope(raw)) {
      if (raw.__vport === 'open') {
        const entry = { started: false, closed: false, queued: [] as unknown[], onMessage: new Set<(event: { data: unknown }) => void>(), onClose: new Set<() => void>() };
        ports.set(raw.portId, entry);
        const vport: MessagePortLike = {
          on(event, listener) {
            if (event === 'message') {
              entry.onMessage.add(listener as (event: { data: unknown }) => void);
            } else if (event === 'close') {
              entry.onClose.add(listener as () => void);
            }
          },
          postMessage(data) {
            if (!entry.closed) {
              ipc.send({ __vport: 'msg', portId: raw.portId, data } satisfies VirtualPortEnvelope);
            }
          },
          start() {
            entry.started = true;
            for (const queued of entry.queued.splice(0)) {
              for (const fn of [...entry.onMessage]) {
                fn({ data: queued });
              }
            }
          },
        };
        for (const fn of [...messageListeners]) {
          fn({ data: { type: 'port' }, ports: [vport] });
        }
        return;
      }
      const entry = ports.get(raw.portId);
      if (!entry) {
        return;
      }
      if (raw.__vport === 'msg') {
        if (!entry.started) {
          entry.queued.push(raw.data);
        } else {
          for (const fn of [...entry.onMessage]) {
            fn({ data: raw.data });
          }
        }
        return;
      }
      if (raw.__vport === 'close') {
        if (!entry.closed) {
          entry.closed = true;
          ports.delete(raw.portId);
          for (const fn of [...entry.onClose]) {
            fn();
          }
        }
      }
      return;
    }
    for (const fn of [...messageListeners]) {
      fn({ data: raw, ports: [] });
    }
  });

  return {
    on(event, listener) {
      if (event === 'message') {
        messageListeners.add(listener);
      }
    },
    postMessage(message) {
      ipc.send(message);
    },
  };
}

/** Returns Electron's `process.parentPort` when present, else adapts Node `fork()` IPC when present. */
export function resolveParentPort(): ParentPort | undefined {
  const electronPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
  if (electronPort) {
    return electronPort;
  }
  if (typeof process.send === 'function') {
    return createNodeIpcParentPort({
      send: (message) => {
        if (!process.connected) {
          return false;
        }
        try {
          return process.send?.(message) ?? false;
        } catch {
          return false;
        }
      },
      on: (event, listener) => void process.on(event, listener),
    });
  }
  return undefined;
}
