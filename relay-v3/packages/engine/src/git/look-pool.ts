// The pool of read-only look clones a project lends to its reviewers and investigators: at most `LOOK_CAP` live at
// once, an idle one reset to `main` and lent again before a new one is made, and a caller past the cap queued (first
// come, first served) until one is released. Waiting is a promise, never a timer.
import type { Worktree, Worktrees } from './worktrees';

/** The most look clones one project keeps, lent out or idle. */
export const LOOK_CAP = 4;

/** What `claim` gives: an idle clone to reuse, a reserved row to make, or nothing (the pool is full and lent out). */
type Claim = { readonly reuse: Worktree } | { readonly make: Worktree } | null;

export class LookPool {
  /** Callers waiting for a clone, oldest first; each is handed a released clone, or null to claim again. */
  private readonly waiters: ((released: Worktree | null) => void)[] = [];

  constructor(private readonly worktrees: Worktrees, private readonly cap = LOOK_CAP) {}

  /** A clone at `main`'s current commit, lent to the caller until `release`. */
  async acquire(): Promise<Worktree> {
    for (;;) {
      const head = await this.worktrees.mainHead();
      const claim = this.claim(head);
      if (claim && 'make' in claim) return this.make(claim.make);
      if (claim) return this.reuse(claim.reuse, head);
      const released = await new Promise<Worktree | null>((resolve) => this.waiters.push(resolve));
      if (released) return this.reuse(released, await this.worktrees.mainHead());
    }
  }

  /** Gives the clone back: to the longest waiter if there is one, else to the pool as idle. */
  release(clone: Worktree): void {
    const next = this.waiters.shift();
    if (next) next(clone);
    else this.worktrees.setState(clone, 'idle');
  }

  /**
   * Removes every idle clone (the project has gone quiet); returns how many. They leave `idle` before the first await,
   * so no caller can be lent one being removed, and each freed slot wakes a waiter.
   */
  async pruneIdle(): Promise<number> {
    const idle = this.worktrees.take('look', 'idle', 'removing');
    for (const clone of idle) {
      await this.worktrees.remove(clone);
      this.wakeWaiter();
    }
    return idle.length;
  }

  /**
   * Lends an idle clone, or reserves a new one's row while under the cap, or claims nothing. Synchronous from read to
   * write, so two callers can never both take one idle clone or the last slot.
   */
  private claim(head: string): Claim {
    const idle = this.worktrees.firstLive('look', 'idle');
    if (idle) {
      this.worktrees.setState(idle, 'busy');
      return { reuse: { ...idle, state: 'busy' } };
    }
    const n = this.worktrees.countLive('look');
    return n < this.cap ? { make: this.worktrees.reserve({ kind: 'look', runId: null, branch: null }, head) } : null;
  }

  private async make(reserved: Worktree): Promise<Worktree> {
    try {
      return await this.worktrees.add(reserved, 'busy');
    } catch (error) {
      this.wakeWaiter();
      throw error;
    }
  }

  /** Resets a lent clone to `head` (main as it is now), so a reader never sees another's leftovers or a stale tree. */
  private async reuse(clone: Worktree, head: string): Promise<Worktree> {
    try {
      return await this.worktrees.resetTo(clone, head);
    } catch (error) {
      await this.worktrees.remove(clone);
      this.wakeWaiter();
      throw error;
    }
  }

  /** A slot came free without a clone to hand over: the longest waiter claims again. */
  private wakeWaiter(): void {
    this.waiters.shift()?.(null);
  }
}
