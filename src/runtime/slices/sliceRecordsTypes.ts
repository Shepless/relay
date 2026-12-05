import type { SliceEvent, SliceRecord, SliceState, SliceTokens, SliceView } from '../../shared/contracts/slices';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

export const COLUMNS = `id, project, spec_path AS specPath, state, reason, run_id AS runId, merge_commit AS mergeCommit, merged_into AS mergedInto,
  merged_at AS mergedAt, created_at AS createdAt, updated_at AS updatedAt, stamp, tier, does_now AS doesNow`;

/** How long a slice's chat may take to start its build before a quiet chat means it never will. */
export const STARTING_MS = 3 * 60_000;

export const norm = (specPath: string) => specPath.replace(/\\/g, '/');
/** A slice marked by hand: as what, why, by whom, and for which of its jobs. */
export interface Marked {
  /**
   * stopped: the owner stopped its build. cutoff: Relay restarted part-way through it and could not pick it up
   * again (a failure, not the owner's doing). Like done and not done, each holds for this job only.
   */
  as: 'done' | 'failed' | 'stopped' | 'cutoff';
  reason: string;
  by: string;
  at: number;
  runId: string;
}
export const markedLine = (marked: Marked) => `marked ${marked.as === 'done' ? 'done' : 'not done'} by ${marked.by || 'an agent'}: ${marked.reason}`;
export const plain = (text: string) => {
  const trimmed = text.trim().replace(/\.$/, '');
  return trimmed ? trimmed.charAt(0).toLowerCase() + trimmed.slice(1) : trimmed;
};

export interface SliceRecordsDeps {
  core: StoreCore;
  store: OrchestrationStore;
  journal: JournalStore;
  log: RuntimeLog;
  /** The job's own worktree still holds its work. */
  holdsWork(runId: string): boolean;
  /** The chat, or an agent it handed work to, is still working. */
  chatBusy(sessionId: string): boolean;
  /** An earlier build of a slice that is now merged from a newer one: its unmerged copy is removed. */
  supersede(project: string, specPath: string, keepRunId: string): void;
  /** The commit a job's own copy of the project is at, when it still has one. */
  headOf?(runId: string): Promise<string | undefined>;
  /** A slice has just become done, or failed: its one line is said in its chat and its receipt written. */
  ended?(record: SliceRecord): void;
  /** The pull request a job's work was put up as, in a project that opens pull requests instead of merging (`PullRequests`). */
  pullRequestOf?(runId: string): { number: number | null; url: string | null; state: 'open' | 'merged' | 'closed' } | undefined;
  /**
   * The new core (docs/plans/relay-core.md, rule 2): for a slice whose life is its event list, where it is as these
   * records show it (`shownAs`) and what its view adds, both read from that list. Undefined for any other slice.
   * `waits`: for one held for the baseline, the end of its line (`heldToBuild`, the sentence a waiting slice has).
   */
  /**
   * A slice stopped, put back to Planned, or merged: what its job asked the owner is withdrawn everywhere (nobody
   * needs it answered any more), with `why` said quietly in the chat it was asked in.
   */
  questionsEnd?(record: Pick<SliceRecord, 'specPath'>, why: string): void;
  ofCore?(record: SliceRecord): { state: SliceState; reason: string | null; view: NonNullable<SliceView['core']>; output: string | null; waits?: string; /** Its check is passed: what is left is its merge. */ approved?: boolean } | undefined;
}

/** The members of `SliceRecords` that the functions moved out of it reach (`sliceRecordView.ts`, `sliceRecordMarks.ts`, `sliceRecordEvidence.ts`). */
export interface SliceRecordsHost {
  readonly deps: SliceRecordsDeps;
  readonly stopped: boolean;
  tokens(runId: string): SliceTokens | undefined;
  markOf(record: SliceRecord): Marked | undefined;
  get(project: string, specPath: string): SliceRecord | undefined;
  raw(project: string, specPath: string): SliceRecord | undefined;
  byId(sliceId: string): SliceRecord | undefined;
  ofRun(runId: string): SliceRecord | undefined;
  seenAt(sliceId: string): number | null;
  sync(): void;
  note(record: SliceRecord, kind: SliceEvent['kind'], state: SliceState | null, text: string, actor?: string): void;
}
