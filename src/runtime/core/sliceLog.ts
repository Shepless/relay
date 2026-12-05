import type { ActivityEntry, ActivityKind, ActivityPart, SliceNow, SliceState, SliceStep } from '../../shared/contracts/slices';
import { CHECK_WORD } from '../../shared/contracts/slices';
import { tookSaid } from '../../shared/core';
import { numberOf } from '../../shared/sliceTag';
import type { StoreCore } from '../store/StoreCore';
import { approvedOf, goOf, heldOf, isWait, last, of, openSteps, planOf, plainSentence, reviewOf, stateOf, triesOf, waitingOf } from './sliceLogFacts';
import type { BuildReason, CoreState, LogData, LogEvent, LogKind, MergeReason } from './sliceLogTypes';
import { LIMITS } from './sliceLogTypes';

/**
 * A slice's event list (docs/plans/relay-core.md, rule 2): everything that happens to a slice of a project on the new
 * core, in the order it happened, only ever added to (`slice_log`). There is no other record of where such a slice
 * is: its state, what holds it, its tries, its proof, its times and its Activity are each read from this list by one
 * pure function below, and from nowhere else. The pipeline (`pipeline.ts`) writes it; nothing else does.
 */

export * from './sliceLogTypes';
export { stateOf, heldOf, goOf, planOf, triesOf, openSteps, restartsOf, approvedOf, outcomeOf, afterNoChange, flakyNote, gaveWayOf, waitingOf, isWait, afterTestsFailed, afterChanges, nextAsk, noVerdictIs, plainSentence, checkQuestion, lastFindingsOf, findingsOf, reviewOf, proofOf } from './sliceLogFacts';
export type { Tries, CoreReview } from './sliceLogFacts';

/** A wait in words, as a slice's line says it (`mergeWords`): "waiting for the tests of M2 11 to finish", "waiting to merge, after M2 11". */
export function waitLine(wait: LogData['merge']): string {
  return mergeWords(wait, 'now') ?? '';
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
  const replan = last(goOf(events), 'replan');
  if (replan?.data.step === 'asked' && !builder) {
    return `Lead is re-planning it: ${replan.data.why}`;
  }
  if (state === 'building') {
    const why = builder?.data.reason;
    const fromMerge = last(events, 'state')?.data.from === 'merge';
    return fromMerge && why === 'tests' ? 'fixing what fails on the merged result' : fromMerge && why === 'clash' ? 'settling a clash with what was merged before it' : why === 'tests' ? `fixing the failing tests · try ${tries.testsFailed + 1} of ${LIMITS.tests}` : why === 'review' ? 'fixing what the check asked for' : why === 'small' ? 'making the small fixes of its check' : why === 'nochange' ? 'asked again: nothing was changed' : why === 'replanned' ? 'building from the new plan' : why === 'clash' ? 'settling a clash' : '';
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
  return state === 'planned' ? 'plan' : state === 'building' || last(goOf(events), 'replan')?.data.step === 'asked' ? 'build' : state === 'testing' ? 'test' : state === 'checking' && !approvedOf(events) ? 'check' : 'merge';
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
    const replan = last(go, 'replan');
    return replan?.data.step === 'asked' ? said(`Lead is re-planning it: ${replan.data.why}`, replan.at) : said('starting its builder', since);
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
          add(at, stepNow(), 'note', [event.data.step === 'done' ? { name: 'Lead', sessionId: null } : RELAY], [words(event.data.step === 'done' ? (event.data.by === 'relay' ? `re-planned it by itself: ${event.data.why}` : 're-planned it') : 'could not ask Lead to re-plan it')]);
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
