import { sliceLabel } from '../../shared/refresh';
import type { RuntimeHost } from '../runtimeHost';
import type { LandResult } from '../runtimeTypes';
import { landNow, sliceSubject } from './landCore';

/**
 * Adds a finished job's work to the project it came from (see `run.land`). Several jobs may finish
 * close together; they are taken in turn, so each is tested together with what was added before it.
 */
export async function land(rt: RuntimeHost, runId: string): Promise<LandResult> {
  // (asked again while it is waiting or being added: the same go, not a second one in the line)
  const under = rt.landingNow.get(runId);
  if (under) {
    return under;
  }
  // Said at once: it waits its turn behind any other being added, and the owner sees that it does
  rt.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
  const next = (async (): Promise<LandResult> => {
    // Not while an agent still works in the job's copy (a knowledge check after its approval, a follow-up): the copy
    // is removed once its work is added. Waited for BEFORE it takes its place in the line, and so is the wording of
    // its one commit (the project's own rule may have an agent reword it): the merge lock is never held while an
    // agent works (tiktok, 2026-11-30: a slice held it for 17 minutes while its builder looked into a failure)
    const stopped = await quietCopy(rt, runId);
    if (stopped) {
      return stopped;
    }
    await subjectFirst(rt, runId).catch(() => undefined);
    return inTurn(rt, { id: runId, name: sliceName(rt, runId) ?? null }, () => landTurn(rt, runId));
  })();
  rt.landingNow.set(runId, next);
  void next.catch(() => undefined).finally(() => rt.landingNow.delete(runId));
  // The slice's own record follows, whoever asked for the merge
  void next.then(
    (result) => (rt.sessions.closing && result.state !== 'added' && result.state !== 'nothing' ? undefined : rt.sliceRecords.landed(runId, result)),
    () => rt.sliceRecords.sync(),
  );
  return next;
}

/**
 * Takes a place at the back of the merge queue and does the work once its turn comes (the merge lock): first come,
 * first served, and one that comes back (it gave way, and passed its tests again) joins at the back. A slice that
 * has to wait says so in its list, with whom it waits after, and how long it waited (`Pipeline.waited`).
 */
export function inTurn<T>(rt: RuntimeHost, entry: { id: string; name: string | null }, work: () => Promise<T>): Promise<T> {
  const ahead = rt.mergeQueue[0];
  const queuedAt = Date.now();
  rt.mergeQueue.push(entry);
  if (ahead) {
    rt.pipeline.waited(entry.id, 'merge', ahead.name);
  }
  const next = rt.landing.then(async () => {
    if (ahead) {
      rt.pipeline.waited(entry.id, 'merge', ahead.name, Date.now() - queuedAt);
    }
    try {
      return await work();
    } finally {
      rt.mergeQueue.splice(rt.mergeQueue.indexOf(entry), 1);
    }
  });
  rt.landing = next.catch(() => undefined);
  return next;
}

/** Waits until no agent works in a job's copy (a knowledge check, a follow-up), outside the merge lock. A result when it is not to be merged now. */
export async function quietCopy(rt: RuntimeHost, runId: string): Promise<LandResult | undefined> {
  await rt.upkeep.quietFor(runId);
  const deadline = Date.now() + 30 * 60_000;
  while (rt.activity.working(runId).length) {
    // (Relay is quitting: no verdict. It stays waiting, and is added when Relay next starts)
    if (rt.sessions.closing) {
      rt.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
      return { state: 'blocked' as const, files: [], text: 'Relay quit before it could be added; it is added when Relay next starts.' };
    }
    if (Date.now() > deadline) {
      const result = { state: 'blocked' as const, files: [], text: 'An agent is still working in its copy of the project. Its work is added when that agent has finished.' };
      rt.orchestration.setLanding(runId, result);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

/** A slice of the pipeline's one commit message, worked out before its turn (`sliceSubject` keeps it): never under the merge lock. */
export async function subjectFirst(rt: RuntimeHost, runId: string): Promise<void> {
  const run = rt.orchestration.getRun(runId);
  const worktree = run?.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
  const title = rt.pipeline.titleOf(runId);
  if (run && worktree?.state === 'ready' && title && rt.pipeline.ownsRun(runId)) {
    await sliceSubject(rt, run, worktree, title);
  }
}

/** A job's slice as every list names it ("M2 11"; "Side 08"): its milestone's tag and its number. Undefined for a job that is no slice's. */
export function sliceName(rt: RuntimeHost, runId: string): string | undefined {
  const record = rt.sliceRecords.ofRun(runId);
  const parts = /(?:^|\/)milestones\/([^/]+)\/(\d{1,3})[^/]*$/.exec(record?.specPath ?? '');
  if (!record || !parts) {
    return rt.pipeline.titleOf(runId)?.slice(0, 60);
  }
  const tag = rt.milestoneTags.of(record.project, [parts[1]]).get(parts[1]) ?? parts[1];
  return `${tag} ${parts[2].padStart(2, '0')}`;
}

/** One job's go at being added, in its turn (under the merge lock). */
export async function landTurn(rt: RuntimeHost, runId: string): Promise<LandResult> {
  rt.orchestrator.landing.add(runId);
  rt.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
  // (where it lands, read before its copy goes with the merge: the running product there is refreshed after it)
  const landingRun = rt.orchestration.getRun(runId);
  const into = (landingRun?.worktreeId ? rt.worktrees?.get(landingRun.worktreeId)?.repoRoot : undefined) ?? rt.sliceRecords.ofRun(runId)?.project;
  try {
    const result = await landNow(rt, runId);
    if (result.state === 'added' && into && result.files.length) {
      const record = rt.sliceRecords.ofRun(runId);
      rt.refresh.merged(into, { runId, label: sliceLabel(record?.specPath, rt.pipeline.titleOf(runId) ?? landingRun?.objective.split('\n')[0].slice(0, 60) ?? 'the work'), files: result.files });
    }
    // (cut short by Relay quitting, a question cancelled by the quit: not a verdict. It waits, to be added on the
    // next start, rather than being recorded as refused or blocked for good)
    if (rt.sessions.closing && result.state !== 'added' && result.state !== 'nothing') {
      rt.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
      return result;
    }
    // The one record of how it went, kept with the job: in, or why not. One that gave way is not being added any
    // more: it is back in its own copy, and nothing stands against its merge
    if (result.state === 'added' || (result.state === 'nothing' && rt.orchestration.landedAt(runId) === null && !rt.holdsWork(runId))) {
      rt.orchestration.markLanded(runId);
    } else if (result.state === 'nothing' || result.gaveWay) {
      rt.orchestration.setLanding(runId, null);
    } else {
      rt.orchestration.setLanding(runId, { state: result.state, files: result.files, text: result.text, ...(result.tried?.length ? { tried: result.tried } : {}) });
    }
    return result;
  } catch (error) {
    rt.orchestration.setLanding(runId, { state: 'blocked', files: [], text: 'Something went wrong adding it. Try again.' });
    throw error;
  } finally {
    rt.orchestrator.landing.delete(runId);
  }
}
