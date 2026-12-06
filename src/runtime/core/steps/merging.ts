import * as fs from 'node:fs';
import { gaveWayOf, goOf, isWait, LIMITS, openSteps, planOf, type LogEvent } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';
import { adopt, first } from './builderStart';
import { recipeAtFault } from './testing';

export async function merging(host: PipelineHost, at: At): Promise<boolean> {
  const { store, newCore } = host.deps;
  const { events, begun, run, project } = at;
  const plan = planOf(events);
  if (store.landedAt(run.id) === null) {
    // What it does now is asked for while its copy, and its builder's chat, are still there
    if (!plan.some((event) => event.kind === 'does_now')) {
      const said = await doesNow(host, at);
      if (said !== 'done') {
        return said === 'moved';
      }
    }
    // (a wait for the lock or a test slot is no step of its own: what went before it is)
    const lastMerge = plan.filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && !isWait(event)).at(-1);
    // (put up as a pull request and waiting on the project's own checks: looked at again, nothing new is said)
    const putUp = lastMerge?.data.step === 'put_up';
    const startedAt = lastMerge?.data.step === 'started' || putUp ? (lastMerge as LogEvent<'merge'>).at : host.add(at, 'merge', { step: 'started' }).at;
    host.at('merge_started', at.sliceId);
    host.triedAt.set(at.sliceId, Date.now());
    const result = await host.deps.land(run.id);
    if (host.stopped || host.deps.sessions.closing) {
      return false;
    }
    host.at('merge_ended', at.sliceId);
    // What Relay did in the project folder by itself for this merge is said in the slice's Activity, once each
    const noted = new Set(host.log.of(at.sliceId).filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text));
    for (const text of host.deps.folderNotes?.(run.id, startedAt) ?? []) {
      if (!noted.has(text)) {
        host.add(at, 'note', { text });
      }
    }
    if (result.state === 'pr_open') {
      // Pull-request mode: its work is put up, not merged. It waits on the project's own checks, and on nobody here
      if (!putUp) {
        host.add(at, 'merge', { step: 'put_up', number: result.number ?? null, url: result.url ?? null });
        host.deps.log.info('pipeline.put_up', { sliceId: at.sliceId, runId: run.id });
      }
      return false;
    }
    if (result.state === 'pr_closed') {
      // Closed there without being merged: the owner's choice, on the slice's own named actions (built again, or dropped). No question is asked
      host.add(at, 'merge', { step: 'pr_closed', text: result.text });
      host.add(at, 'held', { kind: 'owner', text: result.text, will: 'Build it again, or drop the slice.', tried: [] });
      host.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'owner', why: 'pr_closed' });
      return false;
    }
    if (result.gaveWay && (result.state === 'tests_failed' || result.state === 'clash')) {
      return giveWay(host, at, result.gaveWay, result);
    }
    if (result.state !== 'added' && result.state !== 'nothing') {
      host.add(at, 'merge', { step: result.state === 'clash' ? 'clash' : result.state === 'tests_failed' ? 'tests_failed' : 'blocked', files: result.files, text: result.text });
      if (result.state === 'clash') {
        return host.askOwner(at, `"${begun.data.title}" is built and checked, but it changes the same lines as other work that was merged first, and ${begun.data.builder} could not bring the two together. Try it again, or stop it?`, [`Asked ${begun.data.builder} to settle the overlap in its own copy.`]);
      }
      // (a slice made to fix the baseline is not held for it: its merge is tried again, or asked about)
      const exempt = host.exempt(at);
      if (!exempt && (!newCore.passing(project) || newCore.baselineOf(project)?.running)) {
        return host.holdForBaseline(at, first(result.text) || 'The project cannot be installed and tested in a fresh copy right now.');
      }
      if (result.state === 'tests_failed') {
        if (!exempt && await recipeAtFault(host, project)) {
          return host.stopped ? false : host.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
        }
        return host.askOwner(at, `"${begun.data.title}" is built and checked, but once it is combined with what was merged before it the project's tests fail, and ${begun.data.builder} could not fix that. Try it again, or stop it?`, (result.tried ?? []).map((tried) => `${tried.agent}: ${first(tried.said)}`));
      }
      if (result.state !== 'blocked') {
        return host.askOwner(at, `"${begun.data.title}" is built and checked, but it could not be added to the project: ${first(result.text)} Try it again, or stop it?`, ['Tried to merge it.']);
      }
      const blocked = goOf(events).filter((event) => event.kind === 'merge' && event.data.step === 'blocked').length + 1;
      if (blocked >= 5) {
        return host.askOwner(at, `"${begun.data.title}" is built and checked, but Relay could not add it to the project after ${blocked} goes: ${first(result.text)} Try it again, or stop it?`, [`Tried to merge it ${blocked} times.`]);
      }
      return host.holdToRetry(at, first(result.text) || 'It could not be merged yet.');
    }
  }
  // In the project: said once, with the commit Relay recorded for it
  const now = host.deps.slice(at.sliceId);
  const nothing = !now?.mergeCommit;
  host.clearTriedFor(at.sliceId);
  host.clearSliceLimits(host.log.of(at.sliceId));
  host.add(at, 'merge', nothing ? { step: 'nothing' } : { step: 'merged', commit: now?.mergeCommit ?? undefined, into: now?.mergedInto ?? undefined });
  host.add(at, 'state', { to: 'merged' });
  // Its build chats are done with it, at the merge (the owner's own "done" flag: off "Your turn", and not read again):
  // this build's, and those of its earlier builds in this project (each build opens its own chat)
  const doneAt = store.landedAt(run.id) ?? host.deps.core.clock.now();
  const builds = store.listRuns().filter((other) => other.specPath?.replace(/\\/g, '/') === at.record.specPath);
  for (const sessionId of new Set([run.coordinatorSessionId, ...builds.map((other) => other.coordinatorSessionId)])) {
    const session = host.deps.journal.getSession(sessionId);
    if (session?.doneAt === null && (sessionId === run.coordinatorSessionId || session.cwd === at.project)) {
      host.deps.journal.setDone(sessionId, doneAt);
    }
  }
  host.deps.log.info('pipeline.merged', { sliceId: at.sliceId, runId: run.id });
  return false;
}

/**
 * It let go of the merge lock (`Runtime.landCore` gave it back at once): its merged result failed its tests twice,
 * or a clash needs its builder. The next approved slice merges straight away; this one goes back to Building in its
 * own copy (`backInCopy` brings main in there), and when it passes its tests again it joins the back of the merge
 * queue. A failure main shows without it is the recipe's (`recipeAtFault`). After `LIMITS.gaveWay` goes in one go,
 * the one question.
 */
export async function giveWay(host: PipelineHost, at: At, why: 'tests' | 'clash', result: { state: string; files: string[]; text: string }): Promise<boolean> {
  const { begun, project } = at;
  if (why === 'tests' && (await recipeAtFault(host, project))) {
    return host.stopped ? false : host.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
  }
  const goes = gaveWayOf(host.log.of(at.sliceId));
  if (goes >= LIMITS.gaveWay) {
    host.add(at, 'merge', { step: why === 'clash' ? 'clash' : 'tests_failed', files: result.files, text: result.text });
    return why === 'clash'
      ? host.askOwner(at, `"${begun.data.title}" is built and checked, but it keeps clashing with other work merged before it: ${begun.data.builder} settled it ${goes} times in its own copy, and each time other work merged first changed the same lines again. Try it again, or stop it?`, [`Had ${begun.data.builder} settle a clash in its own copy, ${goes} times.`])
      : host.askOwner(at, `"${begun.data.title}" is built and checked, but once it is combined with what was merged before it the project's tests fail, and ${begun.data.builder} could not fix that in ${goes} goes. Try it again, or stop it?`, ['Ran the tests on the merged result twice each time: they failed both times, so it is not a flaky test.', `Sent it back to ${begun.data.builder} ${goes} times, with main brought into its copy and the failing tests named.`]);
  }
  host.add(at, 'merge', { step: 'gave_way', why, files: result.files, ...(why === 'tests' && result.text ? { text: result.text } : {}) });
  host.add(at, 'state', { to: 'building', why, from: 'merge' });
  host.deps.log.info('pipeline.gave_way', { sliceId: at.sliceId, runId: at.run.id, why, goes: goes + 1 });
  return true;
}

/**
 * What the slice does now, in one sentence: its builder's, when it gave one through `doesNow`; else its builder is
 * asked one short question; else the plan's own outcome. 'done' when it is recorded.
 */
export async function doesNow(host: PipelineHost, at: At): Promise<'done' | 'moved' | 'waiting'> {
  const { store, orchestrator, journal } = host.deps;
  const { events, begun, run } = at;
  const record = (text: string, from: 'builder' | 'asked' | 'plan') => {
    host.add(at, 'does_now', { text, from });
    host.deps.saidDoesNow(at.sliceId, text);
    return 'done' as const;
  };
  const said = store
    .listTasks(run.id)
    .filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string')
    .at(-1);
  if (said) {
    return record(String((said.result as { doesNow: string }).doesNow).trim(), 'builder');
  }
  const fromPlan = () => record(host.deps.planOf?.(at.project, begun.data.specPath)?.outcome?.trim() || begun.data.title, 'plan');
  const go = goOf(events);
  const asked = go.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'does_now').at(-1);
  if (asked) {
    const open = openSteps(events).find((step) => step.data.taskId === asked.data.taskId);
    if (open) {
      return (await host.watch(at, open)) ? 'moved' : 'waiting';
    }
    const ended = go.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.taskId === asked.data.taskId).at(-1);
    const answer = ended?.data.ok ? first(String((store.getTask(asked.data.taskId)?.result as { summary?: unknown } | null)?.summary ?? '')) : '';
    return answer && answer.length <= 300 ? record(answer, 'asked') : fromPlan();
  }
  const chat = go.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && event.data.ok && !!event.data.sessionId).at(-1)?.data.sessionId;
  const session = chat ? journal.getSession(chat) : undefined;
  if (!session || (session.cwd && !fs.existsSync(session.cwd))) {
    return fromPlan();
  }
  const step = `does_now#${go.length}`;
  const adopted = adopt(host, at, step);
  const started = adopted ? undefined : orchestrator.startTask(run, { title: `${begun.data.title}: what it does now`, spec: 'Your work is checked and about to be merged. One question, and nothing else to do: in ONE plain sentence for the owner, what does the project do now that it did not before? Say what it does, not what you did ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Reply with that sentence only, and change no file.', role: 'other', agent: begun.data.builder, sessionId: session.id, core: { ends: 'turn', step } });
  if (!adopted && !started?.ok) {
    return fromPlan();
  }
  host.add(at, 'agent_started', { role: 'does_now', step, taskId: adopted?.id ?? (started as { ok: true; value: { taskId: string } }).value.taskId, agent: begun.data.builder });
  return 'waiting';
}
