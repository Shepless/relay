import type { Session } from '../../shared/contracts/journal';
import type { Run } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { Orchestrator } from '../orchestration/Orchestrator';
import type { SessionManager } from '../sessions/SessionManager';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type Outcome, type RuntimeLog } from '../store/StoreCore';

/**
 * Slice runs (brief, section 10.4): starting a roadmap slice opens a coordinator's chat, creates a
 * run for the slice's spec (which gets its own worktree when its first worker starts), and sends
 * the kickoff. A slice that was tried before is started with a pointer to what happened last time.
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
    if (loop?.receiptPath) {
      lines.push(`Its receipt: ${loop.receiptPath}`);
    }
    if (check && check.state !== 'passed') {
      const counts = check.failCount !== null ? `, ${check.failCount} failed${check.passCount !== null ? ` and ${check.passCount} passed` : ''}` : '';
      lines.push(`Its last project check ${check.state === 'failed' ? 'failed' : `was ${check.state}`}: \`${check.command}\` (exit code ${check.exitCode ?? 'none'}${counts}).`);
    }
    lines.push('Read the receipt before starting, and do not repeat what failed.');
    return { run: earlier, lines };
  }

  async start(input: { specPath: string; cwd: string; agentName: string }): Promise<Outcome<{ session: Session; runId: string }>> {
    const agent = this.deps.agents().find((candidate) => candidate.name === input.agentName);
    if (!agent) {
      return refuse('not_found', `there is no agent named ${input.agentName}`);
    }
    // Looked up before this run exists, so it is never its own "earlier run"
    const previous = this.previousFailure(input.specPath);
    const opened = await this.deps.sessions.open({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: input.cwd });
    if (!opened.ok) {
      return opened;
    }
    const created = this.deps.orchestrator.runCreate(opened.value.id, { objective: `Build the slice ${input.specPath}`, specPath: input.specPath });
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
    const kickoff = [
      `Build the roadmap slice specified in ${input.specPath}.`,
      `Read the spec first. A run for it already exists (run: ${runId}); do not create another. Give the build to a builder and its review to the reviewers with review_loop_start (runId ${runId}); the run works in a git worktree of its own, so nothing here is disturbed.`,
      // (what happens after the reviewers approve is Relay's: nothing asked for afterwards can hold a merge back)
      'Name EVERY agent whose judgement the slice needs as a reviewer in that one review_loop_start: the reviewer, and for anything a user sees on screen the UI designer too. The moment those reviewers approve, Relay merges the slice by itself. So do not start an audit, a browser check or any other check of your own after it: it would only hold the merge up, and if it says changes are needed Relay does not merge the slice until they are made on this same run. If something must be checked, it is a reviewer of the loop.',
      ...(kept ? ['', `The last build of this slice (${previous?.run.id}) was stopped part-way, by the owner or by Relay restarting. Its work so far is kept, and this run works in the same copy: carry on from what is there, do not start again.`] : previous ? ['', ...previous.lines] : []),
    ].join('\n');
    this.deps.sessions.send(opened.value.id, { source: 'system', text: kickoff, from: 'Relay' });
    this.deps.log.info('slice.started', { runId, restart: !!previous });
    return ok({ session: opened.value, runId });
  }
}
