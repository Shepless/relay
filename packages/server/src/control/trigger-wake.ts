import type { EngineToServer } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { EngineSupervisor } from '../supervisor/supervisor';

type Hints = Extract<EngineToServer, { type: 'sync.triggers' }>;

interface TriggerWakeOptions {
  readonly engines: Pick<EngineSupervisor, 'state' | 'wake' | 'wakeDue' | 'send'>;
  /** Whether the project is still registered, so a removed project's hints are dropped. */
  readonly exists: (projectId: string) => boolean;
  readonly now: () => number;
  readonly persistence: GlobalStore['triggerHints'];
}

type Hint = Pick<Hints, 'nextScheduleAt' | 'hasPreviewTrigger'>;

/** The same indexed page covers scheduled wakes and crashes, including a host restart before the first report. */
export class TriggerWake {
  private cursor: ReturnType<GlobalStore['triggerHints']['page']>['next'];
  private sweeping: Promise<string[]> | null = null;

  constructor(private readonly options: TriggerWakeOptions) {}

  hint(projectId: string, hint: Hint): void {
    if (this.options.exists(projectId)) this.options.persistence.set(projectId, hint);
  }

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
    const send = (): void => void engines.send(projectId, { type: 'event.internal', event: 'preview_unhealthy', detail, at: now() });
    if (engines.state(projectId) === 'active') return send();
    if (this.options.persistence.get(projectId)?.hasPreviewTrigger !== true) return;
    engines.wake(projectId).then(send, (error: unknown) => {
      console.error(`relay-server: could not wake project ${projectId} for its unhealthy preview:`, error);
    });
  }

  private async wakeDue(): Promise<string[]> {
    const { engines, persistence, now } = this.options;
    const page = persistence.page(now(), this.cursor);
    const woken: string[] = [];
    for (const hint of page.rows) {
      const { projectId } = hint;
      try {
        if (await engines.wakeDue(hint)) woken.push(projectId);
      } catch (error) {
        console.error(`relay-server: could not wake project ${projectId} for its due trigger:`, error);
      }
    }
    this.cursor = page.next;
    return woken;
  }
}
