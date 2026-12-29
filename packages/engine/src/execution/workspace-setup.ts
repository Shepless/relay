// Gives a fresh build worktree the project's dependencies before anyone builds in it, the same for the main computer and
// a remote worker: the recipe's files are copied and linked in, each package's `node_modules` is cloned
// (copy-on-write: a reflink, or an APFS clone on macOS) from a seed repository when the filesystem can, else copied in full (`cp -a`), when its lockfile there
// is the same, and the recipe's install commands run only when one could not be, each under a `test` lease (when one is
// given), contained by its budget and stopped at a timeout. Nothing here keeps state; a failure throws
// `WorktreeSetupError` for the caller to clean up.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, posix, relative, sep } from 'node:path';
import { runGit } from '../git/git';
import type { Leased, ResourceBudget } from '../pipeline/containment';
import { runCommand } from '../pipeline/run-command';
import type { CommandBoxer } from '../sandbox/box';

/** The parts of the saved build recipe (`recipe:build`) that set a worktree up. */
export interface BuildRecipe {
  /** Shell commands run in the worktree when its dependencies could not be hard-linked. */
  readonly install: readonly string[];
  /** Paths (relative to the repository) symlinked into the worktree; nothing under a `node_modules` folder ever is. */
  readonly link: readonly string[];
  /** Paths (relative to the repository) copied into the worktree. */
  readonly copy: readonly string[];
}

/** How the recipe's install commands run: under `lease` (a `test` lease), stopped after `timeoutMs` or once `signal` aborts. */
export interface InstallOptions {
  readonly lease?: Leased | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Called on each chunk an install prints, so a long one still shows signs of life. */
  readonly onOutput?: (() => void) | undefined;
  /** Told of each install's process group as it starts, and the folder; the answer is called once it has ended. */
  readonly onLaunch?: ((pid: number | undefined, cwd: string) => () => void) | undefined;
  /** The project's prepared tools (`PATH` and the like), added to each install's environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Runs each install inside the OS safety box, free to write only the worktree (`sandbox/job-box.ts`); absent, it runs as it always did. */
  readonly box?: CommandBoxer | undefined;
}

/** How long one install command may run before it is stopped. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** A setup step that failed: the command it ran and the end of what it printed. */
export class WorktreeSetupError extends Error {
  constructor(readonly command: string, readonly outputTail: string) {
    super(`Worktree setup failed at \`${command}\`:\n${outputTail}`);
    this.name = 'WorktreeSetupError';
  }
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const LOCKFILES: ReadonlySet<string> = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
/** Files whose content decides what the recipe's installs would do, besides the lockfiles. */
const MANIFESTS: ReadonlySet<string> = new Set([
  'package.json', 'npm-shrinkwrap.json', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc', '.yarnrc.yml',
  'pyproject.toml', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'setup.py', 'setup.cfg', 'environment.yml',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
  'pubspec.yaml', 'pubspec.lock', 'mix.exs', 'mix.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
  'settings.gradle.kts', 'gradle.properties', 'gradle.lockfile', 'libs.versions.toml', 'packages.config', 'packages.lock.json',
  'Directory.Packages.props', 'Directory.Build.props', 'Package.swift', 'Package.resolved', 'Podfile', 'Podfile.lock',
]);
/**
 * pip's lists go by many names: `requirements-dev.txt`, `test-requirements.in`, `requirements/base.txt`, `constraints.txt`.
 * Ruby and .NET name their manifests after the project.
 */
const DEPENDENCY_PATTERN = /requirements[^/]*(?:\/[^/]+)?\.(?:txt|in)$|(?:^|\/)constraints[^/]*\.(?:txt|in)$|\.(?:gemspec|csproj|fsproj|vbproj)$/;

/**
 * Whether a tracked file's content decides what the recipe's installs would do: once one changes, they are owed again,
 * and its slice cannot be checked in another slice's worktree.
 */
export function isDependencyFile(path: string): boolean {
  const name = posix.basename(path);
  return MANIFESTS.has(name) || LOCKFILES.has(name) || DEPENDENCY_PATTERN.test(path);
}

const TAIL_CHARS = 4000;
/** One shell argument: a double- or single-quoted string (which may hold spaces) or a bare word. */
const WORD = String.raw`(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)`;
const ASSIGN = String.raw`[A-Za-z_]\w*=${WORD}`;
/** `[cd <dir> &&] [env (-u <VAR> | KEY=VALUE)…] [KEY=VALUE…] (npm|pnpm|yarn|bun) … (ci|install|i) …`, nothing chained after it. */
const INSTALL_CORE = String.raw`(?:cd\s+${WORD}\s*&&\s*)?(?:env(?:\s+(?:-u\s+${WORD}|${ASSIGN}))*\s+)?(?:${ASSIGN}\s+)*`
  + String.raw`(?:npm|pnpm|yarn|bun)(?:\s+${WORD})*?\s+(?:ci|install|i)(?:\s+${WORD})*`;
/** A package manager's own dependency install, alone or in a `( … )` subshell, which a hard-linked copy makes unnecessary. */
const PACKAGE_INSTALL = new RegExp(String.raw`^(?:${INSTALL_CORE}|\(\s*${INSTALL_CORE}\s*\))$`);

/** Where a workspace's files come from, and how its installs run. */
export interface WorkspaceOptions extends InstallOptions {
  /** A repository of this project on the same machine: dependencies are reflinked from it and `link` paths symlinked into it. */
  readonly seedRepoDir?: string | undefined;
  /** A folder of the recipe's `copy` and `link` files transferred from elsewhere; both are copied from it, not from the seed. */
  readonly stagedFilesDir?: string | undefined;
  /** Which `cp` clone flag applies; this host's when absent (tests replace it). */
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Sets the worktree up: the recipe's copies and links, then dependencies (hard-linked from the seed, else installed).
 * Once `options.signal` aborts no further step starts and it throws the abort's reason.
 */
export async function prepareWorkspace(worktreePath: string, recipe: BuildRecipe, options: WorkspaceOptions = {}): Promise<void> {
  const { signal, seedRepoDir } = options;
  await placeRecipeFiles(worktreePath, recipe, options);
  const allLinked = seedRepoDir !== undefined && await hardlinkDependencies(seedRepoDir, worktreePath, options);
  for (const command of recipe.install) {
    signal?.throwIfAborted();
    if (allLinked && PACKAGE_INSTALL.test(command.trim())) continue;
    await runInstall(worktreePath, command, options);
  }
}

/** Puts the recipe's `copy` and `link` files in the worktree, from the staged folder when there is one, else the seed; with neither there is nothing to place. */
async function placeRecipeFiles(worktreePath: string, recipe: BuildRecipe, { signal, seedRepoDir, stagedFilesDir }: WorkspaceOptions): Promise<void> {
  const filesDir = stagedFilesDir ?? seedRepoDir;
  if (filesDir === undefined) return;
  for (const path of recipe.copy) {
    signal?.throwIfAborted();
    await copyIn('copy', filesDir, worktreePath, path);
  }
  for (const path of recipe.link) {
    signal?.throwIfAborted();
    // A link into a staged folder would dangle once that folder is cleared, so its files are copied instead.
    await (stagedFilesDir === undefined ? linkIn(filesDir, worktreePath, path) : copyIn('link', filesDir, worktreePath, path));
  }
}

/**
 * Hard-links `node_modules` from the repository into every tracked package whose lockfile there matches the
 * worktree's; true when every lockfile's packages were linked (so a package-manager install is not needed).
 */
async function hardlinkDependencies(repoDir: string, worktreePath: string, { signal, platform = process.platform }: WorkspaceOptions): Promise<boolean> {
  const tracked = (await runGit(worktreePath, ['ls-files', '-z', '--', '*package.json', ...[...LOCKFILES].map((name) => `*${name}`)]))
    .split('\0').filter(Boolean);
  const lockDirs = await matchLockfiles(repoDir, worktreePath, tracked);
  const packageDirs = new Set([...lockDirs.keys(), ...tracked.filter((each) => posix.basename(each) === 'package.json').map(posix.dirname)]);
  let lockless = 0;
  let locklessFailed = false;
  for (const dir of packageDirs) {
    signal?.throwIfAborted();
    const owner = owningLockDir(dir, lockDirs);
    if (owner !== undefined && !lockDirs.get(owner)) continue;
    const linked = await linkModules(repoDir, worktreePath, dir, { lockless: owner === undefined, platform });
    if (linked === undefined) continue;
    if (owner !== undefined) lockDirs.set(owner, linked);
    else if (linked) lockless += 1;
    else locklessFailed = true;
  }
  return !locklessFailed && lockDirs.size + lockless > 0 && [...lockDirs.values()].every(Boolean);
}

/** Each folder with a tracked lockfile, and whether every one there matches the repository's and what is installed there. */
async function matchLockfiles(repoDir: string, worktreePath: string, tracked: readonly string[]): Promise<Map<string, boolean>> {
  const lockDirs = new Map<string, boolean>();
  for (const file of tracked.filter((each) => LOCKFILES.has(posix.basename(each)))) {
    const dir = posix.dirname(file);
    if (lockDirs.get(dir) === false) continue;
    lockDirs.set(dir, (await sameFile(join(repoDir, file), join(worktreePath, file))) && (await installedMatchesLock(repoDir, dir, file)));
  }
  return lockDirs;
}

/**
 * Copies the repository's `node_modules` of package folder `dir`; undefined when there is nothing to copy. Without a
 * lockfile (`lockless`) the tracked `package.json` is the only proof the installed folder still fits this worktree:
 * when it changed, or when it declares dependencies the repository never installed, false (not undefined) so the
 * install commands still run for that folder.
 */
async function linkModules(
  repoDir: string, worktreePath: string, dir: string, { lockless, platform }: { lockless: boolean; platform: NodeJS.Platform },
): Promise<boolean | undefined> {
  const source = join(repoDir, dir, 'node_modules');
  if (!(await isRealDir(source))) return lockless && (await declaresDependencies(join(worktreePath, dir, 'package.json'))) ? false : undefined;
  if (lockless && !(await sameFile(join(repoDir, dir, 'package.json'), join(worktreePath, dir, 'package.json')))) return false;
  return hardlinkCopy(source, join(worktreePath, dir, 'node_modules'), platform);
}

/** Whether the `package.json` at `file` lists any dependency of any kind; one that is missing or unreadable declares none. */
async function declaresDependencies(file: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown> | null;
    return DEPENDENCY_FIELDS.some((field) => {
      const listed = manifest?.[field];
      return listed !== null && typeof listed === 'object' && Object.keys(listed).length > 0;
    });
  } catch {
    return false;
  }
}

/** The nearest folder at or above `dir` that holds a lockfile. */
function owningLockDir(dir: string, lockDirs: ReadonlyMap<string, boolean>): string | undefined {
  for (let at = dir; ; at = posix.dirname(at)) {
    if (lockDirs.has(at)) return at;
    if (at === '.' || at === posix.dirname(at)) return undefined;
  }
}

/** True for a real folder, never a symlink to one (which `cp -al` would copy as a symlink). */
async function isRealDir(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() === true;
}

/** Why a recipe `copy`/`link` entry is refused (not a repository-relative path inside the worktree, or a linked `node_modules`), or undefined when it is fine. */
function recipePathProblem(kind: 'copy' | 'link', path: string): string | undefined {
  const inside = normalize(path);
  if (isAbsolute(path) || inside === '.' || inside === '..' || inside.startsWith(`..${sep}`)) return 'The path is not inside the worktree.';
  return linksModules(kind, path) ? 'A node_modules folder is never linked.' : undefined;
}

/** A linked `node_modules` (or anything under one) would let a build write into the repository's own dependencies. */
const linksModules = (kind: 'copy' | 'link', path: string): boolean => kind === 'link' && path.split(/[\\/]/).includes('node_modules');

/** Refuses a saved recipe's `copy`/`link` list (`value`) that is not a list of paths `prepareWorkspace` would accept. */
export function validateRecipePaths(kind: 'copy' | 'link', value: unknown): void {
  if (!Array.isArray(value) || value.some((path) => typeof path !== 'string')) throw new Error(`${kind} must be a list of repository-relative paths`);
  for (const path of value as string[]) {
    const problem = recipePathProblem(kind, path);
    if (problem) throw new Error(`${kind} ${path}: ${problem}`);
  }
}

export const within = (root: string, path: string): boolean => {
  const inside = relative(root, path);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
};

/** The real path of `path`, or of its deepest ancestor that exists (a dangling symlink is followed to its missing target, which throws). */
async function realOrAncestor(path: string): Promise<string> {
  for (let at = path; ; at = dirname(at)) {
    if ((await lstat(at).catch(() => null)) !== null) return realpath(at);
    if (dirname(at) === at) return at;
  }
}

/**
 * `repoDir/path` and `worktreePath/path` of a recipe entry, or undefined when the repository has no such file (or a link into `node_modules`, which is never made). Throws when
 * the entry is not a plain path inside the worktree, or when, once symlinks are followed, the source leaves the repository
 * or the target's existing ancestors leave the worktree (a committed symlink would otherwise carry a copy or link out).
 */
async function recipePaths(kind: 'copy' | 'link', repoDir: string, worktreePath: string, path: string): Promise<{ source: string; target: string } | undefined> {
  if (linksModules(kind, path)) return undefined; // Saving such a recipe is refused; an older one is still honoured by hard-linking dependencies instead.
  const command = `${kind} ${path}`;
  const problem = recipePathProblem(kind, path);
  if (problem) throw new WorktreeSetupError(command, problem);
  const source = join(repoDir, path);
  const target = join(worktreePath, path);
  if (!existsSync(source)) return undefined; // An optional local file (a `.env`, say) this machine does not have.
  try {
    const [realSource, realRepo, realTarget, realWorktree] = await Promise.all([realpath(source), realpath(repoDir), realOrAncestor(target), realpath(worktreePath)]);
    if (!within(realRepo, realSource)) throw new WorktreeSetupError(command, 'The source resolves outside the repository.');
    if (!within(realWorktree, realTarget)) throw new WorktreeSetupError(command, 'The destination resolves outside the worktree.');
  } catch (error) {
    throw error instanceof WorktreeSetupError ? error : new WorktreeSetupError(command, error instanceof Error ? error.message : String(error));
  }
  return { source, target };
}

interface LockPackages {
  readonly packages?: Record<string, { version?: string; resolved?: string; optional?: boolean }>;
}

async function readJson(path: string): Promise<LockPackages | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as LockPackages) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the repository's installed `node_modules` in `dir` can stand in for an install of its lockfile. A merged slice
 * changes `package-lock.json` in the repository without reinstalling, and a `NODE_ENV=production` install leaves out dev
 * dependencies, so identical lockfiles prove nothing: npm's own `node_modules/.package-lock.json` records what is really
 * installed, and every package in the lockfile must be in it at the same version (an optional one may be absent: npm skips
 * it on other platforms). Other package managers' lockfiles have no such record and rely on the lockfile comparison alone.
 */
async function installedMatchesLock(repoDir: string, dir: string, lockFile: string): Promise<boolean> {
  const modules = join(repoDir, dir, 'node_modules');
  if (!(await isRealDir(modules))) return false;
  if (posix.basename(lockFile) !== 'package-lock.json') return true;
  const [wanted, installed] = await Promise.all([readJson(join(repoDir, lockFile)), readJson(join(modules, '.package-lock.json'))]);
  const have = installed?.packages;
  if (!wanted?.packages || !have) return false;
  return Object.entries(wanted.packages).every(([key, pkg]) => {
    if (key === '') return true;
    // An optional package absent from node_modules was skipped for this platform; one that is installed must still match.
    if (!Object.hasOwn(have, key)) return pkg.optional === true;
    const got = have[key];
    return got !== undefined && got.version === pkg.version && got.resolved === pkg.resolved;
  });
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    return (await readFile(a)).equals(await readFile(b));
  } catch {
    return false; // The repository has no such lockfile (or cannot read it): its dependencies cannot be trusted to match.
  }
}

/**
 * Gives `target` the repository's `source` folder without letting a build write back into the repository:
 * 1. Clone (`cp -a --reflink=always`, or `cp -a -c` for APFS on macOS) whenever the filesystem supports copy-on-write
 *    (independent inode, instant).
 * 2. Full copy (`cp -a`) when cloning is unavailable or fails, so writes in the worktree never mutate the repository's `node_modules`.
 * Any failure removes the partial copy and returns false, so the recipe's install runs instead.
 */
async function hardlinkCopy(source: string, target: string, platform: NodeJS.Platform): Promise<boolean> {
  const clone = platform === 'darwin' ? '-c' : '--reflink=always';
  await mkdir(dirname(target), { recursive: true });
  // A worktree set up again already has the folder, and `cp -a` would nest the copy inside it.
  await rm(target, { recursive: true, force: true });
  if (await canClone(source, dirname(target), clone)) {
    if ((await run('cp', ['-a', clone, source, target], dirname(target), process.env)).code === 0) return true;
    await rm(target, { recursive: true, force: true });
  }
  if ((await run('cp', ['-a', source, target], dirname(target), process.env)).code === 0) return true;
  await rm(target, { recursive: true, force: true });
  return false;
}

/** Whether a file next to `source` (its package's `package.json`) clones into `targetDir`; the probe is removed. */
async function canClone(source: string, targetDir: string, clone: string): Promise<boolean> {
  const probeSource = join(dirname(source), 'package.json');
  if (!(await lstat(probeSource).catch(() => null))?.isFile()) return false;
  const probe = join(targetDir, `.relay-clone-probe-${randomUUID()}`);
  try {
    return (await run('cp', [clone, probeSource, probe], targetDir, process.env)).code === 0;
  } finally {
    await rm(probe, { force: true });
  }
}

async function copyIn(kind: 'copy' | 'link', sourceDir: string, worktreePath: string, path: string): Promise<void> {
  const paths = await recipePaths(kind, sourceDir, worktreePath, path);
  if (!paths) return;
  try {
    await cp(paths.source, paths.target, { recursive: true, force: true });
  } catch (error) {
    throw new WorktreeSetupError(`${kind} ${path}`, error instanceof Error ? error.message : String(error));
  }
}

/** Symlinks a shared file or folder; never a `node_modules`, which would let a build change the repository's. */
async function linkIn(repoDir: string, worktreePath: string, path: string): Promise<void> {
  const paths = await recipePaths('link', repoDir, worktreePath, path);
  if (!paths || (await lstat(paths.target).catch(() => null))) return;
  try {
    await mkdir(dirname(paths.target), { recursive: true });
    await symlink(paths.source, paths.target);
  } catch (error) {
    throw new WorktreeSetupError(`link ${path}`, error instanceof Error ? error.message : String(error));
  }
}

/** Runs one install command through the shared runner (its own process group, contained, timed out), under the lease when given. An abort throws its reason, not a setup error. */
export async function runInstall(worktreePath: string, command: string, { lease, timeoutMs = INSTALL_TIMEOUT_MS, signal, onOutput, onLaunch, env, box }: InstallOptions = {}): Promise<void> {
  // `runCommand` drops the runtime's production `NODE_ENV`, which would leave out the dev dependencies a build needs.
  const once = (budget?: ResourceBudget, leaseWaitMs?: number): ReturnType<typeof runCommand> =>
    // CI mode is for checks: an install under it refuses to update a lockfile (pnpm, yarn), which a build may need to.
    runCommand({ command, cwd: worktreePath, env: { ...env, CI: process.env.CI }, timeoutMs, budget, leaseWaitMs, signal, onOutput: () => onOutput?.(), sandbox: box?.({ workDir: worktreePath, root: worktreePath }), ...(onLaunch ? { onLaunch: (pid: number | undefined) => onLaunch(pid, worktreePath) } : {}) });
  const result = lease === undefined ? await once() : await lease(({ budget, waitMs }) => once(budget, waitMs), signal).catch((error: unknown) => {
    signal?.throwIfAborted();
    throw new WorktreeSetupError(command, error instanceof Error ? error.message : String(error)); // the lease was refused: nothing ran
  });
  if (result.passed) return;
  signal?.throwIfAborted();
  // A command that was stopped or never started says why; one that failed is told by what it printed.
  const tail = result.exitCode === null ? `${result.summary}\n${result.outputTail}` : result.outputTail;
  throw new WorktreeSetupError(command, tail.slice(-TAIL_CHARS));
}

/** Runs a command in its own process group, which is killed once it ends so nothing it started outlives it. */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-TAIL_CHARS);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', (error) => resolve({ code: -1, output: `${output}${error.message}` }));
    // Kill the group as soon as the command exits: a background process it left holding the pipes would delay `close` forever.
    child.once('exit', () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited: nothing is left to stop.
      }
    });
    child.once('close', (code) => resolve({ code: code ?? -1, output }));
  });
}
