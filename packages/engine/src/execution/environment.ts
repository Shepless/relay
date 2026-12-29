// Prepares a project's declared tools (`relay.environment.json`) into a private, read-only cache folder on first use,
// the same on the main computer and a remote worker. A folder is keyed by everything that decides its contents, is built
// in place by the project's setup script, and only counts as usable once its ready marker (`<key>.ready`, a sibling file,
// published by atomic rename) exists: an abort or crash leaves no marker, and the remnants are cleared on the next try.
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { parseEnvironment, type EnvironmentV1 } from '@relay-v3/contract';
import type { CommandBoxer } from '../sandbox/box';
import { runInstall, WorktreeSetupError } from './workspace-setup';

const FORMAT_VERSION = '1';
const ENVIRONMENT_FILE = 'relay.environment.json';
const SETUP_TIMEOUT_MS = 15 * 60_000;
const UNUSED_MAX_AGE_MS = 14 * 24 * 3_600_000;
/** An unmarked folder this old cannot be another process's live build (setup is stopped at 15 minutes). */
const REMNANT_MAX_AGE_MS = 60 * 60_000;
const MAX_FOLDERS = 8;
const READY_SUFFIX = '.ready';

export type EnvironmentErrorCode = 'invalid_file' | 'wrong_machine' | 'setup_failed' | 'disk_full';

/** A project environment that could not be prepared; `publicReason` is plain words for the owner. */
export class EnvironmentError extends Error {
  constructor(readonly code: EnvironmentErrorCode, readonly publicReason: string) {
    super(publicReason);
    this.name = 'EnvironmentError';
  }
}

export interface PrepareOptions {
  readonly toolsRoot: string;
  readonly platform: string;
  readonly arch: string;
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: (() => void) | undefined;
  readonly onLaunch?: ((pid: number | undefined, cwd: string) => () => void) | undefined;
  /** The project these tools are saved for; recorded in the ready marker so the Workers screen can name them. */
  readonly projectId?: string | undefined;
  /** The clock, injected so use times and pruning are testable. */
  readonly now?: (() => number) | undefined;
  /** Runs the project's setup script inside the OS safety box, free to write only its tools folder and temp space. */
  readonly box?: CommandBoxer | undefined;
}

export interface PreparedEnvironment {
  readonly env: Record<string, string>;
  /** Identifies the tools: changes with anything that decides them, unlike `env`, which carries the machine's own PATH. */
  readonly key: string;
  /** The tracked files or folders the project says decide its installs; absent = the built-in dependency files. */
  readonly installInputs?: readonly string[] | undefined;
}

/** Builds in flight in this process by key: a second caller for the same key waits for the first. */
const building = new Map<string, Promise<void>>();

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const isNoSpace = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC';

/** Reads a tracked file that must lie inside the checkout (a symlink pointing out of it is refused). */
async function readTracked(checkoutDir: string, path: string): Promise<Buffer> {
  const full = join(checkoutDir, path);
  try {
    const real = await realpath(full);
    const inside = relative(await realpath(checkoutDir), real);
    if (inside.startsWith('..') || isAbsolute(inside)) throw new EnvironmentError('invalid_file', `${path} points outside the project.`);
    return await readFile(real);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw new EnvironmentError('invalid_file', `${path} is named in ${ENVIRONMENT_FILE} but could not be read.`);
  }
}

function hashParts(parts: readonly (string | Buffer)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    hash.update(`${bytes.length}:`).update(bytes);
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
async function removeFolder(dir: string): Promise<void> {
  const restore = async (path: string): Promise<void> => {
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    await chmod(path, info.mode | 0o700);
    for (const name of await readdir(path)) await restore(join(path, name));
  };
  await restore(dir);
  await rm(dir, { recursive: true, force: true });
}

async function isReady(toolsRoot: string, key: string): Promise<boolean> {
  return (await stat(join(toolsRoot, key + READY_SUFFIX)).catch(() => null))?.isFile() ?? false;
}

/** What the ready marker holds: the project the tools are for, or nothing for a caller that names none. */
const readyMarker = (projectId: string | undefined): string => (projectId ? JSON.stringify({ projectId }) : '');

async function build(checkoutDir: string, env: EnvironmentV1, dir: string, marker: string, options: PrepareOptions): Promise<void> {
  const { signal, onOutput, onLaunch, box } = options;
  try {
    await removeFolder(dir);
    await mkdir(dir, { recursive: true });
    if (env.setup !== undefined) {
      await runInstall(checkoutDir, `RELAY_TOOLS=${quote(dir)} sh ${quote(env.setup)}`, {
        timeoutMs: SETUP_TIMEOUT_MS, signal, onOutput, onLaunch,
        ...(box ? { box: (place) => box({ ...place, stagingDir: dir }) } : {}),
      });
    }
    await makeReadOnly(dir);
    await writeFile(`${marker}.tmp`, readyMarker(options.projectId));
    await rename(`${marker}.tmp`, marker);
  } catch (error) {
    await removeFolder(dir).catch(() => undefined);
    await rm(`${marker}.tmp`, { force: true });
    if (signal?.aborted) throw signal.reason ?? error;
    throw setupFailure(error);
  }
}

/** Maps a failed tool build to the error the owner reads. */
function setupFailure(error: unknown): EnvironmentError {
  if (error instanceof EnvironmentError) return error;
  if (isNoSpace(error) || (error instanceof WorktreeSetupError && /no space left on device/i.test(error.outputTail))) {
    return new EnvironmentError('disk_full', 'There is not enough free disk space to prepare the project tools.');
  }
  if (error instanceof WorktreeSetupError) return new EnvironmentError('setup_failed', `The project's tool setup failed:\n${error.outputTail}`);
  return new EnvironmentError('setup_failed', `The project's tool setup could not run: ${error instanceof Error ? error.message : String(error)}`);
}

/**
 * Drops folders unused for 14 days, then the least recently used beyond 8, and abandoned unmarked ones. `keep` (the
 * folder just handed out and builds in flight) is never touched: a handed-out folder is protected by its fresh use time.
 */
async function prune(toolsRoot: string, keep: ReadonlySet<string>, now: number): Promise<void> {
  const names = await readdir(toolsRoot).catch(() => [] as string[]);
  const ready: { key: string; used: number }[] = [];
  for (const name of names) {
    if (name.endsWith('.tmp') || keep.has(name.replace(READY_SUFFIX, ''))) continue;
    if (name.endsWith(READY_SUFFIX)) {
      const info = await stat(join(toolsRoot, name)).catch(() => null);
      if (info) ready.push({ key: name.slice(0, -READY_SUFFIX.length), used: info.mtimeMs });
    } else if (!names.includes(name + READY_SUFFIX)) {
      const info = await stat(join(toolsRoot, name)).catch(() => null);
      if (info && now - info.mtimeMs > REMNANT_MAX_AGE_MS) await removeFolder(join(toolsRoot, name));
    }
  }
  ready.sort((a, b) => b.used - a.used);
  const room = Math.max(0, MAX_FOLDERS - keep.size);
  for (const [index, { key, used }] of ready.entries()) {
    if (index < room && now - used <= UNUSED_MAX_AGE_MS) continue;
    await rm(join(toolsRoot, key + READY_SUFFIX), { force: true }); // unpublish first: a half-deleted folder is never ready
    await removeFolder(join(toolsRoot, key));
  }
}

/** The validated file and its text, or null when the project declares no environment; refuses an invalid file or the wrong machine. */
async function loadDeclaration(checkoutDir: string, platform: string, arch: string): Promise<{ file: EnvironmentV1; text: string } | null> {
  const text = await readFile(join(checkoutDir, ENVIRONMENT_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new EnvironmentError('invalid_file', `${ENVIRONMENT_FILE} could not be read.`);
  });
  if (text === null) return null;
  const parsed = parseEnvironment(text);
  if (!parsed.ok) throw new EnvironmentError('invalid_file', parsed.reason);
  const file = parsed.value;
  if (!file.os.includes(platform as never) || (file.arch !== undefined && !file.arch.includes(arch as never))) {
    throw new EnvironmentError('wrong_machine', `This project's tools are for ${file.os.join(', ')}${file.arch ? ` (${file.arch.join(', ')})` : ''}, not ${platform} ${arch}.`);
  }
  return { file, text };
}

async function toolKeyOf(checkoutDir: string, file: EnvironmentV1, text: string, platform: string, arch: string): Promise<string> {
  const parts: (string | Buffer)[] = [FORMAT_VERSION, Buffer.from(text), file.setup === undefined ? '' : await readTracked(checkoutDir, file.setup)];
  for (const path of [...(file.setupInputs ?? [])].sort()) parts.push(path, await readTracked(checkoutDir, path));
  parts.push(platform, arch);
  return hashParts(parts);
}

/** Returns once `key` is ready: builds it, or waits for the caller already building it (and tries itself if that one failed). */
async function ensureBuilt(checkoutDir: string, file: EnvironmentV1, key: string, options: PrepareOptions): Promise<void> {
  const marker = join(options.toolsRoot, key + READY_SUFFIX);
  for (;;) {
    if (await isReady(options.toolsRoot, key)) return;
    const inFlight = building.get(key);
    if (!inFlight) break;
    await inFlight.catch(() => undefined); // its failure is its caller's
    options.signal?.throwIfAborted();
  }
  const run = build(checkoutDir, file, join(options.toolsRoot, key), marker, options);
  building.set(key, run);
  try {
    await run;
  } finally {
    building.delete(key);
  }
}

/**
 * Prepares the tools the project at `checkoutDir` declares: null when it declares none, else the environment to run
 * its installs, checks and AI tool with. A cache hit does no work; concurrent callers for one key share one build.
 */
export async function prepareEnvironment(checkoutDir: string, options: PrepareOptions): Promise<PreparedEnvironment | null> {
  const { toolsRoot, platform, arch, signal } = options;
  const now = options.now ?? Date.now;
  const declared = await loadDeclaration(checkoutDir, platform, arch);
  if (declared === null) return null;
  const { file, text } = declared;
  signal?.throwIfAborted();
  const key = await toolKeyOf(checkoutDir, file, text, platform, arch);
  const dir = join(toolsRoot, key);

  try {
    await mkdir(toolsRoot, { recursive: true });
    await ensureBuilt(checkoutDir, file, key, options);
    const stamp = new Date(now());
    await utimes(join(toolsRoot, key + READY_SUFFIX), stamp, stamp);
    await prune(toolsRoot, new Set([key, ...building.keys()]), now());
  } catch (error) {
    if (isNoSpace(error)) throw new EnvironmentError('disk_full', 'There is not enough free disk space to prepare the project tools.');
    throw error;
  }

  const under = (path: string): string => resolve(dir, path);
  const inherited = process.env.PATH;
  return {
    env: {
      ...Object.fromEntries(Object.entries(file.env ?? {}).map(([name, path]) => [name, under(path)])),
      PATH: [...(file.path ?? []).map(under), ...(inherited ? [inherited] : [])].join(delimiter),
    },
    key,
    installInputs: file.installInputs,
  };
}
