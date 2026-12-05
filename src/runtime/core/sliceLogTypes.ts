import type { VerdictFinding } from '../../shared/findingKinds';

/** The slice log's types and limits (moved from `sliceLog.ts`, which re-exports them). */

/** The six states of a slice, and no others (rule 3). Failed and stopped are not states: see `Held`. */
export const CORE_STATES = ['planned', 'building', 'testing', 'checking', 'merged', 'released'] as const;
export type CoreState = (typeof CORE_STATES)[number];

/** What a reviewer may say: the one verdict field. */
export const VERDICTS = ['approve', 'approve_with_fixes', 'changes_needed'] as const;
export type CoreVerdict = (typeof VERDICTS)[number];

export interface CoreFinding extends VerdictFinding {
  severity: 'must' | 'small';
}

/** A reviewer of one round of a check: an agent, and its part when the check is split. */
export interface Seat {
  agent: string;
  shard: string;
  reason: string;
}
export const seatKey = (seat: Pick<Seat, 'agent' | 'shard'>): string => `${seat.agent}/${seat.shard}`;

/** Why a builder is given the work: the build itself, or what sent it back. */
export type BuildReason = 'build' | 'nochange' | 'tests' | 'review' | 'small' | 'replanned' | 'clash';
/** Why an agent is given a step of the merge: a clash to settle, or the tests failing on the merged result to fix. */
export type MergeReason = 'clash' | 'repair';
/** Who an agent is to the slice for one step: its builder, a reviewer, asked what it does now, or at work on its merge. */
export type AgentRole = 'build' | 'review' | 'does_now' | 'merge';

/**
 * The steps of a merge, as the event list records them. Each is said in one place, `mergeSaid`, which the Now line
 * and the timeline both read: a step added by another part of the merge (a wait for the merge lock or for a test
 * slot, giving way to another slice) is given its words there, and nowhere else.
 * - `started`: the merge began. `behind`: main had moved on since its copy started (which slices merged since).
 * - `clash`: a clash with work merged before it, found (no `text`), or that could not be settled (with `text`).
 * - `settled`: its builder settled the clash in its own copy. `testing`: the tests began on the merged result.
 * - `waiting_lock`, `waiting_slot`, `gave_way`: it waited its turn for the merge, or for a slot to run the tests in,
 *   or let another slice go first.
 * - `merged`, `nothing`: in the project. `blocked`, `tests_failed`: not, and why. `put_up`, `pr_closed`: a pull request.
 */
export type MergeStep = 'started' | 'behind' | 'clash' | 'settled' | 'testing' | 'waiting_lock' | 'waiting_slot' | 'gave_way' | 'merged' | 'nothing' | 'blocked' | 'tests_failed' | /** Put up as a pull request instead (decision 6). */ 'put_up' | /** Its pull request was closed without being merged. */ 'pr_closed';

/**
 * Each kind of event, with what it carries. Ids, counts, names and the end of an output: what Relay measured, and
 * what an agent gave through a tool. Nothing here is parsed out of an agent's prose.
 */
export interface LogData {
  /** A build of the slice begins on a job (the first, or again after it was stopped): its tries start from nothing. */
  begun: { runId: string; title: string; builder: string; /** The build task as given, the plan's file, the paths it may change and the reviewers its plan names. */ spec: string; specPath: string; lanes: string[]; reviewers: string[]; /** The commit of main its copy started from, when its copy was there as it began (the merge's `behind` says it again, from the copy itself). */ base?: string };
  /** Its build copy was made ready: how long each step took (milliseconds), and whether its packages came from the cache. */
  copy: { ms: number; steps: { name: string; ms: number; how?: string }[]; spare?: boolean };
  /** It entered a state. `from: 'merge'`: it gave way at the merge (its merged result failed twice, or a clash needs its builder), and is back in its own copy. */
  state: { to: CoreState; why?: string; from?: 'merge' };
  /** An agent was given a step of it. `step` names the step so that it is found again, never given twice. */
  agent_started: { role: AgentRole; step: string; taskId: string; agent: string; reason?: BuildReason | MergeReason; round?: number; key?: string; ask?: 'review' | 'verdict' | 'fallback'; stamp?: string; brief?: string; /** For `reason: 'clash'`: the commit SHA `Worktrees.sync(..., { keep: true })` merged, so `settled()` checks that commit. */ syncHead?: string };
  /** Its turn ended (ok), or it never finished (not ok, with why). */
  agent_ended: { role: AgentRole; step: string; taskId: string; agent: string; ok: boolean; why?: string; sessionId?: string; round?: number; key?: string; /** For a step of the merge: the first sentence of what the agent said (a repair's cause and what it did). */ said?: string };
  /** The copy measured against where it started, or against where this fix began. */
  diff: { reason: BuildReason; files: number; added: number; removed: number; paths: string[] };
  /** A run of the project's tests by Relay, on its builder's copy or (`merged`) on the merged result. `exit` 0 passed. `cannotStart`: the command never ran the tests. `none`: the project has no tests. */
  test: { command: string; exit: number | null; stamp: string; /** The `main` commit SHA in the slice's copy when these tests passed (used to skip redundant merge re-tests when `main` has not moved). */ base?: string; cannotStart?: boolean; none?: boolean; passed?: number | null; failed?: number | null; /** What failed (`failureReport`): the failing tests with their blocks, then the start and end of the output. */ tail?: string; /** The failing tests by name, from the same reading as `failed`. */ failures?: string[]; /** The file that holds the whole output. */ output?: string; /** Run on the merged result, in the merge copy (the merge's step c): not a try of its builder's. */ merged?: boolean; /** Run once more on the same files, its builder having changed nothing (a flaky test passes): not a try of its builder's. */ rerun?: boolean };
  /** The size of its check and who is asked, decided for a round. */
  check: { round: number; tier: string; why: string; seats: Seat[] };
  /** One reviewer's verdict for a round. `assumed`: it gave none, and a small check takes that as no objection. */
  verdict: { round: number; key: string; agent: string; verdict: CoreVerdict; findings: CoreFinding[]; assumed?: boolean; /** What is still wrong, in the reviewer's one plain sentence for the owner, when it gave one (`checkQuestion`). */ plain?: string };
  /** A round of the check is over: what it comes to. */
  round: { round: number; outcome: 'approve' | 'fixes' | 'changes' };
  /** Its check is passed: it goes on to the merge. */
  approved: { why: 'approve' | 'fixes_made' | 'not_reviewed' };
  /** A step of the merge. */
  merge: {
    step: MergeStep;
    commit?: string;
    into?: string;
    files?: string[];
    /** Said by Relay: for `clash`, set only when the clash could not be settled (a clash as it is found carries none); for `blocked`, `tests_failed`, `pr_closed` and the waits, what holds it. */
    text?: string;
    /** The pull request's number and link, for `put_up`. */
    number?: number | null;
    url?: string | null;
    /** For `behind`: the commit its copy started from, how many commits main has had since, and the slices merged since (oldest first). */
    base?: string;
    commits?: number;
    slices?: { tag: string; title: string; commit: string; at: number | null }[];
    /** For `clash`: the slices merged since that changed the same files, by their tags. */
    with?: string[];
    /** For `testing`: the command run on the merged result. */
    command?: string;
    /** For `gave_way`: why it let go of the merge lock and went back to its own copy: its merged result failed twice (`tests`, with the output in `text`), or a clash needs its builder (`clash`). */
    why?: 'tests' | 'clash';
    /** For a wait: what it waits for, as its line says it ("the tests of M2 11"); on the event that ends it, how long it waited in all. */
    behind?: string | null;
    ms?: number;
  };
  /** One of the merge's own steps ended (`mergeSlice`): how long it took, in milliseconds. Its time is the merge's own (the timeline's Merging step); no line of its own. */
  merge_step: { name: 'tidied' | 'combined' | 'tested' | 'moved'; ms: number };
  /** Something holds it where it is. */
  held: { kind: HeldKind; text: string; will: string; tried: string[]; questionId?: string; /** What the owner's go-ahead does when it is not "from where it is": `replan`, built again from a new plan of Lead's. */ again?: 'replan'; /** For `usage`: the chat a usage limit stopped. */ sessionId?: string; /** Its builder did not build it, on purpose: the owner's choice is to put it back to Planned or to build it again. */ declined?: true };
  /** What held it no longer does. */
  released: { why: string };
  /** It is tried again from where it is: by the owner's word, or by Relay. Its tries start from nothing. */
  retried: { by: 'owner' | 'relay'; why: string };
  /** Lead was asked to re-plan it, and that is done (or could not be asked). */
  replan: { step: 'asked' | 'done' | 'unavailable'; why: string; /** Who asked: Relay by itself, or the owner's click. */ by?: 'relay' | 'owner'; turns?: number; turnId?: string };
  /** What it does now, in one sentence: its builder's, or the plan's. */
  does_now: { text: string; from: 'builder' | 'asked' | 'plan' };
  /** Something said about it from outside the pipeline. */
  note: { text: string; by?: string };
  /** The owner's data was backed up just before its merge moved the project forward: the backup Revert offers to put back. */
  backup: { id: string; at: number };
  /** The running product was brought up to date after its merge (`ProductRefresh`): what was done and how long it took ("restarted physics · 12 s"), or what failed. */
  refreshed: { ok: boolean; text: string; ms: number };
}
export type LogKind = keyof LogData;
export type LogEvent<K extends LogKind = LogKind> = { [P in K]: { sliceId: string; seq: number; at: number; kind: P; data: LogData[P] } }[K];

/**
 * What holds a slice where it is (rule 3: "a slice is where it is, with a note of what is holding it"):
 * - `baseline`: the project's recipe does not run; it carries on by itself when the baseline passes.
 * - `retrying`: something Relay tries again by itself (the folder kept changing during the merge).
 * - `owner`: Relay has nothing left to try; one plain question is with the owner.
 * - `stopped`: the owner stopped it; its work is kept.
 * - `usage`: its agent is out of usage and has nothing else to run on; it carries on by itself when usage returns.
 */
export type HeldKind = 'baseline' | 'retrying' | 'owner' | 'stopped' | 'usage';
export interface Held {
  kind: HeldKind;
  /** What holds it, in plain words. */
  text: string;
  /** What Relay will do, or what it needs. */
  will: string;
  /** What Relay tried first. */
  tried: string[];
  /** What the owner's go-ahead does when it is not "from where it is": built again from a new plan of Lead's. */
  again?: 'replan';
  /** Its builder did not build it, on purpose (see `LogData.held`). */
  declined?: true;
  since: number;
  questionId?: string;
  sessionId?: string;
}

/** How many times each thing is tried before the next thing is (rule 3's table). */
export const LIMITS = {
  /** A builder that changed nothing is asked again this many times in all; then Lead re-plans. */
  noChange: 2,
  /** Runs of the tests that may fail, in all, before the owner is asked. */
  tests: 3,
  /** Rounds of the check. */
  rounds: 2,
  /** Times Lead re-plans a slice by itself. */
  replans: 1,
  /** Times a reviewer is asked (the review, once more for just the verdict, a fallback) before it is taken as giving none. */
  asks: 3,
  /** Times an agent that died, was cut off or could not start is started again in a row. */
  restarts: 3,
  /** Times a slice gives way at the merge in a go (its merged result failed twice, or a clash), before the owner is asked. */
  gaveWay: 3,
} as const;
