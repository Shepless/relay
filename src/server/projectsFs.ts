import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface BrowseEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isGit: boolean;
  added: boolean;
}

export interface BrowseResult {
  root: string;
  currentRel: string;
  currentPath: string;
  parentRel: string | null;
  entries: BrowseEntry[];
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const GITHUB_SHORTHAND_RE = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/;
const GITHUB_SSH_RE = /^git@github\.com:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/;

function isInsideOrSame(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolves and ensures the projects root directory (default: `~/Development`, overridable via `RELAY_PROJECTS_ROOT`). */
export function resolveProjectsRoot(override?: string): string {
  const raw = (override ?? process.env.RELAY_PROJECTS_ROOT ?? '').trim();
  const base = raw
    ? raw === '~'
      ? os.homedir()
      : raw.startsWith('~/')
        ? path.join(os.homedir(), raw.slice(2))
        : raw
    : path.join(os.homedir(), 'Development');
  const resolved = path.resolve(base);
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

/** Resolves a relative path strictly inside `rootDir`, blocking traversal (`..`), absolute paths, and symlink escapes. */
export function resolveJailedPath(rootDir: string, rel?: string): { ok: true; fullPath: string; relPath: string } | { ok: false; error: string } {
  const realRoot = fs.realpathSync(rootDir);
  const raw = (rel ?? '').trim().replace(/\\/g, '/');
  if (raw.includes('\0')) {
    return { ok: false, error: 'Invalid path.' };
  }
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
    return { ok: false, error: 'Path must stay inside the Development folder.' };
  }
  const cleanRel = raw.replace(/^\/+|\/+$/g, '');
  const candidate = cleanRel ? path.resolve(realRoot, cleanRel) : realRoot;
  if (!isInsideOrSame(realRoot, candidate)) {
    return { ok: false, error: 'Cannot navigate outside the Development folder.' };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: 'Folder not found.' };
  }
  const realCandidate = fs.realpathSync(candidate);
  if (!isInsideOrSame(realRoot, realCandidate)) {
    return { ok: false, error: 'Symlinks outside the Development folder are not allowed.' };
  }
  if (!fs.statSync(realCandidate).isDirectory()) {
    return { ok: false, error: 'Target is not a directory.' };
  }
  const canonicalRel = path.relative(realRoot, realCandidate).split(path.sep).join('/');
  return { ok: true, fullPath: realCandidate, relPath: canonicalRel };
}

/** Lists subdirectories inside a jailed folder under `rootDir`. */
export function browseProjectsDir(rootDir: string, rel: string | undefined, addedRoots: ReadonlySet<string>): { ok: true; result: BrowseResult } | { ok: false; error: string } {
  const realRoot = fs.realpathSync(rootDir);
  const resolved = resolveJailedPath(realRoot, rel);
  if (!resolved.ok) {
    return resolved;
  }
  const realAdded = new Set<string>();
  for (const r of addedRoots) {
    try {
      realAdded.add(fs.realpathSync(r));
    } catch {
      realAdded.add(path.resolve(r));
    }
  }
  const entries: BrowseEntry[] = [];
  for (const dirent of fs.readdirSync(resolved.fullPath, { withFileTypes: true })) {
    if (dirent.name.startsWith('.') || dirent.name === 'node_modules') {
      continue;
    }
    const childPath = path.join(resolved.fullPath, dirent.name);
    let realChild: string;
    try {
      realChild = fs.realpathSync(childPath);
      if (!isInsideOrSame(realRoot, realChild) || !fs.statSync(realChild).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const relPath = path.relative(realRoot, realChild).split(path.sep).join('/');
    entries.push({
      name: dirent.name,
      relPath,
      fullPath: realChild,
      isGit: fs.existsSync(path.join(realChild, '.git')),
      added: realAdded.has(realChild),
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const parentRel = resolved.relPath
    ? (() => {
        const p = path.posix.dirname(resolved.relPath);
        return p === '.' ? '' : p;
      })()
    : null;
  return {
    ok: true,
    result: {
      root: realRoot,
      currentRel: resolved.relPath,
      currentPath: resolved.fullPath,
      parentRel,
      entries,
    },
  };
}

/** Creates a single new subfolder strictly inside a jailed parent under `rootDir`. */
export function createJailedFolder(rootDir: string, parentRel: string | undefined, folderName: string): { ok: true; fullPath: string; relPath: string } | { ok: false; error: string } {
  const name = folderName.trim();
  if (!name || name === '.' || name === '..' || !SAFE_SEGMENT_RE.test(name) || name.startsWith('-')) {
    return { ok: false, error: 'Folder name may only use letters, numbers, dots, hyphens, and underscores.' };
  }
  const realRoot = fs.realpathSync(rootDir);
  const parent = resolveJailedPath(realRoot, parentRel);
  if (!parent.ok) {
    return parent;
  }
  const target = path.join(parent.fullPath, name);
  if (!isInsideOrSame(realRoot, target)) {
    return { ok: false, error: 'Cannot create a folder outside Development.' };
  }
  if (fs.existsSync(target)) {
    return { ok: false, error: `Folder "${name}" already exists.` };
  }
  fs.mkdirSync(target);
  const realTarget = fs.realpathSync(target);
  const relPath = path.relative(realRoot, realTarget).split(path.sep).join('/');
  return { ok: true, fullPath: realTarget, relPath };
}

/** Validates and normalizes a GitHub repository URL or `owner/repo` shorthand into an HTTPS clone URL + safe folder name. */
export function parseGitHubCloneTarget(
  input: string,
  customName?: string,
): { ok: true; cloneUrl: string; folderName: string; owner: string; repo: string } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) {
    return { ok: false, error: 'Enter a GitHub repository URL or owner/repo.' };
  }
  if (raw.startsWith('-') || /\s/.test(raw)) {
    return { ok: false, error: 'Invalid GitHub repository URL.' };
  }

  let owner = '';
  let repo = '';

  const sshMatch = GITHUB_SSH_RE.exec(raw);
  if (sshMatch) {
    owner = sshMatch[1];
    repo = sshMatch[2];
  } else if (GITHUB_SHORTHAND_RE.test(raw)) {
    const m = GITHUB_SHORTHAND_RE.exec(raw)!;
    owner = m[1];
    repo = m[2].replace(/\.git$/, '');
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return { ok: false, error: 'Enter a valid GitHub URL (e.g. https://github.com/owner/repo) or owner/repo.' };
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { ok: false, error: 'Only GitHub HTTPS, SSH (git@github.com:owner/repo), or owner/repo URLs are supported.' };
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) {
      return { ok: false, error: 'URL must point to a GitHub repository (https://github.com/owner/repo).' };
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/, '');
  }

  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..' || !SAFE_SEGMENT_RE.test(owner) || !SAFE_SEGMENT_RE.test(repo)) {
    return { ok: false, error: 'Invalid GitHub owner or repository name.' };
  }

  const chosenName = (customName ?? '').trim() || repo;
  if (!chosenName || chosenName === '.' || chosenName === '..' || !SAFE_SEGMENT_RE.test(chosenName) || chosenName.startsWith('-')) {
    return { ok: false, error: 'Folder name may only use letters, numbers, dots, hyphens, and underscores.' };
  }

  return {
    ok: true,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    folderName: chosenName,
    owner,
    repo,
  };
}

/** Reads the last `maxLines` lines of a log file without loading huge files into RAM (reads at most 256 KiB from EOF). */
export function readTailLines(filePath: string, maxLines: number): string[] {
  const limit = Math.max(1, Math.min(500, Math.floor(maxLines)));
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    return [];
  }
  const MAX_BYTES = 256 * 1024;
  const start = Math.max(0, stat.size - MAX_BYTES);
  const length = stat.size - start;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (start > 0 && lines.length > 1) {
      lines.shift();
    }
    while (lines.length && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines.slice(-limit);
  } finally {
    fs.closeSync(fd);
  }
}
