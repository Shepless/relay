// The project's machine tools, built once by its Machine setup command into a private read-only folder. The folder is keyed
// by the command, the system and the content of the tracked files the command names (`command-files`), so editing a check
// or an unrelated file never rebuilds, editing the install script does, and two scripts' folders coexist. The command is
// run in place and sees only `TOOLS_DIR`. A folder counts as ready only once its marker (`<key>.ready`, published by atomic
// rename) exists: a failed or stopped build never leaves one. Each project keeps at most 4 folders, dropping ones unused for 14 days.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SETUP_ENV } from '@relay-v3/contract';
import { runGit } from '../git/git';
import { namedFiles } from './command-files';
import { runSetupCommand, SETUP_CEILING_MS, SetupError } from './setup-command';

const FORMAT_VERSION = '2';
const UNUSED_MAX_AGE_MS = 14 * 24 * 3_600_000;
/** An unmarked folder this old cannot be another process's live build: every setup is stopped before it. */
const REMNANT_MAX_AGE_MS = SETUP_CEILING_MS + 60 * 60_000;
const MAX_FOLDERS = 4;
const READY_SUFFIX = '.ready';

export interface MachineToolsOptions {
  /** This project's tools folder on this machine. */
  readonly toolsRoot: string;
  readonly platform: string;
  readonly arch: string;
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: (() => void) | undefined;
  /** Hears that the tools are really being built, not found ready or waited for. */
  readonly onStart?: (() => void) | undefined;
  readonly onLaunch?: ((pid: number | undefined, cwd: string) => () => void) | undefined;
  /** The clock, injected so use times and pruning are testable. */
  readonly now?: (() => number) | undefined;
}

export interface MachineTools {
  readonly key: string;
  /** The folder the command built; what `TOOLS_DIR` is for everything that runs later. */
  readonly dir: string;
}

/** Builds in flight in this process by folder: a second caller for the same one waits for the first. */
const building = new Map<string, Promise<void>>();

const isNoSpace = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC';

/** A named file to hash: a regular file inside the checkout, else null, or a refusal when it points outside it. */
async function namedFile(checkoutDir: string, path: string): Promise<{ path: string; size: number } | null> {
  const refuse = (why: string): SetupError => new SetupError('machine_setup_failed', `${path}, named in the machine setup command, ${why}.`);
  const real = await realpath(join(checkoutDir, path)).catch(() => null);
  if (real === null) return null; // tracked but deleted in this checkout: not a file the command can use
  const inside = relative(await realpath(checkoutDir), real);
  if (inside.startsWith('..') || isAbsolute(inside)) throw refuse('points outside the project');
  const info = await stat(real);
  return info.isFile() ? { path: real, size: info.size } : null;
}

async function keyOf(checkoutDir: string, command: string, platform: string, arch: string): Promise<string> {
  const tracked = new Set((await runGit(checkoutDir, ['ls-files', '-z'])).split('\0').filter(Boolean));
  const hash = createHash('sha256');
  const add = (part: string | Buffer): void => {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    hash.update(`${bytes.length}:`).update(bytes);
  };
  for (const part of [FORMAT_VERSION, command, platform, arch]) add(part);
  for (const path of namedFiles(command, tracked)) {
    const file = await namedFile(checkoutDir, path);
    if (file === null) continue;
    add(path);
    // Framed like `add`, but streamed: a lockfile's size never matters to memory.
    hash.update(`${file.size}:`);
    for await (const chunk of createReadStream(file.path)) hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Removes the write bits of everything below `dir` (symlinks are left alone), `dir` last. */
async function makeReadOnly(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) for (const name of await readdir(dir)) await makeReadOnly(join(dir, name));
  await chmod(dir, info.mode & ~0o222);
}

/** Deletes a folder whose subfolders may have been made read-only. */
export async function removeFolder(dir: string): Promise<void> {
  const restore = async (path: string): Promise<void> => {
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    await chmod(path, info.mode | 0o700);
    for (const name of await readdir(path)) await restore(join(path, name));
  };
  await restore(dir);
  await rm(dir, { recursive: true, force: true });
}

const isReady = async (toolsRoot: string, key: string): Promise<boolean> =>
  (await stat(join(toolsRoot, key + READY_SUFFIX)).catch(() => null))?.isFile() ?? false;

async function build(checkoutDir: string, command: string, dir: string, marker: string, options: MachineToolsOptions): Promise<void> {
  const { signal, onOutput, onLaunch } = options;
  options.onStart?.();
  try {
    await removeFolder(dir);
    await mkdir(dir, { recursive: true });
    await runSetupCommand({
      command, cwd: checkoutDir, env: { [SETUP_ENV.toolsDir]: dir }, failure: 'machine_setup_failed', signal, onOutput,
      ...(onLaunch ? { onLaunch: (pid: number | undefined) => onLaunch(pid, checkoutDir) } : {}),
    });
    await makeReadOnly(dir);
    await writeFile(`${marker}.tmp`, '');
    await rename(`${marker}.tmp`, marker);
  } catch (error) {
    await removeFolder(dir).catch(() => undefined);
    await rm(`${marker}.tmp`, { force: true });
    if (signal?.aborted) throw signal.reason ?? error;
    if (error instanceof SetupError) throw error;
    if (isNoSpace(error)) throw new SetupError('disk_full', 'There is not enough free disk space to prepare the project tools.');
    throw new SetupError('machine_setup_failed', `The machine setup could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Returns once `key` is ready: builds it, or waits for the caller already building it (and tries itself if that one failed). */
async function ensureBuilt(checkoutDir: string, command: string, key: string, options: MachineToolsOptions): Promise<void> {
  const dir = join(options.toolsRoot, key);
  for (;;) {
    if (await isReady(options.toolsRoot, key)) return;
    const inFlight = building.get(dir);
    if (!inFlight) break;
    await inFlight.catch(() => undefined); // its failure is its caller's
    options.signal?.throwIfAborted();
  }
  const run = build(checkoutDir, command, dir, join(options.toolsRoot, key + READY_SUFFIX), options);
  building.set(dir, run);
  try {
    await run;
  } finally {
    building.delete(dir);
  }
}

/**
 * Drops ready folders unused for 14 days, then the least recently used beyond the cap, and abandoned unmarked ones.
 * `keep` (the folder just handed out and builds in flight) is never touched.
 */
export async function prune(toolsRoot: string, keep: ReadonlySet<string>, now: number): Promise<void> {
  const names = await readdir(toolsRoot).catch(() => [] as string[]);
  const ready: { key: string; used: number }[] = [];
  for (const name of names) {
    if (name.endsWith('.tmp') || keep.has(name.replace(READY_SUFFIX, ''))) continue;
    const info = await stat(join(toolsRoot, name)).catch(() => null);
    if (!info) continue;
    if (name.endsWith(READY_SUFFIX)) ready.push({ key: name.slice(0, -READY_SUFFIX.length), used: info.mtimeMs });
    else if (!names.includes(name + READY_SUFFIX) && now - info.mtimeMs > REMNANT_MAX_AGE_MS) await removeFolder(join(toolsRoot, name));
  }
  ready.sort((a, b) => b.used - a.used);
  const room = Math.max(0, MAX_FOLDERS - keep.size);
  for (const [index, { key, used }] of ready.entries()) {
    if (index < room && now - used <= UNUSED_MAX_AGE_MS) continue;
    await rm(join(toolsRoot, key + READY_SUFFIX), { force: true }); // unpublish first: a half-deleted folder is never ready
    await removeFolder(join(toolsRoot, key));
  }
}

/** Prepares the machine tools `command` builds for the checkout at `checkoutDir`. A cache hit does no work; concurrent callers for one key share one build. */
export async function prepareMachineTools(checkoutDir: string, command: string, given: MachineToolsOptions): Promise<MachineTools> {
  // Normalized once: `building` is keyed by `join(toolsRoot, key)`, and pruning picks this project's builds by parent folder.
  const options = { ...given, toolsRoot: resolve(given.toolsRoot) };
  const { toolsRoot, platform, arch, signal } = options;
  const now = options.now ?? Date.now;
  signal?.throwIfAborted();
  const key = await keyOf(checkoutDir, command, platform, arch);
  try {
    await mkdir(toolsRoot, { recursive: true });
    await ensureBuilt(checkoutDir, command, key, options);
    const stamp = new Date(now());
    await utimes(join(toolsRoot, key + READY_SUFFIX), stamp, stamp);
    // `building` spans every project in this process: only this project's builds count against its cap.
    const inFlight = [...building.keys()].filter((dir) => dirname(dir) === toolsRoot).map((dir) => basename(dir));
    await prune(toolsRoot, new Set([key, ...inFlight]), now());
  } catch (error) {
    if (isNoSpace(error)) throw new SetupError('disk_full', 'There is not enough free disk space to prepare the project tools.');
    throw error;
  }
  return { key, dir: join(toolsRoot, key) };
}
