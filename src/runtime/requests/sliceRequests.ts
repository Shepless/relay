import { sliceKnowledge } from '../slices/sliceKnowledge';
import { refuse } from '../store/StoreCore';
import type { Handlers, RuntimeDeps } from '../runtimeTypes';
import type { RuntimeHost } from '../runtimeHost';
import type { RequestParts } from './requestParts';

/** The runtime's answers to slice requests: starting, retrying, stopping and putting back a slice, its records, the milestones and committing the owner's changes first. */
export function sliceRequests(rt: RuntimeHost, _deps: RuntimeDeps, parts: RequestParts) {
  const { startingSlices } = parts;
  return {
  'slice.start': async (params) => {
    // One build of a slice at a time, whichever door it is started from (the Plan tab, the command, an agent)
    const spec = params.specPath.replace(/\\/g, '/');
    if (startingSlices.has(spec) || rt.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === spec)) {
      return refuse('conflict', 'this slice is already being built');
    }
    startingSlices.add(spec);
    try {
      const started = await rt.slices.start(params);
      return started.ok ? { sessionId: started.value.session.id, runId: started.value.runId } : started;
    } finally {
      startingSlices.delete(spec);
    }
  },
  'tests.standing': (params) => rt.fullRuns.standing(params.project),
  'slices.list': (params) => rt.sliceRecords.list(params.project).map((record) => rt.sliceRecords.view(record)),
  'slice.history': (params) => rt.sliceRecords.history(params.project, params.specPath),
  'slice.evidence': (params) => ({ evidence: rt.sliceRecords.evidence(params.project, params.specPath), revisions: rt.sliceRecords.revisions(params.project, params.specPath) }),
  'slice.checks': (params) => rt.sliceRecords.checks(params.project, params.specPath),
  'slice.tasksDone': (params) => rt.sliceRecords.tasksDone(params.project, params.specPath),
  'slice.knowledge': (params) => {
    const specPath = params.specPath.replace(/\\/g, '/');
    // (every build of the slice in this project, oldest first: a build's project is its chat's folder, as its record has it)
    const runs = rt.orchestration
      .listRuns()
      .filter((run) => run.specPath?.replace(/\\/g, '/') === specPath && rt.journal.getSession(run.coordinatorSessionId)?.cwd === params.project)
      .sort((a, b) => a.createdAt - b.createdAt);
    return sliceKnowledge(rt.core, runs, rt.sliceRecords.get(params.project, specPath)?.runId ?? null);
  },
  'slice.retry': (params) => {
    const held = rt.sliceRecords.get(params.project, params.specPath)?.runId;
    // (the new core: tried again from where it is held, by its pipeline; nothing is built again by whoever asked)
    const record = rt.sliceRecords.get(params.project, params.specPath);
    if (record && rt.pipeline.owns(record.id)) {
      // (its pull request was closed without being merged: built again from its plan, on a new job, which puts up a new one)
      if (record.state === 'failed' && held && rt.pullRequests.of(held)?.state === 'closed') {
        rt.orchestration.setRunState(held, 'failed');
        return { did: 'build' as const };
      }
      return { did: rt.pipeline.retry(record.id) ? ('merge' as const) : null };
    }
    const did = rt.sliceRecords.retry(params.project, params.specPath) ?? null;
    // (built again: its last job, failed and left open by its agent in charge, is closed as failed first, as
    // that agent would have, so the new build is not taken for the old one still under way)
    const last = did === 'build' && held ? rt.orchestration.getRun(held) : undefined;
    if (last?.state === 'active' && !rt.activity.busy(last.id) && rt.orchestration.setRunState(last.id, 'failed').ok) {
      rt.core.log.info('run.closed_for_retry', { runId: last.id });
    }
    return { did };
  },
  'milestones.list': (params) =>
    rt.milestones.list(params.project).map((record) => ({
      key: record.key,
      title: record.title,
      branch: record.branch,
      baseBranch: record.baseBranch,
      state: record.state,
      reason: record.reason,
      failure: rt.milestones.failureOf(record),
      mergeCommit: record.mergeCommit,
      mergedAt: record.mergedAt,
      path: (record.worktreeId && rt.worktrees?.get(record.worktreeId)?.path) || null,
    })),
  'failure.settle': async (params) => {
    if (params.action === 'switch') {
      return { problem: params.key ? await rt.milestones.switchBack(params.project, params.key) : 'Only a milestone waits on a branch.' };
    }
    // (allowed for the project, as if the owner had answered "always" on the card; then tried again by itself)
    if (!rt.checks.allow(params.project)) {
      return { problem: 'This project has no tests set for Relay to run.' };
    }
    // (a slice is tried again by whoever asked, as its Retry is: built again, or merged again)
    if (params.key) {
      await rt.milestones.retry(params.project, params.key);
    }
    return { problem: null };
  },
  'milestone.retry': async (params) => ({ retried: await rt.milestones.retry(params.project, params.key) }),
  // (the owner stops a build: its agents are stopped, and it is recorded as stopped with its work kept, not failed)
  'slice.stop': async (params) => {
    const record = rt.sliceRecords.get(params.project, params.specPath);
    const core = record && rt.pipeline.owns(record.id) ? rt.pipeline.stop_(record.id) : undefined;
    const stopping = core ?? rt.sliceRecords.stopBuild(params.project, params.specPath);
    if ('problem' in stopping) {
      return { problem: stopping.problem };
    }
    const stopped = await rt.orchestrator.stopRun(stopping.runId);
    rt.sliceRecords.sync();
    // (what its agents left running in its copy's own containers is stopped with them)
    for (const worktree of rt.worktrees?.list().filter((one) => one.runId === stopping.runId && one.state !== 'removed') ?? []) {
      await rt.newCore.containersDown(worktree.path).catch(() => undefined);
    }
    return { problem: stopped.ok ? null : (stopped.detail ?? 'Its build could not be stopped.') };
  },
  // (its builder did not build it, on purpose: the owner's "Put it back to Planned", or an agent's slice_mark not_done)
  'slice.putBack': async (params) => {
    const record = rt.sliceRecords.get(params.project, params.specPath);
    if (!record || !rt.pipeline.owns(record.id)) {
      return { problem: record ? 'It was built before Relay\'s new pipeline, so it cannot be put back to Planned. Build it again, or delete it.' : 'It is not being built: it is Planned already.' };
    }
    const problem = await rt.pipeline.putBack(record.id, params.by);
    return { problem: problem && `${problem.charAt(0).toUpperCase()}${problem.slice(1)}.` };
  },
  'project.commitFirst': async (params) => {
    const problem = await rt.milestones.commitFirst(params.project, params.message);
    if (!problem) {
      // (a slice held because the owner's changes were in the way goes in now, as a milestone did: stage 2, where
      // slices go straight into the project)
      for (const record of rt.sliceRecords.list(params.project).filter((candidate) => candidate.state === 'failed' && candidate.runId && rt.orchestration.landingOf(candidate.runId)?.state === 'in_the_way')) {
        rt.sliceRecords.retry(params.project, record.specPath);
      }
    }
    return { problem };
  },
  } satisfies Partial<Handlers>;
}
