import type { Dispatch } from '../shared/contracts/orchestration';
import type { JournalStore } from './store/JournalStore';
import type { OrchestrationStore } from './store/OrchestrationStore';
import { DISPATCH_TRANSITIONS, isTerminal } from './store/transitions';

/** A go at a task with an agent at it right now: being started, working, or being stopped. */
export const isWorking = (dispatch: Pick<Dispatch, 'state'>): boolean => dispatch.state === 'starting' || dispatch.state === 'ready' || dispatch.state === 'stopping';

/** A go at a task that has not finished, including one whose fate is unknown after a restart. */
export const isOpen = (dispatch: Pick<Dispatch, 'state'>): boolean => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state);

/**
 * The one answer, everywhere, to "is anything still working on this?": a job, the chat in charge of
 * it, a slice being built. The Plan, the engine (adding work to the project, carrying on after a
 * restart), the health check and the Dashboard all ask here, so they cannot disagree.
 */
export class Activity {
  constructor(private readonly store: OrchestrationStore, private readonly journal: JournalStore) {}

  /**
   * Set by the runtime for the new core: for a job whose slice is moved by the pipeline, whether Relay is at work on
   * it (also while no agent is: its tests run, it is being merged, it waits for the baseline) or it rests (held for
   * the owner, stopped, merged). Undefined for any other job.
   */
  core: ((runId: string) => boolean | undefined) | undefined;

  /** The goes at tasks in a job that an agent is at right now. */
  working(runId: string): Dispatch[] {
    return this.store.listRunDispatches(runId).filter(isWorking);
  }

  /** A build, check and review of the job is under way (one cut off by a restart can be left out). */
  building(runId: string, except: ReadonlySet<string> = new Set()): boolean {
    return this.core?.(runId) === true || this.store.listLoops(runId).some((loop) => loop.state === 'running' && !except.has(loop.id));
  }

  /** The job's tests are running. */
  testing(runId: string): boolean {
    return this.store.listChecks(runId).some((check) => check.state === 'running');
  }

  /** Something is at work in the job: a build under way, an agent at a task, or its tests running. */
  busy(runId: string, except: ReadonlySet<string> = new Set()): boolean {
    return this.building(runId, except) || this.working(runId).length > 0 || this.testing(runId);
  }

  /** A chat is in charge of a job that something is at work in. */
  inCharge(sessionId: string): boolean {
    return this.store.listRuns().some((run) => run.coordinatorSessionId === sessionId && run.state === 'active' && this.busy(run.id));
  }

  /**
   * The slices being built now: a job for the spec in which a build is under way or an agent is at a
   * task; whose chat is working or asked the user something; or that is getting going (no build started
   * yet, in a chat still open). Reviewers reading a spec before it is built are not building it.
   */
  buildingSpecs(): { specPath: string; runId: string; sessionId: string }[] {
    return this.store
      .listRuns()
      .filter((run) => run.state === 'active' && run.specPath)
      .filter((run) => {
        const core = this.core?.(run.id);
        if (core !== undefined) {
          return core;
        }
        const loops = this.store.listLoops(run.id);
        if (loops.length && loops.every((loop) => loop.kind === 'spec_signoff')) {
          return false;
        }
        const chat = this.journal.getSession(run.coordinatorSessionId);
        return (
          this.building(run.id) ||
          this.working(run.id).some((dispatch) => dispatch.state !== 'stopping') ||
          ['working', 'starting', 'needs_user'].includes(chat?.state ?? '') ||
          // (getting going: a chat still open, not one a quit or crash cut off and that was not carried on. Such a
          // slice's record says it failed; it is not also "being built")
          (!loops.some((loop) => loop.kind !== 'spec_signoff') && !!chat && !chat.doneAt && chat.state !== 'stopped' && chat.state !== 'failed' && chat.state !== 'interrupted')
        );
      })
      .map((run) => ({ specPath: run.specPath as string, runId: run.id, sessionId: run.coordinatorSessionId }));
  }
}
