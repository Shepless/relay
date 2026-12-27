// What this machine can really do. A tool counts only once it has run and produced something, and the browser only
// once it has drawn a page: a program on PATH that cannot start is reported as not ready, with the reason.
import { parseSemver, WORKER_AI_TOOLS, type WorkerAiTool, type WorkerCapabilities } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { arch, availableParallelism, platform, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { cdpBrowserDriver } from '../visual-qa/cdp';
import type { BrowserDriver, BrowserPage } from '../visual-qa/types';

/** Replaced by esbuild's `define` in scripts/build.mjs; undefined when run unbundled. */
declare const __RELAY_BUILD_VERSION__: string | undefined;
/** The release this daemon was built as; none for a source build, which cannot update itself. */
const BUILD_VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' && parseSemver(__RELAY_BUILD_VERSION__) ? __RELAY_BUILD_VERSION__ : undefined;

const TOOL_TIMEOUT_MS = 60_000;
const BROWSER_TIMEOUT_MS = 60_000;
const SIGNED_IN_TIMEOUT_MS = 20_000;
const MAX_PROBLEM_CHARS = 300;
/** Old enough to probe again at the next connection, so a new tool or a one-off failure is noticed. */
const PROBE_MAX_AGE_MS = 60 * 60 * 1_000;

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
  { name: 'claude', version: ['claude', '--version'] },
  { name: 'codex', version: ['codex', '--version'] },
  { name: 'agy', version: ['agy', '--version'] },
];

/** A command of each AI tool that exits 0 only when it is signed in, without calling a model. */
const SIGNED_IN: Readonly<Record<WorkerAiTool, readonly string[]>> = {
  claude: ['auth', 'status'],
  codex: ['login', 'status'],
  agy: ['-p', '/usage'],
};
/** A signed-out `agy` says so at once, then waits a minute for someone to sign in. */
const SIGNED_OUT_TEXT: Partial<Readonly<Record<WorkerAiTool, string>>> = { agy: 'Authentication required' };
const isAiTool = (name: string): name is WorkerAiTool => (WORKER_AI_TOOLS as readonly string[]).includes(name);

async function signedInIn(tool: WorkerAiTool, folder: string, run: ProbeRun): Promise<boolean> {
  return (await run(tool, SIGNED_IN[tool], folder, { timeoutMs: SIGNED_IN_TIMEOUT_MS, failsOn: SIGNED_OUT_TEXT[tool] })).code === 0;
}

/** Asks one AI tool, in a throwaway folder, whether it is signed in now. */
export async function probeSignedIn(tool: WorkerAiTool, run: ProbeRun = execProbe): Promise<boolean> {
  const folder = await mkdtemp(join(tmpdir(), 'relay-probe-'));
  try {
    return await signedInIn(tool, folder, run);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

function problemOf({ code, output }: Ran): string {
  if (code === 127) return 'not installed';
  const last = output.trim().split('\n').at(-1) ?? '';
  return `failed (exit ${code}) ${last}`.trim().slice(0, MAX_PROBLEM_CHARS);
}

async function probeTool(tool: ToolProbe, root: string, run: ProbeRun): Promise<WorkerCapabilities['tools'][number]> {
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
    return { ...known, ready: false, problem: 'ran but produced nothing' };
  }
  return { ...known, ready: true, ...(isAiTool(name) ? { signedIn: await signedInIn(name, folder, run) } : {}) };
}

const MARKER = 'relay-probe';
/** Clears a 3D canvas to red and reads the pixel back, so a context that exists but cannot draw does not pass. */
const WEBGL_CHECK = `(() => {
  const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
  if (!gl) return false;
  gl.clearColor(1, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const pixel = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  return pixel[0] === 255 && pixel[3] === 255;
})()`;

type Feature = WorkerCapabilities['browser'];
/** An error may carry no message, and the server refuses an empty `problem`. */
const notReady = (why: unknown): Feature => ({ ready: false, problem: (why instanceof Error ? why.message : String(why)).slice(0, MAX_PROBLEM_CHARS) || 'failed' });

async function probeWebgl(page: BrowserPage): Promise<Feature> {
  try {
    return (await page.evaluate(WEBGL_CHECK)) === true ? { ready: true } : notReady('no working 3D context');
  } catch (error) {
    return notReady(error);
  }
}

async function probeBrowser(driver: BrowserDriver): Promise<{ browser: Feature; webgl: Feature }> {
  const both = (why: unknown) => ({ browser: notReady(why), webgl: notReady(why) });
  let page: BrowserPage | undefined;
  try {
    const opened = await driver.open(AbortSignal.timeout(BROWSER_TIMEOUT_MS));
    if ('unavailable' in opened) return both(opened.unavailable);
    page = opened;
    await page.load({ kind: 'html', html: `<body>${MARKER}</body>` });
    const drew = (await page.evaluate('document.body.textContent')) === MARKER && (await page.screenshot(false)).length > 0;
    return drew ? { browser: { ready: true }, webgl: await probeWebgl(page) } : both('the browser did not draw the page');
  } catch (error) {
    return both(error);
  } finally {
    await page?.close();
  }
}

interface ProbeOptions {
  readonly run?: ProbeRun;
  readonly browser?: BrowserDriver;
  readonly platform?: NodeJS.Platform;
}

const OPENSCAD_APP = '/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD';

/** On macOS the OpenSCAD app is a program even where no `openscad` is on `PATH`. */
function withOpenscadApp(run: ProbeRun, os: NodeJS.Platform): ProbeRun {
  if (os !== 'darwin') return run;
  return async (command, args, cwd, limits) => {
    const ran = await run(command, args, cwd, limits);
    return command === 'openscad' && ran.code === 127 ? run(OPENSCAD_APP, args, cwd, limits) : ran;
  };
}

/** Probes every known tool, the browser and 3D drawing, in a throwaway folder that is always removed. */
export async function probeCapabilities({ run: base = execProbe, browser = cdpBrowserDriver(), platform: os = platform() }: ProbeOptions = {}): Promise<WorkerCapabilities> {
  const run = withOpenscadApp(base, os);
  const root = await mkdtemp(join(tmpdir(), 'relay-probe-'));
  try {
    const [tools, features] = await Promise.all([Promise.all(TOOLS.map((tool) => probeTool(tool, root, run))), probeBrowser(browser)]);
    return {
      os: platform(), arch: arch(), cpuCores: availableParallelism(), memoryMb: Math.floor(totalmem() / (1024 * 1024)),
      tools, ...features, diagnostics: true, toolInstall: true, provision: true, ...(BUILD_VERSION ? { version: BUILD_VERSION } : {}),
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export interface Capabilities {
  (): Promise<WorkerCapabilities>;
  /** Probes the machine again now, however new the last answer is. */
  refresh(): Promise<WorkerCapabilities>;
  /** Settles once no probe is running, so a `refresh` after it sees every change made before this call. */
  idle(): Promise<void>;
  /** Records a newer answer about one AI tool without probing the whole machine again. */
  setSignedIn(tool: WorkerAiTool, signedIn: boolean): Promise<WorkerCapabilities>;
}

/** Probes on first use, then again only once the last answer is old. */
export function freshCapabilities(probe: () => Promise<WorkerCapabilities>, now: () => number = () => performance.now()): Capabilities {
  let last: { readonly at: number; readonly found: WorkerCapabilities } | undefined;
  /** The probe running now, shared by everyone who asks meanwhile: two at once would slow and confuse each other. */
  let probing: Promise<WorkerCapabilities> | undefined;
  const refresh = (): Promise<WorkerCapabilities> =>
    (probing ??= probe()
      .then((found) => (last = { found, at: now() }).found)
      .finally(() => (probing = undefined)));
  const current = async (): Promise<WorkerCapabilities> => (!last || now() - last.at > PROBE_MAX_AGE_MS ? refresh() : last.found);
  return Object.assign(current, {
    refresh,
    idle: async (): Promise<void> => void (await probing?.catch(() => undefined)),
    async setSignedIn(tool: WorkerAiTool, signedIn: boolean): Promise<WorkerCapabilities> {
      if (!last) await current();
      // whatever its age: the owner is waiting on this answer, and an old probe is redone at the next connection
      const { found, at } = last!;
      last = { found: { ...found, tools: found.tools.map((each) => (each.name === tool ? { ...each, signedIn } : each)) }, at };
      return last.found;
    },
  });
}
