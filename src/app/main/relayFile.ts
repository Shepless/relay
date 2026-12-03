import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProjectEntry } from '../projectList';

export interface RelayFileOptions {
  /** Application installation root (contains `dist/app`). */
  appRoot: string;
  /** Relay home directory (`~/.relay` or `RELAY_HOME`). */
  relayHome: string;
  /** Currently registered projects. */
  projects: readonly Pick<ProjectEntry, 'id' | 'root'>[];
  /** System temp directory (defaults to `os.tmpdir()`). */
  tmpDir?: string;
}

export type RelayFileResult =
  | { ok: true; file: string; isScript: boolean }
  | { ok: false; status: 400 | 403 | 404 };

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrUndefined(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Validates and resolves a `relay-file://` request URL to a canonicalized file inside Relay's allowlisted roots:
 * `dist/app` (the only root allowed to serve `.js`/`.mjs`), registered project roots, worktrees, per-project
 * `shown`/`records`/`worktrees` folders, `~/.relay/attachments`, and Relay temp directories (`relay-*`) under tmpdir.
 */
export function resolveRelayFile(requestUrl: string, options: RelayFileOptions): RelayFileResult {
  let pathname: string;
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== 'relay-file:') {
      return { ok: false, status: 400 };
    }
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400 };
  }
  if (!pathname || pathname.includes('\0') || !path.isAbsolute(pathname)) {
    return { ok: false, status: 400 };
  }
  const realFile = realOrUndefined(pathname);
  if (!realFile) {
    return { ok: false, status: 404 };
  }
  try {
    if (!fs.statSync(realFile).isFile()) {
      return { ok: false, status: 404 };
    }
  } catch {
    return { ok: false, status: 404 };
  }

  const distApp = realOrUndefined(path.join(options.appRoot, 'dist', 'app'));
  const isScript = /\.m?js$/i.test(realFile);
  if (isScript) {
    return distApp && isWithin(distApp, realFile) ? { ok: true, file: realFile, isScript: true } : { ok: false, status: 403 };
  }

  const candidateRoots: string[] = [
    path.join(options.appRoot, 'dist', 'app'),
    path.join(options.relayHome, 'worktrees'),
    path.join(options.relayHome, 'attachments'),
    ...options.projects.flatMap((entry) => [
      entry.root,
      path.join(options.relayHome, 'projects', entry.id, 'shown'),
      path.join(options.relayHome, 'projects', entry.id, 'records'),
      path.join(options.relayHome, 'projects', entry.id, 'worktrees'),
      path.join(options.relayHome, 'projects', entry.id, 'uploads'),
    ]),
  ];

  for (const candidate of candidateRoots) {
    const realRoot = realOrUndefined(candidate);
    if (realRoot && isWithin(realRoot, realFile)) {
      return { ok: true, file: realFile, isScript: false };
    }
  }

  const realTmp = realOrUndefined(options.tmpDir ?? os.tmpdir());
  if (realTmp && isWithin(realTmp, realFile)) {
    const rel = path.relative(realTmp, realFile);
    const top = rel.split(path.sep)[0] ?? '';
    if (/^relay-/i.test(top)) {
      return { ok: true, file: realFile, isScript: false };
    }
  }

  return { ok: false, status: 403 };
}

/**
 * Checks the `Origin` header on a `relay-file://` request: never allows wildcards (`*`) or web/loopback origins,
 * permitting only the app's own `file://` window (which Chromium sends as `null` or `file://`) or same-process
 * non-CORS requests without an `Origin` header.
 */
export function relayFileCorsDecision(origin: string | null): { allow: true; origin?: string } | { allow: false } {
  if (!origin) {
    return { allow: true };
  }
  if (origin === 'file://' || origin === 'null') {
    return { allow: true, origin };
  }
  return { allow: false };
}
