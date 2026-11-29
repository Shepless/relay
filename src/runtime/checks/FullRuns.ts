import type { CommandRunner } from '../commands/CommandRunner';
import { Consents } from '../store/Consents';
import type { ProjectState } from '../store/ProjectState';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import { parseTestCounts, resolveFullCheck } from './projectCheck';

/** One timed run of a project's full test suite (D.6). */
export interface TestRun {
  id: string;
  project: string;
  command: string;
  startedAt: number;
  endedAt: number | null;
  passed: number | null;
  failed: number | null;
  /** The slowest tests, when the runner reports how long each took, slowest first. */
  slowest: { name: string; ms: number }[];
}

const COLUMNS = 'id, project, command, started_at AS startedAt, ended_at AS endedAt, passed, failed, slowest_json AS slowest';
const DAY = 24 * 60 * 60_000;
/** Where the Side Request Relay filed to bring the run back under its budget is kept, so it files one at a time. */
const REQUEST_KEY = 'tests.budgetRequest';
/** Where the owner's answer to "Set up tests for this project" is kept: asked once (D.8). */
export const OFFER_KEY = 'tests.setUpOffer';

/** A test runner's lines with how long a test took ("✔ saves a note (1.2ms)", "ok 3 - loads (40ms)"), slowest first. */
export function slowestOf(output: string, keep = 5): { name: string; ms: number }[] {
  const found = [...output.matchAll(/^\s*(?:✔|✓|ok \d+ -)\s+(.+?)\s+\((\d+(?:\.\d+)?)\s*ms\)\s*$/gm)].map((match) => ({ name: match[1], ms: Math.round(Number(match[2])) }));
  return found.sort((a, b) => b.ms - a.ms).slice(0, keep);
}

/** "1 min 40 s", "45 s": how long a run took, as the owner reads it. */
export function minutesOf(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
}

/**
 * The full test run and its time budget (D.6): so a project's tests never grow into a slow release. Relay times the
 * project's whole suite (`full-check-command:` in its rules, else its check command) when the project is idle: no
 * slice being built, at most once a day, and again once a milestone is done. It runs in the project's own folder and
 * never holds a slice up: a slice's own tests are the check command, run in its copy. Over budget, Relay files one
 * Side Request to bring it back under, and no second while that one is not done.
 */
export class FullRuns {
  private readonly under = new Set<string>();
  /** How a Side Request is filed (the host's slice_save, into Side Requests): set by the host. */
  fileRequest?: (project: string, slice: { title: string; plan: string }) => Promise<{ specPath: string } | { problem: string }>;

  constructor(
    private readonly deps: {
      core: StoreCore;
      commands: CommandRunner;
      consents: Consents;
      state: ProjectState;
      log: RuntimeLog;
      /** The project's budget for the full run, in minutes. */
      budgetMinutes(project: string): number;
      /** A slice of the project is being built, tested, checked or merged: the full run waits. */
      busy(project: string): boolean;
      /** Where the slice for a plan stands, to know whether an earlier request is done. */
      sliceState(project: string, specPath: string): string | undefined;
    },
  ) {}

  /** The project's timed runs, newest first. */
  list(project: string, limit = 10): TestRun[] {
    return this.deps.core.all<Omit<TestRun, 'slowest'> & { slowest: string }>(`SELECT ${COLUMNS} FROM test_runs WHERE project = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`, project, limit).map((row) => ({ ...row, slowest: JSON.parse(row.slowest || '[]') as TestRun['slowest'] }));
  }

  /** The last finished run, with the budget it is held to: what Settings › Tests and the milestone page show. */
  standing(project: string): { last: TestRun | null; budgetMinutes: number; command: string | null; over: boolean } {
    const last = this.list(project).find((run) => run.endedAt !== null) ?? null;
    const budgetMinutes = this.deps.budgetMinutes(project);
    return { last, budgetMinutes, command: resolveFullCheck(project).command ?? null, over: !!last && (last.endedAt as number) - last.startedAt > budgetMinutes * 60_000 };
  }

  /** Whether the full run is due: never timed, a day since it was, or a milestone done since. */
  due(project: string): boolean {
    const last = this.list(project, 1)[0];
    if (!last) {
      return true;
    }
    const doneSince = this.deps.core.get<{ n: number }>("SELECT COUNT(*) AS n FROM milestones WHERE project = ? AND state = 'done' AND updated_at > ?", project, last.startedAt)?.n ?? 0;
    return doneSince > 0 || this.deps.core.clock.now() - last.startedAt >= DAY;
  }

  /** Times the full run when it is due and the project is idle; otherwise does nothing. Never waited on by a slice. */
  async consider(project: string): Promise<TestRun | undefined> {
    if (this.under.has(project) || this.deps.busy(project) || !this.due(project)) {
      return undefined;
    }
    return this.run(project);
  }

  /** Times the full run now, records it, and files the one Side Request when it is over budget. */
  async run(project: string): Promise<TestRun | undefined> {
    const command = resolveFullCheck(project).command;
    // (run only what the owner has allowed to run, as the check command is: nobody is there to ask)
    if (!command || this.under.has(project) || !this.deps.consents.allowed(Consents.commandKey('check', project, command))) {
      return undefined;
    }
    const { core } = this.deps;
    this.under.add(project);
    const id = core.ids.next();
    const startedAt = core.clock.now();
    core.run('INSERT INTO test_runs (id, project, command, started_at) VALUES (?, ?, ?, ?)', id, project, command, startedAt);
    this.deps.log.info('tests.full_run_started', { project, id });
    try {
      const result = await this.deps.commands.run({ cwd: project, command, env: { RELAY_PROJECT: project }, tailChars: 64_000 });
      const counts = parseTestCounts(result.tail);
      core.run('UPDATE test_runs SET ended_at = ?, passed = ?, failed = ?, slowest_json = ? WHERE id = ?', core.clock.now(), counts.passCount ?? null, counts.failCount ?? (result.code === 0 ? 0 : null), JSON.stringify(slowestOf(result.tail)), id);
    } catch {
      core.run('UPDATE test_runs SET ended_at = ? WHERE id = ?', core.clock.now(), id);
    } finally {
      this.under.delete(project);
    }
    const run = this.list(project).find((one) => one.id === id) as TestRun;
    this.deps.log.info('tests.full_run_ended', { project, id, ms: (run.endedAt ?? startedAt) - startedAt });
    await this.overBudget(project, run);
    return run;
  }

  /** Over budget: one Side Request to bring the run back under, with the two checks D.6 gives; none while one is open. */
  private async overBudget(project: string, run: TestRun): Promise<void> {
    const budget = this.deps.budgetMinutes(project);
    const took = (run.endedAt ?? run.startedAt) - run.startedAt;
    if (took <= budget * 60_000 || !this.fileRequest) {
      return;
    }
    const filed = this.deps.state.get<{ specPath: string }>(`${REQUEST_KEY}:${project}`);
    const state = filed ? this.deps.sliceState(project, filed.specPath) : undefined;
    // (one at a time: an earlier request still to be built, or under way, is the one; once it is done, a new one)
    if (filed && state !== 'done') {
      return;
    }
    const minutes = `${budget} minute${budget === 1 ? '' : 's'}`;
    const saved = await this.fileRequest(project, {
      title: `Bring the test run back under ${minutes}`,
      plan: [
        '## Outcome',
        '',
        `The project's full test run takes at most ${minutes} again (it took ${minutesOf(took)}), and proves everything it proved before.`,
        '',
        '## Acceptance',
        '',
        `- [ ] The full test run (\`${run.command}\`) takes at most ${minutes} (proof: by hand | id: within-budget)`,
        '- [ ] Every check that was proven by a test is still proven by one (proof: tests | id: still-proven)',
        '',
        '## Tasks',
        '',
        '- [ ] Merge tests that prove the same thing',
        `- [ ] Speed up the slowest tests${run.slowest.length ? `: ${run.slowest.map((test) => `${test.name} (${minutesOf(test.ms)})`).join(', ')}` : ''}`,
        '- [ ] Remove tests that prove nothing new',
      ].join('\n'),
    }).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
    if ('problem' in saved) {
      this.deps.log.warn('tests.budget_request_not_filed', { project, problem: saved.problem });
      return;
    }
    this.deps.state.set(`${REQUEST_KEY}:${project}`, { specPath: saved.specPath });
    this.deps.log.info('tests.budget_request_filed', { project, specPath: saved.specPath });
  }
}
