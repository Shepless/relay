import * as fs from 'node:fs';
import type { Session } from '../../../shared/contracts/journal';
import type { Task } from '../../../shared/contracts/orchestration';
import { rulesOf, sizeBrief } from '../../checks/fileSizes';
import { recordPath } from '../../records';
import type { RunnerOption } from '../../runners/RunnerAdapter';
import type { SessionRoute } from '../../sessions/SessionManager';
import { packDiff } from '../packDiff';
import type { At, PipelineHost } from '../pipelineTypes';
import { findingsOf, goOf, type BuildReason, type LogEvent } from '../sliceLog';

/** Gives the build, or a fix, to the builder. A step begun before a crash is found again by its name, never given twice. */
export async function startBuilder(host: PipelineHost, at: At, reason: BuildReason, how: { route?: SessionRoute; fresh?: boolean } = {}): Promise<boolean> {
  const { orchestrator, changes, journal } = host.deps;
  const { events, begun, run } = at;
  const n = events.filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length + 1;
  const step = `build#${n}`;
  const adopted = adopt(host, at, step);
  // A rebuild after a check's changes, a clash or a new plan starts in a fresh compact chat, told where the work stands;
  // a quick fix of failing tests or small points goes on in the warm chat that has the work so far
  const heavy = reason === 'review' || reason === 'clash' || reason === 'replanned';
  const stamp = at.copy ? await changes.snapshot(at.copy.path, { runId: run.id }) : undefined;
  const syncHead = reason === 'clash' && at.copy ? (await host.deps.git.run(at.copy.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim() || undefined : undefined;
  if (adopted) {
    host.add(at, 'agent_started', { role: 'build', step, taskId: adopted.id, agent: begun.data.builder, reason, stamp, brief: adopted.spec, ...(syncHead ? { syncHead } : {}) });
    return true;
  }
  // The same chat, which has the work so far, unless it is out of allowance or its folder is gone
  const before = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && !!event.data.sessionId && goOf(events).includes(event)).at(-1)?.data.sessionId;
  const warm = before && !how.fresh && !heavy ? journal.getSession(before) : undefined;
  const usable = warm && warm.agentName === begun.data.builder && (!warm.cwd || fs.existsSync(warm.cwd)) ? warm : undefined;
  // The small fixes after an approval run on the Fast tier when the tiers are set: in the same chat when that is on
  // the Fast route's AI tool (its model switched there), else in a fresh chat on it told where the work stands
  const fast = reason === 'small' && !how.route ? host.deps.routeFor?.(begun.data.builder, { step: 'fix' }) : undefined;
  const moved = fast ? await onFastRoute(host, usable, fast) : undefined;
  // (a chat moved to the Fast tier for small fixes is not where a later build turn goes on)
  const chat = moved === 'fresh' || (reason !== 'small' && fixChat(usable)) ? undefined : usable;
  const route: SessionRoute | undefined = fast && moved === 'fresh' ? { ...fast, step: 'fix' } : how.route;
  const said = buildBrief(host, at, reason, reason === 'clash' ? await clashFiles(host, at) : []);
  const compact = heavy || (!chat && (moved === 'fresh' || fixChat(usable)));
  const brief = compact ? [said, await freshContext(host, at, reason, syncHead)].filter(Boolean).join('\n\n') : said;
  const sessionId = chat?.id;
  const title = reason === 'build' ? begun.data.title : `${begun.data.title}: ${reason === 'tests' ? 'fix the failing tests' : reason === 'review' ? 'what the check asks for' : reason === 'small' ? 'the small fixes' : reason === 'nochange' ? 'nothing was changed' : reason === 'replanned' ? 'the new plan' : 'settle a clash'} (try ${n})`;
  const started = orchestrator.startTask(run, { title, spec: brief, role: 'build', agent: begun.data.builder, sessionId, route, core: { ends: 'turn', step } });
  if (!started.ok) {
    return host.holdToRetry(at, `Relay could not start ${begun.data.builder} on it yet (${started.detail ?? 'no reason given'}).`);
  }
  host.at('builder_started', at.sliceId);
  host.add(at, 'agent_started', { role: 'build', step, taskId: started.value.taskId, agent: begun.data.builder, reason, stamp, brief, ...(syncHead ? { syncHead } : {}) });
  return false;
}

/**
 * Whether the builder's warm chat can make the small fixes on a Fast route: `same` when it already runs there, or its
 * AI tool is the route's and takes the route's model (switched in the chat, as the owner's model pick is); `fresh`
 * when there is no warm chat, it is on another AI tool, or that tool would not switch.
 */
export async function onFastRoute(host: PipelineHost, chat: Session | undefined, fast: SessionRoute): Promise<'same' | 'fresh'> {
  if (!chat || chat.runnerKind !== fast.runnerKind) {
    return 'fresh';
  }
  const runner = chat.runner ?? {};
  const on = runner.route as SessionRoute | undefined;
  if (on && on.runner !== fast.runner) {
    return 'fresh';
  }
  const model = (runner.chosen as { model?: string } | undefined)?.model ?? on?.model;
  if (!fast.model || model === fast.model) {
    return 'same';
  }
  const models = ((runner.options ?? []) as RunnerOption[]).find((option) => option.category === 'model');
  const lower = fast.model.toLowerCase();
  const value = models?.values.find((candidate) => candidate.id === fast.model || candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
  if (!models || !value) {
    return 'fresh';
  }
  const set = await host.deps.sessions.setOption(chat.id, models.id, value.id);
  if (!set.ok) {
    return 'fresh';
  }
  // (kept on the chat, so a later build turn does not go on in it on the Fast model)
  host.deps.journal.setRunnerInfo(chat.id, { runner: { ...(host.deps.journal.getSession(chat.id)?.runner ?? {}), fixOn: fast.model } });
  return 'same';
}

/** A task of the job that is this step, started before a crash that came before it was written down. */
export function adopt(host: PipelineHost, at: At, step: string): Task | undefined {
  const known = new Set(at.events.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started').map((event) => event.data.taskId));
  return host.deps.store.listTasks(at.run.id).find((task) => !known.has(task.id) && host.deps.orchestrator.coreStep(task.id)?.step === step);
}

/**
 * Back in its own copy after giving way at the merge, before its builder is given the step: main is brought into the
 * copy by Relay (`Worktrees.sync`). For failing tests, a clash on the way makes it a clash to settle; for a clash, it
 * is left marked in the files for its builder, and when nothing clashes any more it goes straight to its tests.
 * Undefined: its builder is given the step now. Safe to run again: a clash already left marked is left as it is.
 */
export async function backInCopy(host: PipelineHost, at: At, reason: BuildReason): Promise<boolean | undefined> {
  const { worktrees, git } = host.deps;
  if (!at.copy || !worktrees) {
    return host.holdToRetry(at, 'Its copy of the project is not there to bring main into.');
  }
  if ((await git.run(at.copy.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
    return undefined;
  }
  const synced = await worktrees.sync(at.copy.id, { keep: reason === 'clash' });
  if (!synced.ok) {
    return host.holdToRetry(at, `Relay could not bring main into its copy (${synced.detail}).`);
  }
  if (synced.value.clash.length && reason !== 'clash') {
    host.add(at, 'state', { to: 'building', why: 'clash', from: 'merge' });
    return true;
  }
  if (!synced.value.clash.length && reason === 'clash') {
    host.add(at, 'state', { to: 'testing' });
    return true;
  }
  return undefined;
}

/** The files a clash in its copy is in (git's own list while a merge is under way there), else the ones the merge named. */
export async function clashFiles(host: PipelineHost, at: At): Promise<string[]> {
  const marked = at.copy ? (await host.deps.git.run(at.copy.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  return marked.length ? marked : (goOf(at.events).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'gave_way').at(-1)?.data.files ?? []);
}

/** What a builder starting a heavy retry in a fresh chat is told of the work so far: its plan, its lanes and the `git diff --stat`. */
export async function freshContext(host: PipelineHost, at: At, reason: BuildReason, syncHead?: string): Promise<string> {
  const { begun, project } = at;
  const packed = await packDiff(host, at, false, syncHead);
  return [
    'You start this in a fresh session, without the earlier chat: what you need is here and in this folder.',
    reason === 'replanned' ? '' : `The slice's plan is at ${recordPath(project, begun.data.specPath)}.`,
    reason === 'replanned' || !begun.data.lanes.length ? '' : `You may change files only under: ${begun.data.lanes.join(', ')}.`,
    packed?.stat
      ? syncHead
        ? `Your own work, as committed before main was brought in (\`git diff --stat\` of your side against where it began). The other files main brings in are not yours to rework:\n\n\`\`\`\n${packed.stat}\n\`\`\``
        : `The work in this folder so far (\`git diff --stat\` against where it began):\n\n\`\`\`\n${packed.stat}\n\`\`\``
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildBrief(host: PipelineHost, at: At, reason: BuildReason, clash: string[] = []): string {
  const { begun, events, project } = at;
  const test = host.deps.newCore.testCommand(project);
  const sizes = sizeBrief(rulesOf(project, at.copy?.path ?? project));
  const tests =
    test && test !== 'none'
      ? `Relay runs the project's full test suite itself (\`${test}\`) on exactly what you leave in this folder, as soon as your reply ends. Do not run the whole suite yourself; before ending your turn, run fast targeted checks for the area you modified (type-check, lint, and the specific test files you touched or added). ${sizes}`
      : `This project has no tests Relay can run. Before ending your turn, run fast targeted checks (type-check, lint, and whatever tests or commands prove the area you modified). ${sizes}`;
  const where = `The slice's plan, as it is now, is at ${recordPath(project, begun.data.specPath)}. Read it there.`;
  const lanes = begun.data.lanes.length ? `You may change files only under: ${begun.data.lanes.join(', ')}.` : '';
  const doesNow = 'If you call report_done, give doesNow: one plain sentence for the owner on what the project does now ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Say what it does, not what you did.';
  const lastTest = events.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
  // (it did not build it before, on purpose, and the owner has read why and said to build it: it is not asked again)
  const declined = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && event.data.why === 'declined').at(-1);
  const overruled = declined && events.some((event) => event.kind === 'held' && event.data.declined && event.seq > declined.seq) && events.some((event) => event.kind === 'retried' && event.data.by === 'owner' && event.seq > declined.seq) && !events.some((event) => event.kind === 'agent_started' && event.data.role === 'build' && event.seq > declined.seq) ? `Last time you did not build this, on purpose, and said: "${first(declinedSaid(host, declined.data.taskId))}" The owner has read that and asked for it to be built. Do not ask them about it again: build it.` : '';
  switch (reason) {
    case 'build':
      return [overruled, begun.data.spec, where, lanes, tests, doesNow].filter(Boolean).join('\n\n');
    case 'nochange':
      return ['You changed nothing: when your reply ended, this folder was exactly as it was when you started. The slice is built by changing files here. Build what its plan asks for now. If you think nothing needs to change, say exactly why in one short paragraph, and change nothing.', where, lanes, tests].filter(Boolean).join('\n\n');
    case 'replanned': {
      // (the new plan itself, as Lead saved it: its page is written from the store after every change)
      const page = ((file) => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return '';
        }
      })(recordPath(project, begun.data.specPath));
      return ['The plan of this slice was rewritten by Lead. Build what it now asks for, changing what is already in this folder; do not start again from nothing.', page ? `The new plan:\n\n${page.trim()}` : '', where, lanes, tests, doesNow].filter(Boolean).join('\n\n');
    }
    case 'tests': {
      // Back from the merge: what failed is the merged result's, run twice (it is not a flaky test), and main is in its copy now
      const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1);
      const mergedRun = entered?.data.from === 'merge' ? events.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !!event.data.merged && event.data.exit !== 0 && event.seq < entered.seq).at(-1) : undefined;
      if (mergedRun) {
        const failing = mergedRun.data.failures ?? [];
        return [
          `Your work passed its tests in this folder, but combined with what was merged into main since, the project's tests fail on the merged result (\`${mergedRun.data.command}\`). They were run twice there and failed both times, so it is not a flaky test.${failing.length ? ` What fails: ${failing.slice(0, 5).join(', ')}${failing.length > 5 ? ' and more' : ''}.` : ''}`,
          'Relay has brought main into this folder, so it now holds what the merged result held. Find why the tests fail on it and fix it here. Do not start the work again, and change no more than the fix needs.',
          '```',
          (mergedRun.data.tail ?? '').slice(-8000),
          '```',
          `${tests} When they pass, Relay merges it again.`,
        ].join('\n\n');
      }
      // (what failed, found in the whole output: the failing tests by name first, then the start and end, and the file)
      const names = lastTest?.data.failures ?? [];
      const again = lastTest?.data.rerun
        ? `You changed nothing, so Relay ran the tests again on the same files, and they failed the same way: it is not a flaky test. What fails${names.length ? `: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and more' : ''}` : ' is below'}. Read what failed below, and the whole output in its file. Find the failing test, find why it fails, and change the code (or the test, when the test is what is wrong). If you cannot find it, say exactly what you looked at and what you found.`
        : `The project's tests failed on what you left (\`${lastTest?.data.command ?? test ?? 'the tests'}\`, exit code ${lastTest?.data.exit ?? 'none'}). Fix it. Relay runs them again when your reply ends.`;
      return [again, '```', (lastTest?.data.tail ?? '').slice(-8000), '```', tests].join('\n\n');
    }
    case 'review':
    case 'small': {
      const round = events.filter((event): event is LogEvent<'round'> => event.kind === 'round').at(-1)?.data.round ?? 1;
      const points = findingsOf(events, round);
      return [reason === 'small' ? 'The check approved your work with small fixes. Make them. There is no second check; Relay runs the tests again and merges it.' : 'The check asks for changes. Make them. Relay then runs the tests again, and the same reviewers look at their own points once more.', `The points:\n${points.map((point) => `${point.n}. [${point.severity === 'must' ? 'Must' : 'Small'}] ${point.file ? `${point.file}${point.line ? `:${point.line}` : ''}: ` : ''}${point.text} (from ${point.agent})`).join('\n')}`, 'If a point is wrong, leave it and say why in a sentence in your reply.', tests].join('\n\n');
    }
    case 'clash':
      return [
        `Other work was merged into main before this was, and both changed ${clash.length ? clash.join(', ') : 'the same files'}. Relay has begun bringing main into this folder: ${clash.length === 1 ? 'that file holds' : 'those files hold'} git's conflict markers (<<<<<<<, =======, >>>>>>>).`,
        'Settle each clash so that what BOTH changes were for is kept, and remove every marker. Change nothing else, and do not start the work again.',
        'When the files are right, stage them with `git add` and finish the merge with `git commit --no-edit`. Then end your reply. If you cannot settle it, say why in your reply.',
        `${tests} When they pass, Relay merges it again.`,
      ].join('\n\n');
  }
}

/** What a builder said when it reported that it did not build its slice: its report's summary. */
export function declinedSaid(host: PipelineHost, taskId: string): string {
  return String((host.deps.store.getTask(taskId)?.result as { summary?: unknown } | null)?.summary ?? '').trim();
}

/** A builder's chat Relay moved to the Fast tier for the small fixes after an approval (started there, or switched to its model). */
const fixChat = (chat: Session | undefined): boolean => {
  const runner = chat?.runner;
  return !!runner && ((runner.routeNeed as { step?: string } | undefined)?.step === 'fix' || !!runner.fixOn);
};

export const first = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').replace(/`/g, '').trim().split(/(?<=[.!?])\s/)[0] ?? '';
  return line.length > 240 ? `${line.slice(0, 239).trimEnd()}…` : line;
};
