// The `relay` command. `serve` runs the server in the foreground (what the service units run); `start` makes sure one
// is running and opens it; the rest manage the service, updates and the host's sign-in.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WORKER_HOME } from '@relay-v3/contract';
import { realClock } from '../updater/health';
import { commandOf, installRelayService, launchArgsOf, startRelay } from './launch';
import { releasePidFile } from './pid-file';
import { fetchHealth, layoutOf, MIN_NODE, nodeVersionOk, openBrowser, pidAlive, portOf, detectInstallMode, realProbe, workerPairingFile, type InstallMode } from './runtime';
import { applyUpdate, latestRelease, parseApplyArgs, serverControlFor, spawnApply, stageRelease, type DirectOps } from './self-update';
import { uninstallFlagsOf, uninstallRelay } from './uninstall';
import { execRun, installService, restartService, serviceContextOf, serviceStatus, startService, uninstallService, workerService } from './service';
import { readSecret, workerCommand } from './worker';

/** Replaced by esbuild's `define` in scripts/build.mjs. */
declare const __RELAY_BUILD_VERSION__: string | undefined;
const VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : '0.0.0-dev';
const SCRIPT = fileURLToPath(import.meta.url);
const HELP = `relay [start] [path] [--no-open] | serve | service install [--no-open]|status|uninstall | uninstall [--purge] [--yes] | update [--check] [--version <v>] | auth token|reset | worker join <server-url>|pair <server-url>|run|service install|status|uninstall | --version`;
const env = process.env;
const layout = layoutOf(env);
const globalDbPath = join(layout.dataHome, layout.globalDbName);
const out = (line: string): void => void process.stdout.write(`${line}\n`);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const mode = (): InstallMode => detectInstallMode(realProbe(SCRIPT));
/**
 * Read when a command needs it, not at load: the UI can move the port (saved in the host database) at any time. The
 * database helpers (`node:sqlite`) are imported only when no port variable answers first.
 */
async function localPort(): Promise<number> {
  let needsStored = false;
  const fromEnv = portOf(env, () => ((needsStored = true), null));
  if (!needsStored) return fromEnv;
  const { storedPort } = await import('./auth-cli');
  return portOf(env, () => storedPort(layout.dataHome, globalDbPath));
}

const serviceContext = () => serviceContextOf(layout, SCRIPT);

const helper = () => workerService(serviceContext(), env[WORKER_HOME.variable]);
const pairingFile = workerPairingFile(env);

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
      const release = child.pid ? releasePidFile(layout.pidFile, child.pid) : Promise.resolve();
      release
        .catch((error: unknown) => void process.stderr.write(`relay: could not clear ${layout.pidFile}: ${error instanceof Error ? error.message : String(error)}\n`))
        .then(() => done(code ?? 1));
    });
  });
}

/** What the launch flows need, wired to this host; the port is read now because the UI can move it at any time. */
async function launchDeps() {
  const port = await localPort();
  return { port, out, openBrowser, waitHealthy: (ms: number) => waitHealthy(port, ms) };
}

async function start(rest: readonly string[]): Promise<number> {
  const ctx = serviceContext();
  const base = await launchDeps();
  const deps = {
    ...base,
    healthy: async () => (await fetchHealth(base.port))?.ok === true,
    serviceInstalled: async () => isNativeService(mode()) && (await serviceStatus(ctx)).installed,
    startService: () => startService(ctx),
    serve,
  };
  return startRelay(deps, launchArgsOf(rest));
}

async function service(action: string | undefined, rest: readonly string[]): Promise<number> {
  const ctx = serviceContext();
  if (action === 'install') {
    return installRelayService({ ...(await launchDeps()), install: () => installService(ctx) }, launchArgsOf(rest).open);
  } else if (action === 'status') {
    const status = await serviceStatus(ctx);
    out(`installed: ${status.installed}\nenabled: ${status.enabled}\nactive: ${status.active}`);
  } else if (action === 'uninstall') {
    await uninstallService(ctx);
    out('Relay service removed.');
  } else {
    return out('usage: relay service install [--no-open]|status|uninstall'), 1;
  }
  return 0;
}

async function uninstall(argv: readonly string[]): Promise<number> {
  const flags = uninstallFlagsOf(argv);
  const ctx = serviceContext();
  const direct = directOps();
  const supported = ctx.platform === 'linux' || ctx.platform === 'darwin';
  return uninstallRelay(
    {
      layout,
      mode: mode(),
      home: homedir(),
      platform: process.platform,
      out,
      serviceInstalled: async () => supported && (await serviceStatus(ctx)).installed,
      removeService: () => uninstallService(ctx),
      workerInstalled: async () => supported && (await helper().status()).installed,
      removeWorker: () => helper().uninstall(),
      workerPairing: existsSync(pairingFile) ? pairingFile : null,
      readPid: direct.readPid,
      kill: direct.kill,
      alive: direct.alive,
      sleep,
      remove: (path) => rm(path, { recursive: true, force: true }),
      removeIfEmpty: (path) => rmdir(path).catch((error: NodeJS.ErrnoException) => {
        if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code ?? '')) throw error;
      }),
      interactive: Boolean(process.stdin.isTTY),
      confirm: async (question) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
        } finally {
          rl.close();
        }
      },
    },
    flags,
  );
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
  await spawnApply(process.execPath, SCRIPT, { from: VERSION, to: release.version, port: await localPort(), mode: current });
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
    releasePid: (pid) => releasePidFile(layout.pidFile, pid),
  };
}

async function applyDetached(argv: readonly string[]): Promise<number> {
  const plan = parseApplyArgs(argv);
  const { backupRelay, restoreDatabases } = await import('../updater/backup');
  const status = await applyUpdate(
    { layout, clock: realClock, health: (p) => fetchHealth(p), backup: (home, dir, keep) => backupRelay(home, dir, keep, undefined, layout.globalDbName), restore: (backup, home) => restoreDatabases(backup, home, undefined, layout.globalDbName), server: serverControlFor(plan.mode, serviceContext(), directOps(), realClock), pidAlive },
    plan,
  );
  return status === 'succeeded' ? 0 : 1;
}

async function auth(action: string | undefined): Promise<number> {
  const { noDataMessage, readToken, resetAccess } = await import('./auth-cli');
  if (action === 'token') {
    const result = await readToken(layout.dataHome, globalDbPath);
    out('token' in result ? result.token : result.message);
    return 'token' in result ? 0 : 1;
  }
  if (action !== 'reset') return out('usage: relay auth token|reset'), 1;
  const was = resetAccess(layout.dataHome, globalDbPath);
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

const workerEntry = join(dirname(SCRIPT), 'relay-worker.mjs');

/** Runs `relay-worker.mjs` until it exits; `input` reaches it on standard input, never as an argument or variable. */
function runWorkerProgram(args: readonly string[], input?: string): Promise<number> {
  const child = spawn(process.execPath, [workerEntry, ...args], { stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'] });
  child.stdin?.end(`${input}\n`);
  const forward = (signal: NodeJS.Signals) => () => void child.kill(signal);
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
  return new Promise((done, fail) => {
    child.on('error', fail);
    child.on('exit', (code) => done(code ?? 1));
  });
}

const worker = (argv: readonly string[]): Promise<number> => workerCommand(argv, {
  out,
  run: runWorkerProgram,
  readCode: () => readSecret('Pairing code: ', process.stdin, process.stdout),
  paired: () => existsSync(pairingFile),
  service: helper(),
});

const version = (): number => (out(`v${VERSION}`), 0);
const COMMANDS: Readonly<Record<string, (rest: readonly string[]) => Promise<number> | number>> = {
  start,
  serve: () => serve({}),
  service: (rest) => service(rest[0], rest.slice(1)),
  uninstall,
  update,
  auth: (rest) => auth(rest[0]),
  worker,
  '--version': version,
  '-v': version,
  '_apply-update': applyDetached,
};

function dispatch(command: string | undefined, rest: readonly string[]): Promise<number> | number {
  const name = command ?? 'start';
  if (Object.hasOwn(COMMANDS, name)) return COMMANDS[name]!(rest);
  return out(HELP), command === '--help' || command === '-h' ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  if (!nodeVersionOk(process.versions.node)) return out(`Relay needs Node ${MIN_NODE.join('.')} or newer; this is ${process.versions.node}.`), 1;
  const { command, rest } = commandOf(argv);
  return dispatch(command, rest);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`relay: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
