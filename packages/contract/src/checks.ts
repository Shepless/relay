// Project checks: where in a repository a check command runs, and how a folder's manifests name one. Pure rules shared by
// the server's folder inspection and the engine's detection, so neither parses manifests of its own.

export const MAX_PROJECT_CHECKS = 32;
export const MAX_DETECT_SUBFOLDERS = 64;

/** Folders that hold dependencies, build output or caches, never a project of their own. */
const IGNORED_SUBFOLDERS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.venv', 'venv',
  '__pycache__', '.pytest_cache', '.mypy_cache', 'coverage', 'tmp', 'temp',
]);

export interface ProjectCheck {
  /** A POSIX folder relative to the repository root: `.` for the root itself, else e.g. `game` or `ticket fetcher`. */
  readonly cwd: string;
  readonly command: string;
}

const ROOT = '.';

export interface ProjectCheckInput {
  readonly cwd?: string | null | undefined;
  readonly command: string;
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

/** The ordered checks `inputs` name, each folder and command normalized; refused when over `MAX_PROJECT_CHECKS`, empty or repeated. */
export function normalizeProjectChecks(inputs: readonly ProjectCheckInput[]): { readonly ok: true; readonly checks: ProjectCheck[] } | { readonly ok: false; readonly reason: string } {
  if (inputs.length > MAX_PROJECT_CHECKS) return { ok: false, reason: `A project has at most ${MAX_PROJECT_CHECKS} checks` };
  const checks: ProjectCheck[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const folder = normalizeCheckCwd(input.cwd);
    if (!folder.ok) return folder;
    const command = input.command.trim();
    if (command === '') return { ok: false, reason: 'A check needs a command' };
    const check = { cwd: folder.cwd, command };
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

/** Folders that hold one level of projects of their own (`apps/web`), searched when neither they nor the root names a check. */
export const MONOREPO_FOLDERS: ReadonlySet<string> = new Set(['apps', 'services', 'packages', 'libs', 'crates', 'modules', 'projects']);

/** Whether a folder directly under a searched one can be a project of its own: visible and not dependencies, output or cache. */
export const isProjectFolder = (name: string): boolean => !name.startsWith('.') && !IGNORED_SUBFOLDERS.has(name);

/** Files whose text a folder's detection reads. */
export const DETECTION_TEXT_FILES = [
  'package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Gemfile', 'composer.json', 'pubspec.yaml', 'mix.exs', 'Makefile',
] as const;
/** Any of these makes a folder a Gradle build; `gradle init` puts only the settings file beside `gradlew` at the root. */
const GRADLE_FILES = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'] as const;
/** Files only their presence matters of; reading a lockfile's text would be wasted work. */
const DETECTION_MARKER_FILES: ReadonlySet<string> = new Set([
  'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'uv.lock', 'poetry.lock',
  'gradlew', ...GRADLE_FILES, 'mvnw', 'pom.xml', 'Package.swift', 'Rakefile',
]);
/** .NET names its solution and project files after the project, so they are known by their ending. */
const DOTNET_FILE = /\.(sln|slnx|csproj|fsproj|vbproj)$/;
export const isDetectionMarker = (name: string): boolean => DETECTION_MARKER_FILES.has(name) || DOTNET_FILE.test(name);
/** What a caller found of the detection files in one folder: a present file's text (empty for a marker file) by its name. */
export type DirectoryFiles = Readonly<Record<string, string | undefined>>;

export interface Detection {
  readonly name: string | null;
  /** The shell command that checks this folder, or null when its manifests name none. */
  readonly check: string | null;
}

const firstGroup = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[1]?.trim() || null;
const NO_DETECTION: Detection = { name: null, check: null };
const PACKAGE_SCRIPTS = ['check', 'ci', 'verify', 'test', 'typecheck', 'lint', 'build'] as const;
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;

function packageManager(files: DirectoryFiles, declared: unknown): string {
  if (files['pnpm-lock.yaml'] !== undefined) return 'pnpm';
  if (files['yarn.lock'] !== undefined) return 'yarn';
  if (files['bun.lock'] !== undefined || files['bun.lockb'] !== undefined) return 'bun';
  if (files['package-lock.json'] !== undefined) return 'npm';
  const named = typeof declared === 'string' ? declared.split('@')[0] : '';
  return PACKAGE_MANAGERS.find((manager) => manager === named) ?? 'npm';
}

function detectPackage(text: string, files: DirectoryFiles): Detection {
  let json: { name?: unknown; scripts?: unknown; packageManager?: unknown };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    return NO_DETECTION;
  }
  const scripts = typeof json.scripts === 'object' && json.scripts !== null ? (json.scripts as Record<string, unknown>) : {};
  // `npm init`'s stub test script runs nothing, so it names no check.
  const runs = (script: string): boolean => typeof scripts[script] === 'string' && scripts[script].trim() !== '' && !(script === 'test' && /no test specified/i.test(scripts[script]));
  const script = PACKAGE_SCRIPTS.find(runs);
  const manager = packageManager(files, json.packageManager);
  const name = typeof json.name === 'string' ? json.name.trim() : '';
  return { name: name || null, check: script === undefined ? null : manager === 'npm' && script === 'test' ? 'npm test' : `${manager} run ${script}` };
}

function detectPython(files: DirectoryFiles): Detection | null {
  const project = files['pyproject.toml'];
  if (project === undefined && !['pytest.ini', 'tox.ini', 'setup.cfg'].some((file) => files[file] !== undefined)) return null;
  const poetry = files['poetry.lock'] !== undefined || /\[tool\.poetry\]/.test(project ?? '');
  const check = files['uv.lock'] !== undefined ? 'uv run pytest' : poetry ? 'poetry run pytest' : 'pytest';
  return { name: project === undefined ? null : firstGroup(project, /^\s*name\s*=\s*"([^"]+)"/m), check };
}

const parseObject = (text: string): Record<string, unknown> => {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const objectAt = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});

function detectDotnet(files: DirectoryFiles): Detection | null {
  return Object.keys(files).some((file) => DOTNET_FILE.test(file)) ? { name: null, check: 'dotnet test' } : null;
}

function detectJvm(files: DirectoryFiles): Detection | null {
  if (GRADLE_FILES.some((file) => files[file] !== undefined)) return { name: null, check: files['gradlew'] !== undefined ? './gradlew test' : 'gradle test' };
  return files['pom.xml'] === undefined ? null : { name: null, check: files['mvnw'] !== undefined ? './mvnw test' : 'mvn test' };
}

function detectRuby(files: DirectoryFiles): Detection | null {
  const gemfile = files['Gemfile'];
  if (gemfile === undefined) return null;
  return { name: null, check: /\brspec\b/.test(gemfile) ? 'bundle exec rspec' : files['Rakefile'] !== undefined ? 'bundle exec rake test' : null };
}

function detectPhp(files: DirectoryFiles): Detection | null {
  const text = files['composer.json'];
  if (text === undefined) return null;
  const json = parseObject(text);
  const name = typeof json['name'] === 'string' ? json['name'].split('/').pop()?.trim() || null : null;
  if (objectAt(json['scripts'])['test'] !== undefined) return { name, check: 'composer test' };
  return { name, check: objectAt(json['require-dev'])['phpunit/phpunit'] === undefined ? null : 'vendor/bin/phpunit' };
}

function detectDart(files: DirectoryFiles): Detection | null {
  const spec = files['pubspec.yaml'];
  if (spec === undefined) return null;
  return { name: firstGroup(spec, /^name:\s*([\w-]+)/m), check: /^\s*sdk:\s*flutter\b/m.test(spec) ? 'flutter test' : 'dart test' };
}

function detectElixir(files: DirectoryFiles): Detection | null {
  const mix = files['mix.exs'];
  return mix === undefined ? null : { name: firstGroup(mix, /\bapp:\s*:(\w+)/), check: 'mix test' };
}

/** Each manifest in the order it decides: the first that names a check wins the command, and the first name wins the name. */
function detections(files: DirectoryFiles): Detection[] {
  const { 'package.json': pkg, 'Cargo.toml': cargo, 'go.mod': go, Makefile: make } = files;
  const found: (Detection | null)[] = [
    pkg === undefined ? null : detectPackage(pkg, files),
    cargo === undefined ? null : { name: firstGroup(cargo, /^\s*name\s*=\s*"([^"]+)"/m), check: 'cargo test' },
    go === undefined ? null : { name: firstGroup(go, /^module\s+(\S+)/m)?.split('/').pop() ?? null, check: 'go test ./...' },
    detectPython(files),
    detectDotnet(files),
    detectJvm(files),
    detectRuby(files),
    detectPhp(files),
    files['Package.swift'] === undefined ? null : { name: null, check: 'swift test' },
    detectDart(files),
    detectElixir(files),
    make === undefined ? null : { name: null, check: /^check\s*:/m.test(make) ? 'make check' : /^test\s*:/m.test(make) ? 'make test' : null },
  ];
  return found.filter((detection): detection is Detection => detection !== null);
}

/** The name and check command one folder's files declare. */
export function detectDirectory(files: DirectoryFiles): Detection {
  const found = detections(files);
  return { name: found.find((d) => d.name !== null)?.name ?? null, check: found.find((d) => d.check !== null)?.check ?? null };
}
