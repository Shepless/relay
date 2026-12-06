import { monitorEventLoopDelay } from 'node:perf_hooks';

/** How long the engine's thread kept work waiting over the last minute, in milliseconds. */
export interface LoopDelayReading {
  /** Nine requests in ten waited no longer than this. */
  p90: number;
  /** The longest wait. */
  max: number;
}

/** What is read of Node's event-loop delay monitor (`monitorEventLoopDelay`): its values are in nanoseconds. */
export interface DelayMonitor {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  percentile(percentile: number): number;
  readonly max: number;
}

interface Timers {
  setInterval(callback: () => void, ms: number): { unref(): unknown };
  clearInterval(handle: unknown): void;
}

const MINUTE = 60_000;
const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e6);

/**
 * The engine measuring its own thread: once a minute the worst and the 90th-percentile delay are read, logged as one
 * `engine.loop_delay` line and handed on (to Health), and the monitor begun again. Its timer never keeps the engine alive.
 */
export function watchLoopDelay(deps: { log: { info(event: string, facts?: unknown): void }; onReading(reading: LoopDelayReading): void; monitor?: DelayMonitor; timers?: Timers; every?: number }): { stop(): void } {
  const monitor = deps.monitor ?? monitorEventLoopDelay({ resolution: 20 });
  const timers: Timers = deps.timers ?? { setInterval: (callback, every) => setInterval(callback, every), clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>) };
  monitor.enable();
  const handle = timers.setInterval(() => {
    const reading = { p90: ms(monitor.percentile(90)), max: ms(monitor.max) };
    monitor.reset();
    deps.log.info('engine.loop_delay', reading);
    deps.onReading(reading);
  }, deps.every ?? MINUTE);
  handle.unref();
  return {
    stop: () => {
      timers.clearInterval(handle);
      monitor.disable();
    },
  };
}
