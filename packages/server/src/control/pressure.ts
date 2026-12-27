import { vmStatAvailableBytes, type RpcOutput } from '@relay-v3/contract';
import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, cpus, freemem, loadavg, totalmem } from 'node:os';

/** How hard the host is pressed, mildest first. */
export type PressureLevel = NonNullable<RpcOutput<'global.server.status'>['governor']>['pressure'];
const LEVELS = ['normal', 'elevated', 'saturated', 'critical'] as const satisfies readonly PressureLevel[];

/** What the host measures now. `memFraction` is available memory over total; `loadPerCore` is load1m over usable cores. */
export interface PressureReading {
  readonly level: PressureLevel;
  readonly cpuPercent: number;
  readonly load1m: number;
  readonly loadPerCore: number;
  readonly memAvailableBytes: number;
  readonly memTotalBytes: number;
  readonly diskFreeBytes: number;
}

/** A hard floor the host is below: no disk is persistent (a request is refused), no memory holds every grant. */
export type HardFloor = 'disk' | 'memory';

/** What the governor asks of the host's pressure: the latest reading, and whether a hard floor is crossed now. */
export interface HostPressure {
  current(): PressureReading;
  floor(): HardFloor | null;
}

/** The raw readings, so a test drives them by hand. CPU times are summed over the usable cores since boot. */
export interface HostReadings {
  cpuTimes(): { readonly idleMs: number; readonly totalMs: number };
  load1m(): number;
  memory(): { readonly availableBytes: number; readonly totalBytes: number };
  diskFreeBytes(): number;
}

interface MonitorOptions {
  readonly readings: HostReadings;
  /** The CPUs this process may run on (`Cpus_allowed_list`). */
  readonly cpus: readonly number[];
  readonly minFreeMemoryBytes: number;
  readonly minFreeDiskBytes: number;
  readonly now: () => number;
  /** Runs `run` every `ms` without keeping the process alive; answers the function that stops it. */
  readonly every?: (ms: number, run: () => void) => () => void;
  readonly sampleMs?: number;
}

const SAMPLE_MS = 2_000;
/** How much each 2 s CPU sample moves the average: about the last 10 s weigh most. */
const EWMA_ALPHA = 0.3;
/** How long a free-disk reading (a `statfs` call) is trusted: requests come in bursts, the disk fills slowly. */
const DISK_TTL_MS = 5_000;

/**
 * Each level's thresholds: `enter` moves the host up to it, and it stays there until `stay` no longer holds, so a
 * reading hovering at one threshold does not flap the governor between levels.
 */
interface Band {
  readonly cpu: number;
  readonly loadPerCore: number;
  readonly memFraction: number;
}
const BANDS: Readonly<Record<'elevated' | 'saturated', { readonly enter: Band; readonly stay: Band }>> = {
  elevated: { enter: { cpu: 70, loadPerCore: 1, memFraction: 0.2 }, stay: { cpu: 60, loadPerCore: 0.85, memFraction: 0.25 } },
  saturated: { enter: { cpu: 90, loadPerCore: 1.5, memFraction: 0.1 }, stay: { cpu: 80, loadPerCore: 1.25, memFraction: 0.15 } },
};
/** Critical clears only once memory and disk are this far back above their floors. */
const CRITICAL_STAY = { memory: 1.5, disk: 1.2 } as const;

const pressed = (reading: Omit<PressureReading, 'level'>, band: Band): boolean =>
  reading.cpuPercent >= band.cpu ||
  reading.loadPerCore >= band.loadPerCore ||
  reading.memAvailableBytes <= band.memFraction * reading.memTotalBytes;

/**
 * The host's live pressure: a 2 s EWMA of CPU busy percent over the usable cores, the 1-minute load per usable core,
 * `MemAvailable` and free disk (cached for 5 s), folded through hysteresis into one of `normal`, `elevated`,
 * `saturated` and `critical` (a hard memory or disk floor). Its timer runs only while something needs it (an engine
 * running, a request waiting) and never keeps the process alive; read while idle, it samples on demand.
 */
export class HostPressureMonitor implements HostPressure {
  private readonly sampleMs: number;
  private readonly demand = new Set<string>();
  private readonly listeners: (() => void)[] = [];
  private readonly stopListeners: (() => void)[] = [];
  private stopTimer: (() => void) | null = null;
  private last: { readonly at: number; readonly idleMs: number; readonly totalMs: number } | null = null;
  private cpuEwma: number | null = null;
  private level: PressureLevel = 'normal';
  private reading: PressureReading | null = null;
  private disk = { readAt: -Infinity, freeBytes: 0 };

  constructor(private readonly options: MonitorOptions) {
    this.sampleMs = options.sampleMs ?? SAMPLE_MS;
  }

  /** Runs `listener` after every timed sample: the arbiter re-weighs its waiters on each. */
  onSample(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Runs `listener` whenever the timer stops, after which no sample says how the host is. */
  onStop(listener: () => void): void {
    this.stopListeners.push(listener);
  }

  /** Says whether `source` (engines running, requests waiting) needs the monitor; its timer runs while any does. */
  setDemand(source: string, needed: boolean): void {
    if (needed) this.demand.add(source);
    else this.demand.delete(source);
    if (this.demand.size > 0 && this.stopTimer === null) {
      // CPU use is a difference: without a baseline the first timed sample would call a busy host idle
      this.last ??= { at: this.options.now(), ...this.options.readings.cpuTimes() };
      this.stopTimer = (this.options.every ?? unrefInterval)(this.sampleMs, () => this.tick());
    } else if (this.demand.size === 0 && this.stopTimer !== null) {
      this.stopTimer();
      this.stopTimer = null;
      for (const listener of this.stopListeners) listener();
    }
  }

  get running(): boolean {
    return this.stopTimer !== null;
  }

  current(): PressureReading {
    if (this.reading === null || this.options.now() - (this.last?.at ?? -Infinity) >= this.sampleMs) this.sample();
    return this.reading!;
  }

  floor(): HardFloor | null {
    const { minFreeDiskBytes, minFreeMemoryBytes } = this.options;
    if (this.freeDiskBytes() < minFreeDiskBytes) return 'disk';
    if (this.options.readings.memory().availableBytes < minFreeMemoryBytes) return 'memory';
    return null;
  }

  private tick(): void {
    this.sample();
    for (const listener of this.listeners) listener();
  }

  private sample(): void {
    const { readings, cpus: usable, now } = this.options;
    const times = readings.cpuTimes();
    const at = now();
    const instant = this.last === null ? null : busyPercent(times.idleMs - this.last.idleMs, times.totalMs - this.last.totalMs);
    this.last = { at, ...times };
    if (instant !== null) this.cpuEwma = this.cpuEwma === null ? instant : EWMA_ALPHA * instant + (1 - EWMA_ALPHA) * this.cpuEwma;
    const memory = readings.memory();
    const load1m = Math.max(0, readings.load1m());
    const measured = {
      cpuPercent: Math.round((this.cpuEwma ?? 0) * 10) / 10,
      load1m,
      loadPerCore: load1m / Math.max(1, usable.length),
      memAvailableBytes: memory.availableBytes,
      memTotalBytes: memory.totalBytes,
      diskFreeBytes: this.freeDiskBytes(),
    };
    this.level = nextLevel(this.level, this.targetLevel(measured), (level) => this.stays(level, measured));
    this.reading = { ...measured, level: this.level };
  }

  /** The highest level whose `enter` thresholds the reading crosses. */
  private targetLevel(reading: Omit<PressureReading, 'level'>): PressureLevel {
    const { minFreeMemoryBytes, minFreeDiskBytes } = this.options;
    if (reading.memAvailableBytes < minFreeMemoryBytes || reading.diskFreeBytes < minFreeDiskBytes) return 'critical';
    if (pressed(reading, BANDS.saturated.enter)) return 'saturated';
    if (pressed(reading, BANDS.elevated.enter)) return 'elevated';
    return 'normal';
  }

  /** Whether the host, at `level`, is still pressed enough to stay there. */
  private stays(level: PressureLevel, reading: Omit<PressureReading, 'level'>): boolean {
    const { minFreeMemoryBytes, minFreeDiskBytes } = this.options;
    if (level === 'critical') {
      return reading.memAvailableBytes < minFreeMemoryBytes * CRITICAL_STAY.memory || reading.diskFreeBytes < minFreeDiskBytes * CRITICAL_STAY.disk;
    }
    return level === 'normal' || pressed(reading, BANDS[level].stay);
  }

  private freeDiskBytes(): number {
    const now = this.options.now();
    if (now - this.disk.readAt >= DISK_TTL_MS) this.disk = { readAt: now, freeBytes: this.options.readings.diskFreeBytes() };
    return this.disk.freeBytes;
  }
}

/** Up at once to a higher target; down one level at a time, only while the current level's `stay` no longer holds. */
function nextLevel(current: PressureLevel, target: PressureLevel, stays: (level: PressureLevel) => boolean): PressureLevel {
  let at = LEVELS.indexOf(current);
  const to = LEVELS.indexOf(target);
  if (to >= at) return target;
  while (at > to && !stays(LEVELS[at]!)) at -= 1;
  return LEVELS[at]!;
}

function busyPercent(idleMs: number, totalMs: number): number | null {
  // asked again within the same OS tick, the cores have not moved: the last average still stands
  if (totalMs <= 0) return null;
  return Math.min(100, Math.max(0, (1 - idleMs / totalMs) * 100));
}

function unrefInterval(ms: number, run: () => void): () => void {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
}

/** The highest CPU number a list may name (`taskset`'s own limit in the engine). */
const MAX_CPU = 4095;

/** `0-3,6,8-9` as the CPU numbers it lists; anything unreadable (reversed, past `MAX_CPU`) is skipped. */
export function parseCpuList(list: string): number[] {
  const found = new Set<number>();
  for (const part of list.trim().split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!match) continue;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    // a reversed, huge or unsafe range names no CPU this host could have: skipped, never looped over
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to || to > MAX_CPU) continue;
    for (let cpu = from; cpu <= to; cpu += 1) found.add(cpu);
  }
  return [...found].sort((a, b) => a - b);
}

/** The CPUs this process may run on, from `/proc/self/status`; off Linux, every core Node sees. */
export function usableCpus(status = readOrEmpty('/proc/self/status')): number[] {
  const line = /^Cpus_allowed_list:\s*(.+)$/m.exec(status);
  const listed = line ? parseCpuList(line[1]!) : [];
  return listed.length > 0 ? listed : Array.from({ length: availableParallelism() }, (_, at) => at);
}

/** `MemAvailable` from `/proc/meminfo` in bytes, or null off Linux (or on a kernel without it). */
function memAvailableOf(meminfo: string): number | null {
  const line = /^MemAvailable:\s*(\d+)\s*kB$/m.exec(meminfo);
  return line ? Number(line[1]) * 1024 : null;
}

/** How long a macOS `vm_stat` reading is trusted: the hard-floor check asks on every lease request. */
const VM_STAT_TTL_MS = 2_000;
/** `vm_stat` answers in a few milliseconds; past this it is stuck, and the reading falls back. */
const VM_STAT_TIMEOUT_MS = 1_000;

interface MemoryReaders {
  readonly platform: NodeJS.Platform;
  readonly meminfo: () => string;
  readonly vmStat: () => string;
  readonly freemem: () => number;
  readonly now: () => number;
}

/**
 * Available memory in bytes, meaning what the host can hand out before it is under pressure: `MemAvailable` on Linux,
 * free plus inactive pages from `vm_stat` on macOS (read at most every 2 s), else `os.freemem()`. On macOS
 * `os.freemem()` leaves out reclaimable cache, so an idle Mac would read as full; it stays only as the fallback when
 * `vm_stat` cannot be read.
 */
export function availableMemoryReader({ platform, meminfo, vmStat, freemem, now }: MemoryReaders): () => number {
  if (platform !== 'darwin') return () => memAvailableOf(meminfo()) ?? freemem();
  let cached = { at: -Infinity, bytes: 0 };
  return () => {
    const at = now();
    if (at - cached.at >= VM_STAT_TTL_MS) cached = { at, bytes: vmStatAvailableBytes(vmStat()) ?? freemem() };
    return cached.bytes;
  };
}

function runVmStat(): string {
  try {
    return execFileSync('vm_stat', { encoding: 'utf8', timeout: VM_STAT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // no reading this time: the caller falls back to `os.freemem()`, which errs toward caution (lower)
    return '';
  }
}

/** This host's readings: CPU times over the `usable` cores, {@link availableMemoryReader}, and `home`'s free disk. */
export function nodeHostReadings(home: string, usable: readonly number[]): HostReadings {
  const availableBytes = availableMemoryReader({
    platform: process.platform, meminfo: () => readOrEmpty('/proc/meminfo'), vmStat: runVmStat, freemem, now: Date.now,
  });
  return {
    cpuTimes: () => {
      const all = cpus();
      let idleMs = 0;
      let totalMs = 0;
      for (const at of usable) {
        const times = all[at]?.times;
        if (!times) continue;
        idleMs += times.idle;
        totalMs += times.user + times.nice + times.sys + times.idle + times.irq;
      }
      return { idleMs, totalMs };
    },
    load1m: () => loadavg()[0] ?? 0,
    memory: () => ({ availableBytes: availableBytes(), totalBytes: totalmem() }),
    diskFreeBytes: () => {
      const disk = statfsSync(home);
      return disk.bavail * disk.bsize;
    },
  };
}

const SUSTAINED_HIGH_MS = 30_000;

/** An episode of the host being pressed for a while: `since` identifies it, and its level only ever worsens. */
export interface SustainedLoad {
  readonly level: 'saturated' | 'critical';
  readonly since: number;
  readonly title: string;
  readonly body: string;
}

function loadOf(level: SustainedLoad['level'], since: number, reading: PressureReading): SustainedLoad {
  const memFreeGb = (reading.memAvailableBytes / 1024 ** 3).toFixed(1);
  const diskFreeGb = (reading.diskFreeBytes / 1024 ** 3).toFixed(1);
  return {
    level,
    since,
    title: level === 'critical' ? 'Critical host pressure' : 'High host load',
    body: `CPU ${Math.round(reading.cpuPercent)}% · load ${reading.load1m.toFixed(2)} · ${memFreeGb} GB RAM free · ${diskFreeGb} GB disk free`,
  };
}

/**
 * Watches sampled host pressure: after `sustainedMs` (default 30 s) of continuous `saturated` or `critical` readings the
 * host has a sustained load, until a `normal`/`elevated` reading or `clear` (sampling stopped). `onChange` runs when one
 * begins, worsens or ends. `resume` answers the episode under way when the server last stopped: if the first reading is
 * still high, that episode carries on.
 */
export function createSustainedLoadWatch(options: {
  readonly now: () => number;
  readonly onChange: () => void;
  readonly sustainedMs?: number;
  readonly resume?: () => Pick<SustainedLoad, 'level' | 'since'> | null;
}) {
  const sustainedMs = options.sustainedMs ?? SUSTAINED_HIGH_MS;
  let highSince: number | null = null;
  /** Undefined until the first reading says how the host is. */
  let load: SustainedLoad | null | undefined;
  const resumed = () => (load === undefined ? (options.resume?.() ?? null) : null);
  const end = (): void => {
    highSince = null;
    const ended = load ?? resumed();
    load = null;
    if (ended !== null) options.onChange();
  };
  // stopped before any reading, a resumable episode is still neither confirmed nor over
  const clear = (): void => {
    if (load !== undefined) end();
  };
  const sample = (reading: PressureReading): void => {
    const { level } = reading;
    if (level !== 'saturated' && level !== 'critical') return end();
    const now = options.now();
    highSince ??= now;
    const episode = resumed();
    if (episode !== null) {
      load = loadOf(level === 'critical' ? level : episode.level, episode.since, reading);
      return options.onChange();
    }
    load ??= null;
    const due = load === null ? now - highSince >= sustainedMs : load.level === 'saturated' && level === 'critical';
    if (!due) return;
    load = loadOf(level, load?.since ?? now, reading);
    options.onChange();
  };
  return { sample, clear, current: (): SustainedLoad | null | undefined => load };
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
