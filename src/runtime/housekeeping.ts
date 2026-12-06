import type { Session } from '../shared/contracts/journal';
import { titleFrom } from '../shared/title';
import { DISPATCH_TRANSITIONS, isTerminal } from './store/transitions';
import { movePayloads, reclaimSpace, sweepBlobs } from './store/payloadMove';
import type { RuntimeHost } from './runtimeHost';

/** Something changed in a project's `.relay/`: it is kept committed a moment after things settle. */
export function relayTouched(rt: RuntimeHost): void {
  clearTimeout(rt.relaySoon);
  rt.relaySoon = setTimeout(() => ((rt.relaySoon = undefined), void rt.keepRelayFolder().catch(() => undefined)), 3000);
  rt.relaySoon.unref?.();
}

/**
 * Relay's folder is kept in one place (see `Worktrees.keepRelay` and `relayFrom`): what was changed in it in a
 * job's copy goes to the project's own once nothing is at work in that job, and each project's is then committed
 * by itself. Not while work is being merged into a project, and not while a chat is at work in its folder (what
 * it writes is half written): it is done a moment after, when things move again.
 */
export async function keepRelayFolder(rt: RuntimeHost): Promise<void> {
  // (never in a store of another Relay home's: its projects and copies are that Relay's to commit in)
  if (!rt.worktrees || rt.sessions.closing || rt.othersStore) {
    return;
  }
  const projects = new Set([...rt.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project), ...rt.openProjects()]);
  for (const worktree of rt.worktrees.list()) {
    // (and never in another Relay's copy, whatever store records it)
    if (worktree.state !== 'ready' || !rt.worktrees.ours(worktree)) {
      continue;
    }
    projects.add(worktree.repoRoot);
    const run = worktree.runId ? rt.orchestration.getRun(worktree.runId) : undefined;
    if (run && (rt.activity.busy(run.id) || rt.chatBusy(run.coordinatorSessionId))) {
      continue;
    }
    await rt.worktrees.relayFrom(worktree.id).catch(() => undefined);
  }
  for (const project of projects) {
    if (rt.orchestrator.landing.size || rt.milestones.list(project).some((milestone) => milestone.state === 'merging')) {
      continue;
    }
    if (rt.journal.listSessions().some((session) => session.cwd === project && (session.state === 'working' || session.state === 'starting'))) {
      continue;
    }
    await rt.worktrees.keepRelay(project).catch(() => false);
  }
}

/**
 * Jobs that are over, closed: in a chat marked done (one chat, or every one when none is named), with
 * nothing at work in them and no work in their own copy still to add. A job whose work was added is
 * closed when that happens (see land).
 */
export function closeFinishedJobs(rt: RuntimeHost, sessionId?: string): number {
  let closed = 0;
  for (const run of rt.orchestration.listRuns().filter((candidate) => candidate.state === 'active' && (!sessionId || candidate.coordinatorSessionId === sessionId))) {
    const chat = rt.journal.getSession(run.coordinatorSessionId);
    if (chat?.doneAt && !rt.activity.busy(run.id) && !rt.holdsWork(run.id) && rt.orchestration.setRunState(run.id, 'completed').ok) {
      closed++;
    }
  }
  if (closed) {
    rt.core.log.info('runs.closed_finished', { closed });
  }
  return closed;
}

/**
 * Work an older version left in the copy of a plain chat's job, from before everything that changes the project
 * was a slice (docs/plans/relay-app.md, B.5). Each such copy that holds work not in the project becomes a slice in
 * Side Requests, "Bring in: …", a plan for the owner to agree and build like any other: its work is committed on
 * its branch, and the branch is kept (removing the copy would delete it, so the copy stays until the slice has
 * brought it in; Library › Git then tidies it). A copy holding nothing is removed. Either way its job is closed,
 * and a copy brought in is remembered, so nothing is done twice: safe to run at every start. `addSlice` saves the
 * slice as an agent's `slice_save` does (the host's; the engine does not write plans), and says why it could not.
 */
export async function bringInJobCopies(rt: RuntimeHost, addSlice: (repoRoot: string, slice: { title: string; plan: string }) => Promise<{ specPath: string } | { problem: string }>): Promise<number> {
  if (!rt.worktrees) {
    return 0;
  }
  let made = 0;
  // (only this home's copies: another Relay's, in a store copied from it, are never touched)
  for (const copy of rt.worktrees.list().filter((candidate) => rt.worktrees?.ours(candidate))) {
    const run = copy.runId ? rt.orchestration.getRun(copy.runId) : undefined;
    if (copy.state !== 'ready' || copy.kind === 'milestone' || !run || run.specPath || rt.orchestration.landedAt(run.id) !== null || rt.projectState.get(`broughtIn:${copy.id}`)) {
      continue;
    }
    // (a job still at work, carried on after the restart, is left for a later start)
    if (rt.activity.busy(run.id) || rt.chatBusy(run.coordinatorSessionId)) {
      continue;
    }
    const close = () => run.state === 'active' && rt.orchestration.setRunState(run.id, 'completed');
    const left = await rt.worktrees.unmerged(copy.id);
    if (!left) {
      continue;
    }
    if (!left.commits && !left.files.length) {
      if ((await rt.worktrees.remove(copy.id, { byItself: true }).catch(() => undefined))?.ok) {
        close();
        rt.core.log.info('run.job_copy_removed', { runId: run.id, worktreeId: copy.id });
      }
      continue;
    }
    const asked = titleFrom(run.objective, 200);
    // (what it holds uncommitted goes on its branch, so the branch is the whole of its work)
    if (left.files.length && !(await rt.worktrees.commit(copy.id, asked)).ok) {
      rt.core.log.warn('run.job_copy_not_brought_in', { runId: run.id, worktreeId: copy.id, problem: 'its work could not be committed on its branch' });
      continue;
    }
    const saved = await addSlice(copy.repoRoot, {
      title: `Bring in: ${titleFrom(run.objective, 70)}`,
      plan: [
        '## Outcome',
        '',
        `The work of the earlier chat job "${asked}", kept on the branch \`${copy.branch}\`, is in the project.`,
        '',
        '## Acceptance',
        '',
        "- [ ] The project's tests pass with this change (proof: tests)",
        '',
        '## Tasks',
        '',
        `- [ ] Merge the branch \`${copy.branch}\` into this slice's copy and settle any clash; change nothing else.`,
      ].join('\n'),
    }).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
    if ('problem' in saved) {
      // (tried again at the next start)
      rt.core.log.warn('run.job_copy_not_brought_in', { runId: run.id, worktreeId: copy.id, problem: saved.problem });
      continue;
    }
    rt.projectState.set(`broughtIn:${copy.id}`, { specPath: saved.specPath, branch: copy.branch });
    close();
    made++;
    rt.core.log.info('run.job_copy_brought_in', { runId: run.id, worktreeId: copy.id, branch: copy.branch, specPath: saved.specPath });
  }
  return made;
}

/**
 * Closes idle chats to free their AI tools' memory: which, by the one rule in `sessions/idle.ts`. Never a chat in
 * the middle of work: one in charge of a job that is still open (its helpers report to it), or a helper still on
 * its task. A helper whose job is over is closed. Called every minute by the app's engine.
 */
export async function trimIdle(rt: RuntimeHost, policy: { keep?: number; maxIdleMs?: number } = {}): Promise<string[]> {
  const active = rt.orchestration.listRuns().filter((run) => run.state === 'active');
  const inCharge = new Set(active.map((run) => run.coordinatorSessionId));
  const onTask = new Set<string>();
  for (const run of active) {
    for (const dispatch of rt.orchestration.listRunDispatches(run.id)) {
      if (dispatch.sessionId && !isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
        onTask.add(dispatch.sessionId);
      }
    }
  }
  return rt.retired(await rt.sessions.trimIdle({ ...policy, ...trimRules(rt, inCharge, onTask) }));
}

/** What the trim spares, keeps out of the count and takes as finished: one place, for the trim and for `warmChats`. */
export function trimRules(rt: RuntimeHost, inCharge: ReadonlySet<string>, onTask: ReadonlySet<string>) {
  return {
    spare: (session: Session) => inCharge.has(session.id) || onTask.has(session.id),
    // (the project's own chat is not one of the five: it is closed only for sitting idle, and a message starts it again)
    kept: (session: Session) => rt.projectChats.is(session.id),
    // (a helper whose step has ended is finished: a reviewer that gave its verdict is not kept warm while the job
    // goes on. Asked again, as a round 2 asks its reviewers, it is started again from its chat)
    finished: (session: Session) => !!session.parentSessionId && !onTask.has(session.id),
  };
}

/**
 * The chats this engine keeps warm after its own trim, for the app's one limit (`warmToClose` in src/app/warmChats.ts):
 * idle, open, not spared, not the project's own chat.
 */
export function warmChats(rt: RuntimeHost): { id: string; lastActivity: number }[] {
  const active = rt.orchestration.listRuns().filter((run) => run.state === 'active');
  const inCharge = new Set(active.map((run) => run.coordinatorSessionId));
  const onTask = new Set(active.flatMap((run) => rt.orchestration.listRunDispatches(run.id).filter((dispatch) => dispatch.sessionId && !isTerminal(DISPATCH_TRANSITIONS, dispatch.state)).map((dispatch) => dispatch.sessionId as string)));
  return rt.sessions
    .idleChats(trimRules(rt, inCharge, onTask))
    .filter((chat) => !chat.kept && !chat.finished)
    .map((chat) => ({ id: chat.id, lastActivity: chat.lastActivity }));
}

/** A helper's copy of the project goes when its chat is retired for sitting idle; it is made again at its next start. */
export async function retired(rt: RuntimeHost, ids: string[]): Promise<string[]> {
  await Promise.all(ids.map((id) => ((session) => (session?.parentSessionId ? rt.lookCopies.remove(session).catch(() => undefined) : undefined))(rt.journal.getSession(id))));
  return ids;
}

/**
 * Removes the copies of the project that finished jobs left behind (the Health page's `leftover_copy`; about 380 MB of
 * copies from versions before 2.0 on the owner's machine): a copy that is ready, whose job ended over an hour ago, and
 * that no slice's record and no milestone stands for. A copy a record stands for (a slice stopped with its work kept,
 * one held with its work to merge) is never touched. Once, a while after start. Returns the copies removed.
 */
export async function removeLeftoverCopies(rt: RuntimeHost): Promise<string[]> {
  if (!rt.worktrees) {
    return [];
  }
  const now = rt.now();
  const owned = new Set([...rt.core.all<{ runId: string | null }>('SELECT run_id AS runId FROM slices').map((row) => row.runId), ...rt.core.all<{ worktreeId: string | null }>('SELECT worktree_id AS worktreeId FROM milestones').map((row) => row.worktreeId)].filter((id): id is string => !!id));
  const removed: string[] = [];
  for (const copy of rt.worktrees.list().filter((candidate) => candidate.state === 'ready' && rt.worktrees?.ours(candidate))) {
    const run = copy.runId ? rt.orchestration.getRun(copy.runId) : undefined;
    if (!run || run.state === 'active' || now - run.updatedAt < 60 * 60_000 || owned.has(run.id) || owned.has(copy.id) || rt.activity.busy(run.id)) {
      continue;
    }
    const gone = await rt.worktrees.remove(copy.id, { discard: true, byItself: true }).catch(() => undefined);
    if (gone?.ok) {
      removed.push(copy.id);
    }
  }
  if (removed.length) {
    rt.core.log.info('worktrees.leftovers_removed', { count: removed.length });
  }
  return removed;
}

/**
 * Big payloads out of the chat rows (docs/plans/performance.md, "Owner's morning", item 6), once the engine has
 * started: the rows written before are moved, a batch at a time with the engine free between (`movePayloads`); the
 * files no row names any more are removed (`sweepBlobs`); and the room is given back once, at a quiet moment
 * (`reclaimSpace`: nothing written for `storeQuietMs` and no chat at work). Each start; a move cut short carries on.
 */
export async function tidyPayloads(rt: RuntimeHost): Promise<{ moved: number; swept: number; reclaimed: 'incremental' | 'vacuumed' | 'none' | 'stopped' }> {
  rt.orchestration.pruneExitedProcesses(rt.core.clock.now() - 7 * 24 * 60 * 60_000);
  const blobs = rt.journal.blobs;
  if (!blobs) {
    return { moved: 0, swept: 0, reclaimed: 'none' };
  }
  const stopped = () => rt.stopping;
  const move = await movePayloads({ core: rt.core, blobs, stopped });
  if (!move.done) {
    return { moved: move.moved, swept: 0, reclaimed: 'stopped' };
  }
  // (files are dated by the disk: real time, not the engine's clock)
  const swept = await sweepBlobs({ core: rt.core, blobs, stopped, now: Date.now() });
  if (move.moved || swept) {
    rt.core.log.info('store.payloads_moved', { rows: move.moved, files: move.files, swept });
  }
  // (a quiet moment: nothing written for a while, and no chat at work; looked for until there is one)
  let written = Date.now();
  const unwatch = rt.core.onChange(() => (written = Date.now()));
  try {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(10, Math.min(rt.storeQuietMs, 5_000))).unref?.());
      if (rt.stopping) {
        return { moved: move.moved, swept, reclaimed: 'stopped' };
      }
      if (Date.now() - written >= rt.storeQuietMs && rt.journal.countWorking() === 0) {
        break;
      }
    }
  } finally {
    unwatch();
  }
  const started = Date.now();
  const reclaimed = reclaimSpace(rt.core);
  if (reclaimed !== 'none') {
    rt.core.log.info('store.space_reclaimed', { how: reclaimed, ms: Date.now() - started });
  }
  return { moved: move.moved, swept, reclaimed };
}

/** Whether a chat, or any agent it handed work to, is still working. */
export function chatBusy(rt: RuntimeHost, sessionId: string): boolean {
  const row = rt.core.get<{ busy: number }>(
    `WITH RECURSIVE tree(id, depth) AS (
       SELECT id, 0 FROM sessions WHERE id = ? AND internal = 0
       UNION ALL
       SELECT s.id, t.depth + 1 FROM sessions s JOIN tree t ON s.parent_session_id = t.id WHERE t.depth < 12 AND s.internal = 0
     )
     SELECT 1 AS busy FROM sessions WHERE id IN (SELECT id FROM tree) AND state IN ('working', 'starting') LIMIT 1`,
    sessionId,
  );
  return !!row;
}
