// Installing tools on this worker, into its own tools folder where that needs no admin rights: the AI CLIs, and the
// standard toolchain (Git, Python, Rust, OpenSCAD, a headless browser). Only the recipes named here ever run: the
// server picks a tool, never a package or a command.
import {
  WORKER_PROVISIONABLE_TOOLS, type ServerFrame, type WorkerCapabilities, type WorkerFrame, type WorkerProvisionableTool,
} from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { TOOLS_FOLDER } from './credential';
import type { WorkerSession } from './link';
import { scrub } from './log-ring';
import type { Capabilities } from './probe';
import type { Supervise } from './supervision';

const PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' } as const;
const AGY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';
const RUSTUP_INSTALLER_URL = 'https://sh.rustup.rs';
/** Per command: an AI CLI stays within the server's wait for `tool_installed`; packages, a compiler or a browser get longer. */
const INSTALL_TIMEOUT_MS = 120_000;
const LONG_INSTALL_TIMEOUT_MS = 600_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_SCRIPT_BYTES = 2_000_000;
/** How much of a program's error output is kept while it runs, and sent back when it fails. */
const KEPT_CHARS = 4_000;
const ERROR_CHARS = 500;
const OPENSCAD_APP = '/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD';
/** Shared libraries a downloaded Chromium needs on Debian and Ubuntu; the sound library is named differently on newer releases. */
const CHROMIUM_LIBS = ['libnss3', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2', 'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3', 'libxrandr2', 'libgbm1'];

type Mutable<T extends readonly unknown[]> = T extends readonly (infer Item)[] ? Item[] : never;
type InstallFrame = Extract<ServerFrame, { type: 'install_tool' }>;
type ProvisionFrame = Extract<ServerFrame, { type: 'provision' }>;

interface RunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly supervise?: Supervise;
  readonly timeoutMs?: number;
}

/** Runs `command`; resolves with the end of what it printed, rejects with what went wrong. */
type Run = (command: string, args: readonly string[], options: RunOptions) => Promise<string>;
/** Saves the text at `url` to `file`. */
type Download = (url: string, file: string) => Promise<void>;

export interface ToolInstallOptions {
  readonly home: string;
  readonly capabilities: Capabilities;
  readonly run?: Run;
  readonly download?: Download;
  readonly platform?: NodeJS.Platform;
  /** 0 is root, which needs no `sudo`. */
  readonly uid?: number;
  /** The `ID=` of the operating system's release file, which tells Debian (a real Chromium package) from Ubuntu (a Snap stub). */
  readonly osId?: () => Promise<string>;
  readonly exists?: (path: string) => Promise<boolean>;
  /** Called once a tool is installed, before the machine is probed again: where it put programs must be on `PATH` by then. */
  readonly installed?: () => void;
  readonly supervise?: Supervise;
  readonly log?: (line: string) => void;
}

/** Its own process group, so a timeout or shutdown also ends what it started. Nothing of Relay's in its environment. */
const runCommand: Run = (command, args, { cwd, env: extra = {}, supervise, timeoutMs = INSTALL_TIMEOUT_MS }) => new Promise((done, fail) => {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RELAY_') && name !== 'NODE_ENV')), ...extra };
  const child = spawn(command, [...args], { cwd, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const forget = supervise?.(child.pid, cwd);
  let errors = '';
  let printed = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (text: string) => void (printed = `${printed}${text}`.slice(-KEPT_CHARS)));
  child.stderr.setEncoding('utf8').on('data', (text: string) => void (errors = `${errors}${text}`.slice(-KEPT_CHARS)));
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  let ended = false;
  const end = (failure: string | null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    forget?.();
    if (failure === null) done(printed);
    else fail(new Error(failure));
  };
  child.once('error', (error) => end(`${command} could not be started: ${error.message}`));
  child.once('close', (code) => {
    if (timedOut) return end(`${command} did not finish within ${timeoutMs / 1000} seconds`);
    end(code === 0 ? null : `${command} failed (exit ${code ?? 'none'}): ${errors.trim() || printed.trim()}`);
  });
});

const downloadScript: Download = async (url, file) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > MAX_SCRIPT_BYTES) throw new Error(`${url} is larger than expected`);
  await writeFile(file, body, { mode: 0o600 });
};

const osIdFromFile = async (): Promise<string> =>
  /^ID=("?)([\w.-]+)\1$/m.exec(await readFile('/etc/os-release', 'utf8').catch(() => ''))?.[2] ?? '';
const pathExists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** The end of the message is where the program says why, so that is what is kept of a long one. */
function shortError(error: unknown): string {
  const text = scrub(error instanceof Error ? error.message : String(error), []).trim();
  return (text.length > ERROR_CHARS ? `…${text.slice(1 - ERROR_CHARS)}` : text) || 'the install failed';
}

type Host = Required<Omit<ToolInstallOptions, 'capabilities' | 'supervise' | 'log' | 'installed'>> & {
  readonly supervise: Supervise | undefined;
  /** Whether apt's package lists were refreshed in this install job: fresh containers ship none, and old ones go stale. */
  readonly apt: { listsFresh: boolean };
};
/** What a recipe left undone that the tool may need (null when nothing), said if the tool then proves unusable. */
type Caveat = string | null;

const toolsOf = (host: Host): string => join(host.home, TOOLS_FOLDER);
const binOf = (host: Host): string => join(toolsOf(host), 'bin');
const exec = (host: Host, command: string, args: readonly string[], env?: Readonly<Record<string, string>>, timeoutMs?: number): Promise<string> =>
  host.run(command, args, { cwd: toolsOf(host), ...(env ? { env } : {}), ...(host.supervise ? { supervise: host.supervise } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
const has = (host: Host, command: string): Promise<boolean> => exec(host, command, ['--version']).then(() => true, () => false);

/** Downloads an installer script into its own temporary folder, runs it with `interpreter`, and always removes it. */
async function runInstaller(host: Host, url: string, interpreter: string, args: readonly string[], env?: Readonly<Record<string, string>>, timeoutMs?: number): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'relay-installer-'));
  try {
    const file = join(folder, 'install.sh');
    await host.download(url, file);
    await exec(host, interpreter, [file, ...args], env, timeoutMs);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function linkIntoBin(host: Host, target: string, name: string): Promise<void> {
  await mkdir(binOf(host), { recursive: true, mode: 0o700 });
  const link = join(binOf(host), name);
  await rm(link, { force: true });
  await symlink(target, link);
}

/** What puts `sudo` in front of a command, or an error saying why this worker cannot do admin work. */
async function adminPrefix(host: Host): Promise<readonly string[]> {
  if (host.uid === 0) return [];
  if (await exec(host, 'sudo', ['-n', 'true']).then(() => true, () => false)) return ['sudo', '-n'];
  return Promise.reject(new Error('this needs passwordless admin access (root, or sudo without a password), which this worker does not have'));
}

async function systemPackager(host: Host): Promise<'apt-get' | 'dnf'> {
  for (const manager of ['apt-get', 'dnf'] as const) if (await has(host, manager)) return manager;
  throw new Error('no supported package manager (apt-get or dnf) was found on this machine');
}

/** Installs system packages on Linux, named per package manager. */
async function systemInstall(host: Host, packages: { readonly apt: readonly string[]; readonly dnf: readonly string[] }): Promise<void> {
  const manager = await systemPackager(host);
  const prefix = await adminPrefix(host);
  if (manager === 'dnf') {
    const [command = '', ...args] = [...prefix, 'dnf', 'install', '-y', ...packages.dnf];
    return void (await exec(host, command, args, undefined, LONG_INSTALL_TIMEOUT_MS));
  }
  // in argv, as `sudo` drops the caller's environment
  const [command = '', ...apt] = [...prefix, 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get'];
  if (!host.apt.listsFresh) {
    await exec(host, command, [...apt, 'update'], undefined, LONG_INSTALL_TIMEOUT_MS);
    host.apt.listsFresh = true;
  }
  await exec(host, command, [...apt, 'install', '-y', ...packages.apt], undefined, LONG_INSTALL_TIMEOUT_MS);
}

async function brewInstall(host: Host, args: readonly string[]): Promise<void> {
  if (!(await has(host, 'brew'))) throw new Error('Homebrew (brew) is not installed on this machine, and installing it needs an administrator');
  await exec(host, 'brew', ['install', ...args], undefined, LONG_INSTALL_TIMEOUT_MS);
}

/** On Linux, a system package; on macOS, a Homebrew formula (or cask). */
async function nativeInstall(host: Host, packages: { readonly apt: readonly string[]; readonly dnf: readonly string[]; readonly brew: readonly string[] }): Promise<void> {
  if (host.platform === 'darwin') return brewInstall(host, packages.brew);
  if (host.platform === 'linux') return systemInstall(host, packages);
  throw new Error(`installing this is not supported on ${host.platform}`);
}

async function installNpmTool(host: Host, tool: keyof typeof PACKAGES): Promise<void> {
  const prefix = toolsOf(host);
  await exec(host, 'npm', ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', PACKAGES[tool]]);
}

/** Runs a system install that the tool can do without; why it could not run is kept as the caveat. */
const optionalSystemInstall = (host: Host, what: string, packages: Parameters<typeof systemInstall>[1]): Promise<Caveat> =>
  systemInstall(host, packages).then(() => null, (error: unknown) => {
    if (!(error instanceof Error) || !/admin access|package manager/.test(error.message)) throw error;
    return `needs ${what}, which could not be installed: ${error.message}`;
  });

async function installCargo(host: Host): Promise<Caveat> {
  // building needs a C linker; a machine without one gets it only where an administrator is at hand
  const caveat = host.platform === 'linux' && !(await has(host, 'cc'))
    ? await optionalSystemInstall(host, 'a C linker', { apt: ['build-essential'], dnf: ['gcc'] })
    : null;
  const tools = toolsOf(host);
  await runInstaller(host, RUSTUP_INSTALLER_URL, 'sh', ['-y', '--no-modify-path', '--profile', 'minimal'], {
    CARGO_HOME: join(tools, 'cargo'), RUSTUP_HOME: join(tools, 'rustup'),
  }, LONG_INSTALL_TIMEOUT_MS);
  return caveat;
}

async function installOpenscad(host: Host): Promise<Caveat> {
  await nativeInstall(host, { apt: ['openscad'], dnf: ['openscad'], brew: ['--cask', 'openscad'] });
  if (host.platform === 'darwin' && (await host.exists(OPENSCAD_APP))) await linkIntoBin(host, OPENSCAD_APP, 'openscad');
  return null;
}

/** A Chromium that needs no admin rights: the headless shell, from the Chrome for Testing downloads. */
async function installHeadlessShell(host: Host): Promise<void> {
  const printed = await exec(host, 'npx', ['--yes', '@puppeteer/browsers', 'install', 'chrome-headless-shell@stable', '--path', join(toolsOf(host), 'browsers')], undefined, LONG_INSTALL_TIMEOUT_MS);
  const line = printed.trim().split('\n').at(-1) ?? '';
  const path = line.slice(line.indexOf(' ') + 1).trim();
  if (!isAbsolute(path) || basename(path) !== 'chrome-headless-shell' || !(await host.exists(path))) throw new Error('the browser download did not say where it put the browser');
  await linkIntoBin(host, path, 'chrome-headless-shell');
}

async function installBrowser(host: Host): Promise<Caveat> {
  let caveat: Caveat = null;
  if (host.platform === 'linux') {
    const admin = await adminPrefix(host).then(() => null, (error: Error) => error.message);
    const manager = await systemPackager(host).catch(() => null);
    // Ubuntu's `chromium` package is a Snap stub that cannot run in a service, so only Debian and Fedora use their own
    if (admin === null && manager === 'dnf') return systemInstall(host, { apt: [], dnf: ['chromium'] }).then(() => null);
    if (admin === null && manager === 'apt-get') {
      if ((await host.osId()) === 'debian') return systemInstall(host, { apt: ['chromium'], dnf: [] }).then(() => null);
      await systemInstall(host, { apt: [...CHROMIUM_LIBS, 'libasound2t64'], dnf: [] })
        .catch(() => systemInstall(host, { apt: [...CHROMIUM_LIBS, 'libasound2'], dnf: [] }));
    } else caveat = `needs its shared libraries, which could not be installed: ${admin ?? 'no supported package manager (apt-get or dnf) was found'}`;
  }
  await installHeadlessShell(host);
  return caveat;
}

const nothingLeft = (work: Promise<void>): Promise<Caveat> => work.then(() => null);

const RECIPES: Readonly<Record<WorkerProvisionableTool, (host: Host) => Promise<Caveat>>> = {
  git: (host) => nothingLeft(nativeInstall(host, { apt: ['git'], dnf: ['git'], brew: ['git'] })),
  python3: (host) => nothingLeft(nativeInstall(host, { apt: ['python3', 'python3-venv'], dnf: ['python3'], brew: ['python@3'] })),
  cargo: installCargo,
  openscad: installOpenscad,
  browser: installBrowser,
  claude: (host) => nothingLeft(installNpmTool(host, 'claude')),
  codex: (host) => nothingLeft(installNpmTool(host, 'codex')),
  agy: (host) => nothingLeft(runInstaller(host, AGY_INSTALLER_URL, 'bash', ['--dir', binOf(host)])),
};

const isReady = (found: WorkerCapabilities, tool: WorkerProvisionableTool): boolean =>
  (tool === 'browser' ? found.browser.ready : found.tools.some((each) => each.name === tool && each.ready));

export function createToolInstalls({
  home, capabilities, run = runCommand, download = downloadScript, platform = process.platform, uid = process.getuid?.() ?? 1,
  osId = osIdFromFile, exists = pathExists, installed = () => undefined, supervise, log = () => undefined,
}: ToolInstallOptions) {
  const host: Host = { home, run, download, platform, uid, osId, exists, supervise, apt: { listsFresh: false } };
  /** The last install asked for: each waits for the one before, as two in one folder would break each other. */
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(() => {
      host.apt.listsFresh = false;
      return work();
    });
    queue = next.catch(() => undefined);
    return next;
  };

  /** Installs one tool: whether it worked, why not, or what it left undone. */
  const install = async (tool: WorkerProvisionableTool): Promise<{ readonly error: string | null; readonly caveat: Caveat }> => {
    log(`Installing ${tool}`);
    try {
      await mkdir(toolsOf(host), { recursive: true, mode: 0o700 });
      const caveat = await RECIPES[tool](host);
      installed();
      log(caveat === null ? `Installed ${tool}` : `Installed ${tool}, but it ${caveat}`);
      return { error: null, caveat };
    } catch (error) {
      const why = shortError(error);
      log(`Could not install ${tool}: ${why}`);
      return { error: why, caveat: null };
    }
  };

  /** A fresh scan, once any scan already running has ended, as it may have looked before the install did. */
  const rescan = async () => {
    await capabilities.idle();
    return capabilities.refresh().catch(() => capabilities());
  };

  const answer = async ({ requestId, tool }: InstallFrame, session: WorkerSession): Promise<void> => {
    const { error } = await enqueue(() => install(tool));
    session.send({ type: 'tool_installed', requestId, tool, ok: error === null, error, capabilities: await rescan() });
  };

  const provision = async ({ requestId, tools }: ProvisionFrame, session: WorkerSession): Promise<void> => {
    const wanted = [...new Set(tools ?? WORKER_PROVISIONABLE_TOOLS)];
    const { done, caveats } = await enqueue(async () => {
      const before = await capabilities();
      const results: Mutable<Extract<WorkerFrame, { type: 'provision_result' }>['results']> = [];
      const left = new Map<WorkerProvisionableTool, Caveat>();
      for (const tool of wanted) {
        if (isReady(before, tool)) results.push({ tool, status: 'already_ready', error: null });
        else {
          const { error, caveat } = await install(tool);
          results.push({ tool, status: error === null ? 'installed' : 'failed', error });
          if (error === null) left.set(tool, caveat);
        }
      }
      return { done: results, caveats: left };
    });
    const after = await rescan();
    // an install that ran cleanly but left the tool unusable is a failure, with what it lacks
    const results = done.map((each) => (each.status !== 'installed' || isReady(after, each.tool) ? each
      : { tool: each.tool, status: 'failed' as const, error: shortError(`installed but not usable${caveats.get(each.tool) ? `: it ${caveats.get(each.tool)}` : ''}`) }));
    session.send({ type: 'provision_result', requestId, ok: results.every((each) => each.status !== 'failed'), results, capabilities: after });
  };

  return {
    /** Takes an install or provision frame; false for any other. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      // left unanswered if the machine cannot even be probed: the server gives up on its own
      if (frame.type === 'install_tool') answer(frame, session).catch((error: unknown) => log(`Could not report the install of ${frame.tool}: ${shortError(error)}`));
      else if (frame.type === 'provision') provision(frame, session).catch((error: unknown) => log(`Could not report provisioning: ${shortError(error)}`));
      else return false;
      return true;
    },
  };
}
