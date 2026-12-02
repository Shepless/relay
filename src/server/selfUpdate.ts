import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { checkDiskSpace, MIN_BACKUP_FREE_BYTES } from '../runtime/core/diskGuard';

export interface ReleaseState {
  /** Base install directory (e.g. `/opt/relay`). */
  baseDir: string;
  /** True when `<baseDir>/current` is a managed release symlink. */
  managed: boolean;
  /** Current release directory name (basename of symlink target), or null. */
  current: string | null;
  /** Previous release directory name (basename of `prev` symlink target), or null. */
  prev: string | null;
  /** Version read from `current/package.json`, or null. */
  version: string | null;
  /** Available release directory names under `<baseDir>/releases`, newest first. */
  releases: string[];
}

export interface BackupSummary {
  backupDir: string;
  projectsBackedUp: string[];
}

export interface LocalUpdateOptions {
  /** Directory containing built `dist/`, `resources/`, and `package.json`. */
  sourceDir: string;
  /** Managed install root (e.g. `/opt/relay`). */
  baseDir: string;
  /** Relay home directory containing `projects/<id>/relay.db`. */
  relayHome: string;
  /** Release identifier (e.g. `20261202-170500-3104122`). */
  releaseId: string;
  /** Local health endpoint URL (default `http://127.0.0.1:4170/api/health`). */
  healthUrl?: string;
  /** Health poll timeout in ms (default 30_000). */
  healthTimeoutMs?: number;
  /** Health poll interval in ms (default 500). */
  healthIntervalMs?: number;
  /** Number of old releases to retain (default 5). */
  keepReleases?: number;
  /** Optional custom smoke-check runner (defaults to `node <releaseDir>/dist/relay-server.js --check`). */
  runCheck?: (releaseDir: string) => Promise<{ ok: boolean; error?: string }>;
  /** Restarts the running service (defaults to `systemctl restart relay-server`). */
  restartService?: () => Promise<void>;
  /** Optional custom health probe (defaults to HTTP GET returning `{ ok: true }`). */
  probeHealth?: (url: string) => Promise<boolean>;
}

export interface LocalUpdateResult {
  ok: boolean;
  releaseId: string;
  previousReleaseId: string | null;
  backupDir?: string;
  projectsBackedUp?: string[];
  rolledBack?: boolean;
  error?: string;
}

function readSymlinkTarget(linkPath: string): string | null {
  try {
    const raw = fs.readlinkSync(linkPath);
    return path.resolve(path.dirname(linkPath), raw);
  } catch {
    return null;
  }
}

/** Atomically replaces `linkPath` with a symlink pointing to `targetPath` via rename. */
function atomicSymlink(targetPath: string, linkPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    // ignore
  }
  fs.symlinkSync(targetPath, tmp);
  fs.renameSync(tmp, linkPath);
}

function readPackageVersion(dir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

/** Reads the current `/opt/relay` managed release symlink state safely. */
export function readReleaseState(baseDir: string): ReleaseState {
  const currentLink = path.join(baseDir, 'current');
  const prevLink = path.join(baseDir, 'prev');
  const releasesDir = path.join(baseDir, 'releases');

  const currentTarget = readSymlinkTarget(currentLink);
  const prevTarget = readSymlinkTarget(prevLink);

  let releases: string[] = [];
  try {
    if (fs.existsSync(releasesDir)) {
      releases = fs
        .readdirSync(releasesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
    }
  } catch {
    releases = [];
  }

  return {
    baseDir,
    managed: currentTarget !== null && fs.existsSync(currentTarget),
    current: currentTarget ? path.basename(currentTarget) : null,
    prev: prevTarget ? path.basename(prevTarget) : null,
    version: currentTarget ? readPackageVersion(currentTarget) : null,
    releases,
  };
}

/** Stages `dist/`, `resources/`, and `package.json` into `<baseDir>/releases/<releaseId>`. */
export function stageRelease(sourceDir: string, baseDir: string, releaseId: string): string {
  const cleanId = releaseId.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!cleanId) {
    throw new Error('Release ID cannot be empty.');
  }
  const required = ['dist', 'package.json'];
  for (const name of required) {
    if (!fs.existsSync(path.join(sourceDir, name))) {
      throw new Error(`Cannot stage release: missing ${name} in ${sourceDir}`);
    }
  }
  const dest = path.join(baseDir, 'releases', cleanId);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(sourceDir, 'dist'), path.join(dest, 'dist'), { recursive: true });
  if (fs.existsSync(path.join(sourceDir, 'resources'))) {
    fs.cpSync(path.join(sourceDir, 'resources'), path.join(dest, 'resources'), { recursive: true });
  }
  fs.copyFileSync(path.join(sourceDir, 'package.json'), path.join(dest, 'package.json'));
  return dest;
}

/** Runs `node <releaseDir>/dist/relay-server.js --check` to verify the staged bundle loads cleanly. */
export function verifyReleaseBundle(releaseDir: string): Promise<{ ok: boolean; error?: string }> {
  const entry = path.join(releaseDir, 'dist', 'relay-server.js');
  if (!fs.existsSync(entry)) {
    return Promise.resolve({ ok: false, error: `Missing ${entry}` });
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [entry, '--check'], { timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: (stderr || stdout || err.message).trim() });
        return;
      }
      resolve({ ok: true });
    });
  });
}

/** Backs up every `<relayHome>/projects/<id>/relay.db` before swapping releases and prunes old backup sets. */
export function backupAllProjectStores(relayHome: string, backupRoot: string, keepSets = 5): BackupSummary {
  fs.mkdirSync(backupRoot, { recursive: true });
  const disk = checkDiskSpace(backupRoot, MIN_BACKUP_FREE_BYTES, 'backup');
  if (!disk.ok) {
    throw new Error(`Low disk space: ${disk.message}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, stamp);
  fs.mkdirSync(backupDir, { recursive: true });

  const projectsDir = path.join(relayHome, 'projects');
  const backedUp: string[] = [];
  if (fs.existsSync(projectsDir)) {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const srcDir = path.join(projectsDir, entry.name);
      const dbFile = path.join(srcDir, 'relay.db');
      if (!fs.existsSync(dbFile)) {
        continue;
      }
      const dstDir = path.join(backupDir, entry.name);
      fs.mkdirSync(dstDir, { recursive: true });
      for (const suffix of ['', '-wal', '-shm']) {
        const candidate = `${dbFile}${suffix}`;
        if (fs.existsSync(candidate)) {
          fs.copyFileSync(candidate, path.join(dstDir, `relay.db${suffix}`));
        }
      }
      backedUp.push(entry.name);
    }
  }

  // Prune oldest backup directories beyond `keepSets`
  const sets = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  for (const stale of sets.slice(Math.max(1, keepSets))) {
    fs.rmSync(path.join(backupRoot, stale), { recursive: true, force: true });
  }

  return { backupDir, projectsBackedUp: backedUp };
}

/** Atomically flips `prev` → old `current` and `current` → `releaseDir`. Returns previous target path (if any). */
export function switchCurrentSymlink(baseDir: string, releaseDir: string): string | null {
  const currentLink = path.join(baseDir, 'current');
  const prevLink = path.join(baseDir, 'prev');
  const resolvedRelease = path.resolve(releaseDir);
  if (!fs.existsSync(resolvedRelease)) {
    throw new Error(`Release directory does not exist: ${resolvedRelease}`);
  }
  const previous = readSymlinkTarget(currentLink);
  if (previous && previous !== resolvedRelease && fs.existsSync(previous)) {
    atomicSymlink(previous, prevLink);
  }
  atomicSymlink(resolvedRelease, currentLink);
  return previous;
}

/** Atomically flips `current` back to the `prev` symlink target. */
export function rollbackSymlink(baseDir: string): { ok: true; restored: string } | { ok: false; error: string } {
  const currentLink = path.join(baseDir, 'current');
  const prevLink = path.join(baseDir, 'prev');
  const prevTarget = readSymlinkTarget(prevLink);
  if (!prevTarget || !fs.existsSync(prevTarget)) {
    return { ok: false, error: 'No previous release is available to roll back to.' };
  }
  atomicSymlink(prevTarget, currentLink);
  return { ok: true, restored: path.basename(prevTarget) };
}

/** Removes old release directories while always preserving `current`, `prev`, and the `keep` newest releases. */
export function pruneOldReleases(baseDir: string, keep = 5): string[] {
  const releasesDir = path.join(baseDir, 'releases');
  if (!fs.existsSync(releasesDir)) {
    return [];
  }
  const protectedNames = new Set<string>();
  const cur = readSymlinkTarget(path.join(baseDir, 'current'));
  const prev = readSymlinkTarget(path.join(baseDir, 'prev'));
  if (cur) {
    protectedNames.add(path.basename(cur));
  }
  if (prev) {
    protectedNames.add(path.basename(prev));
  }

  const dirs = fs
    .readdirSync(releasesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(releasesDir, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  const removed: string[] = [];
  for (const entry of dirs.slice(Math.max(1, keep))) {
    if (protectedNames.has(entry.name)) {
      continue;
    }
    fs.rmSync(path.join(releasesDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

/** Single HTTP health probe returning true when `/api/health` responds 200 with `{ ok: true }`. */
export function probeHealthOnce(url: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve(false);
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: unknown };
          resolve(parsed.ok === true);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** Polls `/api/health` until healthy or `timeoutMs` expires. */
export async function pollHealth(
  url: string,
  timeoutMs = 30_000,
  intervalMs = 500,
  probe: (u: string) => Promise<boolean> = probeHealthOnce,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await probe(url)) {
      return true;
    }
    if (Date.now() + intervalMs > deadline) {
      break;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

function defaultRestartSystemd(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('systemctl', ['restart', 'relay-server'], { timeout: 30_000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message).trim()));
        return;
      }
      resolve();
    });
  });
}

/**
 * Performs an atomic local self-update with automatic rollback:
 * stage → `--check` → backup `relay.db`s → flip `current`/`prev` → restart → poll `/api/health` → rollback on failure.
 */
export async function applyLocalUpdate(options: LocalUpdateOptions): Promise<LocalUpdateResult> {
  const {
    sourceDir,
    baseDir,
    relayHome,
    releaseId,
    healthUrl = 'http://127.0.0.1:4170/api/health',
    healthTimeoutMs = 30_000,
    healthIntervalMs = 500,
    keepReleases = 5,
    runCheck = verifyReleaseBundle,
    restartService = defaultRestartSystemd,
    probeHealth = probeHealthOnce,
  } = options;

  let stagedDir: string;
  try {
    stagedDir = stageRelease(sourceDir, baseDir, releaseId);
  } catch (err) {
    return { ok: false, releaseId, previousReleaseId: null, error: err instanceof Error ? err.message : String(err) };
  }

  const check = await runCheck(stagedDir);
  if (!check.ok) {
    fs.rmSync(stagedDir, { recursive: true, force: true });
    return { ok: false, releaseId, previousReleaseId: null, error: `Bundle smoke-check failed: ${check.error ?? 'unknown error'}` };
  }

  let backup: BackupSummary;
  try {
    backup = backupAllProjectStores(relayHome, path.join(baseDir, 'backups'));
  } catch (err) {
    fs.rmSync(stagedDir, { recursive: true, force: true });
    return { ok: false, releaseId, previousReleaseId: null, error: err instanceof Error ? err.message : String(err) };
  }

  const previousTarget = switchCurrentSymlink(baseDir, stagedDir);
  const previousReleaseId = previousTarget ? path.basename(previousTarget) : null;

  let failureReason: string | null = null;
  try {
    await restartService();
    const healthy = await pollHealth(healthUrl, healthTimeoutMs, healthIntervalMs, probeHealth);
    if (!healthy) {
      failureReason = `Health check at ${healthUrl} did not pass within ${healthTimeoutMs}ms.`;
    }
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err);
  }

  if (failureReason) {
    const rolled = rollbackSymlink(baseDir);
    if (rolled.ok) {
      try {
        await restartService();
      } catch {
        // best effort
      }
    }
    return {
      ok: false,
      releaseId,
      previousReleaseId,
      backupDir: backup.backupDir,
      projectsBackedUp: backup.projectsBackedUp,
      rolledBack: rolled.ok,
      error: failureReason,
    };
  }

  pruneOldReleases(baseDir, keepReleases);
  return {
    ok: true,
    releaseId,
    previousReleaseId,
    backupDir: backup.backupDir,
    projectsBackedUp: backup.projectsBackedUp,
  };
}
