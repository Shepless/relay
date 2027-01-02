// Project checks: where in a repository a check command runs, which run for a diff, and the CPU limits a run is held to.

export const MAX_PROJECT_CHECKS = 32;
/** Folders that hold dependencies, build output or caches, never a project of their own. */
const IGNORED_SUBFOLDERS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.venv', 'venv',
  '__pycache__', '.pytest_cache', '.mypy_cache', 'coverage', 'tmp', 'temp',
]);

export interface ProjectCheck {
  /** A POSIX folder relative to the repository root: `.` for the root itself, else e.g. `game` or `ticket fetcher`. */
  readonly cwd: string;
  readonly command: string;
  /** A short label a workflow step can pick this check by. Absent: unnamed. Several checks may share one. */
  readonly name?: string;
}

const ROOT = '.';

export interface ProjectCheckInput {
  readonly cwd?: string | null | undefined;
  readonly command: string;
  readonly name?: string | null | undefined;
}

const CHECK_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

type NameResult = { readonly ok: true; readonly name: string | null } | { readonly ok: false; readonly reason: string };

/** A check name trimmed and lowercased, or null for none (left out, null or blank). */
export function normalizeCheckName(raw: string | null | undefined): NameResult {
  const name = (raw ?? '').trim().toLowerCase();
  if (name === '') return { ok: true, name: null };
  if (!CHECK_NAME.test(name)) return { ok: false, reason: 'A check name is up to 32 letters, digits, "-" or "_", starting with a letter or digit' };
  return { ok: true, name };
}

type CwdResult = { readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly reason: string };

/**
 * A check folder as the repository-relative POSIX path it names (`.` for none, `./game/` → `game`). A folder that could
 * leave the repository or be read two ways is refused: absolute, `..`, backslashes, NUL bytes and empty segments (`a//b`).
 */
export function normalizeCheckCwd(raw: string | null | undefined): CwdResult {
  const value = raw ?? '';
  if (value.includes('\0')) return { ok: false, reason: 'A check folder cannot contain a NUL byte' };
  if (value.includes('\\')) return { ok: false, reason: 'A check folder uses "/" separators, never "\\"' };
  if (value.startsWith('/')) return { ok: false, reason: 'A check folder is relative to the repository, never absolute' };
  const segments = (value.endsWith('/') ? value.slice(0, -1) : value).split('/');
  if (segments.some((segment, index) => segment === '' && !(index === 0 && segments.length === 1))) return { ok: false, reason: 'A check folder cannot have an empty segment' };
  if (segments.includes('..')) return { ok: false, reason: 'A check folder cannot leave the repository with ".."' };
  const kept = segments.filter((segment) => segment !== '' && segment !== '.');
  return { ok: true, cwd: kept.length === 0 ? ROOT : kept.join('/') };
}

/** The ordered checks `inputs` name, each folder, command and name normalized; refused when over `MAX_PROJECT_CHECKS`, empty or repeated. */
export function normalizeProjectChecks(inputs: readonly ProjectCheckInput[]): { readonly ok: true; readonly checks: ProjectCheck[] } | { readonly ok: false; readonly reason: string } {
  if (inputs.length > MAX_PROJECT_CHECKS) return { ok: false, reason: `A project has at most ${MAX_PROJECT_CHECKS} checks` };
  const checks: ProjectCheck[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const folder = normalizeCheckCwd(input.cwd);
    if (!folder.ok) return folder;
    const command = input.command.trim();
    if (command === '') return { ok: false, reason: 'A check needs a command' };
    const label = normalizeCheckName(input.name);
    if (!label.ok) return label;
    const check = { cwd: folder.cwd, command, ...(label.name === null ? {} : { name: label.name }) };
    const key = JSON.stringify([check.cwd, check.command]);
    if (seen.has(key)) return { ok: false, reason: `The check ${formatCheckLabel(check)} is listed twice` };
    seen.add(key);
    checks.push(check);
  }
  return { ok: true, checks };
}

/** A check as shown: its command alone at the repository root, else `folder: command`. */
export function formatCheckLabel(check: ProjectCheck): string {
  return check.cwd === ROOT ? check.command : `${check.cwd}: ${check.command}`;
}

/** The checks a step runs, in their own order: all of them when it names none, else those carrying one of `checkNames`. */
export function selectProjectChecks(checks: readonly ProjectCheck[], checkNames?: readonly string[]): readonly ProjectCheck[] {
  if (checkNames === undefined || checkNames.length === 0) return checks;
  const key = (name: string): string => name.trim().toLowerCase();
  const wanted = new Set(checkNames.map(key));
  return checks.filter((check) => check.name !== undefined && wanted.has(key(check.name)));
}

export interface DiffCheckSelection {
  readonly selected: readonly ProjectCheck[];
  readonly skipped: readonly ProjectCheck[];
  readonly reason: 'none' | 'single' | 'unknown_diff' | 'shared_files' | 'scoped';
}

/**
 * Which of `checks` a change to `changedFiles` has to run. A lone check always runs, and so do all of them when the diff is
 * unknown or empty, or any changed file lies outside every subfolder check (a shared file may break any of them). Only when
 * every changed file is inside a check's folder are the others skipped; the root checks always run.
 */
export function selectChecksForDiff(checks: readonly ProjectCheck[], changedFiles: readonly string[] | undefined): DiffCheckSelection {
  if (checks.length === 0) return { selected: [], skipped: [], reason: 'none' };
  if (checks.length === 1) return { selected: checks, skipped: [], reason: 'single' };
  if (changedFiles === undefined || changedFiles.length === 0) return { selected: checks, skipped: [], reason: 'unknown_diff' };
  const files = changedFiles.map((file) => (file.startsWith('./') ? file.slice(2) : file));
  // A folder's boundary is its trailing `/`, so `game` never claims `gameplay/a.ts`.
  const inside = (file: string, check: ProjectCheck): boolean => check.cwd !== ROOT && file.startsWith(`${check.cwd}/`);
  if (files.some((file) => !checks.some((check) => inside(file, check)))) return { selected: checks, skipped: [], reason: 'shared_files' };
  const runs = (check: ProjectCheck): boolean => check.cwd === ROOT || files.some((file) => inside(file, check));
  return { selected: checks.filter(runs), skipped: checks.filter((check) => !runs(check)), reason: 'scoped' };
}

/** Folders that hold one level of projects of their own (`apps/web`), searched when a root that declares no members names no check. */
export const MONOREPO_FOLDERS: ReadonlySet<string> = new Set(['apps', 'services', 'packages', 'libs', 'crates', 'modules', 'projects']);

/** Whether a folder directly under a searched one can be a project of its own: visible and not dependencies, output or cache. */
export const isProjectFolder = (name: string): boolean => !name.startsWith('.') && !IGNORED_SUBFOLDERS.has(name);

/** The smallest heap cap ever set through `NODE_OPTIONS`: a cap below it breaks ordinary builds. */
const MIN_HEAP_MB = 512;

/**
 * The concurrency hints that hold a check to `cores`, read by common test runners, compilers and math libraries: they win
 * over what `env` holds, but `MAKEFLAGS` keeps its other flags and `NODE_OPTIONS` gains a heap cap only when it has none.
 */
export function concurrencyHints(cores: number, memoryMb: number | undefined, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const n = String(cores);
  const hints: Record<string, string> = {
    // Vitest 4+ reads MAX_WORKERS; 2 and 3 read the per-pool THREADS and FORKS pairs. Their minimums are pinned to 1
    // because a project's own `minWorkers` above the cap makes the pool refuse to start.
    RELAY_CPU_BUDGET: n, VITEST_MAX_WORKERS: n, VITEST_MAX_THREADS: n, VITEST_MAX_FORKS: n, VITEST_MIN_THREADS: '1', VITEST_MIN_FORKS: '1',
    JEST_WORKERS: n, PYTEST_XDIST_AUTO_NUM_WORKERS: n, RUST_TEST_THREADS: n, CARGO_BUILD_JOBS: n,
    RAYON_NUM_THREADS: n, GOMAXPROCS: n, UV_THREADPOOL_SIZE: String(Math.max(4, cores)), OMP_NUM_THREADS: n, OPENBLAS_NUM_THREADS: n,
    MAKEFLAGS: [...(env['MAKEFLAGS'] ?? '').split(/\s+/).filter((flag) => flag !== '' && !/^-j\d*$|^--jobs(?:=\d+)?$/.test(flag)), `-j${n}`].join(' '),
  };
  const nodeOptions = env['NODE_OPTIONS'] ?? '';
  if (memoryMb !== undefined && !nodeOptions.includes('--max-old-space-size')) {
    hints['NODE_OPTIONS'] = `${nodeOptions} --max-old-space-size=${Math.max(MIN_HEAP_MB, memoryMb)}`.trim();
  }
  return hints;
}
