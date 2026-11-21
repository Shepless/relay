import * as path from 'node:path';
import type { Check } from '../../shared/contracts/orchestration';
import type { Changes } from '../changes/Changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { SessionManager } from '../sessions/SessionManager';
import { Consents } from '../store/Consents';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog } from '../store/StoreCore';
import { parseTestCounts, resolveProjectCheck } from './projectCheck';

export type CheckOutcome =
  /** The check ran; `tail` is the end of its output, for whoever must fix a failure. */
  | { kind: 'ran'; check: Check; tail: string }
  /** The project has no check command. */
  | { kind: 'none' }
  /** The user said not to run it. */
  | { kind: 'refused' }
  /** The folder is not in git, so there is no tree to stamp the result with. */
  | { kind: 'no_stamp' };

/**
 * The project check, run by the runtime itself (brief, section 10.2): in the run's folder, never by
 * an agent, and recorded with the tree stamp of the state it ran against. A result is evidence only
 * while the folder still has that stamp. Consent to run the command is a standing answer or a
 * question card on the asking session, never a dialog.
 */
export class Checks {
  /** Checks waiting for the user's answer to a consent card, by the card's consent key. */
  private readonly waiting = new Map<string, ((allowed: boolean) => void)[]>();

  constructor(
    private readonly deps: {
      store: OrchestrationStore;
      changes: Changes;
      commands: CommandRunner;
      consents: Consents;
      sessions: SessionManager;
      log: RuntimeLog;
      timeoutMs?: number;
    },
  ) {}

  /** The user's answer to a consent card for a check command. */
  answered(key: string, allowed: boolean): void {
    for (const resume of this.waiting.get(key) ?? []) {
      resume(allowed);
    }
    this.waiting.delete(key);
  }

  /** The owner allows the project's tests from a failure's own card: it stands, as if they had answered "always". False when the project has no tests. */
  allow(project: string): boolean {
    const command = resolveProjectCheck(project).command;
    if (!command) {
      return false;
    }
    this.deps.consents.set(Consents.commandKey('check', project, command), `Run "${command}" to test ${path.basename(project)}`, 'allow');
    return true;
  }

  /** The host is shutting down: nobody will answer the open cards, so the checks waiting on them are refused. */
  cancelWaiting(): void {
    for (const key of [...this.waiting.keys()]) {
      this.answered(key, false);
    }
  }

  /**
   * Runs the project's check for a run. `askSessionId` is the session that shows the consent card
   * when the command has not been allowed yet; the returned promise then waits for the answer,
   * without holding any tool call open.
   */
  async run(input: { runId: string; cwd: string; askSessionId: string; command?: string; project?: string }): Promise<CheckOutcome> {
    const { store, changes, consents, log } = this.deps;
    // (worked out in the project, where the user's own `.relay/rules.md` is, even when it is run in a job's copy made from the last commit)
    const resolved = resolveProjectCheck(input.project ?? input.cwd, input.command);
    if (!resolved.command) {
      return { kind: 'none' };
    }
    const command = resolved.command;
    // Consent is for the project, not for one of its worktrees: allowed once, it holds for every run of it
    const project = input.project ?? input.cwd;
    const key = Consents.commandKey('check', project, command);
    if (!consents.allowed(key) && !(await this.consent(input.askSessionId, key, command, project))) {
      log.info('check.refused', { runId: input.runId });
      return { kind: 'refused' };
    }
    const stamp = await changes.snapshot(input.cwd, { runId: input.runId });
    if (!stamp) {
      return { kind: 'no_stamp' };
    }
    const check = store.startCheck({ runId: input.runId, command, treeStamp: stamp });
    log.info('check.started', { runId: input.runId, checkId: check.id, source: resolved.source });
    const result = await this.deps.commands.run({ cwd: input.cwd, command, timeoutMs: this.deps.timeoutMs });
    const counts = parseTestCounts(result.tail);
    const state = result.code === 0 ? 'passed' : result.code === null ? 'errored' : 'failed';
    const finished = store.finishCheck(check.id, state, { exitCode: result.code ?? undefined, ...counts, tail: state === 'passed' ? undefined : result.tail });
    log.info('check.finished', { runId: input.runId, checkId: check.id, state, exitCode: result.code, timedOut: result.timedOut });
    return { kind: 'ran', check: finished.ok ? finished.value : (store.getCheck(check.id) as Check), tail: result.tail };
  }

  /** True while the folder is still in the state the check ran against. */
  async isCurrent(check: Check, cwd: string): Promise<boolean> {
    return (await this.deps.changes.snapshot(cwd)) === check.treeStamp;
  }

  private consent(sessionId: string, key: string, command: string, cwd: string): Promise<boolean> {
    return new Promise((resolve) => {
      const already = this.waiting.get(key);
      if (already) {
        already.push(resolve);
        return;
      }
      this.waiting.set(key, [resolve]);
      const asked = this.deps.sessions.askUser(sessionId, {
        title: `Relay wants to run this project's check command:\n\n${command}\n\nin ${cwd}`,
        options: [
          { id: 'always', label: 'Always allow in this workspace' },
          { id: 'once', label: 'Allow this once' },
          { id: 'no', label: 'Do not run it' },
        ],
        context: { consent: { key, label: `Run the check command "${command}"`, check: true } },
      });
      if (!asked.ok) {
        this.answered(key, false);
      }
    });
  }
}
