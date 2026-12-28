// What a machine can really do, asked the same way of the main Relay host and of every remote worker. A tool counts
// only once it has run and produced something: a program on PATH that cannot start is reported as not ready, with the
// reason. The browser and 3D check needs a browser driver, which lives in the engine, so the caller passes it in as a
// callback. Node only: no SQLite, so a worker can import it.
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { arch, availableParallelism, networkInterfaces, platform as osPlatform, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { RELAY_SUDOERS, type WorkerCapabilities } from '@relay-v3/contract';
import { realSandboxHost } from './sandbox/launcher';
import { probeSandbox } from './sandbox/probe';

const TOOL_TIMEOUT_MS = 60_000;
const SIGNED_IN_TIMEOUT_MS = 20_000;
const MAX_PROBLEM_CHARS = 300;
const OPENSCAD_APP = '/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD';

/** The AI tools that can be signed in. */
const AI_TOOLS = ['claude', 'codex', 'agy', 'copilot'] as const;
export type AiTool = (typeof AI_TOOLS)[number];

interface Ran {
  /** 127 when the program could not be started at all. */
  readonly code: number;
  readonly output: string;
}

interface RunLimits {
  readonly timeoutMs?: number;
  /** Text on stderr that already answers the question with a no: the program is ended there and counts as failed. */
  readonly failsOn?: string | undefined;
}

export type ProbeRun = (command: string, args: readonly string[], cwd: string, limits?: RunLimits) => Promise<Ran>;

const execProbe: ProbeRun = (command, args, cwd, { timeoutMs = TOOL_TIMEOUT_MS, failsOn } = {}) => new Promise((done) => {
  const answered = new AbortController();
  const child = execFile(command, [...args], { cwd, timeout: timeoutMs, killSignal: 'SIGKILL', signal: answered.signal }, (error, stdout, stderr) => {
    const code = !error ? 0 : typeof error.code === 'number' ? error.code : error.code === 'ENOENT' ? 127 : 1;
    done({ code, output: `${stdout}${stderr}` });
  });
  if (failsOn === undefined) return;
  let seen = '';
  child.stderr?.on('data', (text: string) => {
    seen += text;
    if (seen.includes(failsOn)) answered.abort();
    seen = seen.slice(-failsOn.length);
  });
});

interface ProbedTool {
  readonly name: string;
  readonly ready: boolean;
  readonly version?: string;
  readonly problem?: string;
  readonly signedIn?: boolean;
}

interface ToolProbe {
  readonly name: string;
  /** Files written into the probe's empty folder first. */
  readonly files?: Readonly<Record<string, string>>;
  /** Real work that must exit 0. Without it, printing a version is the work. */
  readonly work?: readonly string[];
  /** A file the work must leave non-empty. */
  readonly makes?: string;
  readonly version: readonly string[];
}

const TOOLS: readonly ToolProbe[] = [
  { name: 'git', work: ['git', 'init', '-q', 'repo'], version: ['git', '--version'] },
  { name: 'node', version: ['node', '-e', 'process.stdout.write(process.versions.node)'] },
  { name: 'python3', version: ['python3', '-c', 'import venv, sys; print(sys.version.split()[0])'] },
  {
    name: 'cargo',
    files: { 'Cargo.toml': '[package]\nname = "probe"\nversion = "0.0.0"\nedition = "2021"\n', 'src/main.rs': 'fn main() {}\n' },
    // building proves the compiler and linker are there, which `cargo --version` does not
    work: ['cargo', 'build', '--offline', '--quiet', '--target-dir', 'target'],
    makes: 'target/debug/probe',
    version: ['cargo', '--version'],
  },
  { name: 'openscad', files: { 'cube.scad': 'cube(1);\n' }, work: ['openscad', '-o', 'cube.stl', 'cube.scad'], makes: 'cube.stl', version: ['openscad', '--version'] },
  ...AI_TOOLS.map((name) => ({ name, version: [name, '--version'] })),
];

/** A command of each AI tool that exits 0 only when it is signed in, without calling a model. */
const SIGNED_IN: Readonly<Record<AiTool, readonly string[]>> = {
  claude: ['auth', 'status'],
  codex: ['login', 'status'],
  agy: ['-p', '/usage'],
  copilot: ['auth', 'status'],
};
/** A signed-out `agy` says so at once, then waits a minute for someone to sign in. */
const SIGNED_OUT_TEXT: Partial<Readonly<Record<AiTool, string>>> = { agy: 'Authentication required' };
/** Copilot signs in with a token from the environment, or the GitHub CLI's, before it has any login of its own. */
const COPILOT_TOKEN_ENV = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;
const isAiTool = (name: string): name is AiTool => (AI_TOOLS as readonly string[]).includes(name);

export interface ProbeEnv {
  readonly run?: ProbeRun;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 0 is root. */
  readonly uid?: number;
}

async function signedInIn(tool: AiTool, folder: string, run: ProbeRun, env: NonNullable<ProbeEnv['env']>): Promise<boolean> {
  if (tool === 'copilot') {
    if (COPILOT_TOKEN_ENV.some((name) => (env[name] ?? '').trim() !== '')) return true;
    if ((await run('gh', ['auth', 'token'], folder, { timeoutMs: SIGNED_IN_TIMEOUT_MS })).code === 0) return true;
  }
  return (await run(tool, SIGNED_IN[tool], folder, { timeoutMs: SIGNED_IN_TIMEOUT_MS, failsOn: SIGNED_OUT_TEXT[tool] })).code === 0;
}

/** Asks one AI tool, in a throwaway folder, whether it is signed in now. */
export async function probeSignedIn(tool: AiTool, { run = execProbe, env = process.env }: ProbeEnv = {}): Promise<boolean> {
  const folder = await mkdtemp(join(tmpdir(), 'relay-probe-'));
  try {
    return await signedInIn(tool, folder, run, env);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

function problemOf({ code, output }: Ran): string {
  if (code === 127) return 'not installed';
  const last = output.trim().split('\n').at(-1) ?? '';
  // the program's own last line says why; the exit number means nothing to an owner
  return `installed, but it didn’t work${last === '' ? '' : `: ${last}`}`.slice(0, MAX_PROBLEM_CHARS);
}

/** On macOS the OpenSCAD app is a program even where no `openscad` is on `PATH`. */
function withOpenscadApp(run: ProbeRun, os: NodeJS.Platform): ProbeRun {
  if (os !== 'darwin') return run;
  return async (command, args, cwd, limits) => {
    const ran = await run(command, args, cwd, limits);
    return command === 'openscad' && ran.code === 127 ? run(OPENSCAD_APP, args, cwd, limits) : ran;
  };
}

async function probeTool(tool: ToolProbe, root: string, run: ProbeRun, env: NonNullable<ProbeEnv['env']>): Promise<ProbedTool> {
  const { name } = tool;
  const folder = join(root, name);
  await mkdir(folder);
  for (const [path, text] of Object.entries(tool.files ?? {})) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  }
  const call = ([command = '', ...args]: readonly string[]) => run(command, args, folder);
  const asked = await call(tool.version);
  if (asked.code !== 0) return { name, ready: false, problem: problemOf(asked) };
  const version = /\d+\.\d+[\w.+-]*/.exec(asked.output)?.[0]?.slice(0, 100);
  const known = { name, ...(version === undefined ? {} : { version }) };
  if (tool.work) {
    const worked = await call(tool.work);
    if (worked.code !== 0) return { ...known, ready: false, problem: problemOf(worked) };
  }
  if (tool.makes !== undefined && !(await stat(join(folder, tool.makes)).then((made) => made.size > 0, () => false))) {
    return { ...known, ready: false, problem: 'ran, but made nothing' };
  }
  return { ...known, ready: true, ...(isAiTool(name) ? { signedIn: await signedInIn(name, folder, run, env) } : {}) };
}

export interface ProbedFeature {
  readonly ready: boolean;
  readonly problem?: string;
}
export interface BrowserProbe {
  readonly browser: ProbedFeature;
  readonly webgl: ProbedFeature;
}

/** An error may carry no message, and the server refuses an empty `problem`. */
export const notReady = (why: unknown): ProbedFeature => ({ ready: false, problem: (why instanceof Error ? why.message : String(why)).slice(0, MAX_PROBLEM_CHARS) || 'couldn’t be checked on this computer' });

export interface MachineProbe extends BrowserProbe {
  readonly tools: readonly ProbedTool[];
}

/** Probes every standard tool, and (through `probeBrowser`) the browser and 3D drawing, in a throwaway folder that is always removed. */
export async function probeMachine(probeBrowser: () => Promise<BrowserProbe>, { run: base = execProbe, platform = process.platform, env = process.env }: ProbeEnv = {}): Promise<MachineProbe> {
  const run = withOpenscadApp(base, platform);
  const root = await mkdtemp(join(tmpdir(), 'relay-probe-'));
  try {
    const [tools, features] = await Promise.all([Promise.all(TOOLS.map((tool) => probeTool(tool, root, run, env))), probeBrowser()]);
    return { tools, ...features };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Linux only: without `sudo` rights `none`; with Relay's old permanent rule in its own file `relay_rule`; any other way of having admin rights (or being root) `other`. */
export async function probeAdmin({ run = execProbe, platform = process.platform, uid = process.getuid?.() ?? 1 }: ProbeEnv = {}): Promise<NonNullable<WorkerCapabilities['admin']>> {
  if (platform !== 'linux') return 'none';
  if (uid === 0) return 'other';
  if ((await run('sudo', ['-n', 'true'], tmpdir(), { timeoutMs: SIGNED_IN_TIMEOUT_MS })).code !== 0) return 'none';
  const ruled = await run('sudo', ['-n', 'grep', '-Fxq', RELAY_SUDOERS.policy, RELAY_SUDOERS.file], tmpdir(), { timeoutMs: SIGNED_IN_TIMEOUT_MS });
  return ruled.code === 0 ? 'relay_rule' : 'other';
}

/** Total bytes under `folder`; links are counted as themselves, and anything unreadable (or gone meanwhile) counts as zero. */
async function folderBytes(folder: string): Promise<number> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(entries.map((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? folderBytes(path) : lstat(path).then((info) => info.size, () => 0);
  }));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export type CachedEnv = NonNullable<WorkerCapabilities['cachedEnvs']>[number];
export interface EnvRoot {
  readonly root: string;
  readonly projectId?: string;
  readonly projectName?: string;
}
const READY_SUFFIX = '.ready';
/** Where a machine keeps its cached project tools, under a worker's home or a project's data folder. */
export const ENVIRONMENTS_FOLDER = 'environments';

/** The project a ready marker names; an empty or unreadable marker (older builds) names none. */
async function markedProject(marker: string): Promise<string | undefined> {
  try {
    const { projectId } = JSON.parse(await readFile(marker, 'utf8')) as { projectId?: unknown };
    return typeof projectId === 'string' && projectId.length > 0 && projectId.length <= 64 ? projectId : undefined;
  } catch {
    return undefined;
  }
}

/** The project tool folders kept under each root: one per `<key>.ready` marker whose folder exists, with its size and the marker's last use. A missing or unreadable root has none. */
export async function scanCachedEnvs(roots: readonly EnvRoot[]): Promise<CachedEnv[]> {
  const perRoot = await Promise.all(roots.map(async ({ root, projectId, projectName }) => {
    const names = (await readdir(root).catch(() => [] as string[])).filter((name) => name.endsWith(READY_SUFFIX));
    const found = await Promise.all(names.map(async (name): Promise<CachedEnv | null> => {
      const key = name.slice(0, -READY_SUFFIX.length);
      const [marker, folder] = await Promise.all([stat(join(root, name)).catch(() => null), stat(join(root, key)).catch(() => null)]);
      if (!marker?.isFile() || !folder?.isDirectory()) return null;
      const recorded = await markedProject(join(root, name));
      const owner = projectId ?? recorded;
      return { ...(owner ? { projectId: owner } : {}), ...(projectName ? { projectName } : {}), key, sizeBytes: await folderBytes(join(root, key)), updatedAt: Math.floor(marker.mtimeMs) };
    }));
    return found.filter((each): each is CachedEnv => each !== null);
  }));
  return perRoot.flat();
}

/** The machine's own LAN address: the first non-loopback, non-link-local IPv4 of any interface, else none. */
export function localAddress(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | undefined {
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      // Node 18.0–18.3 reported the family as a number
      if ((entry.family === 'IPv4' || (entry.family as unknown) === 4) && !entry.internal && !entry.address.startsWith('169.254.')) return entry.address;
    }
  }
  return undefined;
}

export interface MachineFacts {
  readonly version?: string | undefined;
  /** Folders of cached project tools to report. */
  readonly envRoots?: () => readonly EnvRoot[];
  readonly interfaces?: ReturnType<typeof networkInterfaces>;
}

/** What this machine is and can do, in the shape a worker reports and the host shows for itself: one source for both. `version` is left out for a build that cannot update itself. */
export async function probeMachineCapabilities(probeBrowser: () => Promise<BrowserProbe>, options: ProbeEnv & MachineFacts = {}): Promise<WorkerCapabilities> {
  const { version, envRoots, interfaces, ...env } = options;
  const [found, cachedEnvs, admin, sandbox] = await Promise.all([probeMachine(probeBrowser, env), scanCachedEnvs(envRoots?.() ?? []), probeAdmin(env), probeSandbox({ host: { ...realSandboxHost, platform: env.platform ?? process.platform } })]);
  const address = localAddress(interfaces);
  return {
    os: osPlatform(), arch: arch(), cpuCores: availableParallelism(), memoryMb: Math.floor(totalmem() / (1024 * 1024)),
    ...found, diagnostics: true, toolInstall: true, provision: true, admin, sandbox, ...(version ? { version } : {}),
    ...(address ? { address } : {}), ...(envRoots ? { cachedEnvs } : {}),
  };
}
