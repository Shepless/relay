// Starting an AI tool and reading why it refused: the launch its subscription was configured with, or, before the host
// has sent its subscriptions, a built-in tool's default (the one installed on PATH when there is one, else fetched with
// `npx -y`). Always a program and its arguments, never through a shell, contained by a budget when given one, in its own
// process group. The same for the main computer and a remote worker.
import { BUILT_IN_RUNNER_LAUNCHES, effectiveProviderKey, isValidRunnerId, launchConfigProblems, type LaunchConfig, type RunnerKind, type Subscription, type ToolBridge } from '@relay-v3/contract';
import { isExecutableFile, signalProcessGroup } from '@relay-v3/storage/cdp';
import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { delimiter, dirname, join, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { RpcError } from '../acp/rpc';
import { contain, type ContainmentEnvironment, type ResourceBudget } from '../pipeline/containment';

export interface IsolatedLaunch {
  readonly authKeys: readonly string[];
  /** Discard diagnostics at the pipe. Only their size reaches the session. */
  readonly stderrBytes: (bytes: number) => void;
  readonly stderrError: () => void;
}

function isolatedEnv(cwd: string, env: Readonly<Record<string, string>>, policy: IsolatedLaunch): Record<string, string> {
  const clean: Record<string, string> = { HOME: cwd, USERPROFILE: cwd, PATH: dirname(process.execPath), TMPDIR: cwd };
  for (const key of policy.authKeys) {
    const value = env[key] ?? process.env[key];
    if (value) clean[key] = value;
  }
  return clean;
}

/** The runner child process, as much of it as a session uses (a `ChildProcess` is one). */
export interface RunnerProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** `code` is null when a signal ended it; a runner on a worker gives neither (`RemoteProcess`). */
  once(event: 'exit', listener: (code?: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

/** How a runner is started, and the provider whose dialect it is spoken to with. */
export interface RunnerLaunch {
  readonly launch: LaunchConfig;
  readonly providerKey: RunnerKind;
  /** How its sessions reach Relay's tools (`AcpSession`); `mcp` for a tool whose subscription the host has not sent. */
  readonly toolBridge: ToolBridge;
}

/** `program`'s file: as given when it names a path, else the first executable of that name in `path`'s folders; null when none. */
function findProgram(program: string, path: string): string | null {
  if (program.includes('/') || program.includes(sep)) return program;
  for (const folder of path.split(delimiter)) {
    if (folder !== '' && isExecutableFile(join(folder, program))) return join(folder, program);
  }
  return null;
}

/** Built-in tool `runner`'s default launch: the installed one on `path`, else through `npx -y`; null for any other tool. */
function defaultLaunchFor(runner: RunnerKind, path = process.env.PATH ?? ''): LaunchConfig | null {
  if (!Object.hasOwn(BUILT_IN_RUNNER_LAUNCHES, runner)) return null;
  const { installed: [command, ...args], npx } = BUILT_IN_RUNNER_LAUNCHES[runner as keyof typeof BUILT_IN_RUNNER_LAUNCHES];
  if (npx !== null && findProgram(command, path) === null) return { command: 'npx', args: ['-y', npx], env: {} };
  return { command, args, env: {} };
}

/** The provider (as the host serves it: a generic ACP launch of Copilot is `copilot`) and tool bridge of `runner`'s subscription; before the host has sent one, the runner's own provider and `mcp`. */
const providerAndBridge = (runner: RunnerKind, subscription: Subscription | undefined): Pick<RunnerLaunch, 'providerKey' | 'toolBridge'> =>
  ({ providerKey: subscription ? effectiveProviderKey(subscription) : runner, toolBridge: subscription?.toolBridge ?? 'mcp' });

/**
 * How `runner` is started: its subscription's launch and provider when the host has sent its subscriptions, else its
 * built-in default, with any decrypted `secretEnv` merged over `launch.env` and checked through `launchConfigProblems`.
 * A string says why it cannot be: an invalid id, no such subscription, or an unsafe launch.
 */
export function runnerLaunch(
  runner: string,
  subscriptions: readonly Subscription[] | null,
  secretEnv?: Readonly<Record<string, string>>,
  path?: string,
): RunnerLaunch | string {
  if (!isValidRunnerId(runner)) return `This chat's AI tool "${runner}" is not one Relay runs`;
  const subscription = subscriptions?.find((candidate) => candidate.id === runner);
  const base = subscriptions ? subscription?.launch : defaultLaunchFor(runner, path);
  if (!base) return `The AI tool "${runner}" is not set up: add it under Subscriptions`;
  const launch = secretEnv && Object.keys(secretEnv).length > 0 ? { ...base, env: { ...base.env, ...secretEnv } } : base;
  const problems = launchConfigProblems(launch);
  if (problems.length > 0) return `The AI tool "${runner}" cannot be started safely: ${problems.join('; ')}`;
  return { launch, ...providerAndBridge(runner, subscription) };
}

/** The interpreter and its flags a `#!/usr/bin/env <name>` script starts with; null for any other file. */
function envInterpreter(file: string): readonly string[] | null {
  const head = Buffer.alloc(256);
  let read = 0;
  try {
    const fd = openSync(file, 'r');
    try { read = readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  } catch {
    return null; // unreadable here: spawn reports the real error
  }
  const line = /^#!\s*\S*\/env\s+(?:-S\s+)?(\S.*)$/.exec(head.toString('utf8', 0, read).split('\n')[0] ?? '');
  return line?.[1] ? line[1].trim().split(/\s+/) : null;
}

/**
 * `command` found on this machine's own PATH rather than `env`'s, with the interpreter a `#!/usr/bin/env` script asks
 * for found there too, so a project pinning an old Node cannot break the AI tool. The tool's own env keeps the
 * project-first PATH, so the commands it runs still get the project's tools. As given when the machine has neither.
 */
function onMachine(command: string, args: readonly string[], machinePath: string): { file: string; args: readonly string[] } {
  const file = findProgram(command, machinePath);
  if (file === null) return { file: command, args };
  const [name, ...flags] = envInterpreter(file) ?? [];
  const interpreter = name === undefined ? null : findProgram(name, machinePath);
  return interpreter === null ? { file, args } : { file: interpreter, args: [...flags, file, ...args] };
}

function prepareLaunch(
  command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, budget?: ResourceBudget,
  containment?: ContainmentEnvironment, isolated?: IsolatedLaunch,
) {
  const launchEnv = isolated ? isolatedEnv(cwd, env, isolated) : env;
  const problems = launchConfigProblems({ command, args, env: launchEnv });
  if (problems.length > 0) throw new Error(`"${command}" cannot be started safely: ${problems.join('; ')}`);
  const merged = isolated ? launchEnv : { ...process.env, ...launchEnv };
  const machinePath = process.env.PATH ?? '';
  const start = !isolated && (env.PATH === undefined || env.PATH === machinePath) ? { file: command, args } : onMachine(command, args, machinePath);
  return budget === undefined
    ? { file: start.file, args: start.args, env: merged, cgroup: null }
    : contain(start.file, start.args, merged, budget, containment);
}

/** How long a runner process group gets after SIGTERM before SIGKILL escalation. */
const KILL_GRACE_MS = 2_000;

/**
 * Starts `command` with `args` in `cwd`, never through a shell, in its own detached process group so `kill()` can
 * terminate the whole group with SIGTERM -> SIGKILL escalation and restart reaping can clean up survivors.
 * The launch is checked (`launchConfigProblems`) as given, and a `budget` wraps it in `taskset`/`nice`/`ionice`.
 */
export function spawnRunner(
  command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}, budget?: ResourceBudget,
  containment?: ContainmentEnvironment, isolated?: IsolatedLaunch,
): RunnerProcess {
  const run = prepareLaunch(command, args, cwd, env, budget, containment, isolated);
  const child = spawn(run.file, run.args, { cwd, env: run.env, detached: true, shell: false, stdio: ['pipe', 'pipe', isolated ? 'pipe' : 'inherit'] });
  if (isolated) {
    child.stderr!.on('data', (chunk: Buffer) => isolated.stderrBytes(chunk.length));
    child.stderr!.once('error', isolated.stderrError);
  }
  run.cgroup?.attach(child.pid);
  let escalation: NodeJS.Timeout | undefined;
  let exited = false;
  child.once('exit', () => {
    exited = true;
    clearTimeout(escalation);
    escalation = undefined;
    if (child.pid !== undefined) signalProcessGroup(child.pid, 'SIGKILL', false);
    run.cgroup?.release();
  });
  // a runner that never started (or whose spawn failed) may emit no `exit`: its cgroup is not left behind
  child.once('error', () => run.cgroup?.release());
  return {
    get pid() { return child.pid; },
    stdin: child.stdin!,
    stdout: child.stdout!,
    // In a review, wait for the pipes to drain before reporting final byte counts.
    once: ((event: 'exit' | 'error', listener: () => void) =>
      child.once(isolated && event === 'exit' ? 'close' : event, listener)) as RunnerProcess['once'],
    kill(signal?: NodeJS.Signals) {
      if (exited) return false;
      if (child.pid === undefined) return child.kill(signal);
      const sig = signal ?? 'SIGTERM';
      const sent = signalProcessGroup(child.pid, sig, true);
      if (sent && sig !== 'SIGKILL' && escalation === undefined) {
        escalation = setTimeout(() => {
          if (!exited && child.pid !== undefined) signalProcessGroup(child.pid, 'SIGKILL', true);
        }, KILL_GRACE_MS);
        escalation.unref();
      }
      return sent;
    },
  };
}

/** ACP's Authentication required error. */
const AUTH_REQUIRED = -32000;
/** ACP's Quota exceeded error: a used-up plan allowance or spend limit, its message the provider's own sentence. */
const QUOTA_EXCEEDED = -32003;
const AUTH_ERROR_PATTERN = /\b(auth(?:entication|orization)?\s+(?:required|failed|expired|invalid)|unauthorized|unauthenticated|invalid[_\s-]api[_\s-]key|token\s+(?:expired|revoked|invalid)|not\s+logged\s+in|login\s+required|401\b)/i;
const RATE_LIMIT_PATTERN = /\b(429|rate[\s_-]?limit|quota|overloaded)\b/i;

/** Whether `error` indicates expired or rejected authentication rather than a transient rate-limit or generic RPC failure. */
export function isAcpAuthError(error: unknown): boolean {
  if (error instanceof RpcError && error.code === AUTH_REQUIRED) return true;
  const message = error instanceof Error ? error.message : String(error);
  return AUTH_ERROR_PATTERN.test(message) && !RATE_LIMIT_PATTERN.test(message);
}

/** A turn failed because its account was refused ({@link TurnEnd.accountRefused}), as any other turn on it would. */
export class AccountError extends Error {}

/** Whether a provider's own error text says the account is signed out, out of quota or being throttled. */
export const refusesAccount = (message: string): boolean => AUTH_ERROR_PATTERN.test(message) || RATE_LIMIT_PATTERN.test(message);

/** Whether the runner refused the account. Any other error is not judged by its words, which may be the model's or a parser's. */
export const isAccountError = (error: unknown): boolean =>
  error instanceof AccountError
  || (error instanceof RpcError && (error.code === AUTH_REQUIRED || error.code === QUOTA_EXCEEDED || refusesAccount(error.message)));

/** relay-mcp as a runner starts it: this Node running `relay-mcp.mjs`, built into the same folder as `engineFile`. */
export function relayMcpCommand(engineFile: string): readonly string[] {
  return [process.execPath, join(dirname(engineFile), 'relay-mcp.mjs')];
}
