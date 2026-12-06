import * as fs from 'node:fs';
import type { ReportedProof } from '../../orchestration/Orchestrator';
import { recordPath } from '../../records';
import { higherTier, riskOf, type Tier } from '../../review/risk';
import { reviewersFor, SECOND_OPINION } from '../../review/verdict';
import { afterChanges, checkQuestion, findingsOf, goOf, nextAsk, noVerdictIs, openSteps, outcomeOf, planOf, seatKey, triesOf, type CoreFinding, type CoreVerdict, type LogEvent, type Seat } from '../sliceLog';
import { packDiff, type Packed } from '../packDiff';
import type { At, PipelineHost } from '../pipelineTypes';
import { adopt } from './builderStart';
import { sinceUsage } from './building';

export async function checking(host: PipelineHost, at: At): Promise<boolean> {
  const { events, begun, run } = at;
  const plan = planOf(events);
  const rounds = plan.filter((event): event is LogEvent<'round'> => event.kind === 'round');
  const closed = rounds.at(-1);
  const fixedSince = closed ? plan.some((event) => event.kind === 'diff' && event.seq > closed.seq && (event.data.reason === 'review' || event.data.reason === 'small')) : false;
  if (closed && !(closed.data.outcome === 'changes' && fixedSince)) {
    // A round is over, and what follows it was cut short: decided again from the same round
    return afterRound(host, at, closed);
  }
  const round = closed ? closed.data.round + 1 : 1;
  // Who checks it, by the size of the change: decided once for a round
  let check = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check' && event.data.round === round).at(-1);
  if (!check) {
    const first = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check').at(0);
    if (round > 1 && first) {
      // (the second look: the reviewers that asked for changes, at their own points)
      const asking = new Set(plan.filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict' && event.data.round === round - 1 && event.data.verdict === 'changes_needed').map((event) => event.data.key));
      const before = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check' && event.data.round === round - 1).at(-1) ?? first;
      check = host.add(at, 'check', { round, tier: first.data.tier, why: first.data.why, seats: before.data.seats.filter((seat) => asking.has(seatKey(seat))) });
    } else {
      check = host.add(at, 'check', { round, ...(await sizeOf(host, at)) });
      host.deps.tiered(run.id, check.data.tier as Tier);
    }
  }
  const seats = check.data.seats;
  if (!seats.length) {
    host.add(at, 'approved', { why: 'not_reviewed' });
    return true;
  }
  const opened = check.seq;
  const verdicts = () => host.log.of(at.sliceId).filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict' && event.data.round === round && event.seq > opened);
  let moved = false;
  let packed: Promise<Packed | undefined> | undefined;
  for (const seat of seats) {
    const key = seatKey(seat);
    if (verdicts().some((verdict) => verdict.data.key === key)) {
      continue;
    }
    const now = host.log.of(at.sliceId);
    const open = openSteps(goOf(now)).find((step) => step.data.role === 'review' && step.data.round === round && step.data.key === key);
    if (open) {
      moved = (await watchReviewer(host, { ...at, events: now }, open)) || moved;
      continue;
    }
    const every = now.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review' && event.data.round === round && event.data.key === key && event.seq > opened);
    const triedKey = `${at.sliceId}:review:${round}:${key}`;
    // Cut off by a usage limit with nothing else to run on: it waits for usage, and is asked afresh when that is back
    const cut = every.at(-1)?.data.why === 'out_of_usage' ? every.at(-1) : undefined;
    const cutChat = cut?.data.sessionId ? host.deps.journal.getSession(cut.data.sessionId) : undefined;
    if (cut && now.some((event) => event.kind === 'released' && event.seq > cut.seq)) {
      host.triedRoutes.delete(triedKey);
    }
    if (cut && !now.some((event) => event.kind === 'released' && event.seq > cut.seq) && !(cutChat && host.pickFallback(triedKey, cutChat, false))) {
      return host.holdForUsage({ ...at, events: now }, seat.agent, cut.data.sessionId);
    }
    const waited = sinceUsage(now)[0]?.seq ?? 0;
    const ended = every.filter((event) => event.seq >= waited);
    const priorWhy = ended.at(-1)?.data.why;
    const triedFallback = now.some((event) => event.kind === 'agent_started' && event.data.role === 'review' && event.data.round === round && event.data.key === key && event.seq > opened && event.seq >= waited && event.data.ask === 'fallback');
    // If a reviewer never started or ran out of usage, do not ask that same dead/exhausted chat for a verdict:
    // jump straight to its fallback option once, and stop if that fails too.
    const ask =
      ended.length > 0 && (priorWhy === 'runner_start_failed' || priorWhy === 'out_of_usage')
        ? triedFallback
          ? 'none'
          : 'fallback'
        : nextAsk(ended.length);
    if (ask !== 'none') {
      // (the diff is the same for every seat of the round: packed once, for the first that needs it)
      packed ??= ask !== 'verdict' && round === 1 ? packDiff(host, at).catch(() => undefined) : undefined;
      moved = (await startReviewer(host, { ...at, events: now }, seat, round, ask, check.data.tier as Tier, ended.at(-1), packed)) || moved;
      continue;
    }
    // If every attempt was cut off by a usage limit, never silently auto-approve: hold for usage instead.
    if (ended.length > 0 && ended.every((event) => event.data.why === 'out_of_usage')) {
      return host.holdForUsage({ ...at, events: now }, seat.agent, ended.at(-1)?.data.sessionId);
    }
    // If every attempt failed to start, never silently auto-approve or claim "said neither yes nor no": surface the real start failure.
    if (ended.length > 0 && ended.every((event) => event.data.why === 'runner_start_failed')) {
      const lastSid = [...ended].reverse().find((event) => event.data.sessionId)?.data.sessionId;
      const noticeProblem = lastSid
        ? host.deps.journal.listItems(lastSid).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'runner_start_failed').at(-1)?.payload.text
        : undefined;
      const taskProblem = [...ended]
        .reverse()
        .map((event) => (host.deps.store.getTask(event.data.taskId)?.result as { summary?: unknown } | null)?.summary)
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      const rawDetail = typeof noticeProblem === 'string' && noticeProblem.trim() ? noticeProblem.trim() : taskProblem?.trim();
      const detail = rawDetail || `${seat.agent}'s AI tool could not be started.`;
      return host.askOwner(at, `"${begun.data.title}" is built and its tests pass, but its check could not start: ${detail} Try its check again, or stop it?`, [`Tried to start ${seat.agent} for its check: ${detail}`]);
    }
    // Asked three ways and no verdict: no objection for a small or normal check; a UI or risky one is held
    if (noVerdictIs(check.data.tier) === 'held') {
      return host.askOwner(at, `"${begun.data.title}" is built and its tests pass, but its check gave no verdict: ${seat.agent} was asked three ways and said neither yes nor no, and this change is too large to add unchecked. Try its check again, or stop it?`, [`Asked ${seat.agent} for its check, once more for just a verdict, and then on another model: no verdict.`]);
    }
    host.add(at, 'verdict', { round, key, agent: seat.agent, verdict: 'approve', findings: [], assumed: true });
    moved = true;
  }
  const given = verdicts();
  if (seats.every((seat) => given.some((verdict) => verdict.data.key === seatKey(seat)))) {
    // A check only looks. What changed in the copy while it was checked is put back before anything follows
    await setAside(host, at);
    host.at('verdicts_in', at.sliceId);
    const outcome = outcomeOf(seats.map((seat) => (given.filter((verdict) => verdict.data.key === seatKey(seat)).at(-1) as LogEvent<'verdict'>).data.verdict));
    host.add(at, 'round', { round, outcome });
    return true;
  }
  return moved;
}

/**
 * A check only looks: what was tested is what is merged. A reviewer that is read only has its edits put back by its
 * own chat as its reply ends; one that is not (an agent of the owner's own) could leave them in the copy, where
 * they would be merged unseen by any test. So when the verdicts are in, the copy is measured against the state
 * the tests passed on, and every file that differs is put back as it was then, and said. The verdicts stand.
 */
async function setAside(host: PipelineHost, at: At): Promise<void> {
  const { changes } = host.deps;
  const tested = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && (event.data.exit === 0 || !!event.data.none)).at(-1)?.data.stamp;
  if (!at.copy || !tested) {
    return;
  }
  const now = await changes.snapshot(at.copy.path, { runId: at.run.id });
  if (!now || now === tested) {
    return;
  }
  const back: string[] = [];
  for (const file of await changes.diff(at.copy.path, tested, now)) {
    if (await changes.restoreFile(at.copy.path, tested, file.path)) {
      back.push(file.path);
    }
  }
  if (back.length) {
    host.add(at, 'note', { text: `${back.length} file${back.length === 1 ? ' was' : 's were'} changed in its copy during its check (${back.slice(0, 5).join(', ')}${back.length > 5 ? `, and ${back.length - 5} more` : ''}): put back as ${back.length === 1 ? 'it was' : 'they were'} when the tests passed. A check only looks` });
    host.deps.log.warn('pipeline.check_changed_files', { sliceId: at.sliceId, files: back.length });
  }
}

/** What a finished round of the check leads to: the merge, the small fixes, the builder, Lead, or the one question. */
async function afterRound(host: PipelineHost, at: At, closed: LogEvent<'round'>): Promise<boolean> {
  const { begun, events } = at;
  if (closed.data.outcome === 'approve') {
    host.add(at, 'approved', { why: 'approve' });
    return true;
  }
  if (closed.data.outcome === 'fixes') {
    host.add(at, 'state', { to: 'building', why: 'small' });
    return true;
  }
  const tries = triesOf(events);
  const next = afterChanges(tries, closed.data.round);
  if (next === 'builder') {
    host.add(at, 'state', { to: 'building', why: 'review' });
    return true;
  }
  const why = `its reviewers still ask for changes after ${closed.data.round} rounds`;
  if (next === 'replan') {
    return host.askReplan(at, why);
  }
  // (the one question, worded in one place: `checkQuestion`. Never a finding quoted: those are in its list)
  const question = checkQuestion(host.log.of(at.sliceId), begun.data.title);
  return host.askOwner(at, question.text, question.tried, { again: question.again, label: question.label });
}

/** How big its check is (`riskOf`, unchanged), and who is asked (`reviewersFor`, the one rule). */
async function sizeOf(host: PipelineHost, at: At): Promise<{ tier: Tier; why: string; seats: Seat[] }> {
  const { worktrees, newCore, orchestrator } = host.deps;
  const { begun, project } = at;
  const diff = at.copy && worktrees ? await worktrees.diff(at.copy.id) : undefined;
  const files = diff?.ok ? diff.value.map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
  const folder = at.copy?.path ?? project;
  const own = host.deps.riskRules?.(project) ?? {};
  const required = files
    .map((file) => ({ path: file.path, agents: (host.deps.requiredReviewersFor?.([file.path], folder) ?? []).map((entry) => entry.agent) }))
    .filter((entry) => entry.agents.length > 0);
  const test = newCore.testCommand(project);
  const sized = riskOf({ files }, { ...own, ...(required.length ? { required: [...(own.required ?? []), ...required] } : {}), noTests: !test || test === 'none', namedReviewers: begun.data.reviewers.length });
  const planned = riskOf({ files: begun.data.lanes.map((path) => ({ path })), planned: true }, { ...own, namedReviewers: begun.data.reviewers.length });
  const tier = higherTier(planned.tier, sized.tier);
  const named = (begun.data.reviewers.length ? begun.data.reviewers : orchestrator.hasAgent('Reviewer') ? ['Reviewer'] : []).filter((agent) => orchestrator.hasAgent(agent)).map((agent) => ({ agent, shard: '', reason: begun.data.reviewers.length ? 'named in its plan' : 'the team\'s reviewer' }));
  const seats = reviewersFor(tier, named, tier === 'risky' ? (host.deps.requiredReviewersFor?.(files.map((file) => file.path), folder) ?? []) : [], (agent) => orchestrator.hasAgent(agent));
  return { tier, why: sized.why, seats };
}

async function startReviewer(host: PipelineHost, at: At, seat: Seat, round: number, ask: 'review' | 'verdict' | 'fallback', tier: Tier, before: LogEvent<'agent_ended'> | undefined, packed?: Promise<Packed | undefined>): Promise<boolean> {
  const { orchestrator, journal } = host.deps;
  const { begun, run, events } = at;
  const key = seatKey(seat);
  const n = events.filter((event) => event.kind === 'agent_started' && event.data.role === 'review' && event.data.round === round && event.data.key === key && goOf(events).includes(event)).length + 1;
  const go = events.filter((event) => event.kind === 'begun' || event.kind === 'retried' || (event.kind === 'replan' && event.data.step === 'done')).length;
  const step = `review#${go}.${round}.${key}.${n}`;
  const adopted = adopt(host, at, step);
  if (adopted) {
    host.add(at, 'agent_started', { role: 'review', step, taskId: adopted.id, agent: seat.agent, round, key, ask, brief: adopted.spec });
    return true;
  }
  const builderChat = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && !!event.data.sessionId).at(-1)?.data.sessionId;
  // (asked for just a verdict in the chat that read the work; round 2+ re-checks open a fresh routed session)
  const lastChat = before?.data.sessionId ? journal.getSession(before.data.sessionId) : undefined;
  const reuse = ask === 'verdict' ? lastChat?.id : undefined;
  const usable = reuse && ((chat) => chat && (!chat.cwd || fs.existsSync(chat.cwd)))(journal.getSession(reuse)) ? reuse : undefined;
  const triedKey = `${at.sliceId}:review:${round}:${key}`;
  const rawRoute = ask === 'fallback' && lastChat ? host.pickFallback(triedKey, lastChat, true) : undefined;
  if (ask === 'fallback' && lastChat) {
    host.deps.sessions.clearLimited(lastChat.id);
  }
  const route =
    rawRoute && before?.data.why !== 'out_of_usage'
      ? {
          ...rawRoute,
          why: `${seat.agent} carries on on ${rawRoute.runner}${rawRoute.model ? ` · ${rawRoute.model}` : ''}: ${before?.data.why === 'runner_start_failed' ? 'its earlier AI tool did not start' : 'its earlier check gave no verdict'}.`,
          tag: before?.data.why === 'runner_start_failed' ? 'earlier AI tool did not start' : 'no verdict from earlier check',
        }
      : rawRoute;
  const brief = await reviewBrief(host, at, seat, round, ask, packed);
  const started = orchestrator.startTask(run, { title: `Check${seat.shard ? ` (${seat.shard})` : ''}: ${begun.data.title} (round ${round})`, spec: brief, role: 'review', agent: seat.agent, sessionId: usable, differFromSession: ask === 'fallback' && !route ? (lastChat?.id ?? builderChat) : builderChat, secondOpinion: seat.shard === SECOND_OPINION, tier, round, route, core: { ends: 'verdict', step } });
  if (!started.ok) {
    // (it could not even be started: counted as an ask that gave no verdict, so it cannot go round for ever)
    const taskId = `not-started:${step}`;
    host.add(at, 'agent_started', { role: 'review', step, taskId, agent: seat.agent, round, key, ask });
    host.add(at, 'agent_ended', { role: 'review', step, taskId, agent: seat.agent, ok: false, why: 'runner_start_failed', round, key });
    return true;
  }
  host.at('reviewer_started', at.sliceId);
  host.add(at, 'agent_started', { role: 'review', step, taskId: started.value.taskId, agent: seat.agent, round, key, ask, brief });
  return false;
}

async function reviewBrief(host: PipelineHost, at: At, seat: Seat, round: number, ask: 'review' | 'verdict' | 'fallback', packing?: Promise<Packed | undefined>): Promise<string> {
  const { begun, events, project } = at;
  if (ask === 'verdict') {
    return 'You ended your reply without a verdict. Nothing else is needed from you: call the `verdict` tool now, once, with "approve", "approve_with_fixes" or "changes_needed" (and your findings, if you have any), and end your reply.';
  }
  const test = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  const counts = test && !test.data.none && typeof test.data.passed === 'number' ? `: ${test.data.passed} passed${test.data.failed ? `, ${test.data.failed} failed` : ''}` : '';
  const ran = test?.data.none ? 'This project has no tests Relay can run, so it ran none. See for yourself that what covers this change works, and say what you ran.' : `Relay ran the project's tests on exactly this state and they passed (\`${test?.data.command ?? ''}\`${counts}). Do not run them again.`;
  const changed = planOf(events).filter((event): event is LogEvent<'diff'> => event.kind === 'diff' && event.data.files > 0).flatMap((event) => event.data.paths);
  const files = [...new Set(changed)];
  if (round > 1) {
    const mine = findingsOf(events, round - 1).filter((point) => point.agent === seat.agent);
    return ['Look again at your own points only, as the work stands now. Do not change any file.', `Your points:\n${mine.map((point) => `${point.n}. [${point.severity === 'must' ? 'Must' : 'Small'}] ${point.file ? `${point.file}: ` : ''}${point.text}`).join('\n')}`, ran, 'Give "approve" when none of them still has to change; else "changes_needed" with what is left as findings.'].join('\n\n');
  }
  // (pre-packed: the diff, the plan's checks and the test proof are in the brief, so the check reads them without tool calls)
  const packed = await (packing ?? packDiff(host, at));
  const checks = acceptanceOf(recordPath(project, begun.data.specPath));
  return [
    `Check the work for this slice. Do not change any file.${seat.shard ? ` Your part: ${seat.shard}.` : ''}`,
    `The task was:\n\n${begun.data.spec}`,
    `The slice's plan is at ${recordPath(project, begun.data.specPath)}: go through what it asks for against the files as they are.`,
    checks.length ? `Its acceptance checks:\n${checks.join('\n')}` : '',
    packed
      ? `The change is below: start from it. Open surrounding files only when the diff alone cannot settle a point (a caller, a type, a test it relies on).${packed.truncated ? ' The diff is too large to give whole: each file is cut short; read the rest in your folder.' : ''}`
      : '',
    packed?.stat ? `What changed (\`git diff --stat\`):\n\n\`\`\`\n${packed.stat}\n\`\`\`` : '',
    packed?.diff ? `The diff${packed.truncated ? ' (cut short)' : ''}:\n\n\`\`\`diff\n${packed.diff}\`\`\`` : '',
    !packed && files.length ? `Files changed (read the diff in your folder):\n${files.slice(0, 60).map((file) => `- ${file}`).join('\n')}` : '',
    ran,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** A reviewer's task as it stands: its verdict when it gave one, else an ask that gave none. */
async function watchReviewer(host: PipelineHost, at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
  const before = host.log.of(at.sliceId).length;
  const moved = await host.watch(at, open);
  const ended = host.log.of(at.sliceId).slice(before).find((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.taskId === open.data.taskId);
  if (!ended?.data.ok) {
    return moved;
  }
  const result = (host.deps.store.getTask(open.data.taskId)?.result ?? {}) as ReportedProof & { verdict?: string; summary?: string };
  const verdict: CoreVerdict | undefined = result.verdict === 'approved' ? 'approve' : result.verdict === 'approved_with_fixes' ? 'approve_with_fixes' : result.verdict === 'changes_needed' ? 'changes_needed' : undefined;
  if (!verdict) {
    return true;
  }
  let findings: CoreFinding[] = (result.findings ?? []).map((finding) => ({ text: finding.text, severity: finding.severity ?? (verdict === 'approve_with_fixes' ? 'small' : 'must'), ...(finding.file ? { file: finding.file } : {}), ...(finding.line ? { line: finding.line } : {}), ...(finding.kind ? { kind: finding.kind } : {}) }));
  // (changes asked for with no point given: its own words are the one point, so its builder has something to go on)
  if (verdict !== 'approve' && !findings.length) {
    findings = [{ text: (result.summary ?? '').trim() || 'It asked for changes and did not say which.', severity: verdict === 'changes_needed' ? 'must' : 'small' }];
  }
  const plain = verdict !== 'approve' ? (result.plain ?? '').trim().slice(0, 300) : '';
  host.add(at, 'verdict', { round: open.data.round ?? 1, key: open.data.key ?? '', agent: open.data.agent, verdict, findings, ...(plain ? { plain } : {}) });
  return true;
}


/** The acceptance checks of a slice's plan page (its "## Acceptance" list), or none when the page or the list is not there. */
const acceptanceOf = (file: string): string[] => {
  let page = '';
  try {
    page = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const section = /^## Acceptance\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(page)?.[1] ?? '';
  return section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^- /.test(line))
    .slice(0, 30);
};
