// The one planner for how every ACP runner (Lead and owner chats, coordinated workers, pipeline steps) is held by the
// OS (M42/05): one place composes Landlock read-only (`relay-sandbox exec`), the session's narrow writable runtime
// folders (`provider-dirs.ts`) and gated Option B (`sudo -n -u relay-agent`); `acp/spawn.ts` then wraps the result in
// M43 containment (`taskset`/`nice`/`ionice`) and spawns it with `shell: false`. Fail-closed throughout: no live
// detection, no helper, a `fallback` host, or anything short of `unrestrictedExecute` means no Landlock wrap, and a
// runner that is not wrapped never gets `osReadOnly` (`osReadOnlyFor`).
//
// A look-only session's Landlock domain:
// - `/` read-only (so the project, the toolchain and every provider root, `~/.claude`, `~/.codex`, `~/.gemini`,
//   `~/.antigravity`, `~/.agy`, `~/.npm`, `~/.cache`, stay readable but never writable);
// - read-write only for the session's own runtime folder (TMPDIR, XDG_CACHE_HOME, npm_config_cache, CLAUDE_CONFIG_DIR),
//   the provider's narrow runtime paths `provider-dirs.ts` grants when they exist, and `/dev/null`;
// - TCP connect only to the ToolServer's loopback port, HTTPS/HTTP and any configured proxy's port; TCP bind refused.
//
// A builder session (`looksOnly === false`, M42/08) is held the same way, its worktree (`cwd`) writable beside its runtime
// folders: `HOME`, `~/.relay-v3` (the engine's databases, sibling worktrees), every provider root and `~/.bashrc` stay
// read-only, so a builder can no longer plant a hook in `~/.claude/settings.json`, poison another slice's worktree or
// rewrite Relay's state. It gets no TCP rule: builds and tests bind and connect to loopback ports of their own, and every
// loopback service it could reach (the ToolServer, relay-updater) wants a token it cannot read.
//
// `/proc` stays readable as a tree: Node's `process.memoryUsage()`, `os.cpus()` and vitest's workers read their own
// `/proc/<pid>` files, and a Landlock rule cannot name "the reader's own pid" for the children a runner starts (the
// `/proc/<pid>` inodes are per process), so a narrower grant hangs ordinary test runs. Another process's
// `/proc/<pid>/environ` and `mem` are refused all the same: the kernel checks ptrace-read access for them, which Landlock
// scopes to the sandbox's own domain, so a confined runner or check gets EACCES on the server's or the engine's
// environment even as the same UID (proved against the real kernel in `m42-sandbox.test.ts`). The server also reads
// `RELAY_UPDATER_TOKEN` from `RELAY_UPDATER_TOKEN_FILE` when given, so the token need never sit in its environment, and
// strips it before forking engines.
//
// Every path handed to the helper is resolved first (`landlockPaths`): the helper refuses a path with a symlink in any
// component (`RESOLVE_NO_SYMLINKS`), so a symlinked `$HOME` or `$TMPDIR` is granted by its real path, and a path that is
// itself a symlink is never granted at all (it could point anywhere).
//
// Option B moves builders off Relay's UID (still under Landlock): only on an `os-full` host, with `unrestrictedExecute`, opted in with
// `RELAY_OPTION_B=1`, and only for a session whose worktree sits under `AGENT_WORK_ROOT`. Anything else (an
// `os-landlock` host with one mount, a look-only chat in the project's own folder) keeps the runner on Relay's UID,
// where its sign-ins are, so no AI login breaks.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { concurrencyHints } from '../pipeline/containment';
import { AGENT_HOME, type SandboxStatus } from './detect';
import type { AgentFiles } from './provider-dirs';
import { encodeSandboxConfig, locateSandbox, type SandboxConfig } from './relay-sandbox';

/** Where Option B build worktrees live: `relay-agent`'s persistent home, setgid 2750 `relay:relay-agent` (deploy/Dockerfile). */
export const AGENT_WORK_ROOT = join(AGENT_HOME, 'work');
/** The runner user Option B starts runners as. */
const AGENT_USER = 'relay-agent';
/** sudo at its fixed path: never PATH. */
const SUDO = '/usr/bin/sudo';
/** The helper reads its config from this fd (`relay-sandbox.ts`). */
const CONFIG_FD = 3;
/** Ports a look-only runner may connect to beside its ToolServer: its provider's API over HTTPS (and HTTP redirects). */
const WEB_PORTS: readonly number[] = [443, 80];
const PROXY_VARS: readonly string[] = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
/** The names M43 containment's hints may set (`concurrencyHints`): kept through sudo with the runner's own. */
const HINT_NAMES: readonly string[] = Object.keys(concurrencyHints(1, 1, {}));
/** `relay-agent`'s GID in the image (deploy/Dockerfile). */
const AGENT_GID = 1001;

/** What the engine knows of its host's sandbox: the live detection, the helper, and the Option B opt-in. */
export interface SandboxHostState {
  /** `detect.ts`'s verdict, as last read. */
  readonly status: SandboxStatus;
  /** The `relay-sandbox` helper's path, or null when it is not installed. */
  readonly helper: string | null;
  /** `RELAY_OPTION_B=1`: the owner asked for runners as `relay-agent`. */
  readonly optionB: boolean;
  /** Where Option B worktrees live (`AGENT_WORK_ROOT`). */
  readonly agentWorkRoot: string;
  /** `relay-agent`'s group id, when known: Option B hands the session folder over to it. */
  readonly agentGid: number | null;
}

/** The host state for `status`, the helper found at its fixed paths and the opt-in read from `env`. */
export function sandboxHostState(
  status: SandboxStatus, env: NodeJS.ProcessEnv = process.env, helper: string | null = locateSandbox(), agentGid: number | null = AGENT_GID,
): SandboxHostState {
  return { status, helper, optionB: env['RELAY_OPTION_B'] === '1', agentWorkRoot: AGENT_WORK_ROOT, agentGid };
}

/** Whether Landlock may hold runners: a live detection that lifted bash, and the helper to apply it with. */
function landlockReady(host: SandboxHostState | null | undefined): host is SandboxHostState & { helper: string } {
  return host?.status.unrestrictedExecute === true && host.status.mode !== 'fallback' && host.helper !== null;
}

/** Whether `path` is `root` or beneath it (resolved, never by prefix alone). */
export function isUnder(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Whether Option B runs a session in `cwd` as `relay-agent`: an `os-full` host with `unrestrictedExecute` and the helper,
 * the owner's `RELAY_OPTION_B=1`, `relay-agent`'s group known (to hand the session folder over), and `cwd` under
 * `AGENT_WORK_ROOT`. Every one is required. The one gate: `planLaunch` applies it, and a session reads its verdict from
 * the plan (`SandboxPlan.optionB`), never decides again.
 */
export function optionBActive(host: SandboxHostState | null | undefined, cwd: string): boolean {
  if (!landlockReady(host) || host.status.mode !== 'os-full' || !host.optionB || host.agentGid === null) return false;
  return isUnder(cwd, host.agentWorkRoot);
}

/** Whether new build worktrees go under `AGENT_WORK_ROOT`: Option B would hold their builders. */
export function optionBWorktrees(host: SandboxHostState | null | undefined): boolean {
  return optionBActive(host, host?.agentWorkRoot ?? '/');
}

/** What a session asks of the planner. */
export interface LaunchRequest {
  readonly looksOnly: boolean;
  readonly cwd: string;
  /** The session's runtime grants (`provider-dirs.ts`). */
  readonly runtime: { readonly readOnly: readonly string[]; readonly readWrite: readonly string[] };
  /** The runner's environment, where any proxy it must reach is named. */
  readonly env: Readonly<Record<string, string>>;
  /** The ToolServer's loopback URL its relay-mcp must reach. */
  readonly toolUrl: string;
}

/** How a runner is held: Landlock's config (null: not wrapped) and whether it runs as `relay-agent` (with its group). */
export interface SandboxPlan {
  readonly helper: string;
  readonly config: SandboxConfig | null;
  readonly optionB: boolean;
  /** Option B only: `relay-agent`'s group, which the session folder is handed over to. */
  readonly agentGid?: number;
}

/** The TCP ports a sandboxed runner may connect to: the ToolServer's, the web's and any proxy's. */
export function allowedPorts(toolUrl: string, env: Readonly<Record<string, string>>): number[] {
  const ports = new Set(WEB_PORTS);
  for (const url of [toolUrl, ...PROXY_VARS.map((name) => env[name] ?? '')]) {
    const port = portOf(url);
    if (port !== null) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function portOf(url: string): number | null {
  try {
    const parsed = new URL(url);
    const port = parsed.port === '' ? ({ 'https:': 443, 'http:': 80 } as Record<string, number>)[parsed.protocol] : Number(parsed.port);
    return port !== undefined && Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/**
 * `paths` as the helper can open them: each that exists resolved to its real path (`realpathSync`), so a symlinked parent
 * (`$HOME`, `$TMPDIR`) never trips `RESOLVE_NO_SYMLINKS`; one that is itself a symlink dropped (it could point anywhere,
 * and the helper would refuse it); one this UID cannot look at (another UID's home, Option B) kept as given for the helper
 * to check itself. Duplicates after resolving are kept once, in order.
 */
export function landlockPaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const path of paths) {
    let resolved = path;
    try {
      if (lstatSync(path).isSymbolicLink()) continue;
      resolved = realpathSync(path);
    } catch {
      // missing or unreadable here: left as given (the helper refuses what it cannot open)
    }
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/** The Landlock config of a look-only session: `/` and the provider roots read-only, only its narrow folders writable. */
export function readOnlyConfig(request: LaunchRequest): SandboxConfig {
  const readWrite = landlockPaths([...request.runtime.readWrite, '/dev/null']);
  return { readOnly: landlockPaths(['/', ...request.runtime.readOnly]), readWrite, tcpConnect: allowedPorts(request.toolUrl, request.env) };
}

/**
 * The Landlock config of a builder session (`looksOnly === false`): `/` and the provider roots read-only, writable only
 * its worktree (`cwd`), its runtime folders and `/dev/null`. `HOME`, `~/.relay-v3`, the provider roots and every sibling
 * worktree stay read-only; no TCP rule (its tests bind and connect to their own loopback ports).
 */
export function builderConfig(request: Pick<LaunchRequest, 'cwd' | 'runtime'>): SandboxConfig {
  return { readOnly: landlockPaths(['/', ...request.runtime.readOnly]), readWrite: landlockPaths([realCwd(request.cwd), ...request.runtime.readWrite, '/dev/null']) };
}

/** The folder a session works in, fully resolved: the engine chose it, so a symlink to it is followed (and only that one). */
function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/** How an untrusted worktree command (a project check, a recipe install) is held: the helper and its Landlock config. */
export interface CommandSandbox {
  readonly helper: string;
  readonly config: SandboxConfig;
}

/**
 * How a shell command in worktree `cwd` is confined on `host` (`run-command.ts`), or null when Landlock cannot hold it
 * (the same fail-closed gate as runners: no live detection, no helper, a `fallback` host). `/` read-only, writable only
 * `cwd`, its own `scratch` folders (TMPDIR, caches) and `/dev/null`: never `~/.relay-v3`, a provider root or `HOME`. No
 * TCP rule: an install reaches its registry, a test its own loopback server.
 */
export function commandSandbox(host: SandboxHostState | null | undefined, cwd: string, scratch: readonly string[]): CommandSandbox | null {
  if (!landlockReady(host)) return null;
  return { helper: host.helper, config: builderConfig({ cwd, runtime: { readOnly: [], readWrite: scratch } }) };
}

/**
 * How a session in `cwd` is held on `host`, decided once: whether it runs as `relay-agent` (Option B, `optionBActive`)
 * and so where its runtime folder goes, then (`finish`) the Landlock config its runtime grants make. A session reads
 * `optionB` from here and from nowhere else, so its folder, its HOME and its token handoff always agree with the wrap.
 */
export interface LaunchGate {
  /** Option B: the group the session folder is handed to; null when the runner stays on Relay's UID. */
  readonly optionB: { readonly gid: number } | null;
}

/** The Option B half of `planLaunch`: decided before the session folder is made, since Option B decides where it goes. */
export function launchGate(host: SandboxHostState | null | undefined, cwd: string): LaunchGate {
  return { optionB: optionBActive(host, cwd) && host?.agentGid != null ? { gid: host.agentGid } : null };
}

/**
 * How `request`'s runner is held on `host`, or null when it runs as before (no live detection, no helper). Every runner
 * is wrapped in Landlock when the host is ready for it, on `os-landlock` and `os-full` alike: a look-only one read-only
 * (`readOnlyConfig`), a builder writable only in its worktree (`builderConfig`). Option B is `gate`'s verdict
 * (`launchGate`, made for the same host and folder), never decided a second time.
 */
export function planLaunch(host: SandboxHostState | null | undefined, request: LaunchRequest, gate: LaunchGate = launchGate(host, request.cwd)): SandboxPlan | null {
  if (!landlockReady(host)) return null;
  const config = request.looksOnly ? readOnlyConfig(request) : builderConfig(request);
  return gate.optionB === null ? { helper: host.helper, config, optionB: false } : { helper: host.helper, config, optionB: true, agentGid: gate.optionB.gid };
}

/** A program and its arguments as spawned, and the bytes to write down fd 3 (the helper's config), if any. */
export interface WrappedCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly configPayload: Buffer | null;
}

/**
 * `file` with `args` as `plan` holds it: `sudo -n -u relay-agent` outermost (Landlock sets no_new_privs, so sudo can
 * never run inside it), keeping the runner's own variables by name only (`--preserve-env`, never on the command line,
 * where any user could read a key) and fd 3 open for the helper (`-C 4`), then `relay-sandbox exec --config-fd 3 --`.
 */
export function wrapCommand(plan: SandboxPlan | null, file: string, args: readonly string[], env: Readonly<Record<string, string>>): WrappedCommand {
  if (plan === null) return { file, args, configPayload: null };
  const inner = plan.config === null ? [file, ...args] : [plan.helper, 'exec', '--config-fd', String(CONFIG_FD), '--', file, ...args];
  const configPayload = plan.config === null ? null : encodeSandboxConfig(plan.config);
  if (!plan.optionB) return { file: inner[0]!, args: inner.slice(1), configPayload };
  // M43 containment adds its hints after this wrap: their names are kept too (one not set is simply absent)
  const keep = [...new Set([...Object.keys(env), ...HINT_NAMES])].filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)).sort();
  const preserve = keep.length > 0 ? [`--preserve-env=${keep.join(',')}`] : [];
  const close = plan.config === null ? [] : ['-C', String(CONFIG_FD + 1)];
  return { file: SUDO, args: ['-n', ...close, '-u', AGENT_USER, ...preserve, '--', ...inner], configPayload };
}

/**
 * How to signal `identity`'s process group through the helper (`relay-sandbox kill`, which checks pid, pgid and start
 * time itself before it signals). Under Option B the group's runners are `relay-agent` (UID 1001): a signal from Relay's
 * UID gets EPERM, so the helper runs as `relay-agent` through the same sudo (sudoers lets relay run anything as
 * relay-agent, deploy/Dockerfile). Never through a shell.
 */
export function killCommand(plan: Pick<SandboxPlan, 'helper' | 'optionB'>, identity: { readonly pid: number; readonly pgid: number; readonly starttime: string }, signal: number): { file: string; args: string[] } {
  const kill = ['kill', String(identity.pid), String(identity.pgid), identity.starttime, String(signal)];
  return plan.optionB ? asAgent(plan.helper, kill) : { file: plan.helper, args: kill };
}

/** Runs `file` as `relay-agent` through sudo's argv form (`sudo -n -u relay-agent -- file ...args`), never a shell. */
function asAgent(file: string, args: readonly string[]): { file: string; args: string[] } {
  return { file: SUDO, args: ['-n', '-u', AGENT_USER, '--', file, ...args] };
}

/** coreutils at fixed paths, never PATH: what `agentFileOps` runs as `relay-agent`. */
const INSTALL = '/usr/bin/install';
const MV = '/usr/bin/mv';
const RM = '/usr/bin/rm';
const STAT = '/usr/bin/stat';

/** Runs `command` as `relay-agent`; false when it fails (a missing file, sudo refusing). */
function runAsAgent(file: string, args: readonly string[], run: typeof execFileSync): boolean {
  const command = asAgent(file, args);
  try {
    run(command.file, command.args, { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `path` is a regular file itself, as `relay-agent` sees it (`stat` without following a link): `install` follows
 * a symlink, so a link in `relay-agent`'s home would copy whatever it points at into the session.
 */
function agentRegularFile(path: string, run: typeof execFileSync): boolean {
  const command = asAgent(STAT, ['-c', '%F', '--', path]);
  try {
    const out = run(command.file, command.args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, encoding: 'utf8' });
    return String(out).trim() === 'regular file';
  } catch {
    return false;
  }
}

/**
 * Option B's file moves in `relay-agent`'s home, which the engine's UID cannot read: run as `relay-agent` through sudo
 * (`stat`, `install -m`, `mv -T`, `rm -f`, argv only, never a shell). Used for Claude's session config copy
 * (`provider-dirs.ts`). A source that is not a regular file (a symlink above all) is never copied in, and a staged
 * temp file a failed `mv` leaves is removed.
 */
export function agentFileOps(run: typeof execFileSync = execFileSync): AgentFiles {
  return {
    copyIn: (source, dest) => agentRegularFile(source, run) && runAsAgent(INSTALL, ['-m', '0660', '-T', '--', source, dest], run),
    replace: (staged, dest) => {
      const temp = `${dest}.relay-${randomBytes(6).toString('hex')}`;
      if (!runAsAgent(INSTALL, ['-m', '0600', '-T', '--', staged, temp], run)) return false;
      if (runAsAgent(MV, ['-f', '-T', '--', temp, dest], run)) return true;
      runAsAgent(RM, ['-f', '--', temp], run);
      return false;
    },
  };
}

/**
 * Whether a session's permission checks may treat it as held read-only by the kernel (`permissions.ts` `osReadOnly`):
 * only a look-only runner that was actually launched under `relay-sandbox` (`sandboxed === true`), on a host whose live
 * detection still says `unrestrictedExecute`. Anything else (fallback, no helper, a reachable Docker socket, local
 * sign-in, an unwrapped runner) is false.
 */
export function osReadOnlyFor(looksOnly: boolean, sandboxed: boolean | undefined, host: SandboxHostState | null | undefined): boolean {
  return looksOnly && sandboxed === true && landlockReady(host);
}
