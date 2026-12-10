/** Where a project's engine is: not running, spawned and not yet ready, serving, or finishing before it exits. */
export type EngineState = 'cold' | 'starting' | 'active' | 'draining';

/** The one allowlist of moves; every running state can fall to `cold`, since an engine can die at any point. */
const ALLOWED: Readonly<Record<EngineState, readonly EngineState[]>> = {
  cold: ['starting'],
  starting: ['active', 'cold'],
  active: ['draining', 'cold'],
  draining: ['cold'],
};

/**
 * Every project's engine state. A project not listed is `cold`, so a host with many hibernated projects keeps
 * nothing for them. Waking is single-flight: however many callers ask at once, one start runs and all share it.
 */
export class EngineLifecycles {
  private readonly states = new Map<string, Exclude<EngineState, 'cold'>>();
  private readonly waking = new Map<string, Promise<void>>();
  private readonly coldWaiters = new Map<string, (() => void)[]>();

  state(projectId: string): EngineState {
    return this.states.get(projectId) ?? 'cold';
  }

  /** The projects whose engine is in `state` (never `cold`: those are not kept). */
  inState(state: Exclude<EngineState, 'cold'>): string[] {
    return [...this.states].filter(([, current]) => current === state).map(([projectId]) => projectId);
  }

  move(projectId: string, to: EngineState): void {
    const from = this.state(projectId);
    if (!ALLOWED[from].includes(to)) throw new Error(`The engine of ${projectId} cannot go from ${from} to ${to}`);
    // the wake ends with the start, so a crash straight after it is woken afresh, never answered by the spent wake
    if (from === 'starting') this.waking.delete(projectId);
    if (to !== 'cold') {
      this.states.set(projectId, to);
      return;
    }
    this.states.delete(projectId);
    for (const resume of this.coldWaiters.get(projectId) ?? []) resume();
    this.coldWaiters.delete(projectId);
  }

  /**
   * Resolves once the engine is active. `start` runs at most once per wake, after any drain under way has finished;
   * it must move the engine to `active` itself before it resolves. A failed start leaves the engine `cold`.
   */
  wake(projectId: string, start: () => Promise<void>): Promise<void> {
    if (this.state(projectId) === 'active') return Promise.resolve();
    let pending = this.waking.get(projectId);
    if (!pending) {
      const started: Promise<void> = this.startOnce(projectId, start).finally(() => {
        if (this.waking.get(projectId) === started) this.waking.delete(projectId);
      });
      this.waking.set(projectId, started);
      pending = started;
    }
    return pending;
  }

  private async startOnce(projectId: string, start: () => Promise<void>): Promise<void> {
    if (this.state(projectId) === 'draining') await this.untilCold(projectId);
    this.move(projectId, 'starting');
    try {
      await start();
    } catch (error) {
      if (this.state(projectId) === 'starting') this.move(projectId, 'cold');
      throw error;
    }
  }

  private untilCold(projectId: string): Promise<void> {
    return new Promise((resolve) => this.coldWaiters.set(projectId, [...(this.coldWaiters.get(projectId) ?? []), resolve]));
  }
}
