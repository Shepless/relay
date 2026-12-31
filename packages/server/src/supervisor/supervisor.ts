import { engineToServer, type EngineToServer, type ServerToEngine, type Subscription } from '@relay-v3/contract';
import type { ActiveEngines, Catalog, SecretsSnapshot } from '../control/engines';
import { EngineLink, pushSnapshots, type BridgeOptions, type EngineChild } from './ipc-bridge';
import { EngineLifecycles, type EngineState } from './lifecycle';

/** How long an engine with nothing holding it stays up before it hibernates. */
const DEFAULT_IDLE_MS = 15 * 60_000;
/** How long a draining engine may take to exit before it is killed. */
const DRAIN_GRACE_MS = 30_000;
/** How long an exited engine's channel may take to hand over what it still holds. The exit closes the far end, so this is only a bound. */
const LAST_REPORTS_MS = 5_000;
/** Exponential backoff bounds for restarting an unexpectedly crashed engine with active work. */
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_CRASH_RESTARTS = 5;
const STABLE_MS = 60_000;

interface SupervisorOptions extends BridgeOptions {
  /** Starts `project`'s engine: `relay-engine` forked with an IPC channel. */
  readonly spawn: (project: { id: string; path: string }) => EngineChild;
  /** The host's model catalog, sent with the workflows on wake. */
  readonly catalog: () => Catalog;
  /** The host's subscriptions as engines launch them, sent with the quota on wake. */
  readonly subscriptions: () => Subscription[];
  /** The host's decrypted subscription secrets, sent before quota on wake. */
  readonly secrets?: () => SecretsSnapshot;
  readonly idleMs?: number;
}

type DueHint = Parameters<BridgeOptions['store']['triggerHints']['claim']>[0];

interface Running {
  readonly child: EngineChild;
  readonly link: EngineLink;
  readonly exited: Promise<void>;
  readonly markExited: () => void;
  intentionalStop?: boolean;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  drainTimer?: ReturnType<typeof setTimeout>;
  stableTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Runs each project's engine only while something needs it. A caller `hold`s a project (waking its engine, one
 * spawn however many ask at once) and releases it when done; the engine's own concurrency leases hold it too. Once
 * nothing has held it for the idle window, it drains (the engine flushes its records, runs its bounded maintenance
 * and sends a final summary) and exits. An engine that dies gives back its leases and is `cold` again, ready to wake.
 */
export class EngineSupervisor implements ActiveEngines {
  private readonly lifecycle = new EngineLifecycles();
  private readonly running = new Map<string, Running>();
  private readonly holds = new Map<string, number>();
  private readonly syncNudges = new Map<string, Promise<void>>();
  /** Projects whose engine is kept stopped while work on its files runs (`whileStopped`); a wake waits for it. */
  private readonly barriers = new Map<string, Promise<void>>();
  /** Consecutive unexpected crash count per project, cleared once an engine stays active for `STABLE_MS` or is stopped intentionally. */
  private readonly crashes = new Map<string, number>();
  /** Pending bounded-backoff restart timers after unexpected crashes. */
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Set by `shutdown`: no engine starts after it. */
  private stopping = false;

  constructor(private readonly options: SupervisorOptions) {}

  state(projectId: string): EngineState {
    return this.lifecycle.state(projectId);
  }

  active(): readonly string[] {
    return this.lifecycle.inState('active');
  }

  send(projectId: string, message: ServerToEngine): boolean {
    return this.running.get(projectId)?.link.send(message) ?? false;
  }

  /** Resolves once the project's engine is active. */
  wake(projectId: string): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('The server is shutting down'));
    this.clearRestart(projectId);
    return this.lifecycle.wake(projectId, () => this.start(projectId));
  }

  /** Allow one recovery without a work summary. Never bypass an active project's backoff or retry cap. */
  async wakeDue(hint: DueHint): Promise<boolean> {
    if (this.crashes.has(hint.projectId)) return false;
    return this.startDue(hint);
  }

  private async startDue(hint: DueHint): Promise<boolean> {
    const { projectId } = hint;
    if (this.stopping || this.barriers.has(projectId) || this.state(projectId) !== 'cold') return false;
    const generation = this.options.store.triggerHints.claim(hint, Date.now());
    if (generation === undefined) {
      this.crashes.delete(projectId);
      return false;
    }
    await this.lifecycle.wake(projectId, () => this.start(projectId, { hint, generation }));
    return true;
  }

  /** Wakes the project's engine and tells it to settle its pull requests; nudges arriving while it wakes are sent once. */
  nudgePullRequestSync(projectId: string): Promise<void> {
    const waiting = this.syncNudges.get(projectId);
    if (waiting) return waiting;
    const nudge = this.wake(projectId).then(() => void this.send(projectId, { type: 'github.syncPullRequests' }))
      .catch((error) => console.error(`relay-server: could not nudge pull request sync of ${projectId}:`, error))
      .finally(() => this.syncNudges.delete(projectId));
    this.syncNudges.set(projectId, nudge);
    return nudge;
  }

  /** Keeps the project's engine awake, waking it, until the returned release is called (once is enough). */
  async hold(projectId: string): Promise<() => void> {
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const left = (this.holds.get(projectId) ?? 1) - 1;
      if (left > 0) this.holds.set(projectId, left);
      else this.holds.delete(projectId);
      this.checkIdle(projectId);
    };
    this.holds.set(projectId, (this.holds.get(projectId) ?? 0) + 1);
    this.checkIdle(projectId);
    try {
      await this.wake(projectId);
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  /** Stops the project's engine, draining an active one; resolves once it has exited. Something holding it wakes it again. */
  stop(projectId: string): Promise<void> {
    return this.drain(projectId, { type: 'lifecycle.drain', reason: 'restart' });
  }

  /** Stops the project's engine and resolves once a fresh one is active. Concurrent restarts share one wake. */
  async restart(projectId: string): Promise<void> {
    await this.stop(projectId);
    await this.wake(projectId);
  }

  /**
   * Stops the project's engine and keeps it stopped while `work` runs (a wake meanwhile waits), so the engine never
   * sees its files half-changed. Calls on one project run one at a time, in the order they were made.
   */
  async whileStopped<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.barriers.get(projectId);
    let lift = (): void => undefined;
    const barrier = new Promise<void>((done) => (lift = done));
    // chained before any await, so no two waiting callers can follow the same barrier
    this.barriers.set(projectId, barrier);
    await previous;
    try {
      await this.stop(projectId);
      return await work();
    } finally {
      // a later caller's barrier stays in place
      if (this.barriers.get(projectId) === barrier) this.barriers.delete(projectId);
      lift();
    }
  }

  /** The server is stopping: every engine is asked to shut down, and this resolves once all have exited. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
    this.crashes.clear();
    await Promise.all([...this.running.keys()].map((projectId) => this.drain(projectId, { type: 'lifecycle.shutdown' })));
  }

  private start(projectId: string, claimed?: { hint: DueHint; generation: number }): Promise<void> {
    const barrier = this.barriers.get(projectId);
    if (barrier) return barrier.then(() => this.start(projectId, claimed));
    // a wake that waited out a drain or a barrier can reach here after `shutdown` began
    if (this.stopping) return Promise.reject(new Error('The server is shutting down'));
    const project = this.options.store.projects.get(projectId);
    if (!project) return Promise.reject(new Error(`No project ${projectId}`));
    const hints = this.options.store.triggerHints;
    const generation = claimed?.generation ?? hints.starting(projectId, Date.now());
    const retryStart = () => this.scheduleRestart(projectId, claimed && { ...claimed.hint, generation });
    let child: EngineChild;
    try {
      child = this.options.spawn(project);
    } catch (error) {
      retryStart();
      throw error;
    }
    return new Promise((resolve, reject) => {
      let markExited = (): void => undefined;
      const exited = new Promise<void>((done) => (markExited = done));
      let finalHint: Extract<EngineToServer, { type: 'sync.triggers' }> | undefined;
      const link = new EngineLink(projectId, child, {
        ...this.options,
        route: (id, message) => {
          if (message.type === 'sync.triggers' && this.state(id) === 'draining') finalHint = message;
          this.options.route(id, message);
        },
      }, {
        ready: () => {
          if (this.running.get(projectId) !== run || this.state(projectId) !== 'starting') return;
          // pushed and made active in one step, so no mutation between them goes unsent
          try {
            pushSnapshots(this.options.store, this.options.catalog(), this.options.subscriptions, this.options.secrets?.() ?? {}, projectId, (message) => void link.send(message), this.options.maxParallelSlices?.());
          } catch (error) {
            this.stopped(projectId, run);
            child.kill();
            if (!run.intentionalStop) retryStart();
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          this.lifecycle.move(projectId, 'active');
          this.trackRecovery(projectId, run, claimed?.hint);
          this.checkIdle(projectId);
          resolve();
        },
        leasesChanged: () => this.checkIdle(projectId),
      });
      const run: Running = { child, link, exited, markExited };
      this.running.set(projectId, run);
      // The bridge consumes drained. Only pair it with a validated schedule from this child's drain.
      child.on('message', (raw) => {
        if (!finalHint || this.running.get(projectId) !== run || this.state(projectId) !== 'draining') return;
        if (typeof raw !== 'object' || raw === null || !('type' in raw) || raw.type !== 'lifecycle.drained') return;
        try {
          engineToServer.parse(raw);
          hints.drained(projectId, generation, finalHint);
          finalHint = undefined;
          this.crashes.delete(projectId);
        } catch (error) {
          console.error(`relay-server: could not record the final schedule of ${projectId}:`, error);
        }
      });
      child.on('exit', () => {
        if (this.running.get(projectId) !== run) return;
        if (this.state(projectId) === 'draining' && child.channel) {
          this.awaitLastReports(projectId, run);
          return;
        }
        const starting = this.state(projectId) === 'starting';
        const unexpected = !this.stopping && !this.barriers.has(projectId) && !run.intentionalStop && this.state(projectId) !== 'draining';
        this.stopped(projectId, run);
        reject(new Error(`The engine of ${project.name} exited before it was ready`));
        if (!unexpected) return;
        this.markInboxStale(projectId);
        if (starting) retryStart();
        else this.scheduleRestart(projectId);
      });
      child.on('error', (error) => {
        console.error(`relay-server: the engine of ${project.name} failed:`, error);
        if (this.running.get(projectId) !== run || this.state(projectId) !== 'starting') return;
        this.stopped(projectId, run);
        child.kill();
        if (!run.intentionalStop) retryStart();
        reject(error);
      });
    });
  }

  private trackRecovery(projectId: string, run: Running, hint?: DueHint): void {
    // A recovered idle engine gets one ready run, even if its drain acknowledgement is lost.
    if (hint && hint.generation !== null && !this.crashes.has(projectId)) this.crashes.set(projectId, 0);
    if (this.crashes.has(projectId) && this.hasActiveWork(projectId)) {
      run.stableTimer = setTimeout(() => { this.crashes.delete(projectId); }, STABLE_MS);
      run.stableTimer.unref();
    }
  }

  /** Starts the idle window when nothing holds an active engine, and stops it the moment something does. */
  private checkIdle(projectId: string): void {
    const run = this.running.get(projectId);
    if (!run) return;
    const idle = this.state(projectId) === 'active' && !this.holds.has(projectId) && !run.link.holdsLeases();
    if (!idle) {
      clearTimeout(run.idleTimer);
      run.idleTimer = undefined;
      return;
    }
    run.idleTimer ??= setTimeout(() => void this.drain(projectId, { type: 'lifecycle.drain', reason: 'idle' }), this.options.idleMs ?? DEFAULT_IDLE_MS);
  }

  /** Asks an active engine to finish and exit (killing it past the grace), or stops one still starting; resolves at exit. */
  private drain(projectId: string, message: ServerToEngine): Promise<void> {
    this.clearRestart(projectId);
    const run = this.running.get(projectId);
    if (!run) {
      this.crashes.delete(projectId);
      return Promise.resolve();
    }
    run.intentionalStop = true;
    const state = this.state(projectId);
    if (state === 'starting') run.child.kill();
    if (state !== 'active') return run.exited;
    clearTimeout(run.idleTimer);
    this.lifecycle.move(projectId, 'draining');
    // a draining engine takes no new slot: its waiting requests go, and those behind it move up
    this.options.leases.drop(projectId);
    run.drainTimer = setTimeout(() => run.child.kill(), DRAIN_GRACE_MS);
    if (!run.link.send(message)) run.child.kill();
    return run.exited;
  }

  /**
   * A drained engine's last reports (its final Inbox head and summary) can still be queued in the channel when its exit is
   * seen: the run stays current until the channel closes, which Node announces after the last message.
   */
  private awaitLastReports(projectId: string, run: Running): void {
    clearTimeout(run.drainTimer);
    run.child.once('disconnect', () => this.stopped(projectId, run));
    run.drainTimer = setTimeout(() => {
      this.markInboxStale(projectId); // the final head may never have arrived
      this.stopped(projectId, run);
      if (run.child.connected) run.child.disconnect();
    }, LAST_REPORTS_MS);
  }

  /** The process is gone, drained or not: its leases go back and the project is `cold`. Runs once per process. */
  private stopped(projectId: string, run: Running): void {
    if (this.running.get(projectId) !== run) return;
    this.running.delete(projectId);
    clearTimeout(run.idleTimer);
    clearTimeout(run.drainTimer);
    clearTimeout(run.stableTimer);
    run.link.close();
    this.lifecycle.move(projectId, 'cold');
    run.markExited();
  }

  /** An engine that died may not have reported its last changes. */
  private markInboxStale(projectId: string): void {
    try {
      this.options.store.inboxHead.markStale(projectId);
    } catch (error) {
      console.error(`relay-server: could not mark the Inbox of ${projectId} as out of date:`, error);
    }
  }

  private hasActiveWork(projectId: string): boolean {
    const summary = this.options.store.projects.get(projectId)?.summary;
    return summary !== undefined && summary.active + summary.queued + summary.releaseReady > 0;
  }

  private clearRestart(projectId: string): void {
    clearTimeout(this.restartTimers.get(projectId));
    this.restartTimers.delete(projectId);
  }

  /** A failed due start still has work to do even when the last summary was idle. */
  private scheduleRestart(projectId: string, due?: DueHint): void {
    if (this.stopping || this.barriers.has(projectId) || (!due && !this.hasActiveWork(projectId))) return;
    const attempts = (this.crashes.get(projectId) ?? 0) + 1;
    if (attempts > MAX_CRASH_RESTARTS) return;
    this.crashes.set(projectId, attempts);
    const delay = Math.min(BASE_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    this.clearRestart(projectId);
    const timer = setTimeout(() => {
      this.restartTimers.delete(projectId);
      if (this.stopping || this.barriers.has(projectId) || this.state(projectId) !== 'cold') return;
      if (!due && !this.hasActiveWork(projectId)) return;
      const restart = due ? this.startDue(due) : this.wake(projectId);
      void restart.catch((error) => console.error(`relay-server: could not restart ${projectId}:`, error));
    }, delay);
    timer.unref();
    this.restartTimers.set(projectId, timer);
  }
}
