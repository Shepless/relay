// What one Deep audit shows while its passes run side by side: how much is verified, how many reviewers are at work and
// which one's transcript the work rail links to.

export type AuditPassKind = 'map' | 'part' | 'connections' | 'design';

type SlotState = 'pending' | 'waiting' | 'active' | 'done' | 'failed';

/** Created per run. Only a verified answer earns progress, so the percentage never drops; a settled pass stays settled. */
export class AuditProgress {
  private readonly states: SlotState[];
  private readonly sessions = new Map<number, string>();

  /** `saved` are the slots an earlier run already answered. */
  constructor(private readonly kinds: readonly AuditPassKind[], saved: Iterable<number> = []) {
    this.states = kinds.map(() => 'pending');
    for (const index of saved) this.states[index] = 'done';
  }

  /** The pass asked for a reviewer. */
  waiting(index: number): void {
    this.move(index, 'waiting');
  }

  /** The host granted it one. */
  granted(index: number): void {
    this.move(index, 'active');
  }

  session(index: number, sessionId: string | null): void {
    if (sessionId === null) this.sessions.delete(index);
    else if (!this.isSettled(index)) this.sessions.set(index, sessionId);
  }

  finish(index: number, succeeded: boolean): void {
    this.move(index, succeeded ? 'done' : 'failed');
    this.sessions.delete(index);
  }

  /** 5 to 95: the share of passes with a verified answer. */
  get percent(): number {
    const done = this.states.filter((state) => state === 'done').length;
    return 5 + Math.floor((90 * done) / Math.max(1, this.kinds.length));
  }

  get label(): string {
    const active = this.kinds.filter((_, index) => this.states[index] === 'active');
    if (active.length === 0) return 'Waiting for a reviewer';
    if (active.includes('map')) return 'Drawing the system map';
    const parts = active.filter((kind) => kind === 'part').length;
    if (parts > 0) {
      const done = this.states.filter((state) => state === 'done').length;
      return `Reviewing ${parts} ${parts === 1 ? 'part' : 'parts'} · ${done} of ${this.kinds.length} done`;
    }
    if (active.length > 1) return 'Checking connections and design';
    return active[0] === 'connections' ? 'Checking connections' : 'Checking design';
  }

  /** The reviewer earliest in the plan, so the link stays put while later ones come and go. */
  get sessionId(): string | null {
    const [first] = [...this.sessions.keys()].sort((a, b) => a - b);
    return first === undefined ? null : this.sessions.get(first)!;
  }

  private isSettled(index: number): boolean {
    const state = this.states[index];
    return state === undefined || state === 'done' || state === 'failed';
  }

  private move(index: number, state: SlotState): void {
    if (!this.isSettled(index)) this.states[index] = state;
  }
}
