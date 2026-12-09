// How the engine starts an AI tool: the launch its subscription was configured with (from `snapshot.quota`), or,
// before the host has sent its subscriptions, a built-in tool's default (the one installed on PATH when there is one,
// else fetched with `npx -y`). Always a program and its arguments, never through a shell, in the chat's folder with
// stdout and stdin piped to the session and stderr left on the engine's own; and the relay-mcp bridge every runner
// is given, the program built beside the engine's own.
import { isValidRunnerId, launchConfigProblems, type LaunchConfig, type RunnerKind, type Subscription } from '@relay-v3/contract';
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { contain, type ContainmentEnvironment, type ResourceBudget } from '../pipeline/containment';
import { killCommand, wrapCommand, type SandboxPlan } from '../sandbox/launch';
import { processIdentity, type ProcessIdentity, type SandboxKill } from '../sandbox/relay-sandbox';
import { runnerEnv } from '../sandbox/runner-env';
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
}

/** Whether `program` is an executable file in one of `path`'s folders. */
function onPath(program: string, path: string): boolean {
  return path.split(delimiter).some((folder) => {
    if (folder === '') return false;
    try {
      const candidate = join(folder, program);
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** Built-in tool `runner`'s default launch: the installed one on `path`, else through `npx -y`; null for any other tool. */
function defaultLaunchFor(runner: RunnerKind, path = process.env.PATH ?? ''): LaunchConfig | null {
  const known = Object.hasOwn(BUILT_IN_LAUNCHES, runner) ? BUILT_IN_LAUNCHES[runner] : undefined;
  if (!known) return null;
  const { installed, npx } = known;
  const [command = '', ...args] = npx === null || onPath(installed[0] ?? '', path) ? installed : ['npx', '-y', npx];
  return { command, args, env: {} };
}

/**
 * How `runner` is started: its subscription's launch and provider when the host has sent its subscriptions, else its
 * built-in default. A string says why it cannot be: an invalid id, no such subscription, or an unsafe launch.
 */
export function runnerLaunch(runner: string, subscriptions: readonly Subscription[] | null, path?: string): RunnerLaunch | string {
  if (!isValidRunnerId(runner)) return `This chat's AI tool "${runner}" is not one Relay runs`;
  const subscription = subscriptions?.find((candidate) => candidate.id === runner);
  const launch = subscriptions ? subscription?.launch : defaultLaunchFor(runner, path);
  if (!launch) return `The AI tool "${runner}" is not set up: add it under Subscriptions`;
  const problems = launchConfigProblems(launch);
  if (problems.length > 0) return `The AI tool "${runner}" cannot be started safely: ${problems.join('; ')}`;
  return { launch, providerKey: subscription?.providerKey ?? runner };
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

/** Signals a process group through the helper (`relay-sandbox kill` with a member's identity, rechecked by the helper). */
export type GroupKiller = (identity: ProcessIdentity, signal: NodeJS.Signals) => Promise<SandboxKill>;

/**
 * The killer for a runner held by `plan`: `relay-sandbox kill`, run as `relay-agent` through sudo under Option B (its
 * runners are UID 1001, so Relay's own UID would get EPERM), else as Relay. Null when there is no helper to run.
 */
export function groupKiller(plan: SandboxPlan | null | undefined): GroupKiller | null {
  if (!plan) return null;
  return (identity, signal) => new Promise((resolve, reject) => {
    const { file, args } = killCommand(plan, identity, osConstants.signals[signal]);
    execFile(file, args, { timeout: 10_000 }, (error, _stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      if (code === 0) resolve('signalled');
      else if (code === 3) resolve('mismatch');
      else if (code === 4) resolve('gone');
      else reject(new Error(`relay-sandbox kill failed (${code}): ${stderr.trim()}`));
    });
  });
}

/** Whether start time `a` (clock ticks since boot, as /proc gives it) is before `b`. */
function startedBefore(a: string, b: string): boolean {
  try {
    return BigInt(a) < BigInt(b);
  } catch {
    return true; // unreadable: never treated as ours
  }
}

/** The live processes of group `pgid` (from /proc), each with the identity it has now. */
export function groupMembers(pgid: number, proc = '/proc'): ProcessIdentity[] {
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch {
    return [];
  }
  const members: ProcessIdentity[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const identity = processIdentity(Number(entry));
    if (identity !== null && identity.pgid === pgid) members.push(identity);
  }
  return members;
}

/**
 * Who in a group whose leader has exited may still be signalled: a member (whose identity the helper rechecks), only
 * when the group has members and every one started no earlier than the leader did, so they are its descendants and
 * not some older group that pgid could name. Null: nothing to signal, or a group that is not provably the runner's.
 */
function survivingMember(identity: ProcessIdentity, members: readonly ProcessIdentity[]): ProcessIdentity | null {
  if (members.length === 0) return null;
  if (members.some((member) => startedBefore(member.starttime, identity.starttime))) return null;
  return members[0]!;
}

/**
 * Signals the process group a runner was started as (`identity`, read at fork), never a group whose leader's pid has
 * since been reused: while the leader lives with the start time it had, the signal goes through `killer` (the helper's
 * `relay-sandbox kill`, which checks pid, pgid and start time once more itself, as `relay-agent` under Option B) or
 * straight to the group. Once the leader has gone, the group is signalled only when it still has members and all of
 * them started after the leader (`survivingMember`): a pgid is never handed to a new process while its group has
 * members, and with none left there is nothing to hit. A live pid with another start time or group is left alone.
 */
export function signalRunnerGroup(
  identity: ProcessIdentity, signal: NodeJS.Signals, killer: GroupKiller | null, members: (pgid: number) => readonly ProcessIdentity[] = groupMembers,
): boolean {
  const now = processIdentity(identity.pid);
  if (now !== null && (now.starttime !== identity.starttime || now.pgid !== identity.pgid)) return false;
  const target = now !== null ? identity : survivingMember(identity, members(identity.pgid));
  if (target === null) return false;
  if (killer === null) return signalProcessGroup(identity.pgid, signal, false);
  void killer(target, signal).catch(() => signalProcessGroup(identity.pgid, signal, false));
  return true;
}

/** The pipe the sandbox helper reads its config from (fd 3): the config written and closed, an early exit ignored. */
function writeConfig(child: ReturnType<typeof spawn>, payload: Buffer | null): void {
  const pipe = payload === null ? null : child.stdio[3];
  if (!pipe || !('end' in pipe)) return;
  pipe.on('error', () => undefined); // the helper exiting early surfaces as its exit code, not an EPIPE
  pipe.end(payload);
}

/**
 * Starts `command` with `args` in `cwd`, never through a shell, in its own detached process group so `kill()` can
 * terminate the whole group with SIGTERM -> SIGKILL escalation and restart reaping can clean up survivors.
 * The launch is checked (`launchConfigProblems`) as given, before `sandbox` (`sandbox/launch.ts`) wraps it in
 * `relay-sandbox exec` and/or Option B's `sudo -u relay-agent`, and a `budget` wraps that in `taskset`/`nice`/`ionice`.
 * Its environment is `env` over the allowlisted part of the engine's own (`runnerEnv`), never all of it. The group's
 * `(pgid, starttime)` is read at fork, so no later signal can reach a reused pgid (`signalRunnerGroup`).
 */
export function spawnRunner(
  command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}, budget?: ResourceBudget,
  sandbox?: SandboxPlan | null, containment?: ContainmentEnvironment,
): RunnerProcess {
  const problems = launchConfigProblems({ command, args, env });
  if (problems.length > 0) throw new Error(`"${command}" cannot be started safely: ${problems.join('; ')}`);
  // never the engine's own environment: only its allowlisted part, so no Relay secret reaches `/proc/<pid>/environ`
  const merged = runnerEnv(process.env, env);
  const wrapped = wrapCommand(sandbox ?? null, command, args, merged);
  const run = budget === undefined
    ? { file: wrapped.file, args: wrapped.args, env: merged, cgroup: null }
    : contain(wrapped.file, wrapped.args, merged, budget, containment);
  const stdio = wrapped.configPayload === null ? ['pipe', 'pipe', 'inherit'] as const : ['pipe', 'pipe', 'inherit', 'pipe'] as const;
  const child = spawn(run.file, run.args, { cwd, env: run.env, detached: true, shell: false, stdio: [...stdio] });
  writeConfig(child, wrapped.configPayload);
  const identity = child.pid === undefined ? null : processIdentity(child.pid);
  // any plan has the helper (Landlock-ready host); Option B's runners are signalled as `relay-agent` through it
  const killer = groupKiller(sandbox);
  const signalGroup = (signal: NodeJS.Signals, fallbackToPid: boolean): boolean => {
    if (identity !== null) return signalRunnerGroup(identity, signal, killer);
    return child.pid !== undefined && signalProcessGroup(child.pid, signal, fallbackToPid);
  };
  run.cgroup?.attach(child.pid);
  let escalation: NodeJS.Timeout | undefined;
  let exited = false;
  child.once('exit', () => {
    exited = true;
    clearTimeout(escalation);
    escalation = undefined;
    signalGroup('SIGKILL', false);
    run.cgroup?.release();
  });
  // a runner that never started (or whose spawn failed) may emit no `exit`: its cgroup is not left behind
  child.once('error', () => run.cgroup?.release());
  return {
    get pid() { return child.pid; },
    sandboxed: wrapped.configPayload !== null,
    identity,
    stdin: child.stdin!,
    stdout: child.stdout!,
    once: child.once.bind(child) as RunnerProcess['once'],
    kill(signal?: NodeJS.Signals) {
      if (exited) return false;
      if (child.pid === undefined) return child.kill(signal);
      const sig = signal ?? 'SIGTERM';
      const sent = signalGroup(sig, true);
      if (sent && sig !== 'SIGKILL' && escalation === undefined) {
        escalation = setTimeout(() => {
          if (!exited) signalGroup('SIGKILL', true);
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
