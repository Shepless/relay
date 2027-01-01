// Runs one project setup command (machine or workspace) as its own process group, stopped once it goes silent or once the caller
// aborts, and says why it failed in words for the owner. The same on this computer and a remote worker.
import { runCommand } from '../pipeline/run-command';

export type SetupErrorCode = 'machine_setup_failed' | 'workspace_setup_failed' | 'local_files_failed' | 'disk_full';

/** A setup step that failed; `reason` is plain words for the owner, `output` what its command printed with early failures kept. */
export class SetupError extends Error {
  constructor(readonly code: SetupErrorCode, readonly reason: string, readonly output?: string) {
    super(reason);
    this.name = 'SetupError';
  }
}

/** A cold install may take long and keeps printing: only this much silence means it is stuck. */
const SETUP_IDLE_MS = 15 * 60_000;
/** The safety stop for a setup that prints forever. */
export const SETUP_CEILING_MS = 2 * 60 * 60_000;
const TAIL_CHARS = 4000;
const NO_SPACE = /no space left on device/i;

export interface SetupCommandOptions {
  readonly command: string;
  readonly cwd: string;
  /** Added to the inherited environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Which failure a command that does not pass is reported as. */
  readonly failure: 'machine_setup_failed' | 'workspace_setup_failed';
  readonly signal?: AbortSignal | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onOutput?: (() => void) | undefined;
  readonly onLaunch?: ((pid: number | undefined) => () => void) | undefined;
}

/** Runs the command; resolves when it passes, throws the abort reason when stopped by the caller, else a `SetupError`. */
export async function runSetupCommand(options: SetupCommandOptions): Promise<void> {
  const { command, cwd, env, failure, signal, onOutput, onLaunch } = options;
  const result = await runCommand({
    command, cwd, signal, idleTimeoutMs: options.idleTimeoutMs ?? SETUP_IDLE_MS, timeoutMs: options.timeoutMs ?? SETUP_CEILING_MS,
    // CI mode is for checks: an install under it refuses to update a lockfile, which a setup may need to.
    env: { ...env, CI: process.env.CI },
    ...(onOutput ? { onOutput: () => onOutput() } : {}),
    ...(onLaunch ? { onLaunch } : {}),
  });
  if (result.passed) return;
  signal?.throwIfAborted();
  const tail = (result.exitCode === null ? `${result.summary}\n${result.outputTail}` : result.outputTail).slice(-TAIL_CHARS);
  if (NO_SPACE.test(tail)) throw new SetupError('disk_full', 'There is not enough free disk space to run the setup.');
  throw new SetupError(failure, `The setup command failed:\n${tail}`, result.output);
}
