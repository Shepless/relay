// Gives a fresh build worktree the project's dependencies before anyone builds in it: each package's `node_modules`
// is reflinked (copy-on-write) from the repository when the filesystem can, else copied in full (`cp -a`), when its
// lockfile there is the same, and the build recipe's install commands run only when one could not be, each under a
// `test` lease (when one is given), contained by its budget and stopped at a timeout. Nothing here keeps state; a
// failure throws `WorktreeSetupError` for the caller to clean up.
import type { SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { Leased, ResourceBudget } from '../pipeline/containment';
import { runCommand } from '../pipeline/run-command';
import { runGit } from './git';

/** The parts of the saved build recipe (`recipe:build`) that set a worktree up. */
export interface BuildRecipe {
  /** Shell commands run in the worktree when its dependencies could not be hard-linked. */
  readonly install: readonly string[];
  /** Paths (relative to the repository) symlinked into the worktree; a `node_modules` folder never is. */
  readonly link: readonly string[];
  /** Paths (relative to the repository) copied into the worktree. */
  readonly copy: readonly string[];
}

/** How the recipe's install commands run: under `lease` (a `test` lease), stopped after `timeoutMs`. */
export interface InstallOptions {
  readonly lease?: Leased | undefined;
  readonly timeoutMs?: number | undefined;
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

const LOCKFILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
const READ_RECIPE = "SELECT value FROM standing_consents WHERE key = 'recipe:build'";
const TAIL_CHARS = 4000;
/** One shell argument: a double- or single-quoted string (which may hold spaces) or a bare word. */
const WORD = String.raw`(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)`;
const ASSIGN = String.raw`[A-Za-z_]\w*=${WORD}`;
/** `[cd <dir> &&] [env (-u <VAR> | KEY=VALUE)…] [KEY=VALUE…] (npm|pnpm|yarn|bun) … (ci|install|i) …`, nothing chained after it. */
const INSTALL_CORE = String.raw`(?:cd\s+${WORD}\s*&&\s*)?(?:env(?:\s+(?:-u\s+${WORD}|${ASSIGN}))*\s+)?(?:${ASSIGN}\s+)*`
  + String.raw`(?:npm|pnpm|yarn|bun)(?:\s+${WORD})*?\s+(?:ci|install|i)(?:\s+${WORD})*`;
/** A package manager's own dependency install, alone or in a `( … )` subshell, which a hard-linked copy makes unnecessary. */
const PACKAGE_INSTALL = new RegExp(String.raw`^(?:${INSTALL_CORE}|\(\s*${INSTALL_CORE}\s*\))$`);

const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []);

/** The saved build recipe, or an empty one when none is saved; a recipe that does not read throws. */
export function readBuildRecipe(conn: SqlConnection): BuildRecipe {
  const row = conn.prepare(READ_RECIPE).get() as { value: string } | undefined;
  if (!row) return { install: [], link: [], copy: [] };
  let saved: unknown;
  try {
    saved = JSON.parse(row.value);
  } catch (error) {
    throw new WorktreeSetupError('read recipe:build', error instanceof Error ? error.message : String(error));
  }
  const fields = (saved !== null && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  return { install: texts(fields.install), link: texts(fields.link), copy: texts(fields.copy) };
}

/** Sets the worktree up: the recipe's copies and links, then dependencies (hard-linked, else installed). */
export async function prepareWorktree(repoDir: string, worktreePath: string, recipe: BuildRecipe, install: InstallOptions = {}): Promise<void> {
  for (const path of recipe.copy) await copyIn(repoDir, worktreePath, path);
  for (const path of recipe.link) await linkIn(repoDir, worktreePath, path);
  const allLinked = await hardlinkDependencies(repoDir, worktreePath);
  for (const command of recipe.install) {
    if (allLinked && PACKAGE_INSTALL.test(command.trim())) continue;
    await runInstall(worktreePath, command, install);
  }
}

/**
 * Hard-links `node_modules` from the repository into every tracked package whose lockfile there matches the
 * worktree's; true when every lockfile's packages were linked (so a package-manager install is not needed).
 */
async function hardlinkDependencies(repoDir: string, worktreePath: string): Promise<boolean> {
  const tracked = (await runGit(worktreePath, ['ls-files', '-z', '--', '*package.json', ...[...LOCKFILES].map((name) => `*${name}`)]))
    .split('\0').filter(Boolean);
  const lockDirs = new Map<string, boolean>();
  for (const file of tracked.filter((each) => LOCKFILES.has(posix.basename(each)))) {
    const dir = posix.dirname(file);
    if (lockDirs.get(dir) === false) continue;
    lockDirs.set(dir, (await sameFile(join(repoDir, file), join(worktreePath, file))) && (await installedMatchesLock(repoDir, dir, file)));
  }
  const packageDirs = new Set([...lockDirs.keys(), ...tracked.filter((each) => posix.basename(each) === 'package.json').map(posix.dirname)]);
  let lockless = 0;
  let locklessFailed = false;
  for (const dir of packageDirs) {
    const owner = owningLockDir(dir, lockDirs);
    if (owner !== undefined && !lockDirs.get(owner)) continue;
    const linked = await linkModules(repoDir, worktreePath, dir, owner === undefined);
    if (linked === undefined) continue;
    if (owner !== undefined) lockDirs.set(owner, linked);
    else if (linked) lockless += 1;
    else locklessFailed = true;
  }
  return !locklessFailed && lockDirs.size + lockless > 0 && [...lockDirs.values()].every(Boolean);
}

/**
 * Copies the repository's `node_modules` of package folder `dir`; undefined when there is nothing to copy. Without a
 * lockfile (`lockless`) the tracked `package.json` is the only proof the installed folder still fits this worktree:
 * when it changed, false (not undefined) so the install commands still run for that folder.
 */
async function linkModules(repoDir: string, worktreePath: string, dir: string, lockless: boolean): Promise<boolean | undefined> {
  const source = join(repoDir, dir, 'node_modules');
  if (!(await isRealDir(source))) return undefined;
  if (lockless && !(await sameFile(join(repoDir, dir, 'package.json'), join(worktreePath, dir, 'package.json')))) return false;
  return hardlinkCopy(source, join(worktreePath, dir, 'node_modules'));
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

/** `repoDir/path` and `worktreePath/path`, or undefined when `path` is not strictly inside the worktree. */
function recipePaths(repoDir: string, worktreePath: string, path: string): { source: string; target: string } | undefined {
  const target = join(worktreePath, path);
  const inside = relative(worktreePath, target);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return { source: join(repoDir, inside), target };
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
 * 1. Reflink (`cp -a --reflink=always`) whenever the filesystem supports copy-on-write (independent inode, instant).
 * 2. Full copy (`cp -a`) when reflinks are unavailable, so writes in the worktree never mutate the repository's `node_modules`.
 * Any failure removes the partial copy and returns false, so the recipe's install runs instead.
 */
async function hardlinkCopy(source: string, target: string): Promise<boolean> {
  await mkdir(dirname(target), { recursive: true });
  if (await canReflink(source, dirname(target))) {
    if ((await run('cp', ['-a', '--reflink=always', source, target], dirname(target), process.env)).code === 0) return true;
    await rm(target, { recursive: true, force: true });
  }
  if ((await run('cp', ['-a', source, target], dirname(target), process.env)).code === 0) return true;
  await rm(target, { recursive: true, force: true });
  return false;
}

/** Whether a file next to `source` (its package's `package.json`) reflinks into `targetDir`; the probe is removed. */
async function canReflink(source: string, targetDir: string): Promise<boolean> {
  const probeSource = join(dirname(source), 'package.json');
  if (!(await lstat(probeSource).catch(() => null))?.isFile()) return false;
  const probe = join(targetDir, `.relay-reflink-probe-${randomUUID()}`);
  try {
    return (await run('cp', ['--reflink=always', probeSource, probe], targetDir, process.env)).code === 0;
  } finally {
    await rm(probe, { force: true });
  }
}

async function copyIn(repoDir: string, worktreePath: string, path: string): Promise<void> {
  const paths = recipePaths(repoDir, worktreePath, path);
  if (!paths) throw new WorktreeSetupError(`copy ${path}`, 'The path is not inside the worktree.');
  if (!existsSync(paths.source)) return; // An optional local file (a `.env`, say) this machine does not have.
  try {
    await cp(paths.source, paths.target, { recursive: true, force: true });
  } catch (error) {
    throw new WorktreeSetupError(`copy ${path}`, error instanceof Error ? error.message : String(error));
  }
}

/** Symlinks a shared file or folder; never a whole `node_modules`, which would let a build change the repository's. */
async function linkIn(repoDir: string, worktreePath: string, path: string): Promise<void> {
  const paths = recipePaths(repoDir, worktreePath, path);
  if (!paths) throw new WorktreeSetupError(`link ${path}`, 'The path is not inside the worktree.');
  const { source, target } = paths;
  if (basename(target) === 'node_modules' || !existsSync(source) || (await lstat(target).catch(() => null))) return;
  try {
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target);
  } catch (error) {
    throw new WorktreeSetupError(`link ${path}`, error instanceof Error ? error.message : String(error));
  }
}

/** Runs one install command through the shared runner (its own process group, contained, timed out), under the lease when given. */
export async function runInstall(worktreePath: string, command: string, { lease, timeoutMs = INSTALL_TIMEOUT_MS }: InstallOptions = {}): Promise<void> {
  // `runCommand` drops the runtime's production `NODE_ENV`, which would leave out the dev dependencies a build needs.
  const once = (budget?: ResourceBudget, leaseWaitMs?: number): ReturnType<typeof runCommand> =>
    runCommand({ command, cwd: worktreePath, timeoutMs, budget, leaseWaitMs });
  const result = lease === undefined ? await once() : await lease(({ budget, waitMs }) => once(budget, waitMs)).catch((error: unknown) => {
    throw new WorktreeSetupError(command, error instanceof Error ? error.message : String(error)); // the lease was refused: nothing ran
  });
  if (result.passed) return;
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
