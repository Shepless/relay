// Gives a fresh build worktree the project's dependencies before anyone builds in it: each package's `node_modules`
// is reflinked (copy-on-write) from the repository when the filesystem can; otherwise hard-linked read-only when
// agents run under a separate UID (Option B / `os-full`, read live through `InstallOptions.separateUid` each time), or copied in full (`cp -a`) under
// the same UID (where an agent owns the inode and could `chmod u+w` a hard link to poison the repository). This
// happens when its lockfile there is the same, and the build recipe's install commands run only when one could not be,
// each under a `test` lease (when one is given), contained by its budget, confined under Landlock (`confine`, writable
// only in the worktree) and stopped at a timeout. Nothing here keeps
// state; a failure throws `WorktreeSetupError` for the caller to clean up.
import type { SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { Leased, ResourceBudget } from '../pipeline/containment';
import { runCommand, type CommandOptions } from '../pipeline/run-command';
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
  /** How an install command is held under Landlock (`sandbox/launch.ts` `commandSandbox`), read as it runs. */
  readonly confine?: CommandOptions['confine'];
  /**
   * Whether builders run as another UID than the engine's (Option B), asked live each time a dependency is copied in, so
   * a host that has lost Option B since the engine started never gets read-only hard links it no longer protects.
   * Absent: never (a full copy, which is safe under one UID).
   */
  readonly separateUid?: (() => boolean) | undefined;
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

const LOCKFILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
const READ_RECIPE = "SELECT value FROM standing_consents WHERE key = 'recipe:build'";
const TAIL_CHARS = 4000;
const WORD = String.raw`[^\s;&|()]+`;
const ASSIGN = String.raw`[A-Za-z_]\w*=${WORD}`;
/** `[cd <dir> &&] [env (-u <VAR> | KEY=VALUE)…] [KEY=VALUE…] (npm|pnpm|yarn) … (ci|install|i) …`, nothing chained after it. */
const INSTALL_CORE = String.raw`(?:cd\s+${WORD}\s*&&\s*)?(?:env(?:\s+(?:-u\s+${WORD}|${ASSIGN}))*\s+)?(?:${ASSIGN}\s+)*`
  + String.raw`(?:npm|pnpm|yarn)(?:\s+${WORD})*?\s+(?:ci|install|i)(?:\s+${WORD})*`;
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
  const allLinked = await hardlinkDependencies(repoDir, worktreePath, install.separateUid?.() === true);
  for (const command of recipe.install) {
    if (allLinked && PACKAGE_INSTALL.test(command.trim())) continue;
    await runInstall(worktreePath, command, install);
  }
}

/**
 * Hard-links `node_modules` from the repository into every tracked package whose lockfile there matches the
 * worktree's; true when every lockfile's packages were linked (so a package-manager install is not needed).
 */
async function hardlinkDependencies(repoDir: string, worktreePath: string, separateUid: boolean): Promise<boolean> {
  const tracked = (await runGit(worktreePath, ['ls-files', '-z', '--', '*package.json', ...[...LOCKFILES].map((name) => `*${name}`)]))
    .split('\0').filter(Boolean);
  const lockDirs = new Map<string, boolean>();
  for (const file of tracked.filter((each) => LOCKFILES.has(posix.basename(each)))) {
    const dir = posix.dirname(file);
    if (lockDirs.get(dir) === false) continue;
    lockDirs.set(dir, (await sameFile(join(repoDir, file), join(worktreePath, file))) && (await isRealDir(join(repoDir, dir, 'node_modules'))));
  }
  const packageDirs = new Set([...lockDirs.keys(), ...tracked.filter((each) => posix.basename(each) === 'package.json').map(posix.dirname)]);
  for (const dir of packageDirs) {
    const owner = owningLockDir(dir, lockDirs);
    if (owner === undefined || !lockDirs.get(owner)) continue;
    const source = join(repoDir, dir, 'node_modules');
    if (!(await isRealDir(source))) continue;
    if (!(await hardlinkCopy(source, join(worktreePath, dir, 'node_modules'), separateUid))) lockDirs.set(owner, false);
  }
  return lockDirs.size > 0 && [...lockDirs.values()].every(Boolean);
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
 * 2. Read-only hard links (`cp -al` + `chmod a-w`) only when agents run as a distinct OS UID (`separateUid`, read live),
 *    so the agent cannot `chmod u+w` the engine-owned inode (replacing a file still works and breaks the link).
 * 3. Full copy (`cp -a`) under the same UID when reflinks are unavailable, so `chmod u+w` + write in the worktree
 *    never mutates the repository's `node_modules` or strips its write bits.
 * Any failure removes the partial copy and returns false, so the recipe's install runs instead.
 */
async function hardlinkCopy(source: string, target: string, separateUid: boolean): Promise<boolean> {
  await mkdir(dirname(target), { recursive: true });
  if (await canReflink(source, dirname(target))) {
    if ((await run('cp', ['-a', '--reflink=always', source, target], dirname(target), process.env)).code === 0) return true;
    await rm(target, { recursive: true, force: true });
  }
  if (separateUid) {
    if ((await run('cp', ['-al', source, target], dirname(target), process.env)).code === 0
      && (await protectLinkedFiles(target))) return true;
    await rm(target, { recursive: true, force: true });
    return false;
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

/**
 * Clears the write bits of every regular file under `dir` (folders stay writable, so a build can still add or replace
 * files). Because hard links share inodes, this also clears the write bits on the repository's own `node_modules`
 * files; package managers replace files rather than editing them in place, so future installs in the repository still
 * work, and teardown leaves the mode bits alone because other live worktrees may still share the same inodes.
 */
async function protectLinkedFiles(dir: string): Promise<boolean> {
  return (await run('find', [dir, '-type', 'f', '-perm', '/222', '-exec', 'chmod', 'a-w', '{}', '+'], dir, process.env)).code === 0;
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
export async function runInstall(worktreePath: string, command: string, { lease, timeoutMs = INSTALL_TIMEOUT_MS, confine }: InstallOptions = {}): Promise<void> {
  // `runCommand` drops the runtime's production `NODE_ENV`, which would leave out the dev dependencies a build needs.
  const once = (budget?: ResourceBudget, leaseWaitMs?: number): ReturnType<typeof runCommand> =>
    runCommand({ command, cwd: worktreePath, timeoutMs, budget, leaseWaitMs, confine });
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
