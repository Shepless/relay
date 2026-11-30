import type { ActivityEntry, ActivityKind, ActivityPart, SliceState } from '../../shared/contracts/slices';
import { CHECK_WORD } from '../../shared/contracts/slices';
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

export interface CoreFinding {
  text: string;
  severity: 'must' | 'small';
  file?: string;
  line?: number;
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

/**
 * Each kind of event, with what it carries. Ids, counts, names and the end of an output: what Relay measured, and
 * what an agent gave through a tool. Nothing here is parsed out of an agent's prose.
 */
export interface LogData {
  /** A build of the slice begins on a job (the first, or again after it was stopped): its tries start from nothing. */
  begun: { runId: string; title: string; builder: string; /** The build task as given, the plan's file, the paths it may change and the reviewers its plan names. */ spec: string; specPath: string; lanes: string[]; reviewers: string[] };
  /** Its build copy was made ready: how long each step took (milliseconds), and whether its packages came from the cache. */
  copy: { ms: number; steps: { name: string; ms: number; how?: string }[]; spare?: boolean };
  /** It entered a state. `from: 'merge'`: it gave way at the merge (its merged result failed twice, or a clash needs its builder), and is back in its own copy. */
  state: { to: CoreState; why?: string; from?: 'merge' };
  /** An agent was given a step of it. `step` names the step so that it is found again, never given twice. */
  agent_started: { role: 'build' | 'review' | 'does_now'; step: string; taskId: string; agent: string; reason?: BuildReason; round?: number; key?: string; ask?: 'review' | 'verdict' | 'fallback'; stamp?: string; brief?: string };
  /** Its turn ended (ok), or it never finished (not ok, with why). */
  agent_ended: { role: 'build' | 'review' | 'does_now'; step: string; taskId: string; agent: string; ok: boolean; why?: string; sessionId?: string; round?: number; key?: string };
  /** The copy measured against where it started, or against where this fix began. */
  diff: { reason: BuildReason; files: number; added: number; removed: number; paths: string[] };
  /** A run of the project's tests by Relay, on its builder's copy or (`merged`) on the merged result. `exit` 0 passed. `cannotStart`: the command never ran the tests. `none`: the project has no tests. */
  test: { command: string; exit: number | null; stamp: string; cannotStart?: boolean; none?: boolean; passed?: number | null; failed?: number | null; /** What failed (`failureReport`): the failing tests with their blocks, then the start and end of the output. */ tail?: string; /** The failing tests by name, from the same reading as `failed`. */ failures?: string[]; /** The file that holds the whole output. */ output?: string; /** Run on the merged result, in the merge copy (the merge's step c): not a try of its builder's. */ merged?: boolean; /** Run once more on the same files, its builder having changed nothing (a flaky test passes): not a try of its builder's. */ rerun?: boolean };
  /** The size of its check and who is asked, decided for a round. */
  check: { round: number; tier: string; why: string; seats: Seat[] };
  /** One reviewer's verdict for a round. `assumed`: it gave none, and a small check takes that as no objection. */
  verdict: { round: number; key: string; agent: string; verdict: CoreVerdict; findings: CoreFinding[]; assumed?: boolean; /** What is still wrong, in the reviewer's one plain sentence for the owner, when it gave one (`checkQuestion`). */ plain?: string };
  /** A round of the check is over: what it comes to. */
  round: { round: number; outcome: 'approve' | 'fixes' | 'changes' };
  /** Its check is passed: it goes on to the merge. */
  approved: { why: 'approve' | 'fixes_made' | 'not_reviewed' };
  /** A step of the merge. */
  merge: { step: 'started' | 'merged' | 'nothing' | 'blocked' | 'clash' | 'tests_failed' | /** Put up as a pull request instead (decision 6). */ 'put_up' | /** Its pull request was closed without being merged. */ 'pr_closed' | /** It let go of the merge lock and went back to its own copy: its merged result failed twice (`why: 'tests'`), or a clash needs its builder (`why: 'clash'`). It joins the back of the merge queue once it passes its tests again. */ 'gave_way'
    /**
     * It waits its turn: for the merge lock (`waiting_lock`: another slice of the project is being merged), or for a
     * test slot (`waiting_slot`: Relay runs at most N test runs at once on this computer, across every project,
     * `TestSlots`; in its own copy as on the merged result). Written when the wait begins, again when who it waits for
     * changes, and once more with `ms` when it ends.
     */
    | 'waiting_lock'
    | 'waiting_slot';
    commit?: string; into?: string; files?: string[]; text?: string; /** The pull request's number and link, for `put_up`. */ number?: number | null; url?: string | null; why?: 'tests' | 'clash';
    /** For a wait: what it waits for, as its line says it ("the tests of M2 11"). */ behind?: string | null;
    /** For a wait, on the event that ends it: how long it waited in all. */ ms?: number };
  /** One of the merge's own steps ended (`mergeSlice`): how long it took, in milliseconds. Recorded only; how the screens show it is designed separately. */
  merge_step: { name: 'tidied' | 'combined' | 'tested' | 'moved'; ms: number };
  /** Something holds it where it is. */
  held: { kind: HeldKind; text: string; will: string; tried: string[]; questionId?: string; /** What the owner's go-ahead does when it is not "from where it is": `replan`, built again from a new plan of Lead's. */ again?: 'replan'; /** For `usage`: the chat a usage limit stopped. */ sessionId?: string; /** Its builder did not build it, on purpose: the owner's choice is to put it back to Planned or to build it again. */ declined?: true };
  /** What held it no longer does. */
  released: { why: string };
  /** It is tried again from where it is: by the owner's word, or by Relay. Its tries start from nothing. */
  retried: { by: 'owner' | 'relay'; why: string };
  /** Lead was asked to re-plan it, and that is done (or could not be asked). */
  replan: { step: 'asked' | 'done' | 'unavailable'; why: string; turns?: number };
  /** What it does now, in one sentence: its builder's, or the plan's. */
  does_now: { text: string; from: 'builder' | 'asked' | 'plan' };
  /** Something said about it from outside the pipeline. */
  note: { text: string; by?: string };
  /** The owner's data was backed up just before its merge moved the project forward: the backup Revert offers to put back. */
  backup: { id: string; at: number };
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
  /** Runs of the tests that failed (a run that could not start is the recipe's, and is not counted). */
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
  return {
    noChange: of(plan, 'diff').filter((event) => (event.data.reason === 'build' || event.data.reason === 'nochange' || event.data.reason === 'replanned') && event.data.files === 0).length,
    testsFailed: of(plan, 'test').filter((event) => event.data.exit !== 0 && !event.data.cannotStart && !event.data.none && !event.data.merged && !event.data.rerun).length,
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
export function restartsOf(events: readonly LogEvent[], role: 'build' | 'review' | 'does_now', key?: string): number {
  let n = 0;
  for (const event of of(goOf(events), 'agent_ended').filter((one) => one.data.role === role && (key === undefined || one.data.key === key)).reverse()) {
    if (event.data.ok || event.data.why === 'no_verdict') {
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

/** A wait in words, as a slice's line says it: "waiting for the tests of M2 11 to finish", "waiting to merge after M2 11". */
export function waitLine(wait: LogData['merge']): string {
  return wait.step === 'waiting_slot' ? `waiting for ${wait.behind ?? 'another test run'} to finish` : `waiting to merge${wait.behind ? ` after ${wait.behind}` : ''}`;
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

/** A slice's times: when it began, when it was merged, and how long it has been in each state and held (milliseconds). */
export interface Times {
  startedAt: number | null;
  mergedAt: number | null;
  building: number;
  testing: number;
  checking: number;
  held: number;
  /** Of those, how long it waited for the merge lock, and for a test slot (`wait`). */
  waitingMerge: number;
  waitingTests: number;
}
export function timesOf(events: readonly LogEvent[], now: number): Times {
  const times: Times = { startedAt: last(events, 'begun') ? of(events, 'begun')[0].at : null, mergedAt: null, building: 0, testing: 0, checking: 0, held: 0, waitingMerge: 0, waitingTests: 0 };
  let waitSince: { on: 'merge' | 'tests'; at: number } | null = null;
  let state: CoreState = 'planned';
  let since = 0;
  let heldSince: number | null = null;
  const close = (at: number) => {
    if (state === 'building' || state === 'testing' || state === 'checking') {
      times[state] += Math.max(0, at - since);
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
      if (state === 'merged') {
        times.mergedAt = event.at;
      }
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

// ---- The Activity ---------------------------------------------------------------------------------

const RELAY = { name: 'Relay', sessionId: null };
const YOU = { name: 'You', sessionId: null };
const words = (text: string): ActivityPart => ({ words: text });
const name = (text: string): ActivityPart => ({ name: text });
const plainOf = (parts: ActivityPart[]) => parts.map((part) => ('words' in part ? part.words : 'name' in part ? part.name : 'code' in part ? part.code : 'commit' in part ? part.commit : `+${part.added} −${part.removed}`)).join('');
const filesWord = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/**
 * A slice's Activity, read from its event list alone: each thing that happened, under the step it happened in, in
 * order. The same after a restart and after its chats are deleted. `sessionOf` says which chat an agent's step was
 * in, while that chat is kept.
 */
export function activityOfLog(events: readonly LogEvent[], sessionOf: (taskId: string) => string | null = () => null): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  let builds = 0;
  let tier = '';
  let round = 1;
  let state: CoreState = 'planned';
  const checkStep = () => `Check${(CHECK_WORD as Record<string, string>)[tier] ? `: ${(CHECK_WORD as Record<string, string>)[tier]}` : ''}${round > 1 ? ` · round ${round}` : ''}`;
  // (its check is passed: what happens from there on is its merge)
  let approved = false;
  const stepNow = () => (approved || state === 'merged' ? 'Merged' : state === 'testing' ? 'Test' : state === 'checking' ? checkStep() : 'Build');
  const add = (at: number, step: string, kind: ActivityKind, actors: ActivityEntry['actors'], parts: ActivityPart[], detail: ActivityEntry['detail'] = null, links: ActivityEntry['links'] = {}) =>
    out.push({ at, step, try: Math.max(1, builds), kind, actors, parts, text: plainOf(parts), detail, links });
  for (const event of events) {
    const at = event.at;
    switch (event.kind) {
      case 'begun':
        approved = false;
        break;
      case 'state':
        if (event.data.to === 'planned') {
          // (`why` names who put it back: you, or an agent such as Lead)
          add(at, stepNow(), 'note', [!event.data.why || event.data.why === 'You' ? YOU : { name: event.data.why, sessionId: null }], [words('put it back to Planned; its copy was removed')]);
        }
        state = event.data.to;
        approved = false;
        break;
      case 'agent_started': {
        const { role, agent, reason, brief } = event.data;
        const detail = brief ? { text: brief } : null;
        if (role === 'build') {
          builds++;
          const said =
            reason === 'tests' ? [words('sent it back to '), name(agent), words(' with the end of the tests\' output')] : reason === 'review' ? [words('sent it back to '), name(agent), words(' with what the check found')] : reason === 'small' ? [words('gave the small fixes to '), name(agent)] : reason === 'nochange' ? [words('asked '), name(agent), words(' again: nothing was changed')] : reason === 'replanned' ? [words('handed the new plan to '), name(agent)] : reason === 'clash' ? [words('asked '), name(agent), words(' to settle a clash')] : [words('handed the build to '), name(agent)];
          add(at, reason === 'tests' ? 'Test' : reason === 'review' || reason === 'small' ? checkStep() : 'Build', reason && reason !== 'build' && reason !== 'replanned' ? 'sentback' : 'handover', [RELAY], said, detail);
        } else if (role === 'review') {
          round = event.data.round ?? round;
          const ask = event.data.ask;
          add(at, checkStep(), 'handover', [RELAY], ask === 'verdict' ? [words('asked '), name(agent), words(' once more, for just its verdict')] : ask === 'fallback' ? [words('gave the check to '), name(agent), words(' instead: no verdict was given')] : round > 1 ? [words('asked '), name(agent), words(' to look again at its own findings')] : [words('handed the check to '), name(agent)], detail);
        } else {
          add(at, checkStep(), 'note', [RELAY], [words('asked '), name(agent), words(' what it does now, in one sentence')]);
        }
        break;
      }
      case 'agent_ended':
        // (a builder that did not build it on purpose says so in a note of its own, with its words)
        if (event.data.why === 'declined') {
          break;
        }
        if (!event.data.ok && event.data.why !== 'no_verdict') {
          add(at, event.data.role === 'review' ? checkStep() : stepNow(), 'note', [RELAY], [name(event.data.agent), words(` did not finish (${plainWhy(event.data.why)}); Relay carries on`)]);
        } else if (!event.data.ok) {
          add(at, checkStep(), 'note', [{ name: event.data.agent, sessionId: sessionOf(event.data.taskId) }], [words('ended without a verdict')]);
        }
        break;
      case 'diff': {
        const builder = events.filter((one): one is LogEvent<'agent_ended'> => one.kind === 'agent_ended' && one.data.role === 'build' && one.seq < event.seq).at(-1);
        const actor = { name: builder?.data.agent ?? 'Its builder', sessionId: builder ? sessionOf(builder.data.taskId) : null };
        const { reason, files, added, removed } = event.data;
        const did = files === 0 ? 'changed nothing' : reason === 'tests' ? 'fixed the failing tests' : reason === 'review' ? 'made the changes the check asked for' : reason === 'small' ? 'made the small fixes' : reason === 'clash' ? 'settled the clash' : 'built it';
        add(at, reason === 'small' || reason === 'review' ? checkStep() : 'Build', files === 0 ? 'note' : 'built', [actor], [words(did), ...(files ? [words(` · ${filesWord(files)} `), { added, removed }] : [])], files ? { files: event.data.paths.map((path) => ({ path, added: 0, removed: 0, why: null })) } : null);
        break;
      }
      case 'test': {
        const { command, exit, cannotStart, none, passed, failed, tail, merged } = event.data;
        const step = approved || merged ? 'Merged' : 'Test';
        const where = merged ? ' on the merged result' : '';
        if (none) {
          add(at, step, 'note', [RELAY], [words('ran no tests: this project has none')]);
        } else if (cannotStart) {
          add(at, step, 'failed', [RELAY], [words('could not run '), { code: command }, words(`${where}: that is the project's set-up, not this slice`)], tail ? { text: `\`\`\`\n${tail.slice(-1500)}\n\`\`\`` } : null);
        } else {
          // (what failed comes first in it: the failing tests by name, then the start and end of the output)
          add(at, step, exit === 0 ? 'passed' : 'failed', [RELAY], [words('ran '), { code: command }, words(`${where}${exit === 0 ? (typeof passed === 'number' ? ` · ${passed} passed` : ' · passed') : typeof failed === 'number' ? ` · ${failed} failed` : ` · failed (exit code ${exit ?? 'none'})`}`)], exit !== 0 && tail ? { text: `\`\`\`\n${tail.slice(0, 2000)}\n\`\`\`` } : null);
        }
        break;
      }
      case 'check':
        tier = event.data.tier;
        round = event.data.round;
        break;
      case 'verdict': {
        round = event.data.round;
        const { verdict, findings, agent, assumed } = event.data;
        const musts = findings.filter((finding) => finding.severity === 'must').length;
        const smalls = findings.length - musts;
        const actor = { name: agent, sessionId: null };
        if (assumed) {
          add(at, checkStep(), 'note', [RELAY], [name(agent), words(' gave no verdict, asked three ways: taken as no objection')]);
        } else {
          add(at, checkStep(), verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? 'withfixes' : 'asked', [actor], [words(verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? `approved with ${smalls || findings.length} small fix${(smalls || findings.length) === 1 ? '' : 'es'}` : `asked for changes${findings.length ? ` · ${[musts ? `${musts} must` : '', smalls ? `${smalls} small` : ''].filter(Boolean).join(', ')}` : ''}`)], findings.length ? { findings: findings.map((finding) => ({ severity: finding.severity, where: finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : null, text: finding.text, state: 'open' as const, answer: null, ruling: null })) } : null);
        }
        break;
      }
      case 'approved':
        approved = true;
        if (event.data.why === 'not_reviewed') {
          add(at, 'Check', 'note', [RELAY], [words('nobody was there to check it: built and tested, not reviewed')]);
        }
        break;
      case 'merge': {
        const { step, commit, files, text } = event.data;
        if (step === 'merged') {
          add(at, 'Merged', 'added', [RELAY], commit ? [words('added it to the project as '), { commit: commit.slice(0, 7) }, ...(files?.length ? [words(` · ${filesWord(files.length)}`)] : [])] : [words('added it to the project')], null, commit ? { commit } : {});
        } else if (step === 'nothing') {
          add(at, 'Merged', 'added', [RELAY], [words('found all of it in the project already')]);
        } else if (step === 'put_up') {
          add(at, 'Merged', 'note', [RELAY], [words(`opened pull request${event.data.number ? ` #${event.data.number}` : ''} instead of merging: the project's own checks decide${event.data.url ? ` · ${event.data.url}` : ''}`)]);
        } else if (step === 'pr_closed') {
          add(at, 'Merged', 'failed', [RELAY], [words(text ?? 'its pull request was closed without being merged')]);
        } else if (step === 'waiting_lock' || step === 'waiting_slot') {
          // (said once it is over, with how long it took; while it lasts, the slice's line says it)
          if (event.data.ms !== undefined) {
            add(at, stepNow(), 'note', [RELAY], [words(`waited ${lasted(event.data.ms)} ${step === 'waiting_slot' ? `for ${event.data.behind ?? 'another test run'} to finish` : `to merge${event.data.behind ? `, after ${event.data.behind}` : ''}`}`)]);
          }
        } else if (step === 'gave_way') {
          add(at, 'Merged', 'note', [RELAY], [words(`merge: gave way (${event.data.why === 'clash' ? `a clash with work merged before it${files?.length ? `, in ${files.slice(0, 3).join(', ')}` : ''}` : 'its merged result failed'}) · back to building`)], event.data.why === 'tests' && text ? { text: `\`\`\`\n${text.slice(-1500)}\n\`\`\`` } : null);
        } else if (step !== 'started') {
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
        add(at, 'Build', 'note', [RELAY], [words(copyLine(event.data))]);
        break;
      case 'backup':
        add(at, 'Merged', 'note', [RELAY], [words('backed up your data before the merge')]);
        break;
      case 'does_now':
      case 'round':
      case 'merge_step':
        break;
    }
  }
  return out;
}

/** How a copy was made ready, in a line: "copy ready in 1.4 s: checkout 0.9, packages 0.3 (from cache), data 0.2". */
export function copyLine(copy: LogData['copy']): string {
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  const steps = copy.steps.filter((step) => step.ms >= 50 || step.how).map((step) => `${step.name} ${seconds(step.ms)}${step.how ? ` (${step.how})` : ''}`);
  return `copy ready in ${seconds(copy.ms)} s${copy.spare ? ' (a spare kept ready)' : ''}${steps.length ? `: ${steps.join(', ')}` : ''}`;
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
/** A length of time in a few words: "40 s", "3 min". */
const lasted = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
/** Why an agent did not finish, in plain words. */
function plainWhy(why: string | undefined): string {
  return why === 'out_of_usage' ? 'it ran out of usage' : why === 'silent' ? 'it had stopped doing anything in the middle of its reply' : why === 'interrupted' || why === 'lost' ? 'Relay restarted' : why === 'runner_start_failed' ? 'its AI tool did not start' : why === 'stopped' ? 'it was stopped' : why === 'gone' ? 'its AI tool went away' : 'its reply failed';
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
