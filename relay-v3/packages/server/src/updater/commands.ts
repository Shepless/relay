// How `relay-updater` runs Docker: one function, swapped for a script in tests. Only `node:*` modules may be imported here.
import { execFile } from 'node:child_process';

interface CommandResult {
  readonly code: number;
  readonly output: string;
}

/** Runs `cmd args` with a time limit; resolves with its exit code and combined output, never rejecting on a non-zero exit. */
export type RunCommand = (cmd: string, args: readonly string[], timeoutMs: number) => Promise<CommandResult>;

/** The most output a command hands back. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** Runs commands with exactly `env` as their environment. */
export function commandRunner(env: NodeJS.ProcessEnv): RunCommand {
  return (cmd, args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(cmd, [...args], { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: 'utf8' }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        const output = `${stdout}${stderr}${error && typeof error.code !== 'number' ? error.message : ''}`;
        resolve({ code, output });
      });
    });
}

/** Runs commands with this process's own environment. */
export const runCommand: RunCommand = commandRunner(process.env);

/** Runs a command that must succeed: its trimmed output, or an error naming the command and what it said. */
export async function must(run: RunCommand, cmd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const { code, output } = await run(cmd, args, timeoutMs);
  if (code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (${code}): ${output.trim().slice(-500)}`);
  return output.trim();
}
