// Single canonical pinned-commit, inventory-gated, secret-screened source reader for all Architecture AI & rule passes.
import { lstat, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { checkPath } from '../git/blobs';
import { runGitBytes } from '../git/git';
import { safeSource } from './packet';

const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
/** The largest file a model or rule pass reads; a larger one is named as left out (`packFullFileChunks`). */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
/** A file larger than this is read again each time, so the cache stays small. */
const MAX_CACHED_CHARS = 400_000;
const CACHE_MAX = 256;

export interface PinnedSourceOptions {
  readonly repoDir: string;
  readonly commitSha: string | null;
  readonly knownFiles: ReadonlySet<string>;
  readonly secrets?: readonly string[];
  /** Stops reads in progress; a stopped read throws instead of passing for a missing file. */
  readonly signal?: AbortSignal;
}

function normalizeRelPath(relPath: string): string | null {
  const clean = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!clean) return null;
  try {
    checkPath(clean);
    return clean;
  } catch {
    return null;
  }
}

async function readGitBlob(repoDir: string, commitSha: string, relPath: string, signal: AbortSignal): Promise<string | null> {
  try {
    const bytes = await runGitBytes(repoDir, ['cat-file', 'blob', `${commitSha}:${relPath}`], signal, MAX_SOURCE_BYTES);
    return bytes.includes(0) ? null : bytes.toString('utf8');
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

async function readSafeDiskFile(repoDir: string, relPath: string): Promise<string | null> {
  try {
    const root = resolve(repoDir);
    const full = resolve(root, relPath);
    if (full !== root && !full.startsWith(root + sep)) return null;
    // Reject symlinks so links pointing outside the repository are never followed.
    const stat = await lstat(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SOURCE_BYTES) return null;
    const bytes = await readFile(full);
    return bytes.includes(0) ? null : bytes.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Reads source text strictly from the scan's verified inventory, preferring the pinned Git commit over mutable disk,
 * and screens every file through Relay's canonical `safeSource` secret filter before any prompt can include it.
 */
export class PinnedSourceReader {
  /** Reads under way or done, so units that run together never read one file twice. */
  private readonly cache = new Map<string, Promise<string | null>>();
  private readonly pinnedSha: string | null;
  private readonly secrets: readonly string[];
  private readonly signal: AbortSignal;

  constructor(private readonly options: PinnedSourceOptions) {
    this.pinnedSha = options.commitSha && COMMIT_SHA_RE.test(options.commitSha) ? options.commitSha : null;
    this.secrets = options.secrets ?? [];
    this.signal = options.signal ?? new AbortController().signal;
  }

  /** Reads raw text for verified inventory files (screened for secrets unless `screenSecrets` is false for static rule checks). */
  async read(relPath: string, screenSecrets = true): Promise<string | null> {
    const clean = normalizeRelPath(relPath);
    if (!clean || !this.options.knownFiles.has(clean)) return null;
    const raw = await this.cached(clean);
    return raw !== null && (!screenSecrets || safeSource(raw, this.secrets, clean)) ? raw : null;
  }

  async readLines(relPath: string, screenSecrets = true): Promise<string[] | null> {
    const text = await this.read(relPath, screenSecrets);
    return text !== null ? text.split(/\r?\n/) : null;
  }

  private cached(clean: string): Promise<string | null> {
    const hit = this.cache.get(clean);
    if (hit) return hit;
    if (this.cache.size >= CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    const reading = this.pinnedSha
      ? readGitBlob(this.options.repoDir, this.pinnedSha, clean, this.signal)
      : readSafeDiskFile(this.options.repoDir, clean);
    this.cache.set(clean, reading);
    void reading.then(
      (text) => { if (text !== null && text.length > MAX_CACHED_CHARS) this.cache.delete(clean); },
      () => undefined,
    );
    return reading;
  }
}
