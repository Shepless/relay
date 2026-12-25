// What one Deep audit shows while its passes run side by side: how much is saved, which folder group is being read, who
// is working and which transcript the work rail links to.
import type { RpcOutput } from '@relay-v3/contract';

type AuditPassKind = 'map' | 'reader' | 'seams' | 'structure' | 'synthesis';

/** One pass of the plan. Only a Reader owns a folder group: its short name and how many files it was given. */
export type AuditPass =
  | { readonly kind: 'reader'; readonly folder: string; readonly files: number }
  | { readonly kind: Exclude<AuditPassKind, 'reader'> };

type LiveAudit = NonNullable<RpcOutput<'architecture.get'>['checking']['audit']>;

type SlotState = 'pending' | 'waiting' | 'active' | 'done' | 'failed';

const ARCHITECT_LABELS: Record<Exclude<AuditPassKind, 'reader'>, string> = {
  map: 'Drawing the system map…',
  seams: 'Checking connections…',
  structure: 'Checking design…',
  synthesis: 'Combining findings…',
};

/**
 * Created per run. Only a saved answer earns progress, so the percentage never drops; a settled pass stays settled, and
 * nothing moves once the run is halted.
 */
export class AuditProgress {
  private readonly states: SlotState[];
  private readonly sessions = new Map<number, string>();
  private stage: 'running' | 'publishing' | 'committed' = 'running';
  /** Apart from `stage`, so a run halted while saving still shows the stage it reached. */
  private halted = false;

  /** `saved` are the passes an earlier run already answered, counted from the very first frame. */
  constructor(private readonly passes: readonly AuditPass[], saved: Iterable<number> = []) {
    this.states = passes.map(() => 'pending');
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
    if (this.halted) return;
    if (sessionId === null) this.sessions.delete(index);
    else if (!this.isSettled(index)) this.sessions.set(index, sessionId);
  }

  finish(index: number, succeeded: boolean): void {
    if (this.halted) return;
    this.move(index, succeeded ? 'done' : 'failed');
    this.sessions.delete(index);
  }

  /** Every pass is in and the review is being saved. */
  publishing(): void {
    if (!this.halted && this.stage === 'running') this.stage = 'publishing';
  }

  /** The review is saved. */
  committed(): void {
    if (!this.halted && this.stage === 'publishing') this.stage = 'committed';
  }

  /** The run failed or was cancelled: progress holds where it is, no transcript is live and later news is ignored. */
  halt(): void {
    this.halted = true;
  }

  /** 5 to 95 by the share of passes saved; 96 while publishing, 100 only once committed. */
  get percent(): number {
    if (this.stage === 'committed') return 100;
    if (this.stage === 'publishing') return 96;
    const done = this.states.filter((state) => state === 'done').length;
    return 5 + Math.floor((90 * done) / Math.max(1, this.passes.length));
  }

  get label(): string {
    if (this.stage === 'publishing' || this.stage === 'committed') return 'Saving review…';
    const index = this.shownPass();
    if (index === undefined) return 'Waiting for a reviewer';
    const pass = this.passes[index]!;
    if (pass.kind !== 'reader') return ARCHITECT_LABELS[pass.kind];
    const ordinal = this.passes.slice(0, index + 1).filter(({ kind }) => kind === 'reader').length;
    return `Reading ${pass.folder} (${ordinal} of ${this.audit.chunks})…`;
  }

  /** The folder groups behind the label: how many are saved, being read, and what they cover. */
  get audit(): LiveAudit {
    const tally = { chunks: 0, completedChunks: 0, activeReaders: 0, covered: 0, files: 0 };
    this.passes.forEach((pass, index) => {
      if (pass.kind !== 'reader') return;
      tally.chunks += 1;
      tally.files += pass.files;
      if (this.states[index] === 'active') tally.activeReaders += 1;
      if (this.states[index] !== 'done') return;
      tally.completedChunks += 1;
      tally.covered += pass.files;
    });
    return { ...tally, role: this.role() };
  }

  /** The reviewer earliest in the plan, so the link stays put while later ones come and go. */
  get sessionId(): string | null {
    if (this.halted) return null;
    const [first] = [...this.sessions.keys()].sort((a, b) => a - b);
    return first === undefined ? null : this.sessions.get(first)!;
  }

  /** The earliest working pass, preferring one with a transcript so the label and the link name the same reviewer. */
  private shownPass(): number | undefined {
    const active = this.states.flatMap((state, index) => (state === 'active' ? [index] : []));
    return active.find((index) => this.sessions.has(index)) ?? active[0];
  }

  /** The side now working, or, between passes, the side due next. */
  private role(): LiveAudit['role'] {
    if (this.stage === 'publishing' || this.stage === 'committed') return 'architect';
    const index = this.shownPass() ?? this.states.findIndex((_, at) => !this.isSettled(at));
    return this.passes[index]?.kind === 'reader' ? 'reader' : 'architect';
  }

  private isSettled(index: number): boolean {
    const state = this.states[index];
    return state === undefined || state === 'done' || state === 'failed';
  }

  private move(index: number, state: SlotState): void {
    if (!this.halted && !this.isSettled(index)) this.states[index] = state;
  }
}
