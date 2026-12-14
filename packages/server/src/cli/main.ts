// The `relay` command. `serve` runs the server in the foreground (what the service units run); `start` makes sure one
// is running and opens it; the rest manage the service, updates and the host's sign-in.
import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { backupRelay, restoreDatabases } from '../updater/backup';
import { realClock } from '../updater/health';
import { noDataMessage, readToken, resetAccess, storedPort } from './auth-cli';
import { fetchHealth, layoutOf, MIN_NODE, nodeVersionOk, openBrowser, portOf, detectInstallMode, realProbe, type InstallMode } from './runtime';
import { applyUpdate, latestRelease, parseApplyArgs, serverControlFor, spawnApply, stageRelease, type DirectOps } from './self-update';
import { installService, restartService, serviceStatus, startService, uninstallService, type CommandResult, type ServiceContext } from './service';

/** Replaced by esbuild's `define` in scripts/build.mjs. */
declare const __RELAY_BUILD_VERSION__: string | undefined;
const VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : '0.0.0-dev';
const SCRIPT = fileURLToPath(import.meta.url);
const HELP = `relay [start [path]] | serve | service install|status|uninstall | update [--check] [--version <v>] | auth token|reset | --version`;
const env = process.env;
const layout = layoutOf(env);
const out = (line: string): void => void process.stdout.write(`${line}\n`);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const mode = (): InstallMode => detectInstallMode(realProbe(SCRIPT));
/** Read when a command needs it, not at load: the UI can move the port (saved in `global.db`) at any time. */
const localPort = (): number => portOf(env, () => storedPort(layout.dataHome));

function execRun(cmd: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((done) => {
    execFile(cmd, [...args], { timeout: 60_000 }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 127) : 0;
      done({ code, stdout: String(stdout) });
    });
  });
}

/** Services run `current/` so an update takes effect on restart; a run outside an install uses the script itself. */
function serviceContext(): ServiceContext {
  const current = join(layout.currentLink, 'dist', 'relay-cli.mjs');
  return { platform: process.platform, home: homedir(), user: userInfo().username, uid: process.getuid?.() ?? 0, nodePath: process.execPath, entry: existsSync(current) ? current : SCRIPT, run: execRun };
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const serverEntry = (): string => join(dirname(SCRIPT), 'relay-server.mjs');
const isNativeService = (m: InstallMode): boolean => m === 'native-systemd' || m === 'native-launchd';

async function waitHealthy(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await fetchHealth(port))?.ok) return true;
    await sleep(500);
  }
  return false;
}

function reveal(url: string): void {
  if (!openBrowser(url)) out(`Open ${url} in a browser.`);
}

/** Runs `relay-server.mjs` in the foreground until it exits, forwarding SIGINT/SIGTERM; resolves with its exit code. */
async function serve(extraEnv: Readonly<Record<string, string>>, onListening?: () => void): Promise<number> {
  await mkdir(layout.installDir, { recursive: true });
  const child = spawn(process.execPath, [serverEntry()], { stdio: 'inherit', env: { ...env, ...extraEnv } });
  if (child.pid) await writeFile(layout.pidFile, String(child.pid));
  const forward = (signal: NodeJS.Signals) => () => void child.kill(signal);
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
  onListening?.();
  return new Promise((done) => {
    child.on('exit', (code) => {
      // `_apply-update` may already have recorded the server that replaces this one; only our own pid is ours to clear
      void readFile(layout.pidFile, 'utf8')
        .then((pid) => (pid.trim() === String(child.pid) ? rm(layout.pidFile, { force: true }) : undefined))
        .catch(() => undefined) // no pidfile left: nothing to clear
        .then(() => done(code ?? 1));
    });
  });
}

async function start(path: string | undefined): Promise<number> {
  const port = localPort();
  const url = `http://127.0.0.1:${port}`;
  if ((await fetchHealth(port))?.ok) return reveal(url), 0;
  const ctx = serviceContext();
  if (isNativeService(mode()) && (await serviceStatus(ctx)).installed) {
    await startService(ctx);
    if (!(await waitHealthy(port, 15_000))) return out('Relay did not become healthy within 15 s; see `relay service status`.'), 1;
    return reveal(url), 0;
  }
  const extra = path ? { RELAY_INITIAL_PROJECT_PATH: resolve(path) } : {};
  return serve(extra, () => void waitHealthy(port, 30_000).then((ok) => ok && reveal(url)));
}

async function service(action: string | undefined): Promise<number> {
  const ctx = serviceContext();
  if (action === 'install') {
    const warning = await installService(ctx);
    out('Relay is installed as a user service and started.');
    if (warning) out(warning);
  } else if (action === 'status') {
    const status = await serviceStatus(ctx);
    out(`installed: ${status.installed}\nenabled: ${status.enabled}\nactive: ${status.active}`);
  } else if (action === 'uninstall') {
    await uninstallService(ctx);
    out('Relay service removed.');
  } else {
    return out('usage: relay service install|status|uninstall'), 1;
  }
  return 0;
}

async function update(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { check: { type: 'boolean' }, version: { type: 'string' } } });
  const current = mode();
  if (current === 'homebrew') return out('Relay was installed with Homebrew: run `brew upgrade relay`.'), 0;
  if (current === 'docker') return out('Relay runs in Docker: update it from System Settings → Server & Updates, or `docker compose pull && docker compose up -d`.'), 0;
  const found = await latestRelease(fetch, VERSION, values.version);
  if (!found) return out('No installable Relay release was found.'), 1;
  const { release } = found;
  if (values.check) return out(`current: v${VERSION}\nlatest: v${release.version}${found.newer ? ' (update available)' : ''}`), 0;
  if (release.version === VERSION || (!found.newer && !values.version)) return out(`Relay v${VERSION} is up to date.`), 0;
  if (!existsSync(layout.currentLink)) return out(`Relay is not installed under ${layout.installDir}; reinstall with install.sh to enable updates.`), 1;
  await stageRelease({ fetchFn: fetch, run: execRun, layout }, release);
  spawnApply(process.execPath, SCRIPT, { from: VERSION, to: release.version, port: localPort(), mode: current });
  out(`Updating to v${release.version} in the background; it backs up first and rolls back if the new version is unhealthy. See ${layout.stateFile}.`);
  return 0;
}

function directOps(): DirectOps {
  return {
    readPid: async () => Number(await readFile(layout.pidFile, 'utf8').catch(() => '')) || null,
    kill: (pid) => process.kill(pid, 'SIGTERM'),
    alive: pidAlive,
    spawnServer: () => {
      const child = spawn(process.execPath, [join(layout.currentLink, 'dist', 'relay-server.mjs')], { detached: true, stdio: 'ignore', env });
      child.unref();
      return child.pid ?? null;
    },
    writePid: (pid) => writeFile(layout.pidFile, String(pid)),
  };
}

async function applyDetached(argv: readonly string[]): Promise<number> {
  const plan = parseApplyArgs(argv);
  const status = await applyUpdate(
    { layout, clock: realClock, health: (p) => fetchHealth(p), backup: backupRelay, restore: restoreDatabases, server: serverControlFor(plan.mode, serviceContext(), directOps(), realClock), pidAlive },
    plan,
  );
  return status === 'succeeded' ? 0 : 1;
}

async function auth(action: string | undefined): Promise<number> {
  if (action === 'token') {
    const result = await readToken(layout.dataHome);
    out('token' in result ? result.token : result.message);
    return 'token' in result ? 0 : 1;
  }
  if (action !== 'reset') return out('usage: relay auth token|reset'), 1;
  const was = resetAccess(layout.dataHome);
  if (was === null) return out(noDataMessage(layout.dataHome)), 1;
  out(`Access reset to local-only (was: ${was}); the token and Cloudflare settings are cleared.`);
  const ctx = serviceContext();
  if (isNativeService(mode()) && (await serviceStatus(ctx)).active) {
    await restartService(ctx);
    out('The Relay service was restarted.');
  } else {
    out('Restart Relay for this to take effect.');
  }
  return 0;
}

function dispatch(command: string | undefined, rest: readonly string[]): Promise<number> | number {
  switch (command) {
    case undefined:
    case 'start': return start(rest[0]);
    case 'serve': return serve({});
    case 'service': return service(rest[0]);
    case 'update': return update(rest);
    case 'auth': return auth(rest[0]);
    case '--version':
    case '-v': return out(`v${VERSION}`), 0;
    case '_apply-update': return applyDetached(rest);
    default: return out(HELP), command === '--help' || command === '-h' ? 0 : 1;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  if (!nodeVersionOk(process.versions.node)) return out(`Relay needs Node ${MIN_NODE.join('.')} or newer; this is ${process.versions.node}.`), 1;
  const [command, ...rest] = argv;
  return dispatch(command, rest);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`relay: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
