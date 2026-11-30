/**
 * Waiting to quit for an update, or when the owner chose "Quit when they're done" (the owner, 2026-11-30: Relay must
 * never wait for ever). The rules, each decided here only:
 * - Busy is an agent mid-step right now: a live agent process with a reply running (`SessionManager.midStep`).
 *   Nothing else counts: a chat left "working" with no process, Relay's own upkeep, a helper of a chat that is done.
 * - An engine that does not answer within BUSY_ANSWER_MS has nobody mid-step that it can say; it is logged.
 * - After QUIT_CEILING_MS of waiting, Relay quits anyway: agents freeze where they are and carry on after the restart,
 *   as on any quit.
 * - What the window's update control says while it waits (`waitingSaid`).
 */

/** How long an engine is given to say who is mid-step. */
export const BUSY_ANSWER_MS = 3000;
/** The longest Relay waits for agents to finish their step before it quits anyway. */
export const QUIT_CEILING_MS = 2 * 60_000;

/** An agent mid-step, and the project it is in. */
export interface MidStep {
  agent: string;
  project: string;
}

/** One engine's answer: who is mid-step in it, or null when it did not answer in time. */
export type EngineAnswer = { project: string; steps: MidStep[] } | { project: string; steps: null };

/** Every engine's answers as one list of who is mid-step: an engine that did not answer counts as none, and is named to log. */
export function midStepOf(answers: EngineAnswer[]): { steps: MidStep[]; silent: string[] } {
  return { steps: answers.flatMap((answer) => answer.steps ?? []), silent: answers.filter((answer) => answer.steps === null).map((answer) => answer.project) };
}

/** What to do now: quit (nobody is mid-step), quit anyway (waited long enough), or wait a little more. */
export function quitDecision(input: { since: number; now: number; steps: MidStep[] }): 'quit' | 'ceiling' | 'wait' {
  if (!input.steps.length) {
    return 'quit';
  }
  return input.now - input.since >= QUIT_CEILING_MS ? 'ceiling' : 'wait';
}

/**
 * The wait itself: who is mid-step is looked at every second until nobody is, the ceiling passes, the owner presses
 * "Update now", or they say not to quit after all. Every way it ends is logged. The main process gives it its parts.
 */
export class QuitWaiter {
  private since: number | undefined;

  constructor(
    private readonly deps: {
      busy(): Promise<MidStep[]>;
      quit(): void;
      /** What the update control says while it waits (undefined: it waits no more). */
      tell(said: string | undefined): void;
      log(event: string, facts: Record<string, unknown>): void;
      now(): number;
      later(run: () => void, ms: number): void;
    },
  ) {}

  get waiting(): boolean {
    return this.since !== undefined;
  }

  /** Starts waiting (once: a second ask while it waits changes nothing). */
  start(): void {
    if (this.since !== undefined) {
      return;
    }
    this.since = this.deps.now();
    void this.look();
  }

  /** The owner said not to quit after all. */
  cancel(): void {
    this.since = undefined;
    this.deps.tell(undefined);
  }

  /** "Update now": quits at once, as any quit does (agents carry on at the next start). */
  now(): boolean {
    if (this.since === undefined) {
      return false;
    }
    this.end('quit.update_now', []);
    return true;
  }

  private async look(): Promise<void> {
    const since = this.since;
    if (since === undefined) {
      return;
    }
    const steps = await this.deps.busy();
    if (this.since !== since) {
      return;
    }
    const decided = quitDecision({ since, now: this.deps.now(), steps });
    if (decided === 'wait') {
      this.deps.tell(waitingSaid(steps));
      this.deps.later(() => void this.look(), 1000);
      return;
    }
    this.end(decided === 'ceiling' ? 'quit.ceiling' : 'quit.idle', steps);
  }

  private end(event: string, steps: MidStep[]): void {
    const since = this.since ?? this.deps.now();
    this.since = undefined;
    this.deps.log(event, { waitedMs: this.deps.now() - since, ...(steps.length ? { midStep: steps } : {}) });
    this.deps.quit();
  }
}

/** What the update control says while Relay waits: who it waits for, plainly. "Update now" sits beside it. */
export function waitingSaid(steps: MidStep[]): string {
  if (!steps.length) {
    return 'Updating now';
  }
  if (steps.length === 1) {
    return `Updating once ${steps[0].agent} in ${steps[0].project} finishes its step`;
  }
  const projects = [...new Set(steps.map((step) => step.project))];
  return `Updating once ${steps.length} agents${projects.length === 1 ? ` in ${projects[0]}` : ''} finish their step`;
}
