// The one place that knows how to install the standard tools (Git, Python, Rust, OpenSCAD, a headless browser and the
// AI CLIs) into a tools folder, or the system where that needs admin. The main Relay host and remote workers both call
// it, each passing its own command runner (the worker's supervises and scrubs the environment). Only the recipes
// named here ever run: a caller picks a tool, never a package or a command. Node only: no SQLite, so a worker can
// import it.
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { BUILT_IN_ADAPTER_PACKAGES, BUILT_IN_RUNNER_LAUNCHES, COPILOT_PACKAGE } from '@relay-v3/contract';

export const AI_CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  copilot: COPILOT_PACKAGE,
} as const;
export type AiCli = keyof typeof AI_CLI_PACKAGES | 'agy';
export type InstallableTool = 'git' | 'python3' | 'cargo' | 'openscad' | 'browser' | AiCli;

const AGY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_SCRIPT_BYTES = 2_000_000;
const AI_CLI_INSTALL_MS = 120_000;
const RUSTUP_INSTALLER_URL = 'https://sh.rustup.rs';
const LONG_INSTALL_TIMEOUT_MS = 600_000;
const OPENSCAD_APP = '/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD';
/** Shared libraries a downloaded Chromium needs on Debian and Ubuntu. */
const CHROMIUM_LIBS = ['libnss3', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2', 'libdrm2', 'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3', 'libxrandr2', 'libgbm1'];
/** The sound library's names, newest release first: it was renamed on newer Debian and Ubuntu. */
export const APT_SOUND_LIBS = ['libasound2t64', 'libasound2'] as const;
/** The system packages every Debian or Ubuntu worker gets once, during setup as administrator: git, and what a downloaded Chromium needs. */
export const BASE_APT_PACKAGES: readonly string[] = ['git', ...CHROMIUM_LIBS];

/** Runs `command`; resolves once it exits 0, rejects with why it did not. */
type RunTool = (command: string, args: readonly string[], timeoutMs: number) => Promise<unknown>;
/** Saves the text at `url` to `file`. */
export type DownloadScript = (url: string, file: string) => Promise<void>;

export const downloadScript: DownloadScript = async (url, file) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > MAX_SCRIPT_BYTES) throw new Error(`${url} is larger than expected`);
  await writeFile(file, body, { mode: 0o600 });
};

export interface AiCliInstall {
  readonly toolsDir: string;
  readonly run: RunTool;
  readonly download?: DownloadScript;
}

export function npmToolInstallArgs(toolsDir: string, packages: readonly string[]): readonly string[] {
  return ['install', '--global', '--prefix', toolsDir, '--no-audit', '--no-fund', ...packages];
}

async function ensureToolsDir(toolsDir: string): Promise<void> {
  await mkdir(toolsDir, { recursive: true, mode: 0o700 });
  // mkdir leaves the permissions of an existing prefix unchanged.
  if (process.platform !== 'win32') await chmod(toolsDir, 0o700);
}

/** Install or upgrade the CLI together with its built-in ACP adapter, if any. */
export async function installAiCli(cli: AiCli, options: AiCliInstall): Promise<void> {
  await ensureToolsDir(options.toolsDir);
  await runAiInstaller(cli, options);
}

async function runAiInstaller(cli: AiCli, { toolsDir, run, download = downloadScript }: AiCliInstall): Promise<void> {
  if (cli !== 'agy') {
    const packages = [`${AI_CLI_PACKAGES[cli]}@latest`];
    if (cli !== 'copilot') {
      const [command] = BUILT_IN_RUNNER_LAUNCHES[cli].installed;
      packages.push(`${BUILT_IN_ADAPTER_PACKAGES[command]}@latest`);
    }
    await run('npm', npmToolInstallArgs(toolsDir, packages), AI_CLI_INSTALL_MS);
    return;
  }
  await withScript(download, AGY_INSTALLER_URL, (file) => run('bash', [file, '--dir', join(toolsDir, 'bin')], AI_CLI_INSTALL_MS));
}

/** Downloads an installer script into its own temporary folder, hands it to `use`, and always removes the folder. */
async function withScript(download: DownloadScript, url: string, use: (file: string) => Promise<unknown>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'relay-installer-'));
  try {
    const file = join(folder, 'install.sh');
    await download(url, file);
    await use(file);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Runs `command`; resolves with the end of what it printed, rejects with what went wrong. */
type InstallRun = (command: string, args: readonly string[], options: { readonly env?: Readonly<Record<string, string>>; readonly timeoutMs?: number }) => Promise<string>;

export interface ToolInstallHost {
  readonly toolsDir: string;
  readonly run: InstallRun;
  readonly download: DownloadScript;
  readonly platform: NodeJS.Platform;
  /** 0 is root, which needs no `sudo`. */
  readonly uid: number;
  /** The `ID=` of the operating system's release file, which tells Debian (a real Chromium package) from Ubuntu (a Snap stub). */
  readonly osId: () => Promise<string>;
  readonly exists: (path: string) => Promise<boolean>;
  /** Whether apt's package lists were refreshed in this install job: fresh containers ship none, and old ones go stale. */
  readonly apt: { listsFresh: boolean };
}

/** What a recipe left undone that the tool may need (null when nothing), said if the tool then proves unusable. */
export type Caveat = string | null;

export const osIdFromFile = async (): Promise<string> =>
  /^ID=("?)([\w.-]+)\1$/m.exec(await readFile('/etc/os-release', 'utf8').catch(() => ''))?.[2] ?? '';
export const pathExists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

const exec = (host: ToolInstallHost, command: string, args: readonly string[], env?: Readonly<Record<string, string>>, timeoutMs?: number): Promise<string> =>
  host.run(command, args, { ...(env ? { env } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
const has = (host: ToolInstallHost, command: string): Promise<boolean> => exec(host, command, ['--version']).then(() => true, () => false);

async function linkIntoBin(host: ToolInstallHost, target: string, name: string): Promise<void> {
  const bin = join(host.toolsDir, 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const link = join(bin, name);
  await rm(link, { force: true });
  await symlink(target, link);
}

/**
 * What puts `sudo` in front of a command, or an error saying why this machine cannot do admin work. The error ends with
 * `rootCommand`, written to be run as root as it stands, so it works on a machine without `sudo` too.
 */
async function adminPrefix(host: ToolInstallHost, rootCommand: string): Promise<readonly string[]> {
  if (host.uid === 0) return [];
  if (await exec(host, 'sudo', ['-n', 'true']).then(() => true, () => false)) return ['sudo', '-n'];
  return Promise.reject(new Error(`this needs passwordless admin access (root, or sudo without a password), which this worker does not have. An administrator can run this as root (for example after sudo -i or su -): ${rootCommand}`));
}

async function systemPackager(host: ToolInstallHost): Promise<'apt-get' | 'dnf'> {
  for (const manager of ['apt-get', 'dnf'] as const) if (await has(host, manager)) return manager;
  throw new Error('no supported package manager (apt-get or dnf) was found on this machine');
}

/** The packages to install, named per package manager. */
interface SystemPackages { readonly apt: readonly string[]; readonly dnf: readonly string[] }

async function installSet(host: ToolInstallHost, manager: 'apt-get' | 'dnf', prefix: readonly string[], packages: readonly string[]): Promise<void> {
  if (manager === 'dnf') {
    const [command = '', ...args] = [...prefix, 'dnf', 'install', '-y', ...packages];
    return void (await exec(host, command, args, undefined, LONG_INSTALL_TIMEOUT_MS));
  }
  // in argv, as `sudo` drops the caller's environment
  const [command = '', ...apt] = [...prefix, 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get'];
  if (!host.apt.listsFresh) {
    await exec(host, command, [...apt, 'update'], undefined, LONG_INSTALL_TIMEOUT_MS);
    host.apt.listsFresh = true;
  }
  await exec(host, command, [...apt, 'install', '-y', ...packages], undefined, LONG_INSTALL_TIMEOUT_MS);
}

/** Installs system packages on Linux: the first of `choices` that installs, each tried only if the one before failed. */
async function systemInstall(host: ToolInstallHost, choices: readonly SystemPackages[]): Promise<void> {
  const manager = await systemPackager(host);
  const sets = choices.map((choice) => (manager === 'dnf' ? choice.dnf : choice.apt));
  const prefix = await adminPrefix(host, sets.map((set) => `${manager} install -y ${set.join(' ')}`).join(' || '));
  for (const [index, set] of sets.entries()) {
    try {
      return await installSet(host, manager, prefix, set);
    } catch (error) {
      if (index === sets.length - 1) throw error;
    }
  }
}

async function brewInstall(host: ToolInstallHost, args: readonly string[]): Promise<void> {
  if (!(await has(host, 'brew'))) throw new Error('Homebrew (brew) is not installed on this machine, and installing it needs an administrator');
  await exec(host, 'brew', ['install', ...args], undefined, LONG_INSTALL_TIMEOUT_MS);
}

/** On Linux, a system package; on macOS, a Homebrew formula (or cask). */
async function nativeInstall(host: ToolInstallHost, packages: { readonly apt: readonly string[]; readonly dnf: readonly string[]; readonly brew: readonly string[] }): Promise<void> {
  if (host.platform === 'darwin') return brewInstall(host, packages.brew);
  if (host.platform === 'linux') return systemInstall(host, [packages]);
  throw new Error(`installing this is not supported on ${host.platform}`);
}

const installAi = (host: ToolInstallHost, tool: AiCli): Promise<void> =>
  runAiInstaller(tool, { toolsDir: host.toolsDir, download: host.download, run: (command, args, timeoutMs) => exec(host, command, args, undefined, timeoutMs) });

/** Runs a system install that the tool can do without; why it could not run is kept as the caveat. */
const optionalSystemInstall = (host: ToolInstallHost, what: string, choices: readonly SystemPackages[]): Promise<Caveat> =>
  systemInstall(host, choices).then(() => null, (error: unknown) => {
    if (!(error instanceof Error) || !/admin access|package manager/.test(error.message)) throw error;
    return `needs ${what}, which could not be installed: ${error.message}`;
  });

async function installCargo(host: ToolInstallHost): Promise<Caveat> {
  // building needs a C linker; a machine without one gets it only where an administrator is at hand
  const caveat = host.platform === 'linux' && !(await has(host, 'cc'))
    ? await optionalSystemInstall(host, 'a C linker', [{ apt: ['build-essential'], dnf: ['gcc'] }])
    : null;
  await withScript(host.download, RUSTUP_INSTALLER_URL, (file) => exec(host, 'sh', [file, '-y', '--no-modify-path', '--profile', 'minimal'], {
    CARGO_HOME: join(host.toolsDir, 'cargo'), RUSTUP_HOME: join(host.toolsDir, 'rustup'),
  }, LONG_INSTALL_TIMEOUT_MS));
  return caveat;
}

async function installOpenscad(host: ToolInstallHost): Promise<Caveat> {
  await nativeInstall(host, { apt: ['openscad'], dnf: ['openscad'], brew: ['--cask', 'openscad'] });
  if (host.platform === 'darwin' && (await host.exists(OPENSCAD_APP))) await linkIntoBin(host, OPENSCAD_APP, 'openscad');
  return null;
}

/** A Chromium that needs no admin rights: the headless shell, from the Chrome for Testing downloads. */
async function installHeadlessShell(host: ToolInstallHost): Promise<void> {
  const printed = await exec(host, 'npx', ['--yes', '@puppeteer/browsers', 'install', 'chrome-headless-shell@stable', '--path', join(host.toolsDir, 'browsers')], undefined, LONG_INSTALL_TIMEOUT_MS);
  const line = printed.trim().split('\n').at(-1) ?? '';
  const path = line.slice(line.indexOf(' ') + 1).trim();
  if (!isAbsolute(path) || basename(path) !== 'chrome-headless-shell' || !(await host.exists(path))) throw new Error('the browser download did not say where it put the browser');
  await linkIntoBin(host, path, 'chrome-headless-shell');
}

async function installBrowser(host: ToolInstallHost): Promise<Caveat> {
  let caveat: Caveat = null;
  if (host.platform === 'linux') {
    const manager = await systemPackager(host).catch(() => null);
    // Ubuntu's `chromium` package is a Snap stub that cannot run in a service, so only Debian and Fedora use their own
    const own = manager === 'dnf' || (manager === 'apt-get' && (await host.osId()) === 'debian');
    const choices = own ? [{ apt: ['chromium'], dnf: ['chromium'] }] : APT_SOUND_LIBS.map((sound) => ({ apt: [...CHROMIUM_LIBS, sound], dnf: [] }));
    caveat = await optionalSystemInstall(host, 'its shared libraries', choices);
    if (own && caveat === null) return null;
  }
  await installHeadlessShell(host);
  return caveat;
}

const nothingLeft = (work: Promise<void>): Promise<Caveat> => work.then(() => null);

const RECIPES: Readonly<Record<InstallableTool, (host: ToolInstallHost) => Promise<Caveat>>> = {
  git: (host) => nothingLeft(nativeInstall(host, { apt: ['git'], dnf: ['git'], brew: ['git'] })),
  python3: (host) => nothingLeft(nativeInstall(host, { apt: ['python3', 'python3-venv'], dnf: ['python3'], brew: ['python@3'] })),
  cargo: installCargo,
  openscad: installOpenscad,
  browser: installBrowser,
  claude: (host) => nothingLeft(installAi(host, 'claude')),
  codex: (host) => nothingLeft(installAi(host, 'codex')),
  copilot: (host) => nothingLeft(installAi(host, 'copilot')),
  agy: (host) => nothingLeft(installAi(host, 'agy')),
};

/** Installs one standard tool; resolves with what it left undone (null when nothing), rejects with why it could not. */
export async function installTool(tool: InstallableTool, host: ToolInstallHost): Promise<Caveat> {
  await ensureToolsDir(host.toolsDir);
  return RECIPES[tool](host);
}
