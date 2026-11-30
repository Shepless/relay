import * as os from 'node:os';

/**
 * Relay's own heavy test runs share this computer (the project's own test command on a build copy, the tests of a
 * merged result, a baseline): at most N run at once across EVERY project the app has open, and the others wait their
 * turn. tiktok, 2026-11-30: the tests of one slice's merged result ran on the same 11 cores as another slice's own
 * tests, one failed under the load, and the slice spent 17 minutes on a failure that was not its own.
 *
 * The limit is app-wide, kept by the main process as the warm-chat limit is (`warmToClose`): each engine asks it for a
 * slot (`EngineTestSlots` in src/app/engine/testSlots.ts) and the main process keeps one `SlotQueue`. An agent's own
 * test commands are not counted: only Relay's runs take a slot.
 */
export interface TestSlots {
  /**
   * Takes a slot for one of Relay's test runs, named as a slice's line says it ("the tests of M2 11"). Resolves with
   * its release once it has one; `waiting` is told what it waits for, when it has to wait, and again each time that
   * changes. The release must be called once the run ends, whatever became of it.
   */
  take(label: string, waiting?: (behind: string) => void): Promise<() => void>;
}

/** How many of Relay's test runs may run at once on a computer with this many cores, when the owner has not said (`tests.runsAtOnce` 0): one up to 12 cores, two above. */
export function defaultRunsAtOnce(cores = os.cpus().length): number {
  return cores <= 12 ? 1 : 2;
}

/** The setting as a number of runs: 0 (or nothing) is decided by the computer; else 1 to 8. */
export function runsAtOnce(setting: unknown, cores?: number): number {
  const n = Math.round(Number(setting));
  return Number.isFinite(n) && n >= 1 ? Math.min(8, n) : defaultRunsAtOnce(cores);
}

interface Entry {
  key: string;
  label: string;
  /** Where it was asked from (an engine's project, by name), so a wait across projects can say which project's run it waits for. */
  place: string;
  /** Whose it is (an engine), for letting go of all of one's at once (`drop`). */
  group: string;
  grant?: () => void;
  tell?: (behind: string) => void;
  told?: string;
}

/**
 * The one queue of test slots: first asked, first served. A run that asks while N hold a slot waits, and is told what
 * it waits for: the run that has held its slot longest, named with its project when that is another one.
 */
export class SlotQueue {
  private readonly holding: Entry[] = [];
  private readonly waiting: Entry[] = [];

  constructor(private readonly limit: () => number) {}

  take(key: string, label: string, place: string, grant: () => void, tell?: (behind: string) => void, group = place): void {
    const entry: Entry = { key, label, place, group, grant, tell };
    if (!this.waiting.length && this.holding.length < this.limit()) {
      this.holding.push(entry);
      grant();
      return;
    }
    this.waiting.push(entry);
    this.tellWaiting();
  }

  /** A run's slot is given back (or it stopped waiting): the next in line takes it. */
  give(key: string): void {
    for (const list of [this.holding, this.waiting]) {
      const at = list.findIndex((entry) => entry.key === key);
      if (at >= 0) {
        list.splice(at, 1);
      }
    }
    this.next();
  }

  /** Every slot and wait of one group is let go (its engine stopped). */
  drop(group: string): void {
    for (const list of [this.holding, this.waiting]) {
      for (let at = list.length - 1; at >= 0; at--) {
        if (list[at].group === group) {
          list.splice(at, 1);
        }
      }
    }
    this.next();
  }

  /** How many hold a slot, and how many wait (for tests). */
  get counts(): { holding: number; waiting: number } {
    return { holding: this.holding.length, waiting: this.waiting.length };
  }

  private next(): void {
    while (this.waiting.length && this.holding.length < this.limit()) {
      const entry = this.waiting.shift() as Entry;
      this.holding.push(entry);
      entry.grant?.();
    }
    this.tellWaiting();
  }

  private tellWaiting(): void {
    const first = this.holding[0];
    for (const entry of this.waiting) {
      const behind = first ? (first.place && first.place !== entry.place ? `${first.label} in ${first.place}` : first.label) : 'another test run';
      if (entry.told !== behind) {
        entry.told = behind;
        entry.tell?.(behind);
      }
    }
  }
}

/** Test slots kept in this process: for a test, two engines in one process share one; also what an engine uses with no main process to ask. */
export class LocalTestSlots implements TestSlots {
  private readonly queue: SlotQueue;
  private n = 0;

  constructor(limit: number | (() => number), private readonly place = '') {
    this.queue = new SlotQueue(typeof limit === 'number' ? () => limit : limit);
  }

  /** The same slots, asked from another place (another engine's project): its waits name this one's runs with their place. */
  for(place: string): TestSlots {
    return { take: (label, waiting) => this.takeAt(place, label, waiting) };
  }

  take(label: string, waiting?: (behind: string) => void): Promise<() => void> {
    return this.takeAt(this.place, label, waiting);
  }

  private takeAt(place: string, label: string, waiting?: (behind: string) => void): Promise<() => void> {
    const key = String(++this.n);
    return new Promise((resolve) => {
      this.queue.take(key, label, place, () => {
        let given = false;
        resolve(() => {
          if (!given) {
            given = true;
            this.queue.give(key);
          }
        });
      }, waiting);
    });
  }

  get counts(): { holding: number; waiting: number } {
    return this.queue.counts;
  }
}
