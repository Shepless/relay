import type { FullRuns } from '../checks/FullRuns';
import type { PipelineDeps } from '../core/pipelineTypes';
import type { GitRunner } from '../git/Git';
import type { SliceRuns } from '../slices/SliceRuns';
import type { RuntimeLog } from '../store/StoreCore';
import { outsideSaid, putRightSaid } from '../../shared/core';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { landOrPutUp } from '../landing/landPipeline';
import { sliceName } from '../landing/landQueue';

/** What the slice pipeline is given: every part a build, a check and a merge reach, and what it tells the records. */
export function pipelineDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; gitRunner: GitRunner }): PipelineDeps {
  const { log, gitRunner } = parts;
  return {
    core: rt.core,
    store: rt.orchestration,
    journal: rt.journal,
    orchestrator: rt.orchestrator,
    sessions: rt.sessions,
    checks: rt.checks,
    changes: rt.changes,
    git: gitRunner,
    worktrees: rt.worktrees,
    newCore: rt.newCore,
    log,
    agents: () => deps.agents?.() ?? [],
    slice: (sliceId) => rt.sliceRecords.byId(sliceId),
    attach: (run) => rt.sliceRecords.attach(run),
    sync: () => rt.sliceRecords.sync(),
    land: (runId) => landOrPutUp(rt, runId),
    folderNotes: (runId, since) =>
      rt.git
        .forRun(runId)
        .filter((action) => action.at >= since && (action.kind === 'outside_changes' || action.kind === 'outside_left' || action.kind === 'folder_put_right'))
        .sort((a, b) => a.at - b.at)
        // (the sentences Relay's notes in the project's chat say them with: `outsideSaid`, `putRightSaid`)
        .map((action) => (action.kind === 'outside_changes' ? outsideSaid({ files: (action.detail ?? '').split('\n').filter(Boolean), commit: action.ref }) : action.kind === 'folder_put_right' ? putRightSaid(action) : `${action.text}.`)),
    usageOut: (sessionId) => rt.limitStops().some((stop) => stop.sessions.includes(sessionId)),
    saidDoesNow: (sliceId, text) => rt.sliceRecords.saidDoesNow(sliceId, text),
    putBack: (sliceId) => rt.sliceRecords.putBack(sliceId),
    tiered: (runId, tier) => void rt.sliceRecords.tiered(runId, tier),
    planOf: (cwd, specPath) => deps.slicePlan?.(cwd, specPath),
    riskRules: deps.riskRules,
    requiredReviewersFor: deps.requiredReviewersFor,
    routeFor: deps.routeFor && ((agentName, need) => deps.routeFor?.(agentName, need)),
    fallbackFor: (session, tried) => {
      const next = deps.nextRouteFor?.(session, tried);
      if (!next || next.room === false) {
        return undefined;
      }
      const { sameTool: _same, room: _room, ...route } = next;
      return route;
    },
    timing: deps.timing?.pipeline,
    testSlots: deps.testSlots,
    nameOf: (runId) => sliceName(rt, runId),
  };
}

/** What the full test runs are given: their budget, and whether a slice is at work in the project. */
export function fullRunsDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): ConstructorParameters<typeof FullRuns>[0] {
  const { log } = parts;
  return {
    core: rt.core,
    commands: rt.commands,
    consents: rt.consents,
    state: rt.projectState,
    log,
    budgetMinutes: (project) => deps.fullRunBudget?.(project) ?? 3,
    busy: (project) => rt.sliceRecords.list(project).some((record) => ['building', 'checking', 'reviewing', 'merging'].includes(record.state)),
    sliceState: (project, specPath) => rt.sliceRecords.get(project, specPath)?.state,
  };
}

/** What a slice's start is given: the pipeline it begins, the copy it may carry on in, and the new core's hold. */
export function sliceRunsDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): ConstructorParameters<typeof SliceRuns>[0] {
  const { log } = parts;
  return {
    store: rt.orchestration,
    sessions: rt.sessions,
    orchestrator: rt.orchestrator,
    agents: () => deps.agents?.() ?? [],
    log,
    keptCopy: (worktreeId) => rt.worktrees?.get(worktreeId)?.state === 'ready',
    handOver: (worktreeId, runId) => rt.worktrees?.handOver(worktreeId, runId),
    // (the slice's life is the six-state pipeline)
    pipeline: (caller, input) => rt.pipeline.begin(caller, { runId: input.runId, title: input.title, spec: input.spec, builder: input.builder, reviewers: input.reviewers, lanes: input.lanes, specPath: input.specPath }),
    planOf: (cwd, specPath) => deps.slicePlan?.(cwd, specPath),
    // (no baseline, no builds: the new core's rule 4)
    held: (cwd, specPath) => rt.newCore.holds(cwd, specPath),
  };
}
