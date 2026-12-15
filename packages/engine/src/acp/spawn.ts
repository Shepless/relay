// How the engine starts an AI tool: the launch its subscription was configured with (from `snapshot.quota`), or,
// before the host has sent its subscriptions, a built-in tool's default (the one installed on PATH when there is one,
// else fetched with `npx -y`). Always a program and its arguments, never through a shell, in the chat's folder with
// stdout and stdin piped to the session and stderr left on the engine's own; and the relay-mcp bridge every runner
// is given, the program built beside the engine's own.
import { isValidRunnerId, launchConfigProblems, type LaunchConfig, type RunnerKind, type Subscription, type ToolBridge } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { contain, type ContainmentEnvironment, type ResourceBudget } from '../pipeline/containment';
import type { RunnerProcess } from './session';

/** A built-in tool's ACP command when installed, and the package `npx -y` fetches when it is not (none for agy). */
const BUILT_IN_LAUNCHES: Readonly<Partial<Record<RunnerKind, { readonly installed: readonly string[]; readonly npx: string | null }>>> = {
  claude: { installed: ['claude-agent-acp'], npx: '@agentclientprotocol/claude-agent-acp@0.113.0' },
  agy: { installed: ['agy', 'acp'], npx: null },
  codex: { installed: ['codex-acp'], npx: '@zed-industries/codex-acp' },
};

/** How a runner is started, and the provider whose dialect it is spoken to with. */
export interface RunnerLaunch {
  readonly launch: LaunchConfig;
  readonly providerKey: RunnerKind;
  /** How its sessions reach Relay's tools (`AcpSession`); `mcp` for a tool whose subscription the host has not sent. */
  readonly toolBridge: ToolBridge;
}

/** Whether `file` is an executable regular file. */
export function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Whether `program` is an executable file in one of `path`'s folders. */
function onPath(program: string, path: string): boolean {
  return path.split(delimiter).some((folder) => folder !== '' && isExecutableFile(join(folder, program)));
}

/** Built-in tool `runner`'s default launch: the installed one on `path`, else through `npx -y`; null for any other tool. */
function defaultLaunchFor(runner: RunnerKind, path = process.env.PATH ?? ''): LaunchConfig | null {
  const known = Object.hasOwn(BUILT_IN_LAUNCHES, runner) ? BUILT_IN_LAUNCHES[runner] : undefined;
  if (!known) return null;
  const { installed, npx } = known;
  const [command = '', ...args] = npx === null || onPath(installed[0] ?? '', path) ? installed : ['npx', '-y', npx];
  return { command, args, env: {} };
}

/** Returns the decrypted secret env map for `runner` from a `snapshot.secrets` map, or undefined when none is set. */
export function secretEnvFor(
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  runner: string,
): Readonly<Record<string, string>> | undefined {
  return secrets && Object.hasOwn(secrets, runner) ? secrets[runner] : undefined;
}

/** The provider and tool bridge of `runner`'s subscription; before the host has sent one, the runner's own provider and `mcp`. */
const providerAndBridge = (runner: RunnerKind, subscription: Subscription | undefined): Pick<RunnerLaunch, 'providerKey' | 'toolBridge'> =>
  ({ providerKey: subscription?.providerKey ?? runner, toolBridge: subscription?.toolBridge ?? 'mcp' });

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

/** How long a runner process group gets after SIGTERM before SIGKILL escalation. */
const KILL_GRACE_MS = 2_000;

/** Signals process group `-pid` (falling back to single `pid` on ESRCH unless `fallbackToPid` is false); false when gone or inaccessible. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0, fallbackToPid = true): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (!fallbackToPid || (error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Starts `command` with `args` in `cwd`, never through a shell, in its own detached process group so `kill()` can
 * terminate the whole group with SIGTERM -> SIGKILL escalation and restart reaping can clean up survivors.
 * The launch is checked (`launchConfigProblems`) as given, and a `budget` wraps it in `taskset`/`nice`/`ionice`.
 */
export function spawnRunner(
  command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}, budget?: ResourceBudget,
  containment?: ContainmentEnvironment,
): RunnerProcess {
  const problems = launchConfigProblems({ command, args, env });
  if (problems.length > 0) throw new Error(`"${command}" cannot be started safely: ${problems.join('; ')}`);
  const merged: NodeJS.ProcessEnv = { ...process.env, ...env };
  const run = budget === undefined
    ? { file: command, args, env: merged, cgroup: null }
    : contain(command, args, merged, budget, containment);
  const child = spawn(run.file, run.args, { cwd, env: run.env, detached: true, shell: false, stdio: ['pipe', 'pipe', 'inherit'] });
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
    once: child.once.bind(child) as RunnerProcess['once'],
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

/** relay-mcp as a runner starts it: this Node running `relay-mcp.mjs`, built into the same folder as `engineFile`. */
export function relayMcpCommand(engineFile: string): readonly string[] {
  return [process.execPath, join(dirname(engineFile), 'relay-mcp.mjs')];
}
