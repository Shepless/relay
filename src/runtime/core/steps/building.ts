import { afterNoChange, goOf, LIMITS, openSteps, planOf, restartsOf, triesOf, type BuildReason, type LogEvent } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';
import { backInCopy, clashFiles, declinedSaid, first, startBuilder } from './builderStart';

/**
 * The building step of the pipeline (`Pipeline.once`, in Building): its builder's turn watched, what it changed
 * measured, and what follows when it changed nothing, did not finish, or reported it could not build it.
 */
export async function building(host: PipelineHost, at: At): Promise<boolean> {
  const { events } = at;
  const open = openSteps(goOf(events)).find((step) => step.data.role === 'build');
  if (open) {
    return host.watch(at, open);
  }
  const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1) as LogEvent<'state'>;
  const since = events.filter((event) => event.seq > entered.seq);
  const reason = (entered.data.why ?? 'build') as BuildReason;
  const last = since.filter((event): event is LogEvent<'agent_ended'> | LogEvent<'diff'> => (event.kind === 'agent_ended' && event.data.role === 'build') || event.kind === 'diff').at(-1);
  if (!last) {
    // Back from the merge, which it gave way at: main is brought into its copy first, by Relay, so its builder sees
    // what the merged result's tests saw (or the clash, left marked)
    const back = entered.data.from === 'merge' ? await backInCopy(host, at, reason) : undefined;
    return back ?? startBuilder(host, at, reason);
  }
  if (last.kind === 'agent_ended') {
    const given = since.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.taskId === last.data.taskId).at(-1);
    const why = (given?.data.reason ?? reason) as BuildReason;
    if (last.data.ok) {
      return measure(host, at, why, given?.data.stamp, given?.data.syncHead);
    }
    return builderDidNotFinish(host, at, why, last);
  }
  // Its builder's turn ended and the copy is as it started: asked again once, then Lead re-plans once, then one question
  if (last.data.files === 0 && last.data.reason !== 'tests') {
    const tries = triesOf(events);
    const next = afterNoChange(tries);
    if (next === 'again') {
      return startBuilder(host, at, 'nochange');
    }
    const why = `its builder was asked ${tries.noChange} times and changed nothing`;
    if (next === 'replan') {
      return host.askReplan(at, why);
    }
    return host.askOwner(at, `Relay asked ${at.begun.data.builder} to build "${at.begun.data.title}" ${tries.noChange} times${tries.replans ? ', and had Lead re-plan it in between' : ''}, and nothing in the project was changed. It may already do what its plan asks, or its plan may ask for something that cannot be built as written. Try it again, or stop it?`, [`Asked ${at.begun.data.builder} to build it, ${tries.noChange} times: nothing was changed.`, ...(tries.replans ? ['Had Lead re-plan it once.'] : [])]);
  }
  // Back from the merge to fix what failed on the merged result, it changed nothing: its own tests are run on its copy
  // as it is now (main brought in), and a pass takes it back to the merge queue. Bounded by `LIMITS.gaveWay`
  if (last.data.reason === 'tests' && last.data.files === 0 && entered.data.from === 'merge') {
    host.add(at, 'state', { to: 'testing' });
    return true;
  }
  // Asked to fix failing tests, it changed nothing. The tests are run ONCE more on the same files: a flaky test passes
  // the second time, and the slice carries on with a note naming it (`testing`). Failing again, its builder is given
  // the failing tests by name once more, plainly; changing nothing again after that, the owner is asked, with what fails
  const failedRun = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  // (unless the project itself was proven again since that run, its baseline held and released: then the same files may pass)
  const reproven = events.some((event) => event.kind === 'released' && event.seq > (failedRun?.seq ?? 0));
  if (last.data.reason === 'tests' && last.data.files === 0 && !reproven) {
    if (!failedRun?.data.rerun) {
      host.add(at, 'state', { to: 'testing', why: 'rerun' });
      return true;
    }
    const names = failedRun.data.failures ?? [];
    const what = names.length ? (names.length === 1 ? `the test "${names[0]}"` : `${names.length} tests (${names.slice(0, 3).map((name) => `"${name}"`).join(', ')}${names.length > 3 ? ' and more' : ''})`) : 'the project\'s tests';
    return host.askOwner(
      at,
      `"${at.begun.data.title}" is built, but ${what} still fail${names.length === 1 ? 's' : ''} on it, and ${at.begun.data.builder} could not find why: it changed nothing, the tests failed again on the same files, and given them by name it changed nothing again. Let Lead look at it, or stop this slice?`,
      [`Gave ${at.begun.data.builder} what failed, with the whole output; it changed nothing.`, 'Ran the tests again on the same files: they failed the same way, so it is not a flaky test.', `Gave ${at.begun.data.builder} the failing tests by name once more; it changed nothing again.`],
      { again: 'replan', label: 'Let Lead look at it', why: 'its tests still fail and its builder could not find why' },
    );
  }
  // (changed, and the move to Testing was cut short: made now)
  host.add(at, 'state', { to: 'testing' });
  return true;
}

/** The copy measured against where it started (the build itself), or against where this fix began. Changed: on to the tests. */
export async function measure(host: PipelineHost, at: At, reason: BuildReason, stamp: string | undefined, syncHead?: string): Promise<boolean> {
  const { worktrees, changes } = host.deps;
  let files: { path: string; added: number; removed: number }[] = [];
  const whole = reason === 'build' || reason === 'nochange' || reason === 'replanned';
  if (at.copy && worktrees) {
    if (whole || !stamp) {
      const diff = await worktrees.diff(at.copy.id);
      files = diff.ok ? diff.value.map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
    } else {
      const now = await changes.snapshot(at.copy.path, { runId: at.run.id });
      files = now && now !== stamp ? (await changes.diff(at.copy.path, stamp, now)).map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
    }
  }
  // A clash its builder was to settle in its copy: whether it is settled is measured (`Worktrees.settled`: no marker
  // left, main part of its branch), never taken from what it said. Not settled: the one question
  if (reason === 'clash' && at.copy && worktrees) {
    const named = await clashFiles(host, at);
    if (!(await worktrees.settled(at.copy.id, syncHead))) {
      // (left unsettled, the merge in its copy is undone: brought in again and asked once more, then the one question)
      if (goOf(at.events).filter((event) => event.kind === 'agent_started' && event.data.reason === 'clash').length < 2) {
        host.add(at, 'note', { text: `${at.begun.data.builder} left the clash unsettled: Relay brings main into its copy again and asks once more` });
        host.add(at, 'state', { to: 'building', why: 'clash', from: 'merge' });
        return true;
      }
      host.add(at, 'merge', { step: 'clash', files: named });
      return host.askOwner(at, `"${at.begun.data.title}" is built and checked, but it changes the same lines as other work that was merged first, and ${at.begun.data.builder} could not bring the two together. Try it again, or stop it?`, [`Asked ${at.begun.data.builder} to settle the overlap in its own copy.`]);
    }
    const said = `it changes ${named.slice(0, 3).join(', ')}${named.length > 3 ? ` and ${named.length - 3} more` : ''}, which work merged before it changed too: ${at.begun.data.builder} settled the clash in its own copy`;
    if (named.length && !at.events.some((event) => event.kind === 'note' && event.data.text === said)) {
      host.add(at, 'note', { text: said });
    }
  }
  host.at('measured', at.sliceId);
  // (how its copy was made ready, said once: measured, so a slow copy is seen)
  const ready = at.copy && !goOf(at.events).some((event) => event.kind === 'copy') ? host.deps.newCore.readiness(at.copy.path) : undefined;
  if (ready) {
    host.add(at, 'copy', { ms: ready.ms, steps: ready.steps, ...(ready.spare ? { spare: true } : {}) });
  }
  host.add(at, 'diff', { reason, files: files.length, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0), paths: files.slice(0, 60).map((file) => file.path) });
  // (a fix that changed nothing still goes on: the tests say whether it stands, and its reviewers look again. Not one
  // for failing tests: `building` decides, the tests run once more on the same files to tell a flaky test)
  if (files.length || (!whole && reason !== 'tests')) {
    host.add(at, 'state', { to: 'testing' });
  }
  return true;
}

export async function builderDidNotFinish(host: PipelineHost, at: At, reason: BuildReason, ended: LogEvent<'agent_ended'>): Promise<boolean> {
  const { newCore, journal } = host.deps;
  const why = ended.data.why ?? 'failed';
  if (why === 'stopped') {
    host.add(at, 'held', { kind: 'stopped', text: 'Its builder was stopped; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] });
    return false;
  }
  if (why === 'declined' || why === 'reported_failed') {
    return builderReportedFailed(host, at, reason, ended);
  }
  // Its copy could not be made ready: that is the project's recipe, not this slice (rule 4)
  if (!at.copy && (!newCore.passing(at.project) || newCore.baselineOf(at.project)?.running)) {
    // (the slice made to fix that baseline would wait for itself: the owner is asked)
    if (host.exempt(at)) {
      return host.askOwner(at, `"${at.begun.data.title}" is the slice that puts the project's set-up right, but its own copy of the project could not be made ready to build in. Try it again, or stop it?`, ['Tried to make its copy of the project ready.']);
    }
    return host.holdForBaseline(at, 'Its copy of the project could not be made ready to build in.');
  }
  const session = ended.data.sessionId ? journal.getSession(ended.data.sessionId) : undefined;
  const triedKey = `${at.sliceId}:build`;
  if (why === 'out_of_usage') {
    // Usage is back since: the step is given again in the chat that has the work so far
    if (at.events.some((event) => event.kind === 'released' && event.seq > ended.seq)) {
      host.triedRoutes.delete(triedKey);
      return startBuilder(host, at, reason);
    }
    // Nothing else for it to run on: it waits for usage, and is not failed (the limit is one thing in "Needs you")
    if (!(session && host.pickFallback(triedKey, session, false))) {
      return host.holdForUsage(at, at.begun.data.builder, ended.data.sessionId);
    }
  }
  const restarts = restartsOf(sinceUsage(at.events), 'build');
  if (restarts >= LIMITS.restarts) {
    return host.askOwner(at, `Relay could not keep an agent running to build "${at.begun.data.title}": it started ${at.begun.data.builder} ${restarts} times and each time it ended before it finished. Try it again, or stop it?`, [`Started ${at.begun.data.builder} ${restarts} times; the last one ended because ${plain(why)}.`]);
  }
  // Out of allowance, or failed once already: on what the agent runs on next, when it has something
  const route = session && (why === 'out_of_usage' || restarts > 1) ? host.pickFallback(triedKey, session, true) : undefined;
  if (route && session) {
    host.deps.sessions.clearLimited(session.id);
  }
  return startBuilder(host, at, reason, { route, fresh: !!route || why === 'out_of_usage' });
}

/** True only when no ready copy exists or `worktrees.diff` succeeds with zero changed files. Fails safe on diff errors. */
export async function isWorktreeUnbuilt(host: PipelineHost, at: At): Promise<boolean> {
  if (!at.copy || !host.deps.worktrees) {
    return true;
  }
  const diff = await host.deps.worktrees.diff(at.copy.id);
  return diff.ok && diff.value.length === 0;
}

/**
 * Handles a builder that explicitly called `report_done(outcome: 'failed')`: only an initial build step with zero
 * measured worktree changes is treated as `declined`. Follow-up steps and partial builds preserve all worktree edits,
 * automatically rerun un-rerun test failures on unchanged files once to filter out flakes, and otherwise hold
 * non-destructively with the builder's full summary.
 */
export async function builderReportedFailed(host: PipelineHost, at: At, reason: BuildReason, ended: LogEvent<'agent_ended'>): Promise<boolean> {
  const entered = at.events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1);
  if (at.events.some((event) => event.kind === 'retried' && event.seq > ended.seq)) {
    const back = entered?.data.from === 'merge' ? await backInCopy(host, at, reason) : undefined;
    return back ?? startBuilder(host, at, reason);
  }
  if (isInitialBuild(reason) && (await isWorktreeUnbuilt(host, at))) {
    return declined(host, at, ended);
  }
  const failedRun = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  const said = briefSummary(declinedSaid(host, ended.data.taskId));
  const sameFiles = !!(at.copy && failedRun?.data.stamp && (await host.deps.changes.snapshot(at.copy.path, { runId: at.run.id })) === failedRun.data.stamp);
  if (reason === 'tests' && entered?.data.from !== 'merge' && failedRun && failedRun.data.exit !== 0 && !failedRun.data.cannotStart && !failedRun.data.none && !failedRun.data.rerun && sameFiles) {
    host.add(at, 'note', { text: `reported it could not fix the failing tests${said ? `: ${said}` : ''}; Relay runs the tests again on the same files`, by: at.begun.data.builder });
    host.add(at, 'state', { to: 'testing', why: 'rerun' });
    return true;
  }
  return holdBlockedBuilder(host, at, reason, {
    said,
    fromMerge: entered?.data.from === 'merge',
    rerunFailed: !!failedRun?.data.rerun,
  });
}

/**
 * Its builder did not build it on an initial unbuilt step, on purpose, and said why (it reported `failed`).
 * Relay does not start it again: the slice is held for the owner, with the builder's own first sentence as the
 * question, and two named answers: put it back to Planned, or build it again.
 */
export function declined(host: PipelineHost, at: At, ended: LogEvent<'agent_ended'>): boolean | Promise<boolean> {
  const said = first(declinedSaid(host, ended.data.taskId));
  const { builder, title } = at.begun.data;
  host.add(at, 'note', { text: `did not build it, on purpose${said ? `: ${said}` : ''}`, by: builder });
  return host.askOwner(at, `${builder} did not build "${title}", on purpose${said ? `: ${said.replace(/[.!]$/, '')}` : ''}. Put it back to Planned, or build it again?`, [], { declined: true });
}

/** Holds an already-built or partially built slice non-destructively when its builder reported `failed`. */
export function holdBlockedBuilder(host: PipelineHost, at: At, reason: BuildReason, info: { said: string; fromMerge: boolean; rerunFailed: boolean; emitNote?: boolean }): boolean | Promise<boolean> {
  const { builder, title } = at.begun.data;
  const { said, fromMerge, rerunFailed, emitNote = true } = info;
  const detail = said ? `: ${said.replace(/[.!?]+$/, '')}${said.endsWith('…') ? '' : '.'}` : '.';
  const noteSuffix = said ? `: ${said}` : '';
  const plan =
    reason === 'tests' && fromMerge
      ? {
          note: 'reported it could not fix what fails on the merged result',
          text: `"${title}" is built and checked, but ${builder} could not fix what fails on the merged result${detail} Its work is kept. Try it again, or stop it?`,
          tried: [`Ran the tests on the merged result and gave the failure to ${builder}.`],
        }
      : reason === 'tests'
        ? {
            note: 'reported it could not fix the failing tests',
            text: `"${title}" is built, but the project's tests still fail on it and ${builder} could not fix them${detail} Let Lead look at it, or stop this slice?`,
            tried: [
              `Gave ${builder} what failed; it reported it could not fix the tests.`,
              ...(rerunFailed ? ['Ran the tests again on the same files: they still failed, so it is not a flaky test.'] : []),
            ],
            go: { again: 'replan' as const, label: 'Let Lead look at it', why: 'its tests still fail and its builder could not fix them' },
          }
        : reason === 'review' || reason === 'small'
          ? {
              note: `reported it could not ${reason === 'small' ? 'make the small fixes' : 'make the changes the check asked for'}`,
              text: `"${title}" is built, but ${builder} could not ${reason === 'small' ? 'make the small fixes the check asked for' : 'make the changes the check asked for'}${detail} Let Lead look at it, or stop this slice?`,
              tried: [`Sent what the check found to ${builder}; it reported it could not finish those changes.`],
              go: { again: 'replan' as const, label: 'Let Lead look at it', why: 'its builder could not make the changes its check asked for' },
            }
          : reason === 'clash'
            ? {
                note: 'reported it could not settle the clash',
                text: `"${title}" is built and checked, but ${builder} could not settle the overlap with work merged before it${detail} Its work is kept. Try it again, or stop it?`,
                tried: [`Asked ${builder} to settle the overlap in its own copy.`],
              }
            : {
                note: 'reported it could not finish after making changes',
                text: `"${title}" already has changes in its copy, and ${builder} reported it could not finish${detail} Its changes are kept. Try it again, or stop it?`,
                tried: [`Started ${builder} on it; it made changes in its copy before reporting it could not finish.`],
              };
  if (emitNote) {
    host.add(at, 'note', { text: `${plan.note}${noteSuffix}`, by: builder });
  }
  return host.askOwner(at, plan.text, plan.tried, plan.go);
}

/** Why a slice held for usage carries on. */
export const USAGE_BACK = 'usage is back';

/** The events since a slice last waited out a usage limit (all of them when it never did): what went before is not counted against its agents. */
export const sinceUsage = (events: LogEvent[]): LogEvent[] => {
  let from = 0;
  events.forEach((event, at) => {
    if (event.kind === 'released' && event.data.why === USAGE_BACK) {
      from = at;
    }
  });
  return events.slice(from);
};

export const isInitialBuild = (reason: BuildReason): boolean => reason === 'build' || reason === 'nochange' || reason === 'replanned';

/** Normalized multi-sentence summary up to `max` chars so builder failure explanations keep root-cause context. */
export const briefSummary = (text: string, max = 600): string => {
  const line = text.replace(/\s+/g, ' ').replace(/`/g, '').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

const plain = (why: string) => (why === 'out_of_usage' ? 'it ran out of usage' : why === 'silent' ? 'it had stopped doing anything in the middle of its reply' : why === 'interrupted' || why === 'lost' ? 'Relay restarted' : why === 'runner_start_failed' ? 'its AI tool did not start' : why === 'gone' ? 'its AI tool went away' : 'its reply failed');
