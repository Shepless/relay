import { CHECK_WORD } from '../../shared/contracts/slices';
import type { AgentRole, CoreFinding, CoreState, CoreVerdict, Held, LogEvent, LogKind } from './sliceLogTypes';
import { LIMITS } from './sliceLogTypes';

/** The slice log's basic facts, each read from its event list by one pure function (moved from `sliceLog.ts`, which re-exports them). */

export const of = <K extends LogKind>(events: readonly LogEvent[], kind: K): LogEvent<K>[] => events.filter((event) => event.kind === kind) as unknown as LogEvent<K>[];
export const last = <K extends LogKind>(events: readonly LogEvent[], kind: K): LogEvent<K> | undefined => of(events, kind).at(-1);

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
