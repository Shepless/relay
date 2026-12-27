// The `relay service` commands: a `systemd --user` unit on Linux and a `launchd` LaunchAgent on macOS, each written
// from a pure renderer and driven through an injected command runner so tests never touch the real service manager.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { WORKER_HOME } from '@relay-v3/contract';
import { realClock } from '../updater/health';
import { LAUNCHD_LABEL, SERVICE_UNIT, WORKER_LAUNCHD_LABEL, WORKER_UNIT, plistPath, unitPath, type Layout } from './runtime';

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
}

/** Runs `cmd` with `args` (never through a shell) and reports its exit code; a command that cannot start is code 127. */
export type RunCommand = (cmd: string, args: readonly string[]) => Promise<CommandResult>;

/** Runs `cmd` for at most a minute; code 127 when it cannot start. */
export function execRun(cmd: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((done) => {
    execFile(cmd, [...args], { timeout: 60_000 }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 127) : 0;
      done({ code, stdout: String(stdout) });
    });
  });
}

export interface ServiceContext {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly user: string;
  readonly uid: number;
  readonly nodePath: string;
  /** The `PATH` of the process installing the service; baked into the unit so the service finds the user's tools. */
  readonly envPath: string;
  /** Relay's own tools `bin` (`layout.toolsBinDir`), where `relay` installs the AI CLIs; on the service's `PATH`. */
  readonly toolsBinDir: string;
  /** The install root when it is not the default `~/.relay`; a LaunchAgent gets no shell variables, so it is written into it. */
  readonly customInstallDir?: string;
  /** The `relay-cli.mjs` the service runs `serve` from; the `current` symlink path so an update takes effect on restart. */
  readonly entry: string;
  readonly run: RunCommand;
  /** Injected so waiting for launchd to finish a boot-out costs no real time in tests. */
  readonly sleep: (ms: number) => Promise<void>;
}

/** How long {@link stopService} waits for launchd to drop the agent after `bootout`: 35s, longer than the supervisor's 30s engine drain grace. */
const BOOTOUT_POLLS = 70;
const BOOTOUT_POLL_MS = 500;

interface ServiceStatus {
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly active: boolean;
}

/** The context for the installed user service; services run `current/` so an update takes effect on restart, a run outside an install uses `script` itself. */
export function serviceContextOf(layout: Layout, script: string): ServiceContext {
  const current = join(layout.currentLink, 'dist', 'relay-cli.mjs');
  return { platform: process.platform, home: homedir(), user: userInfo().username, uid: process.getuid?.() ?? 0, nodePath: process.execPath, envPath: process.env.PATH ?? '', toolsBinDir: layout.toolsBinDir, ...(layout.installDir === join(homedir(), '.relay') ? {} : { customInstallDir: layout.installDir }), entry: existsSync(current) ? current : script, run: execRun, sleep: realClock.sleep };
}

const guiTarget = (ctx: ServiceContext, label: string): string => `gui/${ctx.uid}/${label}`;
const logDir = (home: string): string => join(home, 'Library', 'Logs', 'Relay');
const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Quotes a systemd value: newlines would start a new directive, `%` is a specifier, `"` and `\` need escaping. */
const quoteUnit = (text: string): string => `"${text.replace(/[\r\n]/g, '').replace(/%/g, '%%').replace(/(["\\])/g, '\\$1')}"`;

/**
 * The `PATH` a service runs with. launchd and systemd start units with a minimal one, so `gh` (Homebrew), Docker Desktop and
 * the AI CLIs would be missing; this keeps the installer's own `PATH`, node's directory and the usual tool directories, once each.
 */
function servicePathOf(ctx: ServiceContext): string {
  const { platform, home, nodePath, envPath, toolsBinDir } = ctx;
  const standard = [
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.relay', 'bin'),
    toolsBinDir,
    join(dirname(toolsBinDir), 'cargo', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.docker', 'bin'),
    ...(platform === 'darwin' ? ['/Applications/Docker.app/Contents/Resources/bin'] : []),
    '/usr/local/sbin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return [...new Set([...envPath.split(':'), dirname(nodePath), ...standard].filter(Boolean))].join(':');
}

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false; // a link that is missing or dangling is not an alias
  }
}

/**
 * `process.execPath` of a Homebrew Node names its versioned Cellar folder, which an upgrade removes. The prefix's `bin`
 * link (or, for a keg-only formula such as `node@22`, its `opt` link) survives; used only while it is this same binary.
 */
function stableNodePath(nodePath: string): string {
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(nodePath);
  if (!cellar) return nodePath;
  const [, prefix = '', formula = ''] = cellar;
  const aliases = [join(prefix, 'bin', 'node'), join(prefix, 'opt', formula, 'bin', 'node')];
  return aliases.find((alias) => sameFile(alias, nodePath)) ?? nodePath;
}

export function renderSystemdUnit(nodePath: string, entry: string, path: string): string {
  return `[Unit]
Description=Relay
After=network-online.target

[Service]
ExecStart=${quoteUnit(nodePath)} ${quoteUnit(entry)} serve
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production
Environment=${quoteUnit(`PATH=${path}`)}

[Install]
WantedBy=default.target
`;
}

/**
 * The worker's unit. It runs the daemon itself (no wrapper in between), and `KillMode=control-group` makes systemd
 * kill every process any job started when the service stops or the daemon dies, so nothing needs a watchdog.
 */
function renderWorkerUnit(nodePath: string, entry: string, path: string, workerHome?: string): string {
  return `[Unit]
Description=Relay worker
After=network-online.target

[Service]
ExecStart=${quoteUnit(nodePath)} ${quoteUnit(entry)} run
Restart=on-failure
RestartSec=3
KillMode=control-group
TimeoutStopSec=20
Environment=${quoteUnit(`PATH=${path}`)}
${workerHome ? `Environment=${quoteUnit(`${WORKER_HOME.variable}=${workerHome}`)}\n` : ''}
[Install]
WantedBy=default.target
`;
}

interface LaunchAgent {
  readonly label: string;
  readonly args: readonly string[];
  /** The log file name, before `.out.log` and `.err.log`. */
  readonly log: string;
  readonly env: Readonly<Record<string, string>>;
}

/** A LaunchAgent that starts at login and is revived unless it exits cleanly. */
function renderPlist(home: string, agent: LaunchAgent): string {
  const args = agent.args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n');
  const env = Object.entries(agent.env).map(([key, value]) => `    <key>${key}</key>\n    <string>${xml(value)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${agent.label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(join(logDir(home), `${agent.log}.out.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logDir(home), `${agent.log}.err.log`))}</string>
</dict>
</plist>
`;
}

/** The only installer variable an agent keeps besides `PATH`; the rest of the environment may hold secrets. */
const installDirEnv = (installDir: string | undefined): Record<string, string> => (installDir ? { RELAY_INSTALL_DIR: installDir } : {});

export function renderLaunchdPlist(nodePath: string, entry: string, home: string, path: string, installDir?: string): string {
  const env = { NODE_ENV: 'production', PATH: path, ...installDirEnv(installDir) };
  return renderPlist(home, { label: LAUNCHD_LABEL, args: [nodePath, entry, 'serve'], log: 'relay', env });
}

/** The worker's agent. launchd kills the job's process group when the daemon stops or dies, taking its jobs with it. */
function renderWorkerLaunchdPlist(nodePath: string, entry: string, home: string, path: string, installDir?: string, workerHome?: string): string {
  const env = { PATH: path, ...installDirEnv(installDir), ...(workerHome ? { [WORKER_HOME.variable]: workerHome } : {}) };
  return renderPlist(home, { label: WORKER_LAUNCHD_LABEL, args: [nodePath, entry, 'run'], log: 'relay-worker', env });
}

function installServerAgent(ctx: ServiceContext): Promise<null> {
  const stable = { ...ctx, nodePath: stableNodePath(ctx.nodePath) };
  return installLaunchd(ctx, LAUNCHD_LABEL, renderLaunchdPlist(stable.nodePath, ctx.entry, ctx.home, servicePathOf(stable), ctx.customInstallDir));
}

function installWorkerAgent(ctx: ServiceContext, entry: string, workerHome?: string): Promise<null> {
  const stable = { ...ctx, nodePath: stableNodePath(ctx.nodePath) };
  return installLaunchd(ctx, WORKER_LAUNCHD_LABEL, renderWorkerLaunchdPlist(stable.nodePath, entry, ctx.home, servicePathOf(stable), ctx.customInstallDir, workerHome));
}

function unsupported(ctx: ServiceContext): Error {
  return new Error(`Relay has no user service for ${ctx.platform}; run \`relay serve\` under your own supervisor`);
}

async function mustRun(ctx: ServiceContext, cmd: string, args: readonly string[]): Promise<void> {
  const result = await ctx.run(cmd, args);
  if (result.code !== 0) throw new Error(`${cmd} ${args.join(' ')} failed with exit code ${result.code}`);
}

async function installUnit(ctx: ServiceContext, unit: string, text: string): Promise<string | null> {
  await mkdir(dirname(unitPath(ctx.home, unit)), { recursive: true });
  await writeFile(unitPath(ctx.home, unit), text);
  await mustRun(ctx, 'systemctl', ['--user', 'daemon-reload']);
  await mustRun(ctx, 'systemctl', ['--user', 'enable', unit]);
  // `enable --now` leaves an already-running unit on the old binary and PATH; `restart` also starts a stopped one
  await mustRun(ctx, 'systemctl', ['--user', 'restart', unit]);
  // linger keeps the user service running after logout; polkit may refuse it, which only costs that
  const linger = await ctx.run('loginctl', ['enable-linger', ctx.user]);
  return linger.code === 0 ? null : 'Could not enable linger: Relay will stop when you log out (try `sudo loginctl enable-linger $USER`).';
}

async function uninstallUnit(ctx: ServiceContext, unit: string): Promise<void> {
  await ctx.run('systemctl', ['--user', 'disable', '--now', unit]);
  await rm(unitPath(ctx.home, unit), { force: true });
  await mustRun(ctx, 'systemctl', ['--user', 'daemon-reload']);
}

async function unitStatus(ctx: ServiceContext, unit: string): Promise<ServiceStatus> {
  const installed = await readFile(unitPath(ctx.home, unit)).then(() => true, () => false);
  const enabled = (await ctx.run('systemctl', ['--user', 'is-enabled', unit])).code === 0;
  const active = (await ctx.run('systemctl', ['--user', 'is-active', unit])).code === 0;
  return { installed, enabled, active };
}

async function installLaunchd(ctx: ServiceContext, label: string, plist: string): Promise<null> {
  const file = plistPath(ctx.home, label);
  await mkdir(dirname(file), { recursive: true });
  await mkdir(logDir(ctx.home), { recursive: true });
  await writeFile(file, plist);
  await stopLaunchd(ctx, label); // bootstrapping while launchd still tears the old job down fails with exit code 5
  await mustRun(ctx, 'launchctl', ['bootstrap', `gui/${ctx.uid}`, file]);
  return null;
}

async function launchdStatus(ctx: ServiceContext, label: string): Promise<ServiceStatus> {
  const print = await ctx.run('launchctl', ['print', guiTarget(ctx, label)]);
  // a job can stay loaded after its plist is deleted by hand; it still counts as installed so uninstall boots it out
  const installed = print.code === 0 || (await readFile(plistPath(ctx.home, label)).then(() => true, () => false));
  // loaded is not running: a job that exited stays listed, with no pid
  const active = print.code === 0 && /^\s*(?:state = running|pid = \d+)$/m.test(print.stdout);
  return { installed, enabled: installed, active };
}

/** Boots the agent out (launchd's KeepAlive would revive a killed job) and waits until it is gone. */
async function stopLaunchd(ctx: ServiceContext, label: string): Promise<void> {
  await ctx.run('launchctl', ['bootout', guiTarget(ctx, label)]); // not loaded is already stopped
  // `bootout` can return while the job is still being torn down; callers restore databases next, so wait until it is gone
  for (let poll = 0; poll < BOOTOUT_POLLS; poll++) {
    if ((await ctx.run('launchctl', ['print', guiTarget(ctx, label)])).code !== 0) return;
    await ctx.sleep(BOOTOUT_POLL_MS);
  }
  throw new Error(`launchd still lists ${label} ${(BOOTOUT_POLLS * BOOTOUT_POLL_MS) / 1000}s after bootout`);
}

async function uninstallLaunchd(ctx: ServiceContext, label: string): Promise<void> {
  await stopLaunchd(ctx, label);
  await rm(plistPath(ctx.home, label), { force: true });
}

/** The `relay worker service` actions: a `systemd --user` unit on Linux, a LaunchAgent on macOS. */
export function workerService(ctx: ServiceContext, workerHome?: string) {
  const entry = join(dirname(ctx.entry), 'relay-worker.mjs');
  const onPlatform = async <T>(linux: () => Promise<T>, darwin: () => Promise<T>): Promise<T> => {
    if (ctx.platform === 'linux') return linux();
    if (ctx.platform === 'darwin') return darwin();
    throw new Error(`A Relay worker has no user service for ${ctx.platform}; run \`relay worker run\` under your own supervisor`);
  };
  return {
    install: (): Promise<string | null> =>
      onPlatform(
        () => installUnit(ctx, WORKER_UNIT, renderWorkerUnit(ctx.nodePath, entry, servicePathOf(ctx), workerHome)),
        () => installWorkerAgent(ctx, entry, workerHome),
      ),
    status: (): Promise<ServiceStatus> => onPlatform(() => unitStatus(ctx, WORKER_UNIT), () => launchdStatus(ctx, WORKER_LAUNCHD_LABEL)),
    uninstall: (): Promise<void> => onPlatform(() => uninstallUnit(ctx, WORKER_UNIT), () => uninstallLaunchd(ctx, WORKER_LAUNCHD_LABEL)),
  };
}

/** Writes the unit or agent and starts it; returns a non-fatal warning (e.g. linger refused) when there is one. */
export async function installService(ctx: ServiceContext): Promise<string | null> {
  if (ctx.platform === 'linux') return installUnit(ctx, SERVICE_UNIT, renderSystemdUnit(ctx.nodePath, ctx.entry, servicePathOf(ctx)));
  if (ctx.platform === 'darwin') return installServerAgent(ctx);
  throw unsupported(ctx);
}

export async function serviceStatus(ctx: ServiceContext): Promise<ServiceStatus> {
  if (ctx.platform === 'linux') return unitStatus(ctx, SERVICE_UNIT);
  if (ctx.platform === 'darwin') return launchdStatus(ctx, LAUNCHD_LABEL);
  throw unsupported(ctx);
}

export async function uninstallService(ctx: ServiceContext): Promise<void> {
  if (ctx.platform === 'linux') return uninstallUnit(ctx, SERVICE_UNIT);
  if (ctx.platform === 'darwin') return uninstallLaunchd(ctx, LAUNCHD_LABEL);
  throw unsupported(ctx);
}

/** Starts the installed service if stopped (`relay start`, or after {@link stopService}); a no-op when it already runs. */
export async function startService(ctx: ServiceContext): Promise<void> {
  if (ctx.platform === 'linux') return mustRun(ctx, 'systemctl', ['--user', 'start', SERVICE_UNIT]);
  if (ctx.platform === 'darwin') {
    await ctx.run('launchctl', ['bootstrap', `gui/${ctx.uid}`, plistPath(ctx.home)]); // already loaded is fine
    return mustRun(ctx, 'launchctl', ['kickstart', guiTarget(ctx, LAUNCHD_LABEL)]);
  }
  throw unsupported(ctx);
}

/** Stops the service and keeps it stopped (launchd's KeepAlive would revive a killed job, so the agent is booted out). */
export async function stopService(ctx: ServiceContext): Promise<void> {
  if (ctx.platform === 'linux') return mustRun(ctx, 'systemctl', ['--user', 'stop', SERVICE_UNIT]);
  if (ctx.platform === 'darwin') return stopLaunchd(ctx, LAUNCHD_LABEL);
  throw unsupported(ctx);
}

/** Restarts the installed service onto whatever `entry` now points at. */
export async function restartService(ctx: ServiceContext): Promise<void> {
  if (ctx.platform === 'linux') return mustRun(ctx, 'systemctl', ['--user', 'restart', SERVICE_UNIT]);
  if (ctx.platform === 'darwin') return mustRun(ctx, 'launchctl', ['kickstart', '-k', guiTarget(ctx, LAUNCHD_LABEL)]);
  throw unsupported(ctx);
}
