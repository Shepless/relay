/**
 * Stack-agnostic per-(project, machine) check-speed tracker. It only sees
 * opaque durations, so it ranks machines identically for any language or tool.
 * State is in memory and bounded: it is a hint, losing it just re-samples.
 */

const MIN_SAMPLE_MS = 2_000;
const EWMA_ALPHA = 0.3;
/** A sample is clamped to this multiple of the current EWMA so one spike cannot dominate. */
const OUTLIER_CAP = 3;
export const NEUTRAL_MS = 60_000;
const LOAD_WEIGHT = 0.5;
const MAX_ENTRIES = 512;

export interface MachineCandidate {
  machineKey: string;
  /** 0 = idle, 1 = fully busy; values above 1 mean queued work. */
  load: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class MachineSpeedTracker {
  /** Insertion order doubles as LRU order (entries are re-inserted on update). */
  private readonly ewma = new Map<string, number>();

  constructor(private readonly maxEntries = MAX_ENTRIES) {}

  private static key(projectId: string, machineKey: string): string {
    return JSON.stringify([projectId, machineKey]);
  }

  record(projectId: string, machineKey: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < MIN_SAMPLE_MS) return;
    const key = MachineSpeedTracker.key(projectId, machineKey);
    const prev = this.ewma.get(key);
    const sample = prev === undefined ? durationMs : Math.min(durationMs, prev * OUTLIER_CAP);
    this.ewma.delete(key);
    this.ewma.set(key, prev === undefined ? sample : prev + EWMA_ALPHA * (sample - prev));
    while (this.ewma.size > this.maxEntries) this.ewma.delete(this.ewma.keys().next().value as string);
  }

  /** Measured EWMA, or undefined when this machine has no sample for the project. */
  measured(projectId: string, machineKey: string): number | undefined {
    return this.ewma.get(MachineSpeedTracker.key(projectId, machineKey));
  }

  /** Median of the project's measured machines among `machineKeys`, if any. */
  projectMedian(projectId: string, machineKeys: readonly string[]): number | undefined {
    const known = machineKeys.flatMap((k) => this.measured(projectId, k) ?? []);
    return known.length ? median(known) : undefined;
  }

  size(): number {
    return this.ewma.size;
  }
}

/** Expected check duration: measured EWMA, else the project's typical speed, else neutral. */
export function expectedMs(tracker: MachineSpeedTracker, projectId: string, machineKey: string, peers: readonly string[]): number {
  return tracker.measured(projectId, machineKey) ?? tracker.projectMedian(projectId, peers) ?? NEUTRAL_MS;
}

export function checkScore(expected: number, load: number): number {
  return expected * (1 + LOAD_WEIGHT * Math.max(0, load));
}

/** Lowest load-adjusted expected finish time; ties keep the earlier candidate. */
export function bestCheckMachine(tracker: MachineSpeedTracker, projectId: string, candidates: readonly MachineCandidate[]): string | undefined {
  const peers = candidates.map((c) => c.machineKey);
  let best: string | undefined;
  let bestScore = Infinity;
  for (const c of candidates) {
    const score = checkScore(expectedMs(tracker, projectId, c.machineKey, peers), c.load);
    if (score < bestScore) {
      best = c.machineKey;
      bestScore = score;
    }
  }
  return best;
}
