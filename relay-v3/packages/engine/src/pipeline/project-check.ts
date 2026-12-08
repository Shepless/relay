// The project check: runs the project's check command in a folder, records each run in `check_runs`, and keeps a run
// on the repository as the baseline of the commit it checked (what the `baseline` view shows). One run of the
// repository at a time: a caller that asks while one is running waits for that run's answer.
import type { SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { revParse } from '../git/git';

/** How much of a check's output is kept to say why it failed. */
const OUTPUT_TAIL = 4_000;

/** How one run of the project check ended: its exit, its output's tail, and how long it took. */
export interface CheckResult {
  readonly passed: boolean;
  readonly output: string;
  readonly durationMs: number;
}

/** Runs `command` through the shell in `cwd`; `signal` kills it. Resolves however it exits. */
export function runCheck(command: string, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL);
    };
    const child = spawn('sh', ['-c', command], { cwd, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const end = (passed: boolean, why = ''): void => resolve({ passed, output: `${output}${why}`.slice(-OUTPUT_TAIL), durationMs: Date.now() - started });
    child.once('error', (error) => end(false, `\n${error.message}`));
    child.once('close', (code) => end(code === 0));
  });
}

const CHECK_COMMAND = 'SELECT check_command AS command FROM project_settings WHERE id = 1';
const RECORD_CHECK = `INSERT INTO check_runs (slice_id, command, outcome, duration_ms, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id`;
const UPSERT_BASELINE = `INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (commit_id) DO UPDATE SET check_run_id = excluded.check_run_id, outcome = excluded.outcome, created_at = excluded.created_at
  RETURNING id`;

/** The project's check command, or null when none is set; each caller says in its own words what to do then. */
export function checkCommand(conn: SqlConnection): string | null {
  const command = (conn.prepare(CHECK_COMMAND).get() as { command: string | null }).command;
  return command === null || command.trim() === '' ? null : command;
}

/** Writes one check run (for `sliceId`, or the project) and returns its id. */
export function recordCheck(conn: SqlConnection, sliceId: string | null, command: string, result: CheckResult, at: number): number {
  return conn.transaction(() => {
    const { id } = conn.prepare(RECORD_CHECK).get(sliceId, command, result.passed ? 'passed' : 'failed', result.durationMs, at) as { id: number };
    conn.changed('check_runs', id);
    return id;
  });
}

/** A run of the check on the repository: its result, its `check_runs` id, and when it was kept. */
export interface RepositoryCheck extends CheckResult {
  readonly checkRunId: number;
  readonly checkedAt: number;
}

interface RepositoryCheckOptions {
  /** Whose check this is (a merged slice's), or null for the project. */
  readonly sliceId?: string | null;
  /** Stops the run: nothing is recorded and the call rejects. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

/** The run of each repository now in flight, so a second caller waits for it rather than racing it in the same folder. */
const inFlight = new Map<string, Promise<RepositoryCheck>>();

/**
 * Runs `command` on the repository as it is, records the run and keeps it as the baseline of the commit it checked.
 * When `HEAD` moved while it ran (a merge landed), the run is recorded but no baseline is kept, and the call rejects.
 */
export function checkRepository(conn: SqlConnection, repoDir: string, command: string, options: RepositoryCheckOptions = {}): Promise<RepositoryCheck> {
  const running = inFlight.get(repoDir);
  if (running !== undefined) return running;
  const run = checkOnce(conn, repoDir, command, options).finally(() => inFlight.delete(repoDir));
  inFlight.set(repoDir, run);
  return run;
}

async function checkOnce(conn: SqlConnection, repoDir: string, command: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const { signal, now = Date.now } = options;
  const before = await revParse(repoDir, 'HEAD');
  const result = await runCheck(command, repoDir, signal);
  if (signal?.aborted === true) throw new Error('The check was stopped before it finished');
  const at = now();
  const checkRunId = recordCheck(conn, options.sliceId ?? null, command, result, at);
  if ((await revParse(repoDir, 'HEAD')) !== before) throw new Error('Main moved while the tests ran: run them again');
  conn.transaction(() => {
    const { id } = conn.prepare(UPSERT_BASELINE).get(before, checkRunId, result.passed ? 'passed' : 'failed', at) as { id: number };
    conn.changed('baselines', id);
  });
  return { ...result, checkRunId, checkedAt: at };
}
