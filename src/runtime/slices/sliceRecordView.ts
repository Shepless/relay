import type { Check, Loop } from '../../shared/contracts/orchestration';
import type { Failure, SentBack, SliceRecord, SliceState, SliceTokens, SliceView } from '../../shared/contracts/slices';
import { liveStep } from '../board/activity';
import { sliceProgress } from '../board/progress';
import { workChat } from '../board/workChat';
import type { RunLanding } from '../store/OrchestrationStore';
import { markedLine, plain, STARTING_MS, type SliceRecordsHost } from './sliceRecordsTypes';

/** A record as a screen shows it; `known`: the new core's reading of it, its token totals and its work chat, when the caller has already read them. */
export function view(
  host: SliceRecordsHost,
  record: SliceRecord,
  known?: { core: ReturnType<NonNullable<SliceRecordsHost['deps']['ofCore']>>; tokens: SliceTokens | undefined; chat: SliceView['workChat'] },
): SliceView {
  const tokens = known ? known.tokens : record.runId ? host.tokens(record.runId) : undefined;
  const { store } = host.deps;
  // (what its agent at work is doing this minute: the one rule, liveStep)
  const live = record.runId && (record.state === 'building' || record.state === 'checking' || record.state === 'reviewing') ? liveStep({ store, journal: host.deps.journal }, record.runId) : null;
  // (the chat to show for it: the one rule, workChat)
  const chat = known ? known.chat : record.runId ? workChat({ store, journal: host.deps.journal }, record.runId) : null;
  const pullRequest = record.runId && record.state !== 'done' ? host.deps.pullRequestOf?.(record.runId) : undefined;
  // The new core: its line, its tries and what holds it are its summary's (one rule each, in core/sliceSummary.ts);
  // asked first, so none of the old build's facts below are read for a slice of the pipeline's
  const core = known ? known.core : host.deps.ofCore?.(record);
  if (core) {
    // (where it is, read from the same event list, at the same moment, as its line, its proof and how its checks stand
    // (`core.review`): its chip, its steps and its checks never disagree, even before its record is written again)
    const state = core.state;
    const working = state === 'building' || state === 'checking' || state === 'reviewing' || state === 'merging';
    const now = working ? live : null;
    // (held for the baseline: the sentence a slice waiting to start has; stopped by the owner: its word says it all, as for any stopped slice)
    const line = core.view.held?.kind === 'baseline' && core.waits ? core.waits : core.view.held?.kind === 'stopped' ? '' : (core.view.held?.text ?? core.view.line);
    // (its pull request was closed without being merged: the owner's choice between building it again and dropping it)
    const closed = pullRequest?.state === 'closed';
    return {
      ...record,
      state,
      ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequest.url, state: pullRequest.state } } : {}),
      live: now,
      progress: working ? { stage: state, doing: core.view.held ? (core.view.held.kind === 'baseline' && core.waits ? core.waits : `${core.view.held.text} ${core.view.held.will}`.trim()) : now ?? (core.view.line || null), since: core.view.times.startedAt ?? record.updatedAt } : null,
      workChat: chat,
      detail: state === 'done' ? (record.mergeCommit ? `merged into ${record.mergedInto ?? 'your branch'} as ${record.mergeCommit}` : 'merged') : state === 'failed' ? '' : line,
      tries: core.view.tries.builds ? { n: core.view.tries.builds, of: Math.max(core.view.tries.builds, 3) } : null,
      // (held after its check was passed, its merge is what is tried again; held before, its build: the step it stopped at)
      retry: state === 'failed' ? (!closed && core.approved ? 'merge' : 'build') : null,
      sentBack: [],
      failure: state === 'failed' ? { owner: closed ? 'closed' : core.view.held?.again === 'replan' ? 'replan' : core.view.held?.declined ? 'declined' : null, branch: null, again: closed ? 'Building it again starts from its plan as it stands now, and puts up a new pull request.' : core.view.held?.again === 'replan' ? 'Lead writes a new plan for it first, then it is built and checked again. You are not asked to judge the code.' : core.view.held?.declined ? 'Building it again gives it back to its builder, told that you have read what it said. Putting it back to Planned removes its copy; it waits to be built from its plan.' : 'Trying again carries on from where it is: nothing that is already done is done twice.', output: core.output, tried: (core.view.held?.tried ?? []).map((said) => ({ agent: 'Relay', said })) } : null,
      core: core.view,
      ...(tokens ? { tokens } : {}),
    };
  }
  // The old build: where it is, read from its loop, its checks and its marks
  const loop = record.runId ? loopOf(host, record.runId) : undefined;
  const phase = (loop?.config.progress as { phase?: string } | undefined)?.phase;
  const check = record.runId ? store.listChecks(record.runId).at(-1) : undefined;
  const sentBackTimes = record.runId ? sentBack(host, record.runId) : [];
  const marked = host.markOf(record);
  // (a later try says so in every phase, with what it is for: it has not simply gone back a few steps)
  const again = loop && loop.round > 1 ? `try ${loop.round} of ${loop.maxRounds}` : '';
  const fixing = sentBackTimes.at(-1)?.state === 'fixing' ? (sentBackTimes.at(-1)?.why === 'tests' ? ', fixing the failing tests' : ', fixing what the review asked for') : '';
  const detail =
    record.state === 'building'
      ? loop
        ? again
          ? `${again}${fixing}`
          : ''
        : 'starting'
      : record.state === 'checking'
        ? `tests running${again ? `, ${again}` : ''}`
        : record.state === 'reviewing'
          ? phase === 'accept'
            ? 'approved, ruling on its checks'
            : `${check?.state === 'passed' ? 'tests passed, ' : ''}the reviewers are reading the code${again ? ` again, ${again}` : ''}`
        : record.state === 'merging'
          ? record.runId && store.landingOf(record.runId)?.state === 'adding'
            ? (store.landingOf(record.runId)?.text ?? '')
            : ''
          : record.state === 'done'
            ? marked?.as === 'done'
              ? markedLine(marked)
              : record.mergeCommit
                ? `merged into ${record.mergedInto ?? 'your branch'} as ${record.mergeCommit}`
                : 'merged'
            : '';
  // A slice that was merged and is being worked on again: said, so it is not read as the first build still going
  const followUp = !!record.mergeCommit && record.state !== 'done' && record.state !== 'failed';
  // (how it is going while it is at work: the one rule, sliceProgress)
  const saved = loop?.config.progress as { phase?: string; fixingSmall?: boolean } | undefined;
  const progress = record.runId
    ? sliceProgress({
        state: record.state,
        startedAt: store.getRun(record.runId)?.createdAt ?? record.updatedAt,
        phase: saved?.phase,
        fixingSmall: saved?.fixingSmall,
        builder: typeof loop?.config.builder === 'string' ? loop.config.builder : undefined,
        sentBack: sentBackTimes.at(-1),
        openFindings: loop ? store.listFindings({ loopId: loop.id }).filter((finding) => finding.state === 'open' && !finding.answer).length : 0,
        live,
        adding: store.landingOf(record.runId)?.state === 'adding' ? (store.landingOf(record.runId)?.text ?? null) : null,
      })
    : null;
  return { ...record, ...(tokens ? { tokens } : {}), ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequest.url, state: pullRequest.state } } : {}), live, progress, workChat: chat, detail: followUp ? `${detail && detail !== 'starting' ? `${detail} · ` : ''}a follow-up after it was merged as ${record.mergeCommit}` : detail, tries: loop ? { n: loop.round, of: loop.maxRounds } : null, retry: record.state === 'failed' ? ('build' as const) : null, sentBack: sentBackTimes, failure: record.state === 'failed' ? failureOf(host, record) : null, ...(loop?.config.noTests === true ? { notProven: true } : {}) };
}

/**
 * Each time a job's work went back to its builder: its tests failed, or a reviewer asked for changes. Read from
 * the checks and reviews themselves, so it is the same after a restart, and for work done before this was shown.
 */
export function sentBack(host: SliceRecordsHost, runId: string): SentBack[] {
  const { store } = host.deps;
  const loops = store.listLoops(runId).filter((loop) => loop.kind === 'review_loop');
  const reviews = store.listReviews(runId).filter((review) => review.verdict === 'changes_needed' && review.shard !== 'spec');
  const checks = store.listChecks(runId).filter((check) => check.state === 'failed' || check.state === 'errored');
  return loops.flatMap((loop, index) => {
    const until = loops[index + 1]?.createdAt ?? Infinity;
    const mine = <T,>(rows: T[], at: (row: T) => number) => rows.filter((row) => at(row) >= loop.createdAt && at(row) < until);
    const rounds = new Map<number, typeof reviews>();
    for (const review of mine(reviews, (row) => row.createdAt)) {
      rounds.set(review.round, [...(rounds.get(review.round) ?? []), review]);
    }
    const times = [
      ...[...rounds.values()].map((asked) => ({ at: asked[0].createdAt, why: 'review' as const, by: asked.map((review) => ({ agent: review.reviewerAgent, said: review.said ?? null })), command: null })),
      ...mine(checks, (row) => row.endedAt ?? row.startedAt).map((check) => ({ at: check.endedAt ?? check.startedAt, why: 'tests' as const, by: [], command: check.command })),
    ].sort((a, b) => a.at - b.at);
    // (the last one is what its builder is fixing while the build goes on; one that ended the build was left as it was)
    return times.map((time, at) => ({ ...time, n: at + 1, state: at < times.length - 1 || loop.state === 'approved' ? ('fixed' as const) : loop.state === 'running' ? ('fixing' as const) : ('left' as const) }));
  });
}

/**
 * What a slice's failure carries for the owner: who can settle it, the output of what failed, what an agent tried,
 * and what trying again runs. Read from the job's own facts, so it is the same after a restart.
 */
export function failureOf(host: SliceRecordsHost, record: SliceRecord): Failure {
  const { store } = host.deps;
  const reason = record.reason ?? '';
  const landing = record.runId ? store.landingOf(record.runId) : undefined;
  const loop = record.runId ? loopOf(host, record.runId) : undefined;
  const lastCheck = record.runId ? store.listChecks(record.runId).at(-1) : undefined;
  // (after two rounds of the check: the owner chooses between a new plan and stopping, never between two readings of the code)
  const unsettled = loop?.endedReason === 'unsettled';
  const closed = record.runId ? host.deps.pullRequestOf?.(record.runId)?.state === 'closed' : false;
  const owner =
    unsettled
      ? ('settle' as const)
      : closed
      ? ('closed' as const)
      : landing?.state === 'in_the_way'
      ? ('commit' as const)
      : landing?.state === 'refused' || loop?.endedReason === 'check_refused'
        ? ('allow' as const)
        : /^its (job was deleted|chat ended|worktree was removed)|^it was stopped|^its job ended/.test(reason)
          ? ('rebuild' as const)
          : null;
  return {
    owner,
    branch: null,
    again: unsettled ? 'Re-planning makes a new revision of its plan with Lead, then builds it again. You are not asked to judge the code.' : host.markOf(record)?.as === 'cutoff' ? 'Trying again carries its build on from the work it kept, in the same copy.' : 'Trying again builds it again, with what went wrong told to its builder.',
    // (the tests on the combined work, or the last tests of a build that did not get through)
    output: landing?.state === 'tests_failed' ? landing.text || null : lastCheck && lastCheck.state !== 'passed' ? (lastCheck.tail ?? null) : null,
    tried: landing?.tried ?? [],
    ...(unsettled && loop ? { sides: store.listFindings({ loopId: loop.id }).filter((finding) => finding.severity === 'must' && (finding.state === 'open' || finding.state === 'disputed')).map((finding) => ({ reviewer: finding.reviewerAgent, wants: finding.text, builder: String(loop.config.builder ?? 'Coder'), says: finding.answer === 'disputed' ? (finding.answerWhy ?? '') : null })) } : {}),
  };
}

/** What to say of a move back to Build from its tests or its review: who sent it back, and which try begins. */
export function sentBackText(host: SliceRecordsHost, record: SliceRecord, state: SliceState): string {
  if (state !== 'building' || (record.state !== 'checking' && record.state !== 'reviewing') || !record.runId) {
    return '';
  }
  const loop = loopOf(host, record.runId);
  const last = sentBack(host, record.runId).at(-1);
  const tries = loop ? `try ${loop.round} of ${loop.maxRounds}` : 'another try';
  // (sent back for a reason that is on record; otherwise the work changed under its review and is gone through again)
  return last?.state === 'fixing' ? `sent back by ${last.why === 'tests' ? 'its tests' : `its review (${last.by.map((reviewer) => reviewer.agent).join(', ')})`}: ${tries}` : `sent back: ${tries}`;
}

export function loopOf(host: SliceRecordsHost, runId: string): Loop | undefined {
  return host.deps.store
    .listLoops(runId)
    .filter((loop) => loop.kind === 'review_loop')
    .at(-1);
}

/** Where a slice is, worked out from the engine's own facts about its job. */
export function where(host: SliceRecordsHost, record: SliceRecord): { state: SliceState; reason: string | null } {
  const { store, core } = host.deps;
  const runId = record.runId as string;
  // The new core: where it is is read from its event list, and from nothing else
  const ofCore = host.deps.ofCore?.(record);
  if (ofCore) {
    return { state: ofCore.state, reason: ofCore.reason };
  }
  const run = store.getRun(runId);
  const failed = (reason: string) => ({ state: 'failed' as const, reason });
  // Marked by hand: what was said of it stands, whatever its job's facts say, until it is built again
  const marked = host.markOf(record);
  if (marked) {
    return marked.as === 'done' ? { state: 'done', reason: null } : marked.as === 'stopped' ? { state: 'stopped', reason: null } : marked.as === 'cutoff' ? failed(marked.reason) : failed(markedLine(marked));
  }
  if (!run) {
    return failed('its job was deleted before it was merged');
  }
  if (store.landedAt(runId) !== null) {
    return { state: 'done', reason: null };
  }
  const loop = loopOf(host, runId);
  if (!loop) {
    if (run.state !== 'active') {
      return failed(run.state === 'stopped' ? 'it was stopped before it was built' : 'its job ended before it was built');
    }
    const quiet = !host.deps.chatBusy(run.coordinatorSessionId) && core.clock.now() - run.createdAt > STARTING_MS;
    return quiet ? failed('its chat ended without building it') : { state: 'building', reason: null };
  }
  if (loop.state === 'running') {
    const phase = (loop.config.progress as { phase?: string } | undefined)?.phase;
    // (its tests are run first; then its reviewers read the code, and what done means is ruled on)
    return { state: !phase || phase === 'build' ? 'building' : phase === 'check' ? 'checking' : 'reviewing', reason: null };
  }
  if (loop.state !== 'approved') {
    // (a builder that reported it could not do it: its own first words say why)
    const said = loop.endedReason === 'builder_failed' ? (store.listTasks(runId).filter((task) => task.role === 'build').at(-1)?.result as { summary?: string } | undefined)?.summary : undefined;
    return failed(whyNotApproved(loop, store.listChecks(runId).at(-1), said));
  }
  const landing = store.landingOf(runId);
  if (landing && landing.state !== 'adding') {
    return failed(whyNotMerged(landing));
  }
  if (!landing && !host.deps.holdsWork(runId)) {
    // (built in the project's own folder, with no worktree of its own: there is nothing to merge)
    return run.worktreeId ? failed('its worktree was removed before its work was merged') : { state: 'done', reason: null };
  }
  // Put up as a pull request, and closed there without being merged: the slice says so, with what can be done
  const pr = host.deps.pullRequestOf?.(runId);
  if (!landing && pr?.state === 'closed') {
    return failed(`its pull request${pr.number ? ` #${pr.number}` : ''} was closed without being merged`);
  }
  // (nothing waits for the owner before a merge: a slice that passed its tests and its check is merged, decision 1)
  return { state: 'merging', reason: null };
}

/** Why a slice's build and review did not end approved, in a line. */
export function whyNotApproved(loop: Loop, check: Check | undefined, builderSaid?: string): string {
  const tries = `${loop.round} ${loop.round === 1 ? 'try' : 'tries'}`;
  switch (loop.endedReason) {
    case 'rounds':
      return check && check.state !== 'passed' ? `the tests still fail after ${tries} (${check.command})` : `the reviewers still ask for changes after ${tries}`;
    case 'unchanged':
      return 'its builder changed nothing when asked to fix it';
    case 'check_refused':
      return 'the tests were not allowed to run';
    case 'no_verdict':
      return 'a reviewer gave no verdict';
    case 'unsettled':
      return 'two rounds of checking were not enough';
    case 'builder_failed': {
      // (its first sentence, without the line breaks and code marks of a report)
      const first = (builderSaid ?? '').replace(/\s+/g, ' ').replace(/`/g, '').trim().split(/(?<=[.!?])\s/)[0] ?? '';
      return first ? `its builder could not finish it: ${first.length > 200 ? `${first.slice(0, 199).trimEnd()}…` : first.replace(/[.]$/, '')}` : 'its builder could not finish it';
    }
    case 'builder_not_started':
      return 'its builder could not be started';
    case 'internal_error':
      return 'Relay hit an error while building it';
  }
  if (loop.endedReason?.startsWith('builder_')) {
    return 'its builder stopped before finishing it';
  }
  return loop.state === 'stopped' ? 'it was stopped' : loop.state === 'interrupted' ? 'it was cut off when the window closed' : loop.state === 'failed' ? 'it could not be built' : 'it still needs changes';
}

/** Why an approved slice's work was not merged, in a line. */
export function whyNotMerged(landing: RunLanding): string {
  const files = `${landing.files.slice(0, 3).join(', ')}${landing.files.length > 3 ? ` and ${landing.files.length - 3} more` : ''}`;
  switch (landing.state) {
    case 'clash':
      return `it clashes with work merged before it, in ${files}`;
    case 'tests_failed':
      return 'the tests fail once it is combined with what was merged before it';
    case 'in_the_way':
      return `commit first: your uncommitted changes to ${files} are in the way`;
    case 'refused':
      return 'the tests were not allowed to run on the combined work';
    default:
      return plain(landing.text) || 'it could not be merged';
  }
}
