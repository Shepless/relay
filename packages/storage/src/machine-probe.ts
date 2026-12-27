// What a machine can really do, asked the same way of the main Relay host and of every remote worker. A tool counts
// only once it has run and produced something: a program on PATH that cannot start is reported as not ready, with the
// reason. The browser and 3D check needs a browser driver, which lives in the engine, so the caller passes it in as a
// callback. Node only: no SQLite, so a worker can import it.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { arch, availableParallelism, platform as osPlatform, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkerCapabilities } from '@relay-v3/contract';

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

/** What this machine is and can do, in the shape a worker reports and the host shows for itself: one source for both. `version` is left out for a build that cannot update itself. */
export async function probeMachineCapabilities(probeBrowser: () => Promise<BrowserProbe>, options: ProbeEnv & { readonly version?: string | undefined } = {}): Promise<WorkerCapabilities> {
  const { version, ...env } = options;
  const found = await probeMachine(probeBrowser, env);
  return {
    os: osPlatform(), arch: arch(), cpuCores: availableParallelism(), memoryMb: Math.floor(totalmem() / (1024 * 1024)),
    ...found, diagnostics: true, toolInstall: true, provision: true, ...(version ? { version } : {}),
  };
}
