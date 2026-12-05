import type { ActivityEntry, SliceStep } from '../../shared/contracts/slices';
import { CHECK_WORD } from '../../shared/contracts/slices';
import { tookSaid } from '../../shared/core';
import { of, planOf, reviewOf, stateOf } from './sliceLogFacts';
import { listSaid, mergeTroubleOf } from './sliceLogSaid';
import { STEP_KEYS, STEP_WORD, stepCountOf, stepOf, timesOf } from './sliceLogTimes';
import type { StepKey } from './sliceLogTimes';
import type { LogData, LogEvent } from './sliceLogTypes';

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

/** Why an agent did not finish, in plain words. */
export function plainWhy(why: string | undefined): string {
  return why === 'out_of_usage' ? 'it ran out of usage' : why === 'silent' ? 'it had stopped doing anything in the middle of its reply' : why === 'interrupted' || why === 'lost' ? 'Relay restarted' : why === 'runner_start_failed' ? 'its AI tool did not start' : why === 'stopped' ? 'it was stopped' : why === 'gone' ? 'its AI tool went away' : why === 'reported_failed' ? 'it reported a failure' : 'its reply failed';
}
