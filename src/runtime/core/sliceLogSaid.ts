import type { SliceNow } from '../../shared/contracts/slices';
import { tookSaid } from '../../shared/core';
import { goOf, heldOf, isWait, last, of, openSteps, planOf, stateOf, triesOf, waitingOf, approvedOf } from './sliceLogFacts';
import type { BuildReason, LogData, LogEvent, MergeReason } from './sliceLogTypes';
import { LIMITS } from './sliceLogTypes';
import { STEP_WORD, failedRun, mergeGoOf, stepCountOf, stepOf, timesOf } from './sliceLogTimes';

/** A slice's status in words, read from its event list (`sliceLog.ts`): moved here whole, unchanged. */

/** A wait in words, as a slice's line says it (`mergeWords`): "waiting for the tests of M2 11 to finish", "waiting to merge, after M2 11". */
export function waitLine(wait: LogData['merge']): string {
  return mergeWords(wait, 'now') ?? '';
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
  const open = openSteps(goOf(events));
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
 * The agent at work on its merge now (a clash to settle, a failure to fix): the last one given a step since its merge
 * last began, whose go has not ended and that nothing of the merge came after (one left open by a restart is not).
 */
export function mergeFixerOf(events: readonly LogEvent[]): LogEvent<'agent_started'> | undefined {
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
export const listSaid = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
/** The files of a clash in a few words: the first two, then how many more. */
const clashFiles = (files: readonly string[], whole: boolean) => {
  const named = files.slice(0, 2).map((file) => (whole ? file : fileName(file)));
  return files.length > 2 ? `${named.join(', ')} and ${files.length - 2} more` : listSaid(named);
};
const firstSentence = (text: string) => text.trim().split('\n')[0].split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '');
export const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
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
export const WORKING: Record<BuildReason | MergeReason, string> = {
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

/** A length of time in a few words: "40 s", "3 min". */
export const lasted = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
