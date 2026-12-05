import type { ActivityEntry, ActivityKind, ActivityPart, SliceNow, SliceState, SliceStep } from '../../shared/contracts/slices';
import { CHECK_WORD } from '../../shared/contracts/slices';
import { tookSaid } from '../../shared/core';
import type { VerdictFinding } from '../../shared/findingKinds';
import { numberOf } from '../../shared/sliceTag';
import type { StoreCore } from '../store/StoreCore';

/**
 * A slice's event list (docs/plans/relay-core.md, rule 2): everything that happens to a slice of a project on the new
 * core, in the order it happened, only ever added to (`slice_log`). There is no other record of where such a slice
 * is: its state, what holds it, its tries, its proof, its times and its Activity are each read from this list by one
 * pure function below, and from nowhere else. The pipeline (`pipeline.ts`) writes it; nothing else does.
 */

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
  replan: { step: 'asked' | 'done' | 'unavailable'; why: string; turns?: number; turnId?: string };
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

const of = <K extends LogKind>(events: readonly LogEvent[], kind: K): LogEvent<K>[] => events.filter((event) => event.kind === kind) as unknown as LogEvent<K>[];
const last = <K extends LogKind>(events: readonly LogEvent[], kind: K): LogEvent<K> | undefined => of(events, kind).at(-1);

// ---- The one rule for each fact ------------------------------------------------------------------

/** Where a slice is: the state it last entered. With no event it is planned. */
export function stateOf(events: readonly LogEvent[]): CoreState {
  return last(events, 'state')?.data.to ?? 'planned';
}

/** What holds a slice now, or null: the last hold that nothing has lifted since (a release, a retry, a new build, a move). */
export function heldOf(events: readonly LogEvent[]): Held | null {
  for (let at = events.length - 1; at >= 0; at--) {
    const event = events[at];
    if (event.kind === 'held') {
      return { ...event.data, since: event.at };
    }
    if (event.kind === 'released' || event.kind === 'retried' || event.kind === 'begun' || event.kind === 'state') {
      return null;
    }
  }
  return null;
}

/** The events of the go it is on: since its build last began, or was tried again. Tries are counted in these. */
export function goOf(events: readonly LogEvent[]): LogEvent[] {
  let from = 0;
  events.forEach((event, at) => {
    if (event.kind === 'begun' || event.kind === 'retried') {
      from = at;
    }
  });
  return events.slice(from);
}

/** The events since Lead last re-planned it in this go (the whole go when it never did): a new plan is built from the start. */
export function planOf(events: readonly LogEvent[]): LogEvent[] {
  const go = goOf(events);
  let from = 0;
  go.forEach((event, at) => {
    if (event.kind === 'replan' && event.data.step === 'done') {
      from = at;
    }
  });
  return go.slice(from);
}

/** A slice's tries, in the go it is on: each count is of what Relay measured. */
export interface Tries {
  /** Times its builder's turn ended with the copy as it started. */
  noChange: number;
  /** Runs of the tests that failed in this review round (a run that could not start is the recipe's, and is not counted). */
  testsFailed: number;
  /** The round of the check it is in: 1, then 2. */
  round: number;
  /** Times Lead re-planned it. */
  replans: number;
  /** Times its builder was given the work, in all its goes: the "try" its Activity is headed with. */
  builds: number;
}
export function triesOf(events: readonly LogEvent[]): Tries {
  const plan = planOf(events);
  // (a closed review round that sends the slice back for changes or small fixes opens a fresh test budget)
  let testFrom = 0;
  plan.forEach((event, at) => {
    if (event.kind === 'round' && (event.data.outcome === 'changes' || event.data.outcome === 'fixes')) {
      testFrom = at + 1;
    }
  });
  return {
    noChange: of(plan, 'diff').filter((event) => (event.data.reason === 'build' || event.data.reason === 'nochange' || event.data.reason === 'replanned') && event.data.files === 0).length,
    testsFailed: of(plan.slice(testFrom), 'test').filter((event) => event.data.exit !== 0 && !event.data.cannotStart && !event.data.none && !event.data.merged && !event.data.rerun).length,
    round: Math.min(LIMITS.rounds, of(plan, 'round').filter((event) => event.data.outcome === 'changes').length + 1),
    replans: of(goOf(events), 'replan').filter((event) => event.data.step === 'done' || event.data.step === 'unavailable').length,
    builds: of(events, 'agent_started').filter((event) => event.data.role === 'build').length,
  };
}

/** The step an agent was given that has not ended: at most one builder, and one for each reviewer's seat. */
export function openSteps(events: readonly LogEvent[]): LogEvent<'agent_started'>[] {
  const ended = new Set(of(events, 'agent_ended').map((event) => event.data.taskId));
  return of(events, 'agent_started').filter((event) => !ended.has(event.data.taskId));
}

/** How the last go at a step ended, with how many in a row never finished (died, cut off, not started). */
export function restartsOf(events: readonly LogEvent[], role: AgentRole, key?: string): number {
  let n = 0;
  for (const event of of(goOf(events), 'agent_ended').filter((one) => one.data.role === role && (key === undefined || one.data.key === key)).reverse()) {
    if (event.data.ok || event.data.why === 'no_verdict' || event.data.why === 'reported_failed' || event.data.why === 'declined') {
      break;
    }
    n++;
  }
  return n;
}

/** Whether its check is passed and it is on its way into the project (the merge step runs, or is tried again). */
export function approvedOf(events: readonly LogEvent[]): boolean {
  const plan = planOf(events);
  const approved = last(plan, 'approved');
  // (sent back to its builder since, by the merge's own tests or a clash: it is still approved; a new round of the check is not asked for)
  return !!approved && stateOf(events) === 'checking';
}

/** What a round of verdicts comes to: any changes needed, else any small fixes, else approved. */
export function outcomeOf(verdicts: readonly CoreVerdict[]): 'approve' | 'fixes' | 'changes' {
  return verdicts.includes('changes_needed') ? 'changes' : verdicts.includes('approve_with_fixes') ? 'fixes' : 'approve';
}

/** What Relay does when its builder's turn ended with nothing changed (rule 3: asked again, then Lead re-plans once, then one question). */
export function afterNoChange(tries: Pick<Tries, 'noChange' | 'replans'>): 'again' | 'replan' | 'ask' {
  return tries.noChange < LIMITS.noChange ? 'again' : tries.replans < LIMITS.replans ? 'replan' : 'ask';
}

/** The note a run that failed and then passed on exactly the same files leaves (the one flaky rule): in a builder's copy and on the merged result alike. */
export function flakyNote(names: readonly string[], merged = false): string {
  return `flaky: ${names.length ? names.slice(0, 3).map((name) => `"${name}"`).join(', ') + (names.length > 3 ? ' and more' : '') : 'the tests'} failed, then passed when run again on the same files${merged ? ' (on the merged result)' : ''}`;
}

/** How many times a slice gave way at the merge in the go it is on (`LIMITS.gaveWay`). */
export function gaveWayOf(events: readonly LogEvent[]): number {
  return of(goOf(events), 'merge').filter((event) => event.data.step === 'gave_way').length;
}

/**
 * The wait a slice is in now, or undefined: one begun, not ended, and with nothing but waits and notes after it (a
 * wait cut short by Relay quitting is never ended, and is over once anything else happens to the slice).
 */
export function waitingOf(events: readonly LogEvent[]): LogEvent<'merge'> | undefined {
  for (let at = events.length - 1; at >= 0; at--) {
    const event = events[at];
    if (isWait(event)) {
      return event.data.ms === undefined ? event : undefined;
    }
    if (event.kind !== 'note') {
      return undefined;
    }
  }
  return undefined;
}

/** Whether an event is a wait for the merge lock or a test slot (`waiting_lock`, `waiting_slot`). */
export function isWait(event: LogEvent): event is LogEvent<'merge'> {
  return event.kind === 'merge' && (event.data.step === 'waiting_lock' || event.data.step === 'waiting_slot');
}

/** A wait in words, as a slice's line says it (`mergeWords`): "waiting for the tests of M2 11 to finish", "waiting to merge, after M2 11". */
export function waitLine(wait: LogData['merge']): string {
  return mergeWords(wait, 'now') ?? '';
}

/** What Relay does when the tests failed on what its builder left (3 tries in all, then one question). */
export function afterTestsFailed(tries: Pick<Tries, 'testsFailed'>): 'builder' | 'ask' {
  return tries.testsFailed < LIMITS.tests ? 'builder' : 'ask';
}

/** What Relay does when a round of the check asks for changes (2 rounds, then Lead re-plans once, then one question). */
export function afterChanges(tries: Pick<Tries, 'round' | 'replans'>, round: number): 'builder' | 'replan' | 'ask' {
  return round < LIMITS.rounds ? 'builder' : tries.replans < LIMITS.replans ? 'replan' : 'ask';
}

/** What a reviewer that gave no verdict is asked next: once more for just the verdict, then a fallback, then nothing more. */
export function nextAsk(asked: number): 'review' | 'verdict' | 'fallback' | 'none' {
  return asked === 0 ? 'review' : asked === 1 ? 'verdict' : asked === 2 ? 'fallback' : 'none';
}

/** A check with no verdict at all, after every ask: no objection for a small or normal one; a UI or risky one is held. */
export function noVerdictIs(tier: string): 'no_objection' | 'held' {
  return tier === 'ui' || tier === 'risky' ? 'held' : 'no_objection';
}

/**
 * A reviewer's plain sentence, when it is one: a sentence the owner can read, with nothing of the code in it. One
 * that names a file, a function, a variable or a line, or holds code, is not taken (the owner is never asked a code
 * question): undefined, and the fixed words are said in its place.
 */
export function plainSentence(text: string | undefined): string | undefined {
  const said = (text ?? '').trim().split('\n')[0].trim().replace(/[.!\s]+$/, '');
  if (said.length < 12 || said.length > 300) {
    return undefined;
  }
  const code =
    /[`{}<>=;$\\|]/.test(said) || // code, or a path or a shell line
    /\w\/\w/.test(said) || // a path
    /\b[\w-]+\.(py|ts|tsx|js|jsx|mjs|cjs|vue|json|md|ya?ml|toml|sql|sh|go|rs|rb|java|kt|swift|c|h|cpp|css|html)\b/i.test(said) || // a file
    /_/.test(said) || // a name_with_underscores
    /[A-Za-z]\.[A-Za-z]/.test(said) || // a dotted.name
    /\b[a-z]+[A-Z][A-Za-z]*\b/.test(said) || // a camelCase name
    /\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b/.test(said) || // a ClassName
    /\w\(/.test(said) || // a call()
    /\blines?\s+\d/i.test(said); // a line number
  return code ? undefined : said;
}

/**
 * THE question a slice ends on when its check still asks for changes after its rounds and a re-plan (rule 3, rule
 * 5): what was built, how often it was checked and re-planned, which check is not satisfied (by its role), and one
 * plain sentence of what is still wrong. That sentence is the reviewer's own (`plain` of its verdict, `plainSentence`);
 * with none, fixed words. A finding is never quoted here: findings are in the slice's list, for whoever reads code.
 * The owner's go-ahead builds it again from a new plan (`again: 'replan'`), and the button says so.
 */
export function checkQuestion(events: readonly LogEvent[], title: string): { text: string; tried: string[]; again: 'replan'; label: string } {
  const go = goOf(events);
  const rounds = of(go, 'round').length;
  const replans = of(go, 'replan').filter((event) => event.data.step === 'done').length;
  const last = of(go, 'round').at(-1)?.seq ?? Infinity;
  // (the verdicts of the round that just closed: the ones given since the round before it closed)
  const before = of(go, 'round').at(-2)?.seq ?? -1;
  const asking = of(go, 'verdict').filter((event) => event.seq > before && event.seq < last && event.data.verdict === 'changes_needed');
  const who = [...new Set(asking.map((event) => event.data.agent))];
  const plain = asking.map((event) => plainSentence(event.data.plain)).find(Boolean);
  const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  const check = who.length === 1 ? `its ${who[0]} check is` : who.length === 2 ? `its ${who[0]} and ${who[1]} checks are` : who.length ? `its ${who[0]} check and ${who.length - 1} others are` : 'its check is';
  const wrong = plain ? `${plain.charAt(0).toLowerCase()}${plain.slice(1)}` : who.length > 1 ? 'they still find problems they want fixed' : 'it still finds problems it wants fixed';
  return {
    text: `"${title}" was built, checked ${times(rounds)}${replans ? ` and re-planned ${times(replans)}` : ''}, and ${check} still not satisfied: ${wrong}. Build it again from a new plan, or stop it?`,
    tried: ['Had its builder make the changes its check asked for.', ...(replans ? ['Had Lead re-plan it, and built it again.'] : [])],
    again: 'replan',
    label: 'Build it again from a new plan',
  };
}

/** The points the last check that asked for any raised, in the whole of its list: what Lead is given when the owner asks for a new plan. */
export function lastFindingsOf(events: readonly LogEvent[]): (CoreFinding & { agent: string })[] {
  const checks = of(events, 'check');
  const from = checks.at(-1)?.seq ?? -1;
  return of(events, 'verdict')
    .filter((event) => event.seq > from)
    .flatMap((event) => event.data.findings.map((finding) => ({ ...finding, agent: event.data.agent })));
}

/** The findings its builder is to deal with now: the last round's, from the reviewers that raised any. */
export function findingsOf(events: readonly LogEvent[], round: number): (CoreFinding & { agent: string; n: number })[] {
  const plan = planOf(events);
  let n = 0;
  return of(plan, 'verdict')
    .filter((event) => event.data.round === round)
    .flatMap((event) => event.data.findings.map((finding) => ({ ...finding, agent: event.data.agent, n: ++n })));
}

/**
 * How a slice's check stands, for its acceptance checks: the reviewers rule on the whole slice (the `verdict` tool),
 * never check by check, so every acceptance check stands as the check does. THE rule, read by the slice's page, its
 * drawer and its card in a chat (`checkStandingOf` in webview/app/shell/Slices.tsx).
 * - `approved`: the round the code came from was approved (`by`: the reviewers who approved it).
 * - `unreviewed`: it went on without a review (`approved`, `not_reviewed`), or was merged with none recorded.
 * - `checking`: its check is under way.
 * - `none`: not checked yet.
 * `findings`: what reviewers who asked for changes raised since the last check began, until a later round approves.
 */
export interface CoreReview {
  stage: 'none' | 'checking' | 'approved' | 'unreviewed';
  by: string[];
  findings: string[];
}
export function reviewOf(events: readonly LogEvent[]): CoreReview {
  const plan = planOf(events);
  const state = stateOf(events);
  const approved = last(plan, 'approved');
  const check = last(plan, 'check');
  if (approved && (!check || approved.seq > check.seq)) {
    if (approved.data.why === 'not_reviewed') {
      return { stage: 'unreviewed', by: [], findings: [] };
    }
    const round = last(plan, 'round')?.data.round;
    const by = [...new Set(of(plan, 'verdict').filter((event) => event.data.round === round && !event.data.assumed && event.data.verdict !== 'changes_needed').map((event) => event.data.agent))];
    return { stage: 'approved', by, findings: [] };
  }
  const findings = of(plan, 'verdict')
    .filter((event) => event.seq > (check?.seq ?? -1) && event.data.verdict === 'changes_needed')
    .flatMap((event) => event.data.findings.map((finding) => finding.text));
  return { stage: state === 'checking' ? 'checking' : state === 'merged' || state === 'released' ? 'unreviewed' : 'none', by: [], findings };
}

/**
 * A slice's proof, in one line: the tests Relay ran, who checked it and what they said, and the commit it is in.
 * Each part is there only once it is true.
 */
export function proofOf(events: readonly LogEvent[]): string {
  const plan = planOf(events);
  const test = of(plan, 'test').filter((event) => event.data.exit === 0 || event.data.none).at(-1);
  const check = last(plan, 'check');
  const verdicts = check ? of(plan, 'verdict').filter((event) => event.data.round === last(plan, 'verdict')?.data.round) : [];
  const merged = of(events, 'merge').filter((event) => event.data.step === 'merged').at(-1);
  const said = (verdict: LogEvent<'verdict'>) => `${verdict.data.agent} ${verdict.data.assumed ? 'gave no verdict' : verdict.data.verdict === 'approve' ? 'approved' : verdict.data.verdict === 'approve_with_fixes' ? 'approved with small fixes' : 'asked for changes'}`;
  return [
    test ? (test.data.none ? 'no tests in this project' : `tests passed${typeof test.data.passed === 'number' ? ` (${test.data.passed})` : ''}`) : '',
    check ? (verdicts.length ? `${(CHECK_WORD as Record<string, string>)[check.data.tier] ?? check.data.tier} check: ${verdicts.map(said).join(', ')}` : '') : last(plan, 'approved')?.data.why === 'not_reviewed' ? 'not reviewed' : '',
    merged ? `merged${merged.data.commit ? ` as ${merged.data.commit.slice(0, 7)}` : ''}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * A slice's times: when it began, when it was merged, and how long it has been in each state and held (milliseconds).
 * Merging is counted on its own, from when its merge began (`merge` `started`) until it is merged: its state stays
 * Checking all that time, and that is not counted as checking.
 */
export interface Times {
  startedAt: number | null;
  mergedAt: number | null;
  building: number;
  testing: number;
  checking: number;
  merging: number;
  held: number;
  /** Of those, how long it waited for the merge lock, and for a test slot (`wait`). */
  waitingMerge: number;
  waitingTests: number;
}
export function timesOf(events: readonly LogEvent[], now: number): Times {
  const times: Times = { startedAt: last(events, 'begun') ? of(events, 'begun')[0].at : null, mergedAt: null, building: 0, testing: 0, checking: 0, merging: 0, held: 0, waitingMerge: 0, waitingTests: 0 };
  let waitSince: { on: 'merge' | 'tests'; at: number } | null = null;
  let state: CoreState = 'planned';
  let since = 0;
  let merging = false;
  let heldSince: number | null = null;
  const close = (at: number) => {
    if (state === 'building' || state === 'testing' || state === 'checking') {
      times[merging && state === 'checking' ? 'merging' : state] += Math.max(0, at - since);
    }
  };
  const lift = (at: number) => {
    if (heldSince !== null) {
      times.held += Math.max(0, at - heldSince);
      heldSince = null;
    }
  };
  for (const event of events) {
    // (a wait never ended, cut short by a quit, is over once anything else happens to the slice)
    if (waitSince && !isWait(event) && event.kind !== 'note') {
      times[waitSince.on === 'merge' ? 'waitingMerge' : 'waitingTests'] += Math.max(0, event.at - waitSince.at);
      waitSince = null;
    }
    if (event.kind === 'state') {
      close(event.at);
      lift(event.at);
      state = event.data.to;
      since = event.at;
      merging = false;
      if (state === 'merged') {
        times.mergedAt = event.at;
      }
    } else if (event.kind === 'merge' && event.data.step === 'started' && state === 'checking') {
      close(event.at);
      since = event.at;
      merging = true;
    } else if (event.kind === 'held') {
      heldSince ??= event.at;
    } else if (event.kind === 'released' || event.kind === 'retried' || event.kind === 'begun') {
      lift(event.at);
    } else if (isWait(event)) {
      const on = event.data.step === 'waiting_lock' ? 'merge' : 'tests';
      if (event.data.ms !== undefined) {
        // (its length as measured; a wait begun and ended with no start on record is counted all the same)
        times[on === 'merge' ? 'waitingMerge' : 'waitingTests'] += event.data.ms;
        waitSince = null;
      } else {
        waitSince ??= { on, at: event.at };
      }
    }
  }
  close(now);
  lift(now);
  if (waitSince) {
    times[waitSince.on === 'merge' ? 'waitingMerge' : 'waitingTests'] += Math.max(0, now - waitSince.at);
  }
  return times;
}

/** How a slice is going, in one short line: what holds it, else what is being done in its state. */
export function progressOf(events: readonly LogEvent[]): string {
  const held = heldOf(events);
  if (held) {
    return held.text;
  }
  const waiting = waitingOf(events);
  if (waiting) {
    return waitLine(waiting.data);
  }
  const state = stateOf(events);
  const tries = triesOf(events);
  const open = openSteps(events);
  const builder = open.find((step) => step.data.role === 'build');
  if (state === 'building') {
    const why = builder?.data.reason;
    const fromMerge = last(events, 'state')?.data.from === 'merge';
    return fromMerge && why === 'tests' ? 'fixing what fails on the merged result' : fromMerge && why === 'clash' ? 'settling a clash with what was merged before it' : why === 'tests' ? `fixing the failing tests · try ${tries.testsFailed + 1} of ${LIMITS.tests}` : why === 'review' ? 'fixing what the check asked for' : why === 'small' ? 'making the small fixes of its check' : why === 'nochange' ? 'asked again: nothing was changed' : why === 'replanned' ? 'building from the new plan' : why === 'clash' ? 'settling a clash' : last(goOf(events), 'replan')?.data.step === 'asked' ? 'Lead is re-planning it' : '';
  }
  if (state === 'testing') {
    if (last(planOf(events), 'state')?.data.why === 'rerun') {
      return 'Relay is running the tests again on the same files';
    }
    return `Relay is running the tests${tries.testsFailed ? ` · try ${tries.testsFailed + 1} of ${LIMITS.tests}` : ''}`;
  }
  if (state === 'checking') {
    return approvedOf(events) ? 'merging' : `being checked${tries.round > 1 ? ' · round 2' : ''}`;
  }
  return '';
}

/**
 * The slice's state as the screens there are today read it (the `state` column of its record): one rule for the
 * map. Building → building; Testing → checking; Checking → reviewing, and merging once its check is passed; Merged →
 * done. A slice held with nothing left for Relay to try shows as failed, with what holds it as the reason; one the
 * owner stopped shows as stopped. Held for any other reason it stays where it is, and its line says what holds it.
 */
export function shownAs(events: readonly LogEvent[]): { state: SliceState; reason: string | null } | undefined {
  const state = stateOf(events);
  if (state === 'planned') {
    return undefined;
  }
  if (state === 'merged' || state === 'released') {
    return { state: 'done', reason: null };
  }
  const held = heldOf(events);
  if (held?.kind === 'owner') {
    return { state: 'failed', reason: held.text };
  }
  if (held?.kind === 'stopped') {
    return { state: 'stopped', reason: null };
  }
  return { state: state === 'building' ? 'building' : state === 'testing' ? 'checking' : approvedOf(events) ? 'merging' : 'reviewing', reason: null };
}

/** Whether every slice of a milestone is merged: the milestone may then be released (rule 7; the release itself is built elsewhere). */
export function milestoneAllMerged(states: readonly CoreState[]): boolean {
  return states.length > 0 && states.every((state) => state === 'merged' || state === 'released');
}

// ---- Where it is now, and its steps ---------------------------------------------------------------

/** A slice's steps, as its strip and its timeline name them, in order. */
export type StepKey = 'plan' | 'build' | 'test' | 'check' | 'merge';
const STEP_KEYS: StepKey[] = ['plan', 'build', 'test', 'check', 'merge'];
/** Each step's word: the strip's and the "Now:" line's. */
const STEP_WORD: Record<StepKey, string> = { plan: 'Plan', build: 'Build', test: 'Test', check: 'Check', merge: 'Merging' };

/** The step a slice is in: Build, Test, Check, or Merging once its check is passed (and once merged). */
export function stepOf(events: readonly LogEvent[]): StepKey {
  const state = stateOf(events);
  return state === 'planned' ? 'plan' : state === 'building' ? 'build' : state === 'testing' ? 'test' : state === 'checking' && !approvedOf(events) ? 'check' : 'merge';
}

/** The events of its merge as it stands: from when its check was last passed, in the plan it is on. Empty before. */
function mergeGoOf(events: readonly LogEvent[]): LogEvent[] {
  const plan = planOf(events);
  let from = -1;
  plan.forEach((event, at) => {
    if (event.kind === 'approved') {
      from = at;
    }
  });
  return from < 0 ? [] : plan.slice(from);
}

/** A run of the tests that failed (one that could not start is the recipe's, and one of a project with none passed nothing). */
const failedRun = (event: LogEvent): event is LogEvent<'test'> => event.kind === 'test' && event.data.exit !== 0 && !event.data.cannotStart && !event.data.none;

/**
 * How many times a step has gone round, in the go it is on: its builds (Build), its runs of the tests (Test, the one
 * under way counted), its rounds (Check), its rounds of merging (Merging: a round starts again after the tests failed
 * on the merged result). THE count of the strip's "·2" and the timeline's.
 */
export function stepCountOf(events: readonly LogEvent[], step: StepKey = stepOf(events)): number {
  const plan = planOf(events);
  if (step === 'build') {
    return Math.max(1, of(plan, 'agent_started').filter((event) => event.data.role === 'build').length);
  }
  if (step === 'test') {
    const runs = of(plan, 'test').filter((event) => !event.data.merged);
    const entered = of(plan, 'state').filter((event) => event.data.to === 'testing').at(-1);
    const running = stateOf(events) === 'testing' && !!entered && !runs.some((event) => event.seq > entered.seq);
    return Math.max(1, runs.length + (running ? 1 : 0));
  }
  if (step === 'check') {
    return Math.max(1, ...of(plan, 'check').map((event) => event.data.round));
  }
  if (step === 'merge') {
    return 1 + mergeGoOf(events).filter((event) => failedRun(event) && event.data.merged).length;
  }
  return 1;
}

/**
 * The agent at work on its merge now (a clash to settle, a failure to fix): the last one given a step since its merge
 * last began, whose go has not ended and that nothing of the merge came after (one left open by a restart is not).
 */
function mergeFixerOf(events: readonly LogEvent[]): LogEvent<'agent_started'> | undefined {
  const merge = mergeGoOf(events);
  const started = of(merge, 'merge').filter((event) => event.data.step === 'started').at(-1);
  if (!started) {
    return undefined;
  }
  const since = merge.filter((event) => event.seq >= started.seq);
  const moved = since.filter((event) => event.kind === 'test' || (event.kind === 'merge' && (event.data.step === 'testing' || event.data.step === 'settled'))).at(-1)?.seq ?? -1;
  return openSteps(since).filter((one) => one.data.role === 'merge' && one.seq > moved).at(-1);
}

/** A file by the last part of its path. */
const fileName =(file: string) => file.slice(file.lastIndexOf('/') + 1);
/** Things in a row: "a", "a and b", "a, b and c". */
const listSaid = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
/** The files of a clash in a few words: the first two, then how many more. */
const clashFiles = (files: readonly string[], whole: boolean) => {
  const named = files.slice(0, 2).map((file) => (whole ? file : fileName(file)));
  return files.length > 2 ? `${named.join(', ')} and ${files.length - 2} more` : listSaid(named);
};
const firstSentence = (text: string) => text.trim().split('\n')[0].split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '');
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const timesWord = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** The part of the project whose tests failed in a run: the top folder every failing test is in ("backend"). */
export function failedPart(test: LogData['test']): string | null {
  const tops = [...new Set((test.failures ?? []).map((name) => (/^([\w.-]+)\//.exec(name)?.[1] ?? '')))];
  return tops.length === 1 && tops[0] ? tops[0] : null;
}

/**
 * What each step of a merge is called (`MergeStep`): THE words, read by the "Now:" line (`now`, under way) and the
 * timeline (`done`, once it is over). A step another part of the merge records is worded here and nowhere else.
 */
export function mergeSaid(event: LogEvent<'merge'>, when: 'now' | 'done'): string | undefined {
  return mergeWords(event.data, when);
}
/** `mergeSaid` for what a merge event carries: a wait as a slice's line says it ("waiting for the tests of M2 11 in tiktok to finish"). */
export function mergeWords(data: LogData['merge'], when: 'now' | 'done'): string | undefined {
  const { step, behind, ms, why, files, text } = data;
  const took = when === 'done' && ms !== undefined ? ` ${lasted(ms)}` : '';
  if (step === 'waiting_lock') {
    return `${when === 'now' ? 'waiting' : `waited${took}`} ${behind ? `to merge${when === 'now' ? '' : ','} after ${behind}` : 'for the merge lock'}${text ? `: ${lowerFirst(text)}` : ''}`;
  }
  if (step === 'waiting_slot') {
    return `${when === 'now' ? 'waiting' : `waited${took}`} for ${behind ? `${behind} to finish` : 'a test slot'}${text ? `: ${lowerFirst(text)}` : ''}`;
  }
  if (step === 'gave_way') {
    return why ? `merge: gave way (${why === 'clash' ? `a clash with work merged before it${files?.length ? `, in ${files.slice(0, 3).join(', ')}` : ''}` : 'its merged result failed'}) · back to building` : `gave way to another slice${text ? `: ${lowerFirst(text)}` : ''}`;
  }
  return undefined;
}

/** "main moved on (07 and 13 merged)": what had been merged since its copy started, by the slices' numbers. */
function behindSaid(behind: LogEvent<'merge'> | undefined): string {
  if (!behind) {
    return '';
  }
  const tags = [...(behind.data.slices ?? []).map((slice) => slice.tag)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return `main moved on (${tags.length ? `${listSaid(tags)} merged` : `${behind.data.commits ?? 0} commit${behind.data.commits === 1 ? '' : 's'}`})`;
}

/** What made a merge long, in a few words: "a clash and one failed test run". Empty when it went straight in. */
export function mergeTroubleOf(events: readonly LogEvent[]): string {
  const go = mergeGoOf(events);
  const found = of(go, 'merge').filter((event) => event.data.step === 'clash' && !event.data.text).length;
  const clashes = found || of(go, 'merge').filter((event) => event.data.step === 'clash').length;
  const failed = go.filter((event) => failedRun(event) && event.data.merged).length;
  const waits = of(go, 'merge').filter((event) => event.data.step === 'waiting_lock' || event.data.step === 'waiting_slot').length;
  const gave = of(go, 'merge').filter((event) => event.data.step === 'gave_way').length;
  return listSaid([
    clashes ? (clashes === 1 ? 'a clash' : `${clashes} clashes`) : '',
    failed ? (failed === 1 ? 'one failed test run' : `${failed} failed test runs`) : '',
    waits ? (waits === 1 ? 'a wait for its turn' : `${waits} waits for its turn`) : '',
    gave ? `gave way ${timesWord(gave)}` : '',
  ].filter(Boolean));
}

/** What an agent at work on a step is doing, by why it was given it. */
const WORKING: Record<BuildReason | MergeReason, string> = {
  build: 'building it',
  nochange: 'building it again: nothing was changed',
  tests: 'fixing the failing tests',
  review: 'making the changes the check asked for',
  small: 'making the small fixes',
  replanned: 'building it from the new plan',
  clash: 'settling a clash',
  repair: 'fixing it',
};

/**
 * Where a slice is now, in one line (docs/design/mockups/slice-timeline.html): the step's word, what is happening in
 * it ("main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py"), and since when; the
 * time counts from the part of the step it is in, not from the step's start. Once merged: how long it took from its
 * plan, and how long the merge took and what made it long. THE sentence of the "Now:" line, read by the slice's card
 * in a chat, its drawer and Home's Working row (a Board card has it as its hover). Null while it is planned.
 */
export function nowSaid(events: readonly LogEvent[]): SliceNow | null {
  const state = stateOf(events);
  if (state === 'planned') {
    return null;
  }
  const step = stepOf(events);
  const count = stepCountOf(events, step);
  const said = (text: string, since: number | null, more: { whole?: string; bad?: boolean } = {}): SliceNow => ({ step, word: STEP_WORD[step], text, whole: more.whole ?? text, since, bad: !!more.bad, done: false, count });
  if (state === 'merged' || state === 'released') {
    const mergedAt = of(events, 'state').filter((event) => event.data.to === 'merged').at(-1)?.at ?? events.at(-1)?.at ?? 0;
    const times = timesOf(events, mergedAt);
    const trouble = mergeTroubleOf(events);
    const text = [times.startedAt !== null ? `Plan to merged in ${tookSaid(mergedAt - times.startedAt)}` : '', times.merging ? `merging took ${tookSaid(times.merging)}${trouble ? `: ${trouble}` : ''}` : ''].filter(Boolean).join(' · ');
    return { step: 'merge', word: 'Merged', text, whole: text, since: null, bad: false, done: true, count: 1 };
  }
  const held = heldOf(events);
  if (held) {
    return said(lowerFirst(firstSentence(held.text)), held.since, { bad: held.kind === 'owner' });
  }
  // (waiting its turn, for the merge lock or a test slot, in its own tests as at the merge: said from when the wait began)
  const waiting = waitingOf(events);
  if (waiting) {
    const began = [...events].reverse().find((event) => isWait(event) && event.data.step === waiting.data.step && event.data.ms !== undefined && event.seq < waiting.seq);
    const first = events.filter((event) => isWait(event) && event.data.step === waiting.data.step && event.seq > (began?.seq ?? -1))[0] ?? waiting;
    return said(mergeWords(waiting.data, 'now') ?? '', first.at);
  }
  const go = goOf(events);
  const open = openSteps(go);
  const entered = of(go, 'state').at(-1);
  const since = entered?.at ?? null;
  if (step === 'build') {
    const builder = open.find((one) => one.data.role === 'build');
    if (builder) {
      return said(`${builder.data.agent} is ${WORKING[builder.data.reason ?? 'build']}`, builder.at);
    }
    const replan = of(go, 'replan').at(-1);
    return replan?.data.step === 'asked' ? said('Lead is re-planning it', replan.at) : said('starting its builder', since);
  }
  if (step === 'test') {
    return said(entered?.data.why === 'rerun' ? 'running the tests again on the same files' : 'running the tests', since);
  }
  if (step === 'check') {
    const reviewers = open.filter((one) => one.data.role === 'review');
    const who = listSaid([...new Set(reviewers.map((one) => one.data.agent))]);
    const again = (reviewers[0]?.data.round ?? 1) > 1;
    return reviewers.length ? said(`${who} ${reviewers.length > 1 && new Set(reviewers.map((one) => one.data.agent)).size > 1 ? (again ? 'are looking again at their findings' : 'are checking it') : again ? 'is looking again at its findings' : 'is checking it'}`, Math.min(...reviewers.map((one) => one.at))) : said('checking it', of(go, 'check').at(-1)?.at ?? since);
  }
  // Merging: its check is passed
  const merge = mergeGoOf(events);
  const started = of(merge, 'merge').filter((event) => event.data.step === 'started').at(-1);
  if (!started) {
    const asked = open.find((one) => one.data.role === 'does_now');
    return asked ? said(`${asked.data.agent} is saying what it does now`, asked.at) : said('getting ready to merge', of(merge, 'approved').at(-1)?.at ?? since);
  }
  const since_ = merge.filter((event) => event.seq >= started.seq);
  const fixer = mergeFixerOf(events);
  const behind = of(since_, 'merge').filter((event) => event.data.step === 'behind').at(-1);
  const clash = of(since_, 'merge').filter((event) => event.data.step === 'clash' && !event.data.text).at(-1);
  const failed = since_.filter((event): event is LogEvent<'test'> => failedRun(event) && !!event.data.merged).at(-1);
  const failedSaid = (test: LogEvent<'test'>) => ((part) => `the merged result failed its tests${part ? ` (${part})` : ''}`)(failedPart(test.data));
  if (fixer?.data.reason === 'clash') {
    const files = clash?.data.files ?? [];
    const lead = behindSaid(behind);
    const with_ = (whole: boolean) => [lead, `${fixer.data.agent} is settling a clash${files.length ? ` in ${clashFiles(files, whole)}` : ''}`].filter(Boolean).join(' · ');
    return said(with_(false), fixer.at, { whole: with_(true) });
  }
  if (fixer) {
    return said(`${failed ? failedSaid(failed) : 'the tests failed on the merged result'} · ${fixer.data.agent} is fixing it`, fixer.at, { bad: true });
  }
  const latest = since_.filter((event) => event.kind === 'merge' || event.kind === 'test').at(-1);
  if (latest?.kind === 'merge') {
    const wait = mergeSaid(latest, 'now');
    if (latest.data.step === 'testing') {
      return said('testing the merged result', latest.at, { whole: `testing the merged result${latest.data.command ? ` (${latest.data.command})` : ''}` });
    }
    if (wait) {
      return said(wait, latest.at);
    }
    if (latest.data.step === 'clash' && !latest.data.text) {
      const files = latest.data.files ?? [];
      const with_ = (whole: boolean) => [behindSaid(behind), `found a clash${files.length ? ` in ${clashFiles(files, whole)}` : ''}`].filter(Boolean).join(' · ');
      return said(with_(false), latest.at, { whole: with_(true) });
    }
    if (latest.data.step === 'put_up') {
      return said('its pull request is open: the project’s own checks decide', latest.at);
    }
  }
  if (latest?.kind === 'test' && failedRun(latest)) {
    return said(failedSaid(latest), latest.at, { bad: true });
  }
  return said('adding it to main', started.at);
}

// ---- The Activity ---------------------------------------------------------------------------------

const RELAY = { name: 'Relay', sessionId: null };
const YOU = { name: 'You', sessionId: null };
const words = (text: string): ActivityPart => ({ words: text });
const name = (text: string): ActivityPart => ({ name: text });
const code = (text: string): ActivityPart => ({ code: text });
const plainOf = (parts: ActivityPart[]) => parts.map((part) => ('words' in part ? part.words : 'name' in part ? part.name : 'code' in part ? part.code : 'commit' in part ? part.commit : `+${part.added} −${part.removed}`)).join('');
const filesWord = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
/** A slice's number, from its plan's file name ("09"). */
const tagFrom = (specPath: string | undefined) => (specPath ? numberOf({ specFile: specPath.split('/').pop() ?? '', specPath }, 0) : '');

/** What a run of the tests said: "· 12 passed", "· 3 failed, 205 passed (exit code 2)", "· failed (exit code 2): the backend's tests". */
function ranSaid(test: LogData['test']): string {
  const { exit, passed, failed, failures } = test;
  if (exit === 0) {
    return typeof passed === 'number' ? ` · ${passed} passed` : ' · passed';
  }
  const n = failures?.length || (typeof failed === 'number' && failed > 0 ? failed : 0);
  const part = failedPart(test);
  return ` · ${n ? `${n} failed${typeof passed === 'number' && passed ? `, ${passed} passed` : ''}` : 'failed'} (exit code ${exit ?? 'none'})${part ? `: the ${part}’s tests` : ''}`;
}
/** What unfolds from a failed run: the failing tests by name first (or that none could be named), then what the run left. */
function failedDetail(test: LogData['test']): string {
  const names = test.failures ?? [];
  const head = names.length ? `What failed:\n${names.slice(0, 20).map((one) => `- \`${one}\``).join('\n')}${names.length > 20 ? `\n- and ${names.length - 20} more` : ''}` : 'The failing test could not be named.';
  return `${head}${test.tail ? `\n\n\`\`\`\n${test.tail.slice(0, 2000)}\n\`\`\`` : ''}`;
}

/**
 * A slice's Activity, read from its event list alone: each thing that happened, under the step it happened in, in
 * order, with how long it took where that was measured. What is under way now ends it, its time counted from when it
 * began (`live`), and in a merge what comes after it (`ahead`). The same after a restart and after its chats are
 * deleted. `sessionOf` says which chat an agent's step was in, while that chat is kept. Each entry carries the step of
 * its timeline (`stage`) and its go at that step (`go`): `stepsOf` groups them.
 */
export function activityOfLog(events: readonly LogEvent[], sessionOf: (taskId: string) => string | null = () => null): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  let builds = 0;
  let tier = '';
  let round = 1;
  let state: CoreState = 'planned';
  let mergeRound = 1;
  let testingAt: number | null = null;
  let mergeTesting: LogEvent<'merge'> | null = null;
  let settling: ActivityEntry | null = null;
  let begun: LogEvent<'begun'> | undefined;
  const startedAt = new Map<string, number>();
  const checkStep = () => `Check${(CHECK_WORD as Record<string, string>)[tier] ? `: ${(CHECK_WORD as Record<string, string>)[tier]}` : ''}${round > 1 ? ` · round ${round}` : ''}`;
  // (its check is passed: what happens from there on is its merge)
  let approved = false;
  const stepNow = () => (approved || state === 'merged' ? 'Merged' : state === 'testing' ? 'Test' : state === 'checking' ? checkStep() : 'Build');
  const stageNow = (): StepKey => (approved || state === 'merged' || state === 'released' ? 'merge' : state === 'testing' ? 'test' : state === 'checking' ? 'check' : 'build');
  const goAt = (stage: StepKey) => (stage === 'build' ? Math.max(1, builds) : stage === 'check' ? round : stage === 'merge' ? mergeRound : 1);
  type More = Partial<Pick<ActivityEntry, 'stage' | 'go' | 'took' | 'live' | 'ahead'>>;
  const add = (at: number, step: string, kind: ActivityKind, actors: ActivityEntry['actors'], parts: ActivityPart[], detail: ActivityEntry['detail'] = null, links: ActivityEntry['links'] = {}, more: More = {}): ActivityEntry => {
    const stage = more.stage ?? stageNow();
    const entry: ActivityEntry = { at, step, try: Math.max(1, builds), kind, actors, parts, text: plainOf(parts), detail, links, stage, go: more.go ?? goAt(stage), ...(more.took !== undefined ? { took: more.took } : {}), ...(more.live ? { live: true } : {}), ...(more.ahead ? { ahead: true } : {}) };
    out.push(entry);
    return entry;
  };
  const reword = (entry: ActivityEntry, parts: ActivityPart[]) => Object.assign(entry, { parts, text: plainOf(parts) });
  for (const event of events) {
    const at = event.at;
    switch (event.kind) {
      case 'begun':
        approved = false;
        mergeRound = 1;
        begun = event;
        break;
      case 'state':
        if (event.data.to === 'planned') {
          // (`why` names who put it back: you, or an agent such as Lead)
          add(at, stepNow(), 'note', [!event.data.why || event.data.why === 'You' ? YOU : { name: event.data.why, sessionId: null }], [words('put it back to Planned; its copy was removed')]);
        }
        state = event.data.to;
        approved = false;
        testingAt = state === 'testing' ? at : testingAt;
        break;
      case 'agent_started': {
        const { role, agent, reason, brief, taskId } = event.data;
        startedAt.set(taskId, at);
        const detail = brief ? { text: brief } : null;
        if (role === 'build') {
          builds++;
          const said =
            reason === 'tests' ? [words('sent it back to '), name(agent), words(' with the end of the tests\' output')] : reason === 'review' ? [words('sent it back to '), name(agent), words(' with what the check found')] : reason === 'small' ? [words('gave the small fixes to '), name(agent)] : reason === 'nochange' ? [words('asked '), name(agent), words(' again: nothing was changed')] : reason === 'replanned' ? [words('handed the new plan to '), name(agent)] : reason === 'clash' ? [words('asked '), name(agent), words(' to settle a clash')] : [words('handed the build to '), name(agent)];
          add(at, reason === 'tests' ? 'Test' : reason === 'review' || reason === 'small' ? checkStep() : 'Build', reason && reason !== 'build' && reason !== 'replanned' ? 'sentback' : 'handover', [RELAY], said, detail, {}, { stage: 'build' });
        } else if (role === 'review') {
          round = event.data.round ?? round;
          const ask = event.data.ask;
          add(at, checkStep(), 'handover', [RELAY], ask === 'verdict' ? [words('asked '), name(agent), words(' once more, for just its verdict')] : ask === 'fallback' ? [words('gave the check to '), name(agent), words(' instead: no verdict was given')] : round > 1 ? [words('asked '), name(agent), words(' to look again at its own findings')] : [words('handed the check to '), name(agent)], detail, {}, { stage: 'check' });
        } else if (role === 'does_now') {
          add(at, checkStep(), 'note', [RELAY], [words('asked '), name(agent), words(' what it does now, in one sentence')], null, {}, { stage: 'merge' });
        }
        // (an agent at work on the merge is said when its go ends, and while it is under way as the timeline's last line)
        break;
      }
      case 'agent_ended': {
        // (a builder that did not build it on purpose, or reported a failure, says so in a note of its own, with its words)
        if (event.data.why === 'declined' || event.data.why === 'reported_failed') {
          break;
        }
        const took = startedAt.has(event.data.taskId) ? at - (startedAt.get(event.data.taskId) as number) : null;
        const agent = { name: event.data.agent, sessionId: sessionOf(event.data.taskId) };
        if (event.data.role === 'merge' && event.data.ok) {
          const repair = event.data.step.startsWith('repair#');
          const entry = add(at, 'Merged', 'built', [agent], repair ? [words(`fixed it in its own copy${event.data.said ? `: ${event.data.said}` : ''}`)] : [words('worked on the clash in its own copy')], null, {}, { stage: 'merge', took });
          settling = repair ? null : entry;
        } else if (!event.data.ok && event.data.why !== 'no_verdict') {
          add(at, event.data.role === 'review' ? checkStep() : stepNow(), 'note', [RELAY], [name(event.data.agent), words(` did not finish (${plainWhy(event.data.why)}); Relay carries on`)], null, {}, event.data.role === 'merge' ? { stage: 'merge', took } : {});
        } else if (!event.data.ok) {
          add(at, checkStep(), 'note', [agent], [words('ended without a verdict')], null, {}, { stage: 'check' });
        }
        break;
      }
      case 'diff': {
        const builder = events.filter((one): one is LogEvent<'agent_ended'> => one.kind === 'agent_ended' && one.data.role === 'build' && one.seq < event.seq).at(-1);
        const actor = { name: builder?.data.agent ?? 'Its builder', sessionId: builder ? sessionOf(builder.data.taskId) : null };
        const given = events.filter((one): one is LogEvent<'agent_started'> => one.kind === 'agent_started' && one.data.role === 'build' && one.seq < event.seq).at(-1);
        const { reason, files, added, removed } = event.data;
        const did = files === 0 ? 'changed nothing' : reason === 'tests' ? 'fixed the failing tests' : reason === 'review' ? 'made the changes the check asked for' : reason === 'small' ? 'made the small fixes' : reason === 'clash' ? 'settled the clash' : 'built it';
        add(at, reason === 'small' || reason === 'review' ? checkStep() : 'Build', files === 0 ? 'note' : 'built', [actor], [words(did), ...(files ? [words(` · ${filesWord(files)} `), { added, removed }] : [])], files ? { files: event.data.paths.map((path) => ({ path, added: 0, removed: 0, why: null })) } : null, {}, { stage: 'build', took: given ? at - given.at : null });
        break;
      }
      case 'test': {
        const { command, exit, cannotStart, none, tail, merged } = event.data;
        const step = approved || merged ? 'Merged' : 'Test';
        const where = merged ? ' on the merged result' : '';
        const stage: StepKey = merged || approved ? 'merge' : 'test';
        const began = merged ? (mergeTesting?.at ?? null) : testingAt;
        const more: More = { stage, took: began !== null ? at - began : null };
        if (none) {
          add(at, step, 'note', [RELAY], [words('ran no tests: this project has none')], null, {}, more);
        } else if (cannotStart) {
          add(at, step, 'failed', [RELAY], [words('could not run '), code(command), words(`${where}: that is the project's set-up, not this slice`)], tail ? { text: `\`\`\`\n${tail.slice(-1500)}\n\`\`\`` } : null, {}, more);
        } else {
          // (what failed comes first in it: the failing tests by name, or that none could be named, then what the run left)
          add(at, step, exit === 0 ? 'passed' : 'failed', [RELAY], [words('ran '), code(command), words(`${where}${ranSaid(event.data)}`)], exit !== 0 ? { text: failedDetail(event.data) } : null, {}, more);
        }
        if (merged) {
          mergeTesting = null;
          mergeRound += failedRun(event) ? 1 : 0;
        }
        break;
      }
      case 'check':
        tier = event.data.tier;
        round = event.data.round;
        break;
      case 'verdict': {
        round = event.data.round;
        const { verdict, findings, agent, assumed, key, plain } = event.data;
        const musts = findings.filter((finding) => finding.severity === 'must').length;
        const smalls = findings.length - musts;
        const actor = { name: agent, sessionId: null };
        const asked = events.filter((one): one is LogEvent<'agent_started'> => one.kind === 'agent_started' && one.data.role === 'review' && one.data.key === key && (one.data.round ?? 1) === round && one.seq < event.seq)[0];
        const more: More = { stage: 'check', took: asked ? at - asked.at : null };
        if (assumed) {
          add(at, checkStep(), 'note', [RELAY], [name(agent), words(' gave no verdict, asked three ways: taken as no objection')], null, {}, more);
        } else {
          // (what it found unfolds from it: its plain sentence first, when it gave one, then each finding)
          const sentence = plainSentence(plain);
          add(at, checkStep(), verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? 'withfixes' : 'asked', [actor], [words(verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? `approved with ${smalls || findings.length} small fix${(smalls || findings.length) === 1 ? '' : 'es'}` : `asked for changes${findings.length ? ` · ${[musts ? `${musts} must` : '', smalls ? `${smalls} small` : ''].filter(Boolean).join(', ')}` : ''}`)], findings.length ? { ...(sentence ? { text: `${sentence}.` } : {}), findings: findings.map((finding) => ({ severity: finding.severity, where: finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : null, text: finding.text, state: 'open' as const, answer: null, ruling: null })) } : null, {}, more);
        }
        break;
      }
      case 'approved':
        approved = true;
        mergeRound = 1;
        if (event.data.why === 'not_reviewed') {
          add(at, 'Check', 'note', [RELAY], [words('nobody was there to check it: built and tested, not reviewed')], null, {}, { stage: 'check' });
        }
        break;
      case 'merge': {
        const { step, commit, files, text } = event.data;
        const wait = mergeSaid(event, 'done');
        if (step === 'started') {
          // (who passed its check, as `reviewOf` reads it)
          const before = events.filter((one) => one.seq < event.seq);
          const review = reviewOf(before);
          const r = of(before, 'round').at(-1)?.data.round;
          const again = before.some((one) => one.kind === 'merge' && one.data.step === 'started' && one.seq > (of(before, 'approved').at(-1)?.seq ?? Infinity));
          add(at, 'Merged', 'handover', [RELAY], [words(`began the merge${again ? ' again' : ''}${!again && review.stage === 'approved' && review.by.length ? `: approved by ${listSaid(review.by)}${r ? ` in round ${r}` : ''}` : ''}`)]);
        } else if (step === 'behind') {
          const slices = event.data.slices ?? [];
          const own = tagFrom(begun?.data.specPath);
          add(at, 'Merged', 'note', [RELAY], [
            words(`found main had moved on: ${own ? `${own} ` : 'it '}started from `),
            code((event.data.base ?? '').slice(0, 7)),
            ...(slices.length
              ? [words('; since then '), ...slices.flatMap((slice, index): ActivityPart[] => [words(`${index ? (index === slices.length - 1 ? ' and ' : ', ') : ''}${slice.tag}${index ? '' : ' merged'} (`), code(slice.commit.slice(0, 7)), words(')')])]
              : [words(`; ${event.data.commits ?? 0} commit${event.data.commits === 1 ? '' : 's'} since`)]),
          ]);
        } else if (step === 'clash' && !text) {
          const own = tagFrom(begun?.data.specPath);
          const shown = (files ?? []).slice(0, 3);
          const named = shown.flatMap((file, index): ActivityPart[] => [...(index ? [words(index === shown.length - 1 ? ' and ' : ', ')] : []), code(file)]);
          const more = (files?.length ?? 0) > 3 ? [words(` and ${(files?.length ?? 0) - 3} more`)] : [];
          add(at, 'Merged', 'clash', [RELAY], event.data.with?.length && own ? [words(`found a clash: ${own} and ${listSaid(event.data.with)} both changed `), ...named, ...more] : [words('found a clash with work merged before it, in '), ...named, ...more]);
        } else if (step === 'settled') {
          const parts = [words('settled the clash in its own copy')];
          const detail = files?.length ? { files: files.map((path) => ({ path, added: 0, removed: 0, why: null })) } : null;
          if (settling) {
            reword(settling, parts).detail = detail;
          } else {
            add(at, 'Merged', 'built', [RELAY], [words('the clash was settled in its copy')], detail);
          }
          settling = null;
        } else if (step === 'testing') {
          mergeTesting = event;
        } else if (wait) {
          // (a wait is said once it is over, with how long it took; while it lasts, as the last line, under way)
          if (!isWait(event) || event.data.ms !== undefined || events.at(-1) === event) {
            add(at, step === 'gave_way' ? 'Merged' : stepNow(), 'note', [RELAY], [words(wait)], step === 'gave_way' && event.data.why === 'tests' && text ? { text: `\`\`\`
${text.slice(-1500)}
\`\`\`` } : null);
          }
        } else if (step === 'merged') {
          add(at, 'Merged', 'added', [RELAY], commit ? [words('added it to the project as '), { commit: commit.slice(0, 7) }, ...(files?.length ? [words(` · ${filesWord(files.length)}`)] : [])] : [words('added it to the project')], null, commit ? { commit } : {});
        } else if (step === 'nothing') {
          add(at, 'Merged', 'added', [RELAY], [words('found all of it in the project already')]);
        } else if (step === 'put_up') {
          add(at, 'Merged', 'note', [RELAY], [words(`opened pull request${event.data.number ? ` #${event.data.number}` : ''} instead of merging: the project's own checks decide${event.data.url ? ` · ${event.data.url}` : ''}`)]);
        } else if (step === 'pr_closed') {
          add(at, 'Merged', 'failed', [RELAY], [words(text ?? 'its pull request was closed without being merged')]);
        } else if (step === 'blocked' && events[events.indexOf(event) + 1]?.kind === 'held') {
          // (a merge held to be tried again: said once, by its hold, with what Relay will do)
        } else {
          add(at, 'Merged', 'note', [RELAY], [words(step === 'clash' ? `a clash with work merged before it${files?.length ? `, in ${files.slice(0, 3).join(', ')}` : ''}, could not be settled` : step === 'tests_failed' ? 'the tests fail on the merged result' : (text ?? 'could not merge it yet'))], step === 'tests_failed' && text ? { text: `\`\`\`\n${text.slice(-1500)}\n\`\`\`` } : null);
        }
        break;
      }
      case 'held':
        // (stopped by the owner is theirs; everything else is Relay saying what holds it and what it will do)
        add(at, stepNow(), event.data.kind === 'owner' ? 'failed' : 'note', [event.data.kind === 'stopped' ? YOU : RELAY], [words(event.data.kind === 'stopped' ? 'stopped its build; its work is kept' : `${lowerFirst(event.data.text)}${event.data.will ? ` ${event.data.will}` : ''}`)], event.data.tried.length ? { text: `What Relay tried first:\n${event.data.tried.map((line) => `- ${line}`).join('\n')}` } : null);
        break;
      case 'released':
        add(at, stepNow(), 'note', [RELAY], [words(`carried on: ${event.data.why}`)]);
        break;
      case 'retried':
        add(at, stepNow(), 'note', [event.data.by === 'owner' ? YOU : RELAY], [words(event.data.by === 'owner' ? `said to try again${event.data.why ? `: ${event.data.why}` : ''}` : `tried it again: ${event.data.why}`)]);
        break;
      case 'replan':
        if (event.data.step === 'asked') {
          add(at, stepNow(), 'note', [RELAY], [words('asked '), name('Lead'), words(` to re-plan it: ${event.data.why}`)]);
        } else {
          add(at, stepNow(), 'note', [event.data.step === 'done' ? { name: 'Lead', sessionId: null } : RELAY], [words(event.data.step === 'done' ? 're-planned it' : 'could not ask Lead to re-plan it')]);
        }
        break;
      case 'note':
        add(at, stepNow(), 'note', [event.data.by ? { name: event.data.by, sessionId: null } : RELAY], [words(event.data.text)]);
        break;
      case 'copy':
        add(at, 'Build', 'note', [RELAY], [words(copyLine(event.data))], null, {}, { stage: 'build' });
        break;
      case 'backup':
        add(at, 'Merged', 'note', [RELAY], [words('backed up your data before the merge')]);
        break;
      case 'refreshed':
        add(at, 'Merged', event.data.ok ? 'note' : 'failed', [RELAY], [words(event.data.ok ? `product refreshed: ${event.data.text}` : `product not refreshed: ${lowerFirst(event.data.text)}`)], null, {}, { stage: 'merge' });
        break;
      case 'does_now':
        // (what it does now, in its builder's one sentence, or the plan's)
        add(at, 'Merged', 'note', [event.data.from === 'plan' ? RELAY : { name: begun?.data.builder ?? 'Its builder', sessionId: null }], [words(event.data.from === 'plan' ? `took what it does now from its plan: ${event.data.text}` : `said what it does now: ${event.data.text}`)], null, {}, { stage: 'merge' });
        break;
      case 'round':
      case 'merge_step':
        break;
    }
  }
  // What is under way now, as the last lines, its time counted from when it began; in a merge, what comes after it
  const held = heldOf(events);
  if (state !== 'merged' && state !== 'released' && state !== 'planned' && held?.kind !== 'owner' && held?.kind !== 'stopped') {
    const now = (at: number, actor: ActivityEntry['actors'][number], parts: ActivityPart[], stage: StepKey) => add(at, stepNow(), 'working', [actor], parts, null, {}, { stage, live: true });
    const next: string[] = [];
    // (only a step of where it is now: one left open by a restart in an earlier part is not under way; of the merge's,
    // the last one since its merge last began)
    const fixer = mergeFixerOf(events);
    const opens = openSteps(goOf(events)).filter((open) => (open.data.role === 'build' ? state === 'building' : open.data.role === 'review' ? state === 'checking' && !approved : open.data.role === 'merge' ? open === fixer || open.seq === fixer?.seq : approved));
    for (const open of opens) {
      const { role, agent, reason, round: at } = open.data;
      const actor = { name: agent, sessionId: sessionOf(open.data.taskId) };
      if (role === 'build') {
        now(open.at, actor, [words(`is ${WORKING[reason ?? 'build']}`)], 'build');
      } else if (role === 'review') {
        now(open.at, actor, [words((at ?? 1) > 1 ? 'is looking again at its own findings' : 'is checking it')], 'check');
      } else if (role === 'does_now') {
        now(open.at, actor, [words('is saying what it does now')], 'merge');
      } else if (reason === 'clash') {
        now(open.at, actor, [words('is settling the clash in its own copy')], 'merge');
        next.push('the tests on the merged result', 'added to main');
      } else {
        now(open.at, actor, [words('is fixing it, in its own copy brought up to date on main')], 'merge');
        next.push('the tests again on the merged result', 'added to main');
      }
    }
    if (state === 'testing' && testingAt !== null && !events.some((event) => event.kind === 'test' && event.at >= (testingAt as number) && !event.data.merged)) {
      now(testingAt, RELAY, [words('is running the tests')], 'test');
    }
    if (mergeTesting) {
      now(mergeTesting.at, RELAY, [words('is running '), ...(mergeTesting.data.command ? [code(mergeTesting.data.command), words(' ')] : [words('the tests ')]), words('on the merged result')], 'merge');
      next.push('added to main');
    }
    const last = out.at(-1);
    const lastMerge = events.filter((one): one is LogEvent<'merge'> => one.kind === 'merge').at(-1);
    // (waiting its turn: the wait is the line under way)
    if (!out.some((entry) => entry.live) && last?.stage === 'merge' && lastMerge && events.at(-1) === lastMerge && lastMerge.data.step.startsWith('waiting_')) {
      reword(last, [words(`is ${mergeSaid(lastMerge, 'now')}`)]).live = true;
      last.kind = 'working';
    }
    for (const then of [...new Set(next)]) {
      add(events.at(-1)?.at ?? 0, 'Merged', 'note', [RELAY], [words(`then: ${then}`)], null, {}, { stage: 'merge', ahead: true });
    }
  }
  return out;
}

/** The step of an entry of the old path's Activity, which carries none: read from the name of its step. */
const stageOfStep = (step: string): StepKey => (step === 'Plan' ? 'plan' : step === 'Test' ? 'test' : step.startsWith('Check') || step === 'Your Review' ? 'check' : step === 'Merging' || step === 'Merged' || step === 'Done' ? 'merge' : 'build');

/**
 * A slice's timeline (the Steps tab): its Activity grouped by its steps, Plan, Build, Test, Check and Merging, each
 * said in one line ("44 min · 3 tries"), with the goes at it under their own heads ("Try 2 · sent back by Check, round
 * 1"). The step it is in is open; the others fold to their line. Every entry of its Activity is in it, under the step
 * it belongs to. THE rule for the drawer's Steps tab. For a slice of the old path (no event list) its Activity's own
 * steps are used, and nothing is said of their times.
 */
export function stepsOf(entries: readonly ActivityEntry[], log?: { events: readonly LogEvent[]; now: number; checks?: number }): SliceStep[] {
  const events = log?.events ?? [];
  const state = stateOf(events);
  const done = state === 'merged' || state === 'released';
  const current = log && !done ? stepOf(events) : undefined;
  const times = log ? timesOf(events, log.now) : undefined;
  const plan = planOf(events);
  const took = (ms: number | undefined, now: boolean) => (ms ? `${tookSaid(ms)}${now ? ' so far' : ''}` : '');
  const builds = of(events, 'agent_started').filter((event) => event.data.role === 'build');
  return STEP_KEYS.flatMap((step): SliceStep[] => {
    const own = entries.filter((entry) => (entry.stage ?? stageOfStep(entry.step)) === step);
    const now = step === current;
    if (!own.length && !now) {
      return [];
    }
    if (!log) {
      // (the old path: its goes are the Activity's own headings, as its tab had them: "Build · try 2", "Check: Small")
      const heading = (entry: ActivityEntry) => `${entry.step}${entry.try > 1 && (entry.step === 'Build' || entry.step === 'Test') ? ` · try ${entry.try}` : ''}`;
      const runs: ActivityEntry[][] = [];
      for (const entry of own) {
        const last = runs.at(-1);
        if (last && heading(last[0]) === heading(entry)) {
          last.push(entry);
        } else {
          runs.push([entry]);
        }
      }
      const plain = new Set([STEP_WORD[step], 'Merged', 'Done']);
      const name = step === 'merge' && own.some((entry) => entry.kind === 'added') ? 'Merged' : STEP_WORD[step];
      return [{ step, name, count: 1, sum: '', at: own[0]?.at ?? null, now: false, goes: runs.map((run) => ({ head: plain.has(heading(run[0])) ? null : heading(run[0]), at: null, took: null, why: null, entries: run })) }];
    }
    const gone = [...new Set(own.map((entry) => entry.go ?? (step === 'build' ? entry.try : 1)))];
    const goes = (gone.length ? gone : [1]).map((n) => {
      const mine = own.filter((entry) => (entry.go ?? (step === 'build' ? entry.try : 1)) === n);
      const first = mine[0]?.at ?? null;
      if (step === 'plan' || step === 'test') {
        return { head: null, at: null, took: null, why: null, entries: mine };
      }
      if (step === 'build') {
        const given = builds[n - 1];
        const built = mine.filter((entry) => entry.kind === 'built' || (entry.kind === 'note' && /^changed nothing/.test(entry.text))).at(-1);
        const reason = given?.data.reason;
        const before = given ? events.filter((event) => event.seq < given.seq) : [];
        const why = reason === 'tests' ? `sent back by Test, run ${of(planOf(before), 'test').filter((event) => !event.data.merged).length}` : reason === 'review' ? `sent back by Check, round ${of(before, 'round').at(-1)?.data.round ?? 1}` : reason === 'small' ? 'the small fixes Check asked for' : reason === 'nochange' ? 'nothing was changed' : reason === 'replanned' ? 'from the new plan' : reason === 'clash' ? 'a clash' : null;
        return { head: `Try ${n}`, at: given?.at ?? first, took: built?.took ?? null, why, entries: mine };
      }
      if (step === 'check') {
        const check = of(plan, 'check').filter((event) => event.data.round === n).at(-1) ?? of(events, 'check').filter((event) => event.data.round === n).at(-1);
        const verdicts = of(events, 'verdict').filter((event) => event.data.round === n && (!check || event.seq > check.seq));
        const word = check ? (CHECK_WORD as Record<string, string>)[check.data.tier] : undefined;
        return { head: `Round ${n}`, at: check?.at ?? first, took: check && verdicts.length ? (verdicts.at(-1) as LogEvent<'verdict'>).at - check.at : null, why: n === 1 && word ? `${word} check${check?.data.why ? `: ${check.data.why}` : ''}` : null, entries: mine };
      }
      return { head: `Round ${n}`, at: first, took: null, why: null, entries: mine };
    });
    const at = own[0]?.at ?? null;
    let sum = '';
    if (step === 'plan') {
      sum = log?.checks ? `${log.checks} check${log.checks === 1 ? '' : 's'}` : '';
    } else if (step === 'build' && log) {
      const n = Math.max(1, gone.length);
      sum = [took(times?.building, now), `${n} ${n === 1 ? 'try' : 'tries'}`].filter(Boolean).join(' · ');
    } else if (step === 'test' && log) {
      const runs = own.filter((entry) => (entry.kind === 'passed' || entry.kind === 'failed') && entry.parts.some((part) => 'code' in part));
      const failed = runs.filter((entry) => entry.kind === 'failed').length;
      sum = [took(times?.testing, now), runs.length ? `${runs.length} run${runs.length === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}` : ''].filter(Boolean).join(' · ');
    } else if (step === 'check' && log) {
      const r = Math.max(1, ...gone);
      const review = reviewOf(events);
      sum = [took(times?.checking, now), review.stage === 'approved' && review.by.length ? `round ${r} approved by ${listSaid(review.by)}` : `round ${r}`].filter(Boolean).join(' · ');
    } else if (step === 'merge' && log) {
      const trouble = done ? mergeTroubleOf(events) : '';
      sum = [took(times?.merging, now), trouble].filter(Boolean).join(' · ');
    }
    return [{ step, name: step === 'merge' && done ? 'Merged' : STEP_WORD[step], count: log ? stepCountOf(events, step) : 1, sum, at, now, goes }];
  });
}

/** How a copy was made ready, in a line: "copy ready in 1.4 s: checkout 0.9, packages 0.3 (from cache), data 0.2". */
export function copyLine(copy: LogData['copy']): string {
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  const steps = copy.steps.filter((step) => step.ms >= 50 || step.how).map((step) => `${step.name} ${seconds(step.ms)}${step.how ? ` (${step.how})` : ''}`);
  return `copy ready in ${seconds(copy.ms)} s${copy.spare ? ' (a spare kept ready)' : ''}${steps.length ? `: ${steps.join(', ')}` : ''}`;
}

/** A length of time in a few words: "40 s", "3 min". */
const lasted = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
/** Why an agent did not finish, in plain words. */
function plainWhy(why: string | undefined): string {
  return why === 'out_of_usage' ? 'it ran out of usage' : why === 'silent' ? 'it had stopped doing anything in the middle of its reply' : why === 'interrupted' || why === 'lost' ? 'Relay restarted' : why === 'runner_start_failed' ? 'its AI tool did not start' : why === 'stopped' ? 'it was stopped' : why === 'gone' ? 'its AI tool went away' : why === 'reported_failed' ? 'it reported a failure' : 'its reply failed';
}

// ---- The table ------------------------------------------------------------------------------------

/** The event list in the store: read whole for one slice, and only ever added to. */
export class SliceLog {
  constructor(private readonly core: StoreCore) {}

  /** Everything that happened to a slice, oldest first. */
  of(sliceId: string): LogEvent[] {
    return this.core
      .all<{ sliceId: string; seq: number; at: number; kind: string; data: string }>('SELECT slice_id AS sliceId, seq, at, kind, data_json AS data FROM slice_log WHERE slice_id = ? ORDER BY seq', sliceId)
      .map((row) => ({ ...row, data: JSON.parse(row.data) as never }) as LogEvent);
  }

  /** Adds one event to a slice's list, and tells whoever listens that the slice changed. */
  add<K extends LogKind>(sliceId: string, kind: K, data: LogData[K], runId?: string | null): LogEvent<K> {
    const { core } = this;
    return core.transaction(() => {
      const seq = (core.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM slice_log WHERE slice_id = ?', sliceId)?.n ?? 0) + 1;
      const at = core.clock.now();
      core.run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)', sliceId, seq, at, kind, JSON.stringify(data));
      core.emit({ table: 'slices', op: 'update', id: sliceId, ...(runId ? { runId } : {}) });
      return { sliceId, seq, at, kind, data } as LogEvent<K>;
    });
  }

  /** The slices that have a list and are between Building and Merged: the ones the pipeline still has to move (one put back to Planned waits for a new build). */
  unfinished(): string[] {
    return this.core
      .all<{ sliceId: string }>('SELECT DISTINCT slice_id AS sliceId FROM slice_log')
      .map((row) => row.sliceId)
      .filter((sliceId) => !['planned', 'merged', 'released'].includes(stateOf(this.of(sliceId))));
  }

  /** Whether a slice has a list at all: it is then the pipeline's, whatever its project's switch says now. */
  has(sliceId: string): boolean {
    return !!this.core.get('SELECT 1 FROM slice_log WHERE slice_id = ? LIMIT 1', sliceId);
  }

  /** Forgets a slice the owner deleted. */
  forget(sliceId: string): void {
    this.core.run('DELETE FROM slice_log WHERE slice_id = ?', sliceId);
  }
}
