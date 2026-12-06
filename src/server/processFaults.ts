/** What `onProcessFaults` listens on: `process` itself, or a stand-in in a test. */
export interface FaultSource {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (fault: unknown) => void): unknown;
}

/** A fault as one log line: its stack when it has one, else what it says. */
export function describeFault(fault: unknown): string {
  return fault instanceof Error ? fault.stack ?? `${fault.name}: ${fault.message}` : String(fault);
}

/**
 * Replaces Node's default for a fault nobody caught (end the process at once, nothing in Relay's log) with a logged,
 * clean stop: each fault is logged with its stack, and the first one runs `shutdown`, the same path a normal stop
 * takes. A fault that arrives while shutting down is logged only. The process is never left running after a fault:
 * once one is uncaught, its state is not to be trusted.
 */
export function onProcessFaults(log: (line: string) => void, shutdown: () => void, source: FaultSource = process): void {
  let faulted = false;
  const handle = (kind: string) => (fault: unknown) => {
    log(`${kind}${faulted ? ' (while shutting down)' : ''}: ${describeFault(fault)}`);
    if (faulted) {
      return;
    }
    faulted = true;
    shutdown();
  };
  source.on('unhandledRejection', handle('unhandled rejection'));
  source.on('uncaughtException', handle('uncaught exception'));
}
