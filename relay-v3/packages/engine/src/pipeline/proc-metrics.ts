// What a spawned command's process tree used, read from `/proc` without blocking the event loop: every 2 s the tree
// under the child is walked through `/proc/<pid>/task/*/children` (at most 64 processes a tick, never the rest of the
// host), summing CPU time (with the time of children already reaped) and resident memory. Off Linux, or when `/proc`
// cannot be read, every figure is null: never a made-up 0.
import { readdir, readFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';

/** What one command's process tree used, each null when it was never measured. */
export interface ProcMetrics {
  readonly cpuMs: number | null;
  readonly peakRssMb: number | null;
  readonly peakProcs: number | null;
  readonly hostLoadBefore: number | null;
  readonly hostLoadPeak: number | null;
}

export const NO_METRICS: ProcMetrics = { cpuMs: null, peakRssMb: null, peakProcs: null, hostLoadBefore: null, hostLoadPeak: null };

export interface SamplerOptions {
  readonly intervalMs?: number;
  /** The most processes read in one tick. */
  readonly maxPids?: number;
  readonly procRoot?: string;
  readonly platform?: NodeJS.Platform;
  /** The host's 1-minute load. */
  readonly load?: () => number;
  /** Clock ticks a second (`USER_HZ`), 100 on Linux. */
  readonly ticksPerSecond?: number;
}

const INTERVAL_MS = 2_000;
const MAX_PIDS = 64;
/** `/proc/<pid>/stat` fields after the `(comm)`: utime, stime, cutime, cstime are fields 14–17, so 11–14 past the state. */
const TIMES_FROM = 11;

interface TreeSample { readonly cpuTicks: number; readonly rssKb: number; readonly procs: number }

/** Samples the tree under `pid` until `stop()`, which takes a last sample and says what the tree used. */
export class ProcSampler {
  private readonly root: string;
  private readonly maxPids: number;
  private readonly hz: number;
  private readonly load: () => number;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | null = null;
  private readonly linux: boolean;
  private cpuTicks: number | null = null;
  private rssKb: number | null = null;
  private procs: number | null = null;
  private readonly loadBefore: number | null;
  private loadPeak: number | null;

  constructor(private readonly pid: number | undefined, options: SamplerOptions = {}) {
    this.root = options.procRoot ?? '/proc';
    this.maxPids = options.maxPids ?? MAX_PIDS;
    this.hz = options.ticksPerSecond ?? 100;
    this.linux = (options.platform ?? process.platform) === 'linux' && pid !== undefined;
    this.load = options.load ?? ((): number => loadavg()[0] ?? 0);
    this.loadBefore = this.linux ? this.readLoad() : null;
    this.loadPeak = this.loadBefore;
    if (!this.linux) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), options.intervalMs ?? INTERVAL_MS);
    this.timer.unref();
  }

  /** Stops sampling and resolves what the tree used; never rejects. */
  async stop(): Promise<ProcMetrics> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
    if (!this.linux) return NO_METRICS;
    return {
      cpuMs: this.cpuTicks === null ? null : Math.round((this.cpuTicks * 1000) / this.hz),
      peakRssMb: this.rssKb === null ? null : Math.round(this.rssKb / 1024),
      peakProcs: this.procs,
      hostLoadBefore: this.loadBefore,
      hostLoadPeak: this.loadPeak,
    };
  }

  /** Starts one sample unless the last is still reading: ticks never pile up. */
  private tick(): void {
    if (this.inFlight !== null || this.pid === undefined) return;
    this.inFlight = sampleTree(this.root, this.pid, this.maxPids).then((sample) => {
      const load = this.readLoad();
      if (load !== null) this.loadPeak = Math.max(this.loadPeak ?? 0, load);
      if (sample === null) return;
      this.cpuTicks = Math.max(this.cpuTicks ?? 0, sample.cpuTicks);
      this.rssKb = Math.max(this.rssKb ?? 0, sample.rssKb);
      this.procs = Math.max(this.procs ?? 0, sample.procs);
    }, () => undefined).finally(() => { this.inFlight = null; });
  }

  private readLoad(): number | null {
    const load = this.load();
    return Number.isFinite(load) && load >= 0 ? Math.round(load * 100) / 100 : null;
  }
}

/** The tree under `pid` (it included), at most `maxPids` processes, or null when `pid` is already gone. */
export async function sampleTree(procRoot: string, pid: number, maxPids = MAX_PIDS): Promise<TreeSample | null> {
  const seen = new Set<number>([pid]);
  const queue = [pid];
  let cpuTicks = 0;
  let rssKb = 0;
  let read = 0;
  while (queue.length > 0 && read < maxPids) {
    const at = queue.shift()!;
    const usage = await readUsage(procRoot, at);
    if (usage === null) {
      if (at === pid) return null;
      continue;
    }
    read += 1;
    cpuTicks += usage.cpuTicks;
    rssKb += usage.rssKb;
    for (const child of await childrenOf(procRoot, at)) {
      if (seen.size >= maxPids * 4 || seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return { cpuTicks, rssKb, procs: read };
}

/** A process's CPU ticks (its own and its reaped children's) and resident memory, or null when it is gone. */
async function readUsage(procRoot: string, pid: number): Promise<{ cpuTicks: number; rssKb: number } | null> {
  try {
    const [stat, status] = await Promise.all([readFile(join(procRoot, String(pid), 'stat'), 'utf8'), readFile(join(procRoot, String(pid), 'status'), 'utf8')]);
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const cpuTicks = fields.slice(TIMES_FROM, TIMES_FROM + 4).reduce((sum, field) => sum + (Number(field) || 0), 0);
    const rssKb = Number(/^VmRSS:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? 0);
    return { cpuTicks, rssKb };
  } catch {
    return null;
  }
}

/** The children of every thread of `pid`. */
async function childrenOf(procRoot: string, pid: number): Promise<number[]> {
  const tasks = await readdir(join(procRoot, String(pid), 'task')).catch(() => [] as string[]);
  const lists = await Promise.all(tasks.slice(0, MAX_PIDS).map((task) =>
    readFile(join(procRoot, String(pid), 'task', task, 'children'), 'utf8').catch(() => '')));
  return lists.flatMap((list) => list.split(/\s+/).filter(Boolean).map(Number).filter((child) => Number.isInteger(child) && child > 0));
}
