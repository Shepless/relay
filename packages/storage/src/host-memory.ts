// `@relay-v3/storage/host-memory`: macOS available memory, sampled off the event loop. Shared by the server's pressure
// monitor and the worker's heartbeat; Node built-ins and the contract only, so the worker bundle gets no SQLite.
import { vmStatAvailableBytes } from '@relay-v3/contract';
import { execFile } from 'node:child_process';

/** How long a reading is served before a new one is started: the server's hard-floor check asks on every lease request. */
const TTL_MS = 2_000;
/** `vm_stat` answers in a few milliseconds; past this it is stuck and is killed. */
const TIMEOUT_MS = 1_000;

/** Available memory in bytes, answered at once. `dispose` ends any read in flight and starts no more. */
export interface MemorySampler {
  read(): number;
  dispose(): void;
}

interface VmStatOptions {
  readonly encoding: 'utf8';
  readonly timeout: number;
  readonly killSignal: 'SIGKILL';
  readonly signal: AbortSignal;
}

interface MacMemoryReaders {
  readonly freemem: () => number;
  readonly now?: () => number;
  readonly exec?: (file: string, args: readonly string[], options: VmStatOptions, done: (error: Error | null, stdout: string) => void) => unknown;
}

/**
 * Free plus inactive pages from `vm_stat`. `read` never waits: it answers the last reading and, once that is 2 s old,
 * starts one replacement (never two at a time). Until a first reading lands, and after a failed one, it answers
 * `os.freemem()`, which leaves reclaimable cache out and so errs toward caution. The first read starts at once.
 */
export function createMacMemorySampler({ freemem, now = Date.now, exec = execFile }: MacMemoryReaders): MemorySampler {
  const disposed = new AbortController();
  let bytes: number | null = null;
  let readAt = -Infinity;
  let pending = false;
  const settle = (error: Error | null, stdout: string): void => {
    pending = false;
    readAt = now();
    bytes = error === null ? vmStatAvailableBytes(stdout) : null;
  };
  const refresh = (): void => {
    if (pending || disposed.signal.aborted || now() - readAt < TTL_MS) return;
    pending = true;
    try {
      exec('vm_stat', [], { encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL', signal: disposed.signal }, settle);
    } catch (error) {
      // a spawn refused outright (out of file handles or memory) is one more failed reading
      settle(error as Error, '');
    }
  };
  refresh();
  return {
    read: () => {
      refresh();
      return bytes ?? freemem();
    },
    dispose: () => disposed.abort(),
  };
}
