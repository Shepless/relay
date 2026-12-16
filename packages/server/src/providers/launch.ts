// How any tool is started: a checked launch config, an environment without loader overrides, never a shell.
import { launchConfigProblems, type LaunchConfig } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { RunResult } from './types';

/** Variables that change how a program loads its code: never passed to a tool, whoever set them. */
const BLOCKED_ENV = /^(LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|NODE_OPTIONS|PYTHONPATH|BASH_ENV|ENV|IFS)$/;

/** The host's own sidecar secrets: only `relay-server` asks the sidecar, so no child process or engine ever holds them. */
const HOST_SECRET_ENV = new Set(['RELAY_DOCKER_TOKEN', 'DOCKER_TOKEN', 'RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN']);

/** A copy of `vars` without the sidecar's token under any of its four names (any letter case) and without unset entries. */
export function withoutHostSecrets(vars: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined && !HOST_SECRET_ENV.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/** Throws when `launch` is unsafe to start. */
export function validateLaunch(launch: LaunchConfig): void {
  const problems = launchConfigProblems(launch);
  if (problems.length > 0) throw new Error(`Launch ${launch.command} refused: ${problems.join('; ')}`);
}

/** The host's environment with `extra` laid over it, every loader override and sidecar token stripped. */
export function sanitizeEnv(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = withoutHostSecrets({ ...base, ...extra });
  for (const key of Object.keys(merged)) if (BLOCKED_ENV.test(key)) delete merged[key];
  return merged;
}

/** The first executable file (not a folder) named `program` in `pathEnv`'s folders, else null. */
export function findBinaryOnPath(program: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, program);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // not here: keep looking down PATH
    }
  }
  return null;
}

/** Whether `program` is an executable file in one of `pathEnv`'s folders. */
export const resolveBinaryOnPath = (program: string, pathEnv: string): boolean => findBinaryOnPath(program, pathEnv) !== null;

/** `launch` with `secretEnv` overlaid on `launch.env` (secrets win); returns `launch` unchanged when `secretEnv` is empty. */
export function withSecretEnv(launch: LaunchConfig, secretEnv: Readonly<Record<string, string>>): LaunchConfig {
  return Object.keys(secretEnv).length === 0 ? launch : { ...launch, env: { ...launch.env, ...secretEnv } };
}

/** Runs `command` in a fresh temporary folder, without a shell, for at most `timeoutMs`; the folder is removed after. */
export function runProgram(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env: Readonly<Record<string, string>> = {},
  stdin?: string,
): Promise<RunResult> {
  validateLaunch({ command, args, env });
  const cwd = mkdtempSync(join(tmpdir(), 'relay-run-'));
  return new Promise<RunResult>((resolve, reject) => {
    const child = execFile(
      command,
      [...args],
      { cwd, shell: false, timeout: timeoutMs, killSignal: 'SIGKILL', env: sanitizeEnv(process.env, env), maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        rmSync(cwd, { recursive: true, force: true });
        const code = error && typeof error.code === 'number' ? error.code : error ? null : 0;
        if (error && code === null) reject(error);
        else resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    }
  });
}
