import type { Session } from '../../shared/contracts/journal';
import type { Run } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { Orchestrator } from '../orchestration/Orchestrator';
import type { SessionManager } from '../sessions/SessionManager';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { recordPath } from '../records';
import { ok, refuse, type Outcome, type RuntimeLog } from '../store/StoreCore';

/** What starts a slice's build on the pipeline. */
export interface SliceStartInput {
  /** The run of the caller's the build works in. */
  runId: string;
  title: string;
  /** The whole build task: what to change, where, the limits, and what proves it done. */
  spec: string;
  builder: string;
  reviewers: { agent: string; shard?: string }[];
  /** The paths the build may change; changes elsewhere are listed apart in the receipt. */
  lanes?: string[];
  specPath: string;
}

/**
 * Slice runs (brief, section 10.4; stage 4, D.1): starting a roadmap slice opens the chat of the agent in charge,
 * creates a run for the slice's spec (which gets its own worktree when its first worker starts), and starts the
 * pipeline itself: build, tests, the check sized to the change. Nobody is asked to start it. The agent in charge is
 * told when the slice is done or needs something. A slice that was tried before is built with a pointer to what
 * happened last time.
 */
export class SliceRuns {
  constructor(
    private readonly deps: {
      store: OrchestrationStore;
      sessions: SessionManager;
      orchestrator: Orchestrator;
      agents(): AgentInfo[];
      log: RuntimeLog;
      /** A copy that still holds a stopped build's work, by its id: the next build of the slice carries on in it. */
      keptCopy?(worktreeId: string): boolean;
      /** The copy is handed to the new build's job. */
      handOver?(worktreeId: string, runId: string): void;
      /** Starts the pipeline on the run (Pipeline.begin). */
      pipeline(caller: string, input: SliceStartInput): Outcome<Record<string, unknown>>;
      /** What the slice's plan says of how it is built: the paths it may change, and the reviewers the Lead named in it. */
      planOf?(cwd: string, specPath: string): { title?: string; lanes: string[]; reviewers: string[] } | undefined;
      /** Why a slice of this project does not start, in plain words (the new core: no baseline, no builds); undefined when it may. */
      held?(cwd: string, specPath: string): string | undefined;
    },
  ) {}

  /** What the last run of this spec left behind, when it did not end approved: said in the next kickoff. */
  previousFailure(specPath: string): { run: Run; lines: string[] } | undefined {
    const { store } = this.deps;
    const earlier = store.listRuns().filter((run) => run.specPath === specPath).at(-1);
    if (!earlier) {
      return undefined;
    }
    const loop = store.listLoops(earlier.id).at(-1);
    const check = store.listChecks(earlier.id).at(-1);
    const failed = earlier.state === 'failed' || earlier.state === 'stopped' || (loop !== undefined && loop.state !== 'approved') || (check !== undefined && check.state !== 'passed');
    if (!failed) {
      return undefined;
    }
    const lines = [`An earlier run of this slice (${earlier.id}) did not end approved: the run is ${earlier.state}${loop ? `, its review loop ended ${loop.state}${loop.endedReason ? ` (${loop.endedReason})` : ''} after ${loop.round} round${loop.round === 1 ? '' : 's'}` : ''}.`];

    if (check && check.state !== 'passed') {
      const counts = check.failCount !== null ? `, ${check.failCount} failed${check.passCount !== null ? ` and ${check.passCount} passed` : ''}` : '';
      lines.push(`Its last project check ${check.state === 'failed' ? 'failed' : `was ${check.state}`}: \`${check.command}\` (exit code ${check.exitCode ?? 'none'}${counts}).`);
    }
    lines.push('Do not repeat what failed.');
    return { run: earlier, lines };
  }

  async start(input: { specPath: string; cwd: string; agentName: string }): Promise<Outcome<{ session: Session; runId: string }>> {
    const agent = this.deps.agents().find((candidate) => candidate.name === input.agentName);
    if (!agent) {
      return refuse('not_found', `there is no agent named ${input.agentName}`);
    }
    const held = this.deps.held?.(input.cwd, input.specPath);
    if (held) {
      return refuse('conflict', held);
    }
    // Looked up before this run exists, so it is never its own "earlier run"
    const previous = this.previousFailure(input.specPath);
    const opened = this.deps.sessions.openClosed({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: input.cwd });
    const created = this.deps.orchestrator.runCreate(opened.id, { objective: `Build the slice ${input.specPath}`, specPath: input.specPath });
    if (!created.ok) {
      return created;
    }
    const runId = created.value.runId as string;
    // Stopped by the owner, with its copy still there: this build carries on in that copy, from the work it holds
    const kept = previous?.run.state === 'stopped' && previous.run.worktreeId && this.deps.keptCopy?.(previous.run.worktreeId) ? previous.run.worktreeId : undefined;
    if (kept) {
      this.deps.store.setRunWorktree(runId, kept);
      this.deps.handOver?.(kept, runId);
    }
    // The pipeline, started by Relay (D.1): the Coder builds, Relay runs the tests, the check is sized to the change.
    // The reviewers the Lead named in the plan are added to whoever the size asks for
    const plan = this.deps.planOf?.(input.cwd, input.specPath);
    const builder = this.deps.agents().some((candidate) => candidate.name === 'Coder') ? 'Coder' : agent.name;
    const task = [
      // (the plan's real place: its page under Relay's records, outside the copy the builder works in)
      `Build the roadmap slice whose plan is at ${recordPath(input.cwd, input.specPath)}. Read the plan first. You work in a copy of the project of the job's own, so nothing else is disturbed.`,
      ...(kept ? ['', `The last build of this slice (${previous?.run.id}) was stopped part-way, by the owner or by Relay restarting. Its work so far is kept, and this build works in the same copy: carry on from what is there, do not start again.`] : previous ? ['', ...previous.lines] : []),
    ].join('\n');
    const started = this.deps.pipeline(opened.id, { runId, title: plan?.title || titleOf(input.specPath), spec: task, builder, reviewers: (plan?.reviewers ?? []).map((reviewer) => ({ agent: reviewer })), lanes: plan?.lanes.length ? plan.lanes : undefined, specPath: input.specPath });
    if (!started.ok) {
      // (nothing was built: the job is closed, so the slice says why instead of waiting on it)
      this.deps.store.setRunState(runId, 'failed');
      return started;
    }
    this.deps.log.info('slice.started', { runId, restart: !!previous });
    return ok({ session: opened, runId });
  }
}

/** A slice's build is named after its plan file ("tags" for .relay/milestones/m2/01-tags.md), as its job is. */
const titleOf = (specPath: string) => specPath.replace(/\\/g, '/').split('/').pop()?.replace(/\.md$/, '') ?? specPath;
