import * as path from 'node:path';
import type { Check } from '../../shared/contracts/orchestration';
import type { Changes } from '../changes/Changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { SessionManager } from '../sessions/SessionManager';
import { Consents } from '../store/Consents';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog } from '../store/StoreCore';
import * as fs from 'node:fs';
import { failureReport, testFailures } from './failures';
import { resolveProjectCheck } from './projectCheck';

/** How many test runs' whole outputs are kept for a project: the newest. */
const OUTPUTS_KEPT = 40;
const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
/** Removes all but the newest `keep` outputs in a folder. */
function pruneOutputs(dir: string, keep: number): void {
  try {
    const files = fs.readdirSync(dir).filter((name) => name.endsWith('.log')).map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const old of files.slice(keep)) {
      fs.rmSync(path.join(dir, old.name), { force: true });
    }
  } catch {
    // (nothing kept there yet)
  }
}

export type CheckOutcome =
  /** The check ran; `tail` is the end of its output, for whoever must fix a failure. */
  | { kind: 'ran'; check: Check; tail: string; /** What failed, found in the whole output (`failureReport`); the end of it when nothing was saved. */ report: string; /** The failing tests by name, from the same reading as the counts. */ failures: string[]; /** The file that holds the whole output, when it was kept. */ output?: string }
  /**
   * The project has no check command. `unrunnable` says why, when it had one that could not start on this
   * computer and nothing else that runs its tests was found: it is then treated as a project with no tests.
   */
  | { kind: 'none'; unrunnable?: string }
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
  /** The search for a project's real test command under way, by project, so checks of several jobs share one. */
  private readonly finding = new Map<string, Promise<{ command: string; undo: () => Promise<void> } | undefined>>();
  /** Commands that could not start and for which nothing else was found, by project and command: not looked for twice. */
  private readonly unfound = new Map<string, string>();

  /**
   * Set by the runtime: when the command Relay has for a project's tests could not even start on this computer
   * (a guess from its files, a program that is not installed here), an agent finds the one its developers really
   * use. The runtime keeps it in the project's `.relay/` (with what a copy needs to run it) and returns it.
   */
  findCheck?: (input: { project: string; command: string; output: string }) => Promise<{ command: string; /** Puts the project's settings back as they were: what was found could not start either. */ undo: () => Promise<void> } | undefined>;

  /**
   * Set by the runtime for the new core (docs/plans/relay-core.md, rule 4): the test command of a project's recipe
   * (`none` when it has no tests), and what a command run in one of its copies is given besides (the copy's own ports).
   * Both say nothing for a project the new core is off for.
   */
  recipe?: { test(project: string): string | undefined; env(cwd: string, project: string): Promise<Record<string, string>> };
  /** Where a project's test runs keep their whole output (beside its store, not in its records' history). */
  outputDir?: (project: string) => string;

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
    const command = resolveProjectCheck(project, this.recipe?.test(project)).command;
    if (!command) {
      return false;
    }
    const key = Consents.commandKey('check', project, command);
    this.deps.consents.set(key, `Run "${command}" to test ${path.basename(project)}`, 'allow');
    this.answered(key, true);
    return true;
  }

  /** Whether a check waits on the owner's consent for this key now (none does after a restart until it asks again). */
  waitsOn(key: string): boolean {
    return this.waiting.has(key);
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
  async run(input: { runId: string; cwd: string; askSessionId: string; command?: string; project?: string; /** False: a command that cannot start is a failed check, and nothing else is looked for (a workflow's own gate). */ find?: boolean; /** (this is the run of what was found in place of `was`) */ retried?: { was: string; undo: () => Promise<void> } }): Promise<CheckOutcome> {
    const { store, changes, consents, log } = this.deps;
    // (worked out in the project, where the user's own `.relay/rules.md` is, even when it is run in a job's copy made from the last commit)
    const resolved = resolveProjectCheck(input.project ?? input.cwd, input.command ?? this.recipe?.test(input.project ?? input.cwd));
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
    // (`RELAY_PROJECT` is the project's own folder: a command run in a job's copy reaches the tools the project keeps there, git-ignored, through it)
    // (the whole output is kept in a file of the project's: what failed is found in all of it, not in its end)
    const dir = this.outputDir?.(project);
    const saveTo = dir ? path.join(dir, `${check.id}.log`) : undefined;
    const result = await this.deps.commands.run({ cwd: input.cwd, command, timeoutMs: this.deps.timeoutMs, env: { RELAY_PROJECT: project, ...((await this.recipe?.env(input.cwd, project).catch(() => undefined)) ?? {}) }, ...(saveTo ? { saveTo } : {}) });
    const full = ((text) => (text === undefined ? result.tail : text))(saveTo ? readText(saveTo) : undefined);
    // (the counts and the names of what failed come from one reading of the whole output: `testFailures`)
    const found = testFailures(full);
    const counts = { ...(found.passed !== undefined ? { passCount: found.passed } : {}), ...(found.failed !== undefined ? { failCount: found.failed } : {}) };
    const kept = saveTo && readText(saveTo) !== undefined ? saveTo : undefined;
    const report = failureReport(full, kept);
    if (dir) {
      pruneOutputs(dir, OUTPUTS_KEPT);
    }
    const notStarted = couldNotStart(result.code, result.tail);
    const state = result.code === 0 ? 'passed' : notStarted ? 'not_started' : result.code === null ? 'errored' : 'failed';
    const finished = store.finishCheck(check.id, state, { exitCode: result.code ?? undefined, ...counts, tail: state === 'passed' ? undefined : report });
    log.info('check.finished', { runId: input.runId, checkId: check.id, state, exitCode: result.code, timedOut: result.timedOut, notStarted });
    if (notStarted && input.retried) {
      // (what was found could not start either: the project's settings go back as they were, and it is not looked for again)
      await input.retried.undo().catch(() => undefined);
      this.unfound.set(`${project}\0${input.retried.was}`, `neither \`${input.retried.was}\` nor \`${command}\` could start on this computer`);
      return { kind: 'none', unrunnable: this.unfound.get(`${project}\0${input.retried.was}`) as string };
    }
    if (notStarted && input.find !== false) {
      // The command never ran the tests (its program is not on this computer): that is not a failing test. An
      // agent finds what does run them here, and they are run with that. Nothing found: no tests, said why
      const better = await this.better(project, command, result.tail);
      if (better && better.command !== command) {
        return this.run({ ...input, command: better.command, retried: { was: command, undo: better.undo } });
      }
      return { kind: 'none', unrunnable: this.unfound.get(`${project}\0${command}`) ?? `\`${command}\` could not start on this computer` };
    }
    return { kind: 'ran', check: finished.ok ? finished.value : (store.getCheck(check.id) as Check), tail: result.tail, report, failures: found.names, ...(kept ? { output: kept } : {}) };
  }

  /** The project's real test command, found once however many checks are waiting for it. */
  private better(project: string, command: string, output: string): Promise<{ command: string; undo: () => Promise<void> } | undefined> {
    const key = `${project}\0${command}`;
    if (this.unfound.has(key) || !this.findCheck) {
      return Promise.resolve(undefined);
    }
    const under = this.finding.get(project);
    if (under) {
      return under;
    }
    const found = this.findCheck({ project, command, output })
      .catch((error: unknown) => {
        this.deps.log.warn('check.find_failed', { project, error: String(error) });
        return undefined;
      })
      .then((value) => {
        this.finding.delete(project);
        if (!value) {
          const said = lastLine(output);
          this.unfound.set(key, `\`${command}\` could not start on this computer${said ? ` (${said})` : ''}, and no other way to run the project's tests was found`);
        }
        this.deps.log.info('check.found', { project, was: command, now: value?.command ?? null });
        return value;
      });
    this.finding.set(project, found);
    return found;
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

/**
 * Whether a check's command never got as far as running any tests: the shell could not find or run its
 * program (exit 127 or 126), also when that happened inside a `make` recipe ("Error 127").
 */
export function couldNotStart(code: number | null, tail: string): boolean {
  if (code === 127 || code === 126) {
    return true;
  }
  return code !== null && code !== 0 && /^make(\[\d+\])?: \*\*\* \[[^\]]*\] Error 12[67]\s*$/m.test(tail) && tail.trim().split('\n').length <= 6;
}

function lastLine(text: string): string {
  const line = text.trim().split('\n').at(-1)?.trim() ?? '';
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}
