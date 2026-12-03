import { ReadingsCache, type CachedReading } from './main/readingsCache';
import { type ProjectEntry } from './projectList';
import { warmToClose, type WarmChat } from './warmChats';
import { runsAtOnce, SlotQueue } from '../runtime/core/testSlots';

/** Minimal engine shape required by the shared multi-engine coordinator (Electron utilityProcess OR server Node fork). */
export interface CoordinatedEngine {
  readonly entry: ProjectEntry | null;
  up: boolean;
  needs: number | null;
  kinds: Record<string, number>;
  working: number;
  problem: string | null;
  startingPhase?: string | null;
}

export interface ProjectsSnapshotInput<TEngine extends CoordinatedEngine> {
  shown: string;
  project: string | null;
  listed: ProjectEntry[];
  removed: ProjectEntry[];
  engineFor(id: string): TEngine | undefined;
  /** Optional filter: Electron lists only entries currently in its engine map; server lists all entries. */
  includeMissing?: boolean;
  lastSaid?: { at: number; text: string };
  saidTtlMs?: number;
  now?: number;
}

/**
 * Shared coordination core for multi-engine hosts (`src/app/main/main.ts` in Electron and
 * `src/server/engineSupervisor.ts` in headless relay-server).
 *
 * Single source of truth for:
 *  - AI tool readings cache + cross-engine broadcast & replay
 *  - Single timer-reader election (`reader` flag)
 *  - Global warm-chat LRU eviction (`warmToClose`)
 *  - Global test-slot concurrency queue (`SlotQueue`)
 *  - 60-second sliding crash-loop backoff check
 *  - Consistent `projects` snapshot formatting
 */
export class EngineCoordinator<TEngine extends CoordinatedEngine> {
  readonly readings = new ReadingsCache();
  private readonly testSlots: SlotQueue;
  private readonly warmByEngine = new Map<TEngine, WarmChat[]>();
  private readonly slotHolders = new Map<TEngine, string>();
  private slotPlaceSeq = 1;
  private readerEngine: TEngine | undefined;

  constructor(
    private readonly send: (engine: TEngine, message: unknown) => boolean,
    readRunsAtOnceSetting: () => unknown,
  ) {
    this.testSlots = new SlotQueue(() => {
      try {
        return runsAtOnce(readRunsAtOnceSetting());
      } catch {
        return runsAtOnce(undefined);
      }
    });
  }

  /** Replays all cached AI tool readings to a newly started/ready engine. */
  replayReadingsTo(engine: TEngine): void {
    for (const reading of this.readings.replay()) {
      this.send(engine, { type: 'reading', reading });
    }
  }

  /** Records a reading from `from` and forwards it to all other engines (optionally only `up` ones). */
  shareReading(reading: CachedReading, from: TEngine, allEngines: Iterable<TEngine>, onlyUp = false): void {
    this.readings.record(reading);
    for (const other of allEngines) {
      if (other !== from && (!onlyUp || other.up)) {
        this.send(other, { type: 'reading', reading });
      }
    }
  }

  /** Elects one live engine as the timer reader and tells all engines whether they are the reader. */
  pickReader(preferredOrder: Iterable<TEngine>, allEngines: Iterable<TEngine>, onlyNotifyUp = false): TEngine | undefined {
    const all = [...allEngines];
    const keepCurrent = this.readerEngine && all.includes(this.readerEngine) && this.readerEngine.up;
    const chosen = keepCurrent
      ? this.readerEngine
      : [...preferredOrder].find((one) => one.up) ?? all.find((one) => one.up);
    if (chosen === this.readerEngine) {
      return this.readerEngine;
    }
    this.readerEngine = chosen;
    for (const one of all) {
      if (!onlyNotifyUp || one.up) {
        this.send(one, { type: 'reader', reader: one === chosen });
      }
    }
    return this.readerEngine;
  }

  currentReader(): TEngine | undefined {
    return this.readerEngine;
  }

  /** Records an engine's warm-chat list and tells any engine over the global cap which chats to close. */
  recordWarm(engine: TEngine, chats: WarmChat[]): void {
    this.warmByEngine.set(engine, chats);
    const keys = new Map([...this.warmByEngine].map(([eng], n) => [String(n), eng]));
    const close = warmToClose(new Map([...this.warmByEngine].map(([, list], n) => [String(n), list])));
    for (const [key, ids] of close) {
      const target = keys.get(key);
      if (target && ids.length) {
        this.send(target, { type: 'closeWarm', ids });
        this.warmByEngine.set(
          target,
          (this.warmByEngine.get(target) ?? []).filter((chat) => !ids.includes(chat.id)),
        );
      }
    }
  }

  /** Handles a `testSlot` IPC message (`take` or `give`) from an engine. */
  handleTestSlot(engine: TEngine, id: number, op: unknown, label: string, engineLabel: string): void {
    let place = this.slotHolders.get(engine);
    if (!place) {
      place = `engine-${this.slotPlaceSeq++}`;
      this.slotHolders.set(engine, place);
    }
    const key = `${place}:${id}`;
    if (op === 'take') {
      this.testSlots.take(
        key,
        label,
        engineLabel,
        () => this.send(engine, { type: 'testSlot', id, granted: true }),
        (behind) => this.send(engine, { type: 'testSlot', id, behind }),
        place,
      );
    } else if (op === 'give') {
      this.testSlots.give(key);
    }
  }

  /** Cleans up warm chats, test slots, and reader pointer when an engine stops or exits. */
  forgetEngine(engine: TEngine): void {
    this.warmByEngine.delete(engine);
    const place = this.slotHolders.get(engine);
    if (place) {
      this.testSlots.drop(place);
      this.slotHolders.delete(engine);
    }
    if (this.readerEngine === engine) {
      this.readerEngine = undefined;
    }
  }
}

/**
 * Records an unexpected engine exit in a 60-second sliding window.
 * Returns `{ crashedOut: true }` once more than `maxPerMinute` (default 3) exits occur within 60s.
 */
export function recordEngineCrash(history: number[], now = Date.now(), maxPerMinute = 3): { next: number[]; crashedOut: boolean } {
  const next = [...history.filter((at) => now - at < 60_000), now];
  return { next, crashedOut: next.length > maxPerMinute };
}

/** Builds the canonical `projects` snapshot sent to all UI clients (Electron & Web). */
export function buildProjectsSnapshot<TEngine extends CoordinatedEngine>(input: ProjectsSnapshotInput<TEngine>) {
  const now = input.now ?? Date.now();
  const ttl = input.saidTtlMs ?? 30_000;
  const rows = input.listed
    .filter((entry) => input.includeMissing !== false || Boolean(input.engineFor(entry.id)))
    .map((entry) => {
      const eng = input.engineFor(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        root: entry.root,
        up: eng?.up ?? false,
        ...(eng && !eng.up && eng.startingPhase ? { startingPhase: eng.startingPhase } : {}),
        needs: eng?.needs ?? null,
        kinds: eng?.kinds ?? {},
        working: eng?.working ?? 0,
        problem: eng?.problem ?? null,
      };
    });
  return {
    shown: input.shown,
    project: input.project,
    projects: rows,
    removed: input.removed.map((entry) => ({ id: entry.id, name: entry.name, root: entry.root })),
    ...(input.lastSaid && now - input.lastSaid.at < ttl ? { said: input.lastSaid } : {}),
  };
}
