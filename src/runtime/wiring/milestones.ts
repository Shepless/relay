import { NodeGitRunner } from '../git/Git';
import { commitLineOf, rewordAsk } from '../replyParsing';
import type { MilestonesDeps } from '../slices/Milestones';
import type { RuntimeLog } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { prepareCopy } from '../landing/landCore';
import { inTurn } from '../landing/landQueue';
import { builderOf, settleClash, repair } from '../landing/settle';

/** The hooks the copies are given: the new core's part in them, git's record, and rewording a refused message. */
export function worktreeHooks(rt: RuntimeHost, worktrees: Worktrees, deps: RuntimeDeps): void {
  worktrees.core = { on: (repoRoot) => rt.newCore.on(repoRoot), mainOf: (repoRoot) => rt.newCore.mainOf(repoRoot), recipeOf: (repoRoot) => rt.newCore.recipeOf(repoRoot), prepare: (repoRoot, copy, checkoutMs) => prepareCopy(rt, repoRoot, copy, checkoutMs), takeSpare: (repoRoot, target, branch, start) => rt.newCore.takeSpare(repoRoot, target, branch, start) };
  worktrees.activity = rt.git;
  // A message of Relay's that the project's own rule refuses: an agent writes one that follows it, in a chat of
  // Relay's own that only looks (it may read the rule), opened for that and closed. Never listed anywhere
  worktrees.reword = async ({ folder, message, refusal }) => {
    const said = await rt.askAside(deps, folder, rewordAsk(message, refusal));
    return said === undefined ? undefined : commitLineOf(said);
  };
}

/** What the milestones are given: merging, checking, settling a clash and repairing their tests. */
export function milestonesDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): MilestonesDeps {
  const { log } = parts;
  return {
    core: rt.core,
    git: deps.git ?? new NodeGitRunner(),
    log,
    worktrees: () => rt.worktrees,
    slices: () => rt.sliceRecords,
    activity: () => rt.git,
    roadmap: (project) => deps.roadmapFor?.(project),
    check: (input) => rt.checks.run({ runId: input.runId, cwd: input.cwd, project: input.project, askSessionId: rt.orchestration.getRun(input.runId)?.coordinatorSessionId ?? '' }),
    // (never while a quiet start holds back what Relay does by itself: its store may be a copy of the owner's)
    autoMerge: () => !rt.quietStart && !rt.held && (deps.autoMerge?.() ?? true),
    // (the merge queue: in the same line as a job's or a slice's work going into the project)
    inLine: (work) => inTurn(rt, { id: `milestone:${++rt.milestoneMerges}`, name: 'a milestone' }, work),
    beforeMerge: async (project, title) => (rt.product.backsUp(project) ? rt.product.backup(project, `before the milestone "${title}" reaches the product`) : null),
    retiring: async (project, key) => {
      const running = rt.product.view(project).run;
      if (running?.target === key && running.state !== 'stopped') {
        await rt.product.stop(project);
      }
    },
    settle: async ({ title, worktreeId, runId, files }) => {
      // (settled by the builder of its last slice, as a job of its own in that slice's chat, working in the milestone's worktree)
      const last = rt.orchestration.getRun(runId);
      const builder = builderOf(rt, runId);
      const created = last && builder ? rt.orchestrator.runCreate(last.coordinatorSessionId, { objective: `Merge the milestone ${title}` }) : undefined;
      const run = created?.ok ? rt.orchestration.getRun(created.value.runId as string) : undefined;
      if (!run || !builder) {
        return false;
      }
      rt.orchestration.setRunWorktree(run.id, worktreeId);
      try {
        return await settleClash(rt, { run, worktreeId, agent: builder, what: `the milestone ${title}`, files });
      } finally {
        rt.orchestration.setRunState(run.id, 'completed');
      }
    },
    repair: async ({ title, worktreeId, runId, command, output }) => {
      // (by the builder of its last slice, as a job of its own in that slice's chat, working in the milestone's worktree)
      const last = rt.orchestration.getRun(runId);
      const builder = builderOf(rt, runId);
      const created = last && builder ? rt.orchestrator.runCreate(last.coordinatorSessionId, { objective: `Fix the tests on the milestone ${title}` }) : undefined;
      const run = created?.ok ? rt.orchestration.getRun(created.value.runId as string) : undefined;
      if (!run || !builder) {
        return null;
      }
      rt.orchestration.setRunWorktree(run.id, worktreeId);
      try {
        const said = await repair(rt, { run, agent: builder, what: `the whole milestone ${title}`, command, output });
        return said === null ? null : { agent: builder, said };
      } finally {
        rt.orchestration.setRunState(run.id, 'completed');
      }
    },
  };
}
