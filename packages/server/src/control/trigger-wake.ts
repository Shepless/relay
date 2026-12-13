import type { EngineToServer, ServerToEngine } from '@relay-v3/contract';
import type { EngineState } from '../supervisor/lifecycle';

type Hints = Extract<EngineToServer, { type: 'sync.triggers' }>;

/** What `TriggerWake` needs of the supervisor. */
interface WakeableEngines {
  state(projectId: string): EngineState;
  wake(projectId: string): Promise<void>;
  send(projectId: string, message: ServerToEngine): void;
}

interface TriggerWakeOptions {
  readonly engines: WakeableEngines;
  /** Whether the project is still registered, so a removed project's hints are dropped. */
  readonly exists: (projectId: string) => boolean;
  readonly now: () => number;
  /** Where hints are kept across a server restart; without it they live in memory only. */
  readonly persistence?: HintPersistence;
}

type Hint = Pick<Hints, 'nextScheduleAt' | 'hasPreviewTrigger'>;

/** What `TriggerWake` needs of the table that keeps hints: it holds only projects that need a wake. */
interface HintPersistence {
  set(projectId: string, hint: Hint): void;
  list(): Map<string, Hint>;
}

/**
 * Wakes hibernated engines for their workflow triggers without ever opening `project.db`: each engine reports when its
 * next schedule comes due and whether a failed preview fires anything (`sync.triggers`), and this keeps only that.
 * A project with neither is not kept at all, so the memory held grows with the projects that have triggers.
 */
export class TriggerWake {
  private readonly hints: Map<string, Hint>;
  /** The sweep under way, so sweeps never overlap. */
  private sweeping: Promise<string[]> | null = null;

  /** Hydrates the hints held before a restart, so a cold project's schedule and failed-preview trigger still fire without waking it to ask. */
  constructor(private readonly options: TriggerWakeOptions) {
    this.hints = options.persistence?.list() ?? new Map();
  }

  /** Records what the engine of `projectId` last said it needs, replacing what it said before. */
  hint(projectId: string, { nextScheduleAt, hasPreviewTrigger }: Hint): void {
    this.keep(projectId, { nextScheduleAt, hasPreviewTrigger });
  }

  /**
   * Wakes each cold project whose schedule has come due; resolves with the projects it woke. A hint buys one attempt:
   * it is cleared before the wake, so a project that cannot start is not woken again every sweep, and the engine that
   * does start reports its next due time afresh.
   */
  sweep(): Promise<string[]> {
    this.sweeping ??= this.wakeDue().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  /**
   * Tells the project's engine its preview turned unhealthy: at once when it runs, else only when it said a failed
   * preview fires a trigger, waking it first, so a project with none stays asleep.
   */
  unhealthy(projectId: string, detail: string): void {
    const { engines, now } = this.options;
    const send = (): void => engines.send(projectId, { type: 'event.internal', event: 'preview_unhealthy', detail, at: now() });
    if (engines.state(projectId) === 'active') return send();
    if (this.hints.get(projectId)?.hasPreviewTrigger !== true) return;
    engines.wake(projectId).then(send, (error: unknown) => {
      console.error(`relay-server: could not wake project ${projectId} for its unhealthy preview:`, error);
    });
  }

  private async wakeDue(): Promise<string[]> {
    const { engines, exists } = this.options;
    const woken: string[] = [];
    for (const [projectId, hint] of [...this.hints]) {
      if (!exists(projectId)) {
        this.hints.delete(projectId);
        continue;
      }
      // an engine that runs fires its own schedule
      if (hint.nextScheduleAt === null || hint.nextScheduleAt > this.options.now() || engines.state(projectId) !== 'cold') continue;
      this.keep(projectId, { ...hint, nextScheduleAt: null });
      woken.push(projectId);
      try {
        await engines.wake(projectId);
      } catch (error) {
        console.error(`relay-server: could not wake project ${projectId} for its due trigger:`, error);
      }
    }
    return woken;
  }

  private keep(projectId: string, hint: Hint): void {
    if (hint.nextScheduleAt === null && !hint.hasPreviewTrigger) this.hints.delete(projectId);
    else this.hints.set(projectId, hint);
    // a project removed since its engine spoke has no row to hang a hint on
    if (this.options.exists(projectId)) this.options.persistence?.set(projectId, hint);
  }
}
