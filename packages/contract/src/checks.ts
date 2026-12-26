// Project checks: where in a repository a check command runs, and how a folder's manifests name one. Pure rules shared by
// the server's folder inspection and the engine's detection, so neither parses manifests of its own.

export const MAX_PROJECT_CHECKS = 32;
/** The most project folders taken from one depth of a repository. */
const MAX_DETECT_SUBFOLDERS = 64;
/** How far a search for project folders goes: folders listed in all, and levels below the root. */
const MAX_LISTED_FOLDERS = 256;
const MAX_SEARCH_DEPTH = 8;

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

/** How the one try of a suggested check during project setup ended. Only `failed` says the code itself does not pass it. */
export const CHECK_TRIAL_OUTCOMES = ['passed', 'failed', 'did_not_run', 'timed_out'] as const;

export interface CheckTrial extends ProjectCheck {
  readonly outcome: (typeof CHECK_TRIAL_OUTCOMES)[number];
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

/** Folders that hold one level of projects of their own (`apps/web`), searched when a root that declares no members names no check. */
export const MONOREPO_FOLDERS: ReadonlySet<string> = new Set(['apps', 'services', 'packages', 'libs', 'crates', 'modules', 'projects']);

/** Whether a folder directly under a searched one can be a project of its own: visible and not dependencies, output or cache. */
export const isProjectFolder = (name: string): boolean => !name.startsWith('.') && !IGNORED_SUBFOLDERS.has(name);

/** Files whose text a folder's detection reads. */
export const DETECTION_TEXT_FILES = [
  'package.json', 'pnpm-workspace.yaml', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Gemfile', 'composer.json', 'pubspec.yaml',
  'mix.exs', 'Makefile',
] as const;
/** Any of these makes a folder a Gradle build; `gradle init` puts only the settings file beside `gradlew` at the root. */
const GRADLE_FILES = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'] as const;
/** Files only their presence matters of; reading a lockfile's text would be wasted work. */
const DETECTION_MARKER_FILES: ReadonlySet<string> = new Set([
  'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'uv.lock', 'poetry.lock',
  'gradlew', ...GRADLE_FILES, 'mvnw', 'pom.xml', 'Package.swift', 'Rakefile', 'ruff.toml', '.ruff.toml',
]);
/** .NET names its solution and project files after the project, so they are known by their ending. */
const DOTNET_FILE = /\.(sln|slnx|csproj|fsproj|vbproj)$/;
export const isDetectionMarker = (name: string): boolean => DETECTION_MARKER_FILES.has(name) || DOTNET_FILE.test(name);
/** What a caller found of the detection files in one folder: a present file's text (empty for a marker file) by its name. */
export type DirectoryFiles = Readonly<Record<string, string | undefined>>;

export interface Detection {
  readonly name: string | null;
  /** The shell commands that check this folder, fastest to fail first; empty when its manifests name none. */
  readonly checks: readonly string[];
}

/** What a command checks. `all` is one script standing for the whole suite; the rest are run in this order. */
type CheckKind = 'all' | 'typecheck' | 'lint' | 'test' | 'build';
interface Step {
  readonly kind: CheckKind;
  readonly command: string;
  /**
   * The script only runs the members' scripts of the same name: `replaceable` when that is all running it does, `opaque`
   * when it may do more than the members' manifests show: its tool knows other targets (Nx), or the root hooks into it.
   */
  readonly fansOut?: 'replaceable' | 'opaque' | undefined;
}
interface Manifest {
  readonly name: string | null;
  readonly steps: readonly Step[];
}

const firstGroup = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[1]?.trim() || null;
const UMBRELLA_SCRIPTS = ['check', 'ci', 'verify'] as const;
const STAGES = ['typecheck', 'lint', 'test', 'build'] as const;
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;

/** Anything that makes a script more than one plain command. */
const SHELL_SYNTAX = /[&|;<>$`()\\\r\n]/;
/** Launches a task runner without changing what it runs. */
const LAUNCHER = /^(?:npx|bunx|yarn|pnpm(?: exec)?) (?=(?:turbo|lerna|nx) )/;
/** Flags that change how members are run, never which members or which task. */
const NEUTRAL_FLAG = /^(?:--(?:if-present|parallel|stream|continue|no-bail|aggregate-output|no-daemon|no-cache|force|all)|--(?:concurrency|workspace-concurrency|output-logs|ui|log-order)=\S+|-[Apitv]+)$/;
const EVERY_MEMBER = /^(?:-r|--recursive|-ws|--workspaces|--filter=\*)$/;
const NX_TASK = /^nx run-many (?:--all )?(?:-t |--targets?[ =])(\w[\w:.-]*)(?: --all)?$/;
const MANAGER_TASK = /^(?:npm|pnpm|bun) (?:run |run-script )?(\w[\w:.-]*)$/;
const RUNNER_TASK = /^(?:turbo(?: run)?|lerna run|yarn workspaces (?:foreach )?run) (\w[\w:.-]*)$/;

/**
 * Whether `body`, the script `script`, does nothing but run the script of that same name in every member. Another task, a
 * filter, an unknown flag or anything chained makes it work of its own.
 */
function fanOutOf(script: string, body: string): Step['fansOut'] {
  if (SHELL_SYNTAX.test(body)) return undefined;
  const plain = body.trim().replace(/\s+/g, ' ').replace(LAUNCHER, '').replace(/--filter[ =](['"]?)\*\1(?= |$)/, '--filter=*');
  if (NX_TASK.exec(plain)?.[1] === script) return 'opaque';
  const words = plain.split(' ').filter((word) => !NEUTRAL_FLAG.test(word));
  const rest = words.filter((word) => !EVERY_MEMBER.test(word));
  const task = (rest.length < words.length ? MANAGER_TASK : RUNNER_TASK).exec(rest.join(' '))?.[1];
  return task === script ? 'replaceable' : undefined;
}

/** `fanOutOf` for one of a folder's `scripts`: its own `pre` and `post` hooks run with it, and no member's script runs those. */
function hookedFanOut(script: string, scripts: ReadonlyMap<string, string>): Step['fansOut'] {
  const fansOut = fanOutOf(script, scripts.get(script) ?? '');
  return fansOut !== undefined && (scripts.has(`pre${script}`) || scripts.has(`post${script}`)) ? 'opaque' : fansOut;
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
const single = (name: string | null, command: string | null): Manifest => ({ name, steps: command === null ? [] : [{ kind: 'test', command }] });

/** The package manager a folder's lockfile or `packageManager` field names, or undefined when it names none. */
function namedManager(files: DirectoryFiles): string | undefined {
  if (files['pnpm-lock.yaml'] !== undefined) return 'pnpm';
  if (files['yarn.lock'] !== undefined) return 'yarn';
  if (files['bun.lock'] !== undefined || files['bun.lockb'] !== undefined) return 'bun';
  if (files['package-lock.json'] !== undefined) return 'npm';
  const declared = parseObject(files['package.json'] ?? '')['packageManager'];
  const named = typeof declared === 'string' ? declared.split('@')[0] : '';
  return PACKAGE_MANAGERS.find((manager) => manager === named);
}

/** The non-empty scripts of a folder's `package.json` by name; `npm init`'s stub test runs nothing, so it is none. */
function scriptsOf(files: DirectoryFiles): ReadonlyMap<string, string> {
  const scripts = Object.entries(objectAt(parseObject(files['package.json'] ?? '')['scripts']));
  return new Map(scripts.filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && entry[1].trim() !== '' && !(entry[0] === 'test' && /no test specified/i.test(entry[1]))));
}

/** `inherited` is the manager of the workspace the folder belongs to, used when the folder names none of its own. */
function detectPackage(files: DirectoryFiles, inherited: string | undefined): Manifest | null {
  const text = files['package.json'];
  if (text === undefined) return null;
  const json = parseObject(text);
  const scripts = scriptsOf(files);
  const manager = namedManager(files) ?? inherited ?? 'npm';
  const runs = (script: string): boolean => scripts.has(script);
  const step = (kind: CheckKind, script: string): Step =>
    ({ kind, command: manager === 'npm' && script === 'test' ? 'npm test' : `${manager} run ${script}`, fansOut: hookedFanOut(script, scripts) });
  const umbrella = UMBRELLA_SCRIPTS.find(runs);
  const name = typeof json['name'] === 'string' ? json['name'].trim() : '';
  return { name: name || null, steps: umbrella === undefined ? STAGES.filter(runs).map((stage) => step(stage, stage)) : [step('all', umbrella)] };
}

/** How a Python project's tools are run: through uv or Poetry when it uses one. */
function pythonRunner(files: DirectoryFiles): string {
  if (files['uv.lock'] !== undefined) return 'uv run ';
  return files['poetry.lock'] !== undefined || /\[tool\.poetry\]/.test(files['pyproject.toml'] ?? '') ? 'poetry run ' : '';
}

function detectPython(files: DirectoryFiles): Manifest | null {
  const project = files['pyproject.toml'];
  const tests = project !== undefined || ['pytest.ini', 'tox.ini', 'setup.cfg'].some((file) => files[file] !== undefined);
  const ruff = files['ruff.toml'] !== undefined || files['.ruff.toml'] !== undefined || /^\s*\[tool\.ruff[\].]/m.test(project ?? '');
  if (!tests && !ruff) return null;
  const runner = pythonRunner(files);
  const steps: Step[] = [];
  if (ruff) steps.push({ kind: 'lint', command: `${runner}ruff check .` });
  if (tests) steps.push({ kind: 'test', command: `${runner}pytest` });
  return { name: firstGroup(project ?? '', /^\s*name\s*=\s*"([^"]+)"/m), steps };
}

function detectDotnet(files: DirectoryFiles): Manifest | null {
  return Object.keys(files).some((file) => DOTNET_FILE.test(file)) ? single(null, 'dotnet test') : null;
}

function detectJvm(files: DirectoryFiles): Manifest | null {
  if (GRADLE_FILES.some((file) => files[file] !== undefined)) return single(null, files['gradlew'] !== undefined ? './gradlew test' : 'gradle test');
  return files['pom.xml'] === undefined ? null : single(null, files['mvnw'] !== undefined ? './mvnw test' : 'mvn test');
}

function detectRuby(files: DirectoryFiles): Manifest | null {
  const gemfile = files['Gemfile'];
  if (gemfile === undefined) return null;
  return single(null, /\brspec\b/.test(gemfile) ? 'bundle exec rspec' : files['Rakefile'] !== undefined ? 'bundle exec rake test' : null);
}

function detectPhp(files: DirectoryFiles): Manifest | null {
  const text = files['composer.json'];
  if (text === undefined) return null;
  const json = parseObject(text);
  const name = typeof json['name'] === 'string' ? json['name'].split('/').pop()?.trim() || null : null;
  if (objectAt(json['scripts'])['test'] !== undefined) return single(name, 'composer test');
  return single(name, objectAt(json['require-dev'])['phpunit/phpunit'] === undefined ? null : 'vendor/bin/phpunit');
}

function detectDart(files: DirectoryFiles): Manifest | null {
  const spec = files['pubspec.yaml'];
  if (spec === undefined) return null;
  return single(firstGroup(spec, /^name:\s*([\w-]+)/m), /^\s*sdk:\s*flutter\b/m.test(spec) ? 'flutter test' : 'dart test');
}

function detectElixir(files: DirectoryFiles): Manifest | null {
  const mix = files['mix.exs'];
  return mix === undefined ? null : single(firstGroup(mix, /\bapp:\s*:(\w+)/), 'mix test');
}

function detectMake(files: DirectoryFiles): Manifest | null {
  const make = files['Makefile'];
  if (make === undefined) return null;
  const has = (target: string): boolean => new RegExp(`^${target}\\s*:(?!=)`, 'm').test(make);
  const step = (kind: CheckKind, target: string): Step => ({ kind, command: `make ${target}` });
  const umbrella = UMBRELLA_SCRIPTS.find(has);
  // `make build` alone is as often a release or image build as a check, so it is never suggested.
  return { name: null, steps: umbrella === undefined ? (['typecheck', 'lint', 'test'] as const).filter(has).map((stage) => step(stage, stage)) : [step('all', umbrella)] };
}

/** Each manifest in the order it decides: the first that names a check wins the commands, and the first name wins the name. */
function analyse(files: DirectoryFiles, inherited?: string): Manifest {
  const { 'Cargo.toml': cargo, 'go.mod': go } = files;
  const found = [
    detectPackage(files, inherited),
    cargo === undefined ? null : single(firstGroup(cargo, /^\s*name\s*=\s*"([^"]+)"/m), 'cargo test'),
    go === undefined ? null : single(firstGroup(go, /^module\s+(\S+)/m)?.split('/').pop() ?? null, 'go test ./...'),
    detectPython(files),
    detectDotnet(files),
    detectJvm(files),
    detectRuby(files),
    detectPhp(files),
    files['Package.swift'] === undefined ? null : single(null, 'swift test'),
    detectDart(files),
    detectElixir(files),
    detectMake(files),
  ].filter((manifest): manifest is Manifest => manifest !== null);
  return { name: found.find((m) => m.name !== null)?.name ?? null, steps: found.find((m) => m.steps.length > 0)?.steps ?? [] };
}

/** The name and check commands one folder's files declare. */
export function detectDirectory(files: DirectoryFiles): Detection {
  const { name, steps } = analyse(files);
  return { name, checks: steps.map(({ command }) => command) };
}

/** Which folders of a repository are its projects: whether one is, and whether any may lie below it. */
export interface FolderSearch {
  readonly includes: (folder: string) => boolean;
  readonly descends: (folder: string) => boolean;
  /** False when the package manager may count other folders as projects than these. */
  readonly exact: boolean;
}

/** Where projects usually are when nothing declares them: the top folders, and those inside a monorepo folder. */
export const CONVENTIONAL_FOLDERS: FolderSearch = {
  includes: (folder) => folder.split('/').every(isProjectFolder),
  descends: (folder) => MONOREPO_FOLDERS.has(folder),
  exact: true,
};

interface MemberPattern {
  readonly segments: readonly string[];
  readonly excludes: boolean;
  readonly endsInSlash: boolean;
}

/** One declared entry: its text without the `!`, and the patterns that stands for. */
interface MemberEntry {
  readonly text: string;
  readonly excludes: boolean;
  readonly patterns: readonly MemberPattern[];
}

interface Members {
  readonly patterns: readonly MemberPattern[];
  readonly exact: boolean;
}

/** A top-level line of a plain block mapping whose key is not `packages`. */
const OTHER_YAML_KEY = /^(?!(["']?)packages\1[ \t]*:)(["']?)[\w.-]+\2[ \t]*:(?:[ \t]|$)/;
const YAML_NESTED = /^(?:[ \t]|-(?:[ \t]|$))/;
/** One plain or simply quoted list item; anchors, aliases, tags, escapes and block scalars do not match. */
const YAML_ITEM = /^[ \t]*-[ \t]+(?:'([^']*)'|"([^"\\]*)"|([^\s'"#&*!|>{[](?:[^#\s]|[ \t]+[^#\s])*))(?:[ \t]+#.*)?[ \t]*$/;

/** Null only when the file plainly declares no packages; empty when it may declare some in a form not read here. */
function pnpmPatterns(yaml: string): string[] | null {
  const lines = yaml.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$|^---\s*$/.test(line));
  if (lines.every((line, index) => OTHER_YAML_KEY.test(line) || (index > 0 && YAML_NESTED.test(line)))) return null;
  const key = lines.findIndex((line) => /^packages:[ \t]*(?:#.*)?$/.test(line));
  if (key < 0) return [];
  const below = lines.slice(key + 1);
  const end = below.findIndex((line) => !YAML_NESTED.test(line));
  const items = (end < 0 ? below : below.slice(0, end)).map((line) => YAML_ITEM.exec(line));
  // One unread item could be an exclusion, so none of the list can be trusted without it.
  return items.every((item) => item !== null) ? items.map(([, single, double, bare]) => single ?? double ?? bare ?? '') : [];
}

/** The most patterns one with `{a,b}` alternatives may stand for. */
const MAX_BRACE_ALTERNATIVES = 64;

/** `pattern` once for each combination of its `{a,b}` alternatives, nested ones too; null for other braces or too many. */
function expandBraces(pattern: string): string[] | null {
  const expanded: string[] = [];
  const pending = [pattern];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const group = /\{([^{}]*)\}/.exec(next);
    if (group === null) {
      expanded.push(next);
      continue;
    }
    const before = next.slice(0, group.index);
    const after = next.slice(group.index + group[0].length);
    const alternatives = (group[1] ?? '').split(',');
    if (alternatives.length === 1 || expanded.length + pending.length + alternatives.length > MAX_BRACE_ALTERNATIVES) return null;
    pending.push(...alternatives.map((alternative) => before + alternative + after));
  }
  return expanded;
}

const segmentsOf = (pattern: string): string[] => pattern.split('/').filter((segment, index) => segment !== '' && !(segment === '.' && index === 0));

/** What one declared entry stands for; null in a syntax not read here. */
function readEntry(entry: string): MemberEntry | null {
  const excludes = entry.startsWith('!');
  const text = excludes ? entry.slice(1) : entry;
  const patterns = expandBraces(text)?.map((pattern) => ({ excludes, segments: segmentsOf(pattern), endsInSlash: pattern.endsWith('/') }));
  if (patterns === undefined || patterns.some(({ segments }) => segments.some((segment) => /^\.\.?$|[{}[\]()\\!]/.test(segment)))) return null;
  return { text, excludes, patterns: patterns.filter(({ segments }) => segments.length > 0) };
}

/** The most pairs of an exclusion and an inclusion compared. */
const MAX_PATTERN_PAIRS = 4096;

/** Whether npm finds the text of an inclusion, not the folders it names, to match `exclusion`. */
function matchesText({ segments, endsInSlash }: MemberPattern, text: string): boolean {
  const slashed = text.endsWith('/');
  // Against text without a closing slash, a final `**` stands for at least one folder.
  const wanted = !slashed && segments.at(-1) === '**' ? [...segments, '*'] : segments;
  return (slashed || !endsInSlash) && reached(wanted, segmentsOf(text)).has(wanted.length);
}

/**
 * The members npm finds. It applies an exclusion whatever its place in the list, except that one matching the text of an
 * inclusion cancels a whole entry: itself when the inclusion comes later, else the inclusion. Older versions of npm only
 * go by the order, so wherever the two overlap the result is not exact.
 */
function npmMembers(entries: readonly MemberEntry[]): Members {
  const inclusions = entries.filter(({ excludes }) => !excludes);
  const exclusions = entries.filter(({ excludes }) => excludes);
  const ruledOut = exclusions.flatMap(({ patterns }) => patterns);
  if (ruledOut.length * inclusions.length > MAX_PATTERN_PAIRS) return { patterns: [...inclusions.flatMap(({ patterns }) => patterns), ...ruledOut], exact: false };
  const cancels = (exclusion: MemberEntry, { text }: MemberEntry): boolean => exclusion.patterns.some((pattern) => matchesText(pattern, text));
  const kept: MemberEntry[] = [];
  for (const entry of entries) {
    if (entry.excludes) kept.push(entry);
    // As in npm, the exclusion right after a cancelled one is passed over.
    else for (let index = 0; index < kept.length; index++) if (cancels(kept[index]!, entry)) kept.splice(index, 1);
  }
  const included = inclusions.filter((inclusion) => !kept.some((exclusion) => cancels(exclusion, inclusion)));
  return {
    patterns: [...included, ...kept].flatMap(({ patterns }) => patterns),
    exact: !ruledOut.some(({ segments }) => inclusions.some(({ text }) => reached(segments, segmentsOf(text)).has(segments.length))),
  };
}

function packageWorkspaces(files: DirectoryFiles): string[] {
  const declared = parseObject(files['package.json'] ?? '')['workspaces'];
  const listed = Array.isArray(declared) ? declared : objectAt(declared)['packages'];
  return Array.isArray(listed) ? listed.filter((pattern): pattern is string => typeof pattern === 'string') : [];
}

/** Null permits conventional discovery. An unreadable workspace leaves all checks to the root. */
function declaredMembers(files: DirectoryFiles): Members | null {
  const pnpm = pnpmPatterns(files['pnpm-workspace.yaml'] ?? '');
  const raw = pnpm ?? packageWorkspaces(files);
  if (pnpm === null && raw.length === 0) return null;
  const entries = raw.map(readEntry);
  if (!entries.every((entry) => entry !== null)) return { patterns: [], exact: false };
  if (pnpm === null && (namedManager(files) ?? 'npm') === 'npm') return npmMembers(entries);
  const patterns = entries.flatMap((entry) => entry.patterns);
  // pnpm applies an exclusion whatever its place in the list.
  return { patterns: pnpm === null ? patterns : [...patterns.filter(({ excludes }) => !excludes), ...patterns.filter(({ excludes }) => excludes)], exact: true };
}

/** Whether `name` is `pattern` with `*` for any run of characters and `?` for one; linear in practice, as the pattern is the repository's own text. */
function matchesName(pattern: string, name: string): boolean {
  let at = 0;
  let star = -1;
  let resume = 0;
  let index = 0;
  while (index < name.length) {
    if (pattern[at] === '*') {
      star = at++;
      resume = index;
    } else if (pattern[at] === '?' || pattern[at] === name[index]) {
      at++;
      index++;
    } else if (star >= 0) {
      at = star + 1;
      index = ++resume;
    } else return false;
  }
  return /^\**$/.test(pattern.slice(at));
}

const isWildcard = (segment: string): boolean => /[*?]/.test(segment);
/** A wildcard finds a hidden folder only after a dot of its own, though an exclusion's rules out every hidden one. */
const wildcardSees = (segment: string, name: string): boolean => !name.startsWith('.') || segment.startsWith('.');

/** How far into `segments` the folder `path` can reach: every index still to match, the length itself once all are matched. */
function reached(segments: readonly string[], path: readonly string[], seesAll = false): ReadonlySet<number> {
  // `**` may stand for no folder at all, so wherever it is reached the segment after it is too.
  const spread = (from: Iterable<number>): Set<number> => {
    const to = new Set(from);
    for (const index of to) if (segments[index] === '**') to.add(index + 1);
    return to;
  };
  let at = spread([0]);
  for (const name of path) {
    const next: number[] = [];
    for (const index of at) {
      const segment = segments[index];
      if (segment === undefined || (!seesAll && isWildcard(segment) && !wildcardSees(segment, name))) continue;
      if (segment === '**') next.push(index);
      else if (matchesName(segment, name)) next.push(index + 1);
    }
    at = spread(next);
  }
  return at;
}

function declaredFolders({ patterns, exact }: Members): FolderSearch {
  const matches = ({ segments, excludes }: MemberPattern, path: readonly string[]): boolean => reached(segments, path, excludes).has(segments.length);
  // Installed packages are never members, however they are named.
  const pathOf = (folder: string): string[] | null => {
    const path = folder.split('/');
    return path.includes('node_modules') ? null : path;
  };
  return {
    exact,
    includes: (folder) => {
      const path = pathOf(folder);
      return path !== null && patterns.findLast((pattern) => matches(pattern, path))?.excludes === false;
    },
    descends: (folder) => {
      const path = pathOf(folder);
      return path !== null && patterns.some(({ segments, excludes }) => !excludes && [...reached(segments, path)].some((index) => index < segments.length));
    },
  };
}

/**
 * Where `planProjectChecks` needs the project folders of a repository whose root holds `root` from: the members it
 * declares, else the conventional places when it names no check of its own. Null when the root's checks decide alone.
 */
export function subfolderSearch(root: DirectoryFiles): FolderSearch | null {
  const { steps } = analyse(root);
  if (steps.some(({ kind }) => kind === 'all')) return null;
  const members = declaredMembers(root);
  if (members !== null) return declaredFolders(members);
  return steps.length === 0 ? CONVENTIONAL_FOLDERS : null;
}

export interface FoundFolders {
  readonly folders: readonly string[];
  /** False when a bound ended the search early or the search is not exact, so there may be projects it did not find. */
  readonly complete: boolean;
}

/**
 * The project folders `search` names, top level first and by name (UTF-16 order, the same on every host), within bounds.
 * It reads nothing: it yields each folder to list (`''` for the root) and is handed the names of the real folders in it.
 */
export function* findSubfolders(search: FolderSearch): Generator<string, FoundFolders, readonly string[]> {
  const folders: string[] = [];
  let level: string[] = [''];
  let complete = search.exact;
  let listed = 0;
  for (let depth = 0; level.length > 0 && depth < MAX_SEARCH_DEPTH; depth++) {
    const matched: string[] = [];
    const below: string[] = [];
    const reachable = level.slice(0, MAX_LISTED_FOLDERS - listed);
    listed += reachable.length;
    for (const parent of reachable) {
      const names = yield parent;
      for (const folder of [...names].sort().map((name) => (parent === '' ? name : `${parent}/${name}`))) {
        if (search.includes(folder)) matched.push(folder);
        if (search.descends(folder)) below.push(folder);
      }
    }
    if (reachable.length < level.length || matched.length > MAX_DETECT_SUBFOLDERS) complete = false;
    folders.push(...matched.slice(0, MAX_DETECT_SUBFOLDERS));
    level = below;
  }
  return { folders, complete: complete && level.length === 0 };
}

/** A project folder below the root, as a path within the repository, and what it holds. */
export interface SubfolderFiles {
  readonly folder: string;
  readonly files: DirectoryFiles;
}

interface PlannedCheck extends Step {
  readonly cwd: string;
}

/**
 * The subfolders' checks by folder. In a repository that declares its members each stands for itself; otherwise a monorepo
 * folder's own checks stand for everything under it.
 */
function subfolderSteps(root: DirectoryFiles, subfolders: readonly SubfolderFiles[]): PlannedCheck[] {
  const declared = declaredMembers(root) !== null;
  const inherited = declared ? namedManager(root) : undefined;
  const found = subfolders.map(({ folder, files }) => ({ folder, steps: analyse(files, inherited).steps })).filter(({ steps }) => steps.length > 0);
  const checked = new Set(declared ? [] : found.map(({ folder }) => folder));
  return found.sort((a, b) => (a.folder < b.folder ? -1 : 1)).flatMap(({ folder, steps }) => {
    const cwd = normalizeCheckCwd(folder);
    const parent = folder.slice(0, Math.max(0, folder.indexOf('/')));
    return cwd.ok && !checked.has(parent) ? steps.map((step) => ({ ...step, cwd: cwd.cwd })) : [];
  });
}

/** Which subfolder checks are kept first when there are more than a project may have: every folder's tests before any build. */
const KEPT_FIRST: readonly CheckKind[] = ['all', 'test', 'typecheck', 'lint', 'build'];

/** `checks` within the cap; the root's always stay, as they cover the whole repository. */
function capped(checks: readonly PlannedCheck[]): PlannedCheck[] {
  const rank = ({ cwd, kind }: PlannedCheck): number => (cwd === ROOT ? -1 : KEPT_FIRST.indexOf(kind));
  const kept = new Set([...checks].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_PROJECT_CHECKS));
  return checks.filter((check) => kept.has(check));
}

/**
 * The checks a repository suggests, fastest to fail first in each folder. A root with one all-in-one script, or a root
 * that is no workspace, decides alone. Otherwise the subfolders' own checks are listed, so a change runs only the folders
 * it touches. A root script that only fans out to the members gives way to theirs when the final list holds every one it
 * would run; when any may be left out (`complete` false, or the cap), it stays and theirs of that kind go instead.
 */
export function planProjectChecks(root: DirectoryFiles, subfolders: readonly SubfolderFiles[], complete = true): ProjectCheck[] {
  const own = analyse(root).steps.map((step) => ({ ...step, cwd: ROOT }));
  const members = subfolderSearch(root) === null ? [] : subfolderSteps(root, subfolders);
  const targets = new Map(STAGES.map((stage) => [stage as CheckKind, subfolders.filter(({ files }) => scriptsOf(files).has(stage)).map(({ folder }) => folder)]));
  const targetsOf = (kind: CheckKind): readonly string[] => targets.get(kind) ?? [];
  const replaced = new Set(own.filter(({ kind, fansOut }) => complete && fansOut === 'replaceable' && targetsOf(kind).length > 0).map(({ kind }) => kind));
  const keptFanOut = (kind: CheckKind): boolean => own.some((step) => step.kind === kind && step.fansOut !== undefined && !replaced.has(kind));
  for (;;) {
    const plan = capped([
      ...own.filter(({ kind }) => !replaced.has(kind)),
      ...members.filter(({ kind, cwd }) => !(keptFanOut(kind) && targetsOf(kind).includes(cwd))),
    ]);
    const lost = [...replaced].filter((kind) => !targetsOf(kind).every((folder) => plan.some((check) => check.cwd === folder && check.kind === kind)));
    if (lost.length === 0) return plan.map(({ cwd, command }) => ({ cwd, command }));
    lost.forEach((kind) => replaced.delete(kind));
  }
}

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
