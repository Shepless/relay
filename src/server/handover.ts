import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { canonicalProjectRoot, type ProjectEntry } from '../app/projectList';
import { commitRecords, ensureRecordsRepo, recordsImported } from '../app/engine/records';
import { parseGitHubCloneTarget } from './projectsFs';
import { checkpointSqliteWal, extractProjectHandoverArchive } from './handoverArchive';
import { detectHandoverEnvFiles, HANDOVER_ENV_FILES, isSafeHandoverAgentKey, MAX_ENV_FILE_BYTES } from './handoverUpload';

export {
  appendHandoverChunk,
  detectHandoverEnvFiles,
  HANDOVER_ENV_FILES,
  handoverStagingDir,
  isSafeHandoverAgentKey,
  isValidHandoverUploadId,
  MAX_HANDOVER_CHUNK_BYTES,
  pruneStaleHandoverUploads,
  stagedHandoverPath,
} from './handoverUpload';
export {
  checkpointSqliteWal,
  createProjectHandoverArchive,
  extractProjectHandoverArchive,
  isSafeHandoverArchiveEntry,
  measurePathBytes,
} from './handoverArchive';

const execFileAsync = promisify(execFile);

export type HandoverArchiveFormat = 'db-gz' | 'project-tar-gz';

export interface ProjectHandoverBundle {
  version: 1;
  exportedAt: number;
  project: {
    id: string;
    name: string;
    remoteUrl: string | null;
    branch: string | null;
    /** Source machine absolute paths, remapped inside `relay.db` when imported on a different host. */
    sourceRoot?: string | null;
    sourceProjectHome?: string | null;
    sourceRelayHome?: string | null;
  };
  dbBase64: string | null;
  records: Record<string, string>;
  /** Optional allowlisted top-level `.env` / `.env.local` files (transferred only when explicitly opted in). */
  envFiles?: Record<string, string>;
}

const HANDOVER_RECORD_FILES = ['run.json', 'rules.md', 'worktrees.json', 'release.json', 'settings.json'] as const;

/**
 * Rewrites source-machine absolute paths stored across `relay.db` tables (roadmap `plan_*`, `baselines`,
 * `project_chats`, `project_state`, `sessions`, `product_runs`, `releases`, etc.) into the destination
 * host's paths in a single atomic SQLite transaction, and resets any stale `'running'` product run state.
 */
export async function remapHandoverDatabasePaths(
  dbPath: string,
  mappings: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!fs.existsSync(dbPath)) {
    return { ok: true };
  }
  // Skip non-SQLite test stubs (SQLite files always start with "SQLite format 3\0")
  try {
    const fd = fs.openSync(dbPath, 'r');
    const hdr = Buffer.alloc(16);
    const n = fs.readSync(fd, hdr, 0, 16, 0);
    fs.closeSync(fd);
    if (n < 16 || hdr.toString('utf8', 0, 15) !== 'SQLite format 3') {
      return { ok: true };
    }
  } catch {
    return { ok: true };
  }
  // Apply longest/most-specific prefix first using two-pass sentinel tokens so target paths can never be double-replaced
  const pairs = mappings
    .map((m) => ({ from: m.from.replace(/\/+$/, ''), to: m.to.replace(/\/+$/, '') }))
    .filter((m) => m.from && m.to && m.from !== m.to)
    .sort((a, b) => b.from.length - a.from.length);

  if (pairs.length === 0) {
    return { ok: true };
  }

  try {
    const tablesRes = await execFileAsync(
      'sqlite3',
      [dbPath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const tables = tablesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tables.length === 0) {
      return { ok: true };
    }

    const esc = (val: string) => val.replace(/'/g, "''");
    const escId = (id: string) => `"${id.replace(/"/g, '""')}"`;
    const sql: string[] = ['PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;'];

    for (const table of tables) {
      const infoRes = await execFileAsync('sqlite3', [dbPath, `PRAGMA table_xinfo(${escId(table)});`], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const cols = infoRes.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.split('|'))
        .filter((parts) => parts.length >= 6 && Number(parts[6] || 0) === 0)
        .map((parts) => parts[1])
        .filter(Boolean);

      for (const col of cols) {
        const colId = escId(col);
        let expr = colId;
        const sentinels = pairs.map((p, idx) => ({ ...p, token: `\u0001RELAY_REMAP_${idx}\u0002` }));
        for (const s of sentinels) {
          expr = `replace(${expr}, '${esc(s.from)}', '${esc(s.token)}')`;
        }
        for (const s of sentinels) {
          expr = `replace(${expr}, '${esc(s.token)}', '${esc(s.to)}')`;
        }
        const whereAny = pairs.map((p) => `instr(${colId}, '${esc(p.from)}') > 0`).join(' OR ');
        sql.push(`UPDATE ${escId(table)} SET ${colId} = ${expr} WHERE typeof(${colId}) = 'text' AND (${whereAny});`);
      }
    }

    if (tables.includes('product_runs')) {
      sql.push("UPDATE product_runs SET state = 'stopped' WHERE state = 'running';");
    }
    sql.push('COMMIT;');
    sql.push('PRAGMA foreign_keys = ON;');

    await new Promise<void>((resolve, reject) => {
      const child = execFile('sqlite3', [dbPath], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
        } else {
          resolve();
        }
      });
      child.stdin?.end(`${sql.join('\n')}\n`);
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Database path remap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Exports an atomic, self-contained handover snapshot for one project (git remote/branch + source paths +
 * `relay.db` + key records files, plus optional allowlisted `.env` files when `includeEnvFiles: true`).
 * Pass `omitDb: true` when the caller streams the full `project.tar.gz` separately via chunked upload.
 */
export async function exportProjectHandover(
  entry: ProjectEntry,
  pHome: string,
  opts?: { includeEnvFiles?: boolean; omitDb?: boolean; relayHomeDir?: string },
): Promise<ProjectHandoverBundle> {
  let remoteUrl: string | null = null;
  let branch: string | null = null;
  try {
    const r = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: entry.root, timeout: 5_000 });
    remoteUrl = r.stdout.trim() || null;
  } catch {
    remoteUrl = null;
  }
  try {
    const b = await execFileAsync('git', ['branch', '--show-current'], { cwd: entry.root, timeout: 5_000 });
    branch = b.stdout.trim() || null;
  } catch {
    branch = null;
  }

  const dbPath = path.join(pHome, 'relay.db');
  let dbBase64: string | null = null;
  if (!opts?.omitDb && fs.existsSync(dbPath)) {
    await checkpointSqliteWal(dbPath);
    dbBase64 = fs.readFileSync(dbPath).toString('base64');
  }

  const records: Record<string, string> = {};
  const recordsDir = path.join(pHome, 'records');
  if (!opts?.omitDb) {
    for (const name of HANDOVER_RECORD_FILES) {
      const file = path.join(recordsDir, name);
      if (fs.existsSync(file)) {
        try {
          records[name] = fs.readFileSync(file, 'utf8');
        } catch {
          // skip unreadable
        }
      }
    }
    const agentsDir = path.join(recordsDir, 'agents');
    if (fs.existsSync(agentsDir)) {
      try {
        for (const name of fs.readdirSync(agentsDir)) {
          if (!name.toLowerCase().endsWith('.agent.md')) {
            continue;
          }
          const key = `agents/${name}`;
          if (!isSafeHandoverAgentKey(key)) {
            continue;
          }
          const file = path.join(agentsDir, name);
          try {
            if (fs.statSync(file).isFile()) {
              records[key] = fs.readFileSync(file, 'utf8');
            }
          } catch {
            // skip unreadable or dangling symlink
          }
        }
      } catch {
        // skip unreadable agents directory
      }
    }
  }

  let envFiles: Record<string, string> | undefined;
  if (opts?.includeEnvFiles) {
    const picked: Record<string, string> = {};
    for (const name of detectHandoverEnvFiles(entry.root)) {
      try {
        picked[name] = fs.readFileSync(path.join(entry.root, name), 'utf8');
      } catch {
        // skip unreadable
      }
    }
    if (Object.keys(picked).length > 0) {
      envFiles = picked;
    }
  }

  const resolvedRelayHome =
    opts?.relayHomeDir ?? (path.basename(path.dirname(pHome)) === 'projects' ? path.resolve(pHome, '..', '..') : null);
  return {
    version: 1,
    exportedAt: Date.now(),
    project: {
      id: entry.id,
      name: entry.name,
      remoteUrl,
      branch,
      sourceRoot: entry.root,
      sourceProjectHome: pHome,
      sourceRelayHome: resolvedRelayHome,
    },
    dbBase64,
    records,
    ...(envFiles ? { envFiles } : {}),
  };
}

/**
 * Validates and imports a handover bundle into `projectsRoot` + `projectHome`.
 * Clones from GitHub if folder does not exist yet, unpacks the full `project.tar.gz` (or legacy
 * `relay.db.gz` / `dbBase64`), remaps source-machine paths inside `relay.db` so roadmaps, slices,
 * baselines, chats, and settings work immediately on the server, and writes allowlisted `.env` files (`0o600`).
 */
export async function importProjectHandover(opts: {
  bundle: ProjectHandoverBundle;
  projectsRoot: string;
  resolveProjectHome(targetDir: string): string;
  targetRelayHome?: string;
  beforeWriteDb?(targetDir: string): Promise<void>;
  onProgress?(stage: string, label: string, percent: number): void;
  stagedDbGzPath?: string;
  archiveFormat?: HandoverArchiveFormat;
  folderName?: string;
}): Promise<{ ok: true; targetDir: string } | { ok: false; error: string }> {
  const report = (stage: string, label: string, percent: number) => opts.onProgress?.(stage, label, percent);
  const cleanupStaged = () => {
    if (opts.stagedDbGzPath) {
      try {
        fs.rmSync(opts.stagedDbGzPath, { force: true });
      } catch {
        // ignore
      }
    }
  };
  try {
    const remote = opts.bundle.project?.remoteUrl?.trim() ?? '';
    if (!remote) {
      return { ok: false, error: 'Project has no git remote URL; push to GitHub before moving it.' };
    }
    const parsed = parseGitHubCloneTarget(remote, opts.folderName || opts.bundle.project.name);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (opts.stagedDbGzPath && !fs.existsSync(opts.stagedDbGzPath)) {
      return { ok: false, error: 'Staged handover upload was not found on server.' };
    }
    if (opts.archiveFormat !== 'project-tar-gz' && opts.bundle.records && typeof opts.bundle.records === 'object') {
      for (const key of Object.keys(opts.bundle.records)) {
        if ((key.startsWith('agents/') || key.includes('..') || key.includes('/') || key.includes('\\') || key.includes('\0')) && !isSafeHandoverAgentKey(key)) {
          return { ok: false, error: `Disallowed path in handover records: ${key}` };
        }
      }
    }

    fs.mkdirSync(opts.projectsRoot, { recursive: true });
    const targetDir = path.join(opts.projectsRoot, parsed.folderName);
    const branch = opts.bundle.project.branch && /^[A-Za-z0-9._/-]+$/.test(opts.bundle.project.branch) ? opts.bundle.project.branch : null;
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (!fs.existsSync(targetDir)) {
      report('cloning', `Cloning ${parsed.folderName} from GitHub…`, 15);
      const args = ['clone', '--', parsed.cloneUrl, targetDir];
      try {
        await execFileAsync('git', args, { timeout: 180_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv });
        if (branch) {
          await execFileAsync('git', ['checkout', branch], { cwd: targetDir, timeout: 15_000, env: gitEnv }).catch(() => undefined);
        }
      } catch (err) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        return { ok: false, error: err instanceof Error ? err.message : 'git clone failed during handover.' };
      }
    } else if (fs.existsSync(path.join(targetDir, '.git'))) {
      // Destination repo already exists on server: fast-forward safely when working tree is clean
      report('cloning', `Updating existing ${parsed.folderName} repository…`, 18);
      try {
        const dirty = await execFileAsync('git', ['status', '--porcelain'], { cwd: targetDir, timeout: 10_000, env: gitEnv });
        if (!dirty.stdout.trim()) {
          await execFileAsync('git', ['fetch', '--quiet', 'origin'], { cwd: targetDir, timeout: 60_000, env: gitEnv }).catch(() => undefined);
          if (branch) {
            await execFileAsync('git', ['checkout', branch], { cwd: targetDir, timeout: 15_000, env: gitEnv }).catch(() => undefined);
            await execFileAsync('git', ['pull', '--ff-only', 'origin', branch], { cwd: targetDir, timeout: 60_000, env: gitEnv }).catch(() => undefined);
          }
        }
      } catch {
        // never fail handover if remote pull is unavailable on an already-present repo
      }
    }

    const canonicalTarget = canonicalProjectRoot(targetDir);
    if (opts.beforeWriteDb) {
      report('stopping', 'Stopping existing server engine…', 30);
      await opts.beforeWriteDb(canonicalTarget);
    }

    const pHome = opts.resolveProjectHome(canonicalTarget);
    fs.mkdirSync(pHome, { recursive: true });
    const dbPath = path.join(pHome, 'relay.db');
    if (opts.stagedDbGzPath) {
      report('extracting', 'Extracting roadmap, slices, chats, and attachments…', 50);
      if (opts.archiveFormat === 'project-tar-gz') {
        const extracted = await extractProjectHandoverArchive(opts.stagedDbGzPath, pHome);
        if (!extracted.ok) {
          return extracted;
        }
      } else {
        const tmpDb = `${dbPath}.importing-${process.pid}-${Date.now()}`;
        try {
          await pipeline(fs.createReadStream(opts.stagedDbGzPath), zlib.createGunzip(), fs.createWriteStream(tmpDb));
          fs.renameSync(tmpDb, dbPath);
          fs.rmSync(`${dbPath}-wal`, { force: true });
          fs.rmSync(`${dbPath}-shm`, { force: true });
        } catch (err) {
          fs.rmSync(tmpDb, { force: true });
          return { ok: false, error: `Failed to unpack database archive: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
    } else if (opts.bundle.dbBase64) {
      report('extracting', 'Writing database snapshot…', 50);
      const dbBuf = Buffer.from(opts.bundle.dbBase64, 'base64');
      fs.writeFileSync(dbPath, dbBuf);
      fs.rmSync(`${dbPath}-wal`, { force: true });
      fs.rmSync(`${dbPath}-shm`, { force: true });
    }

    // Legacy inline records fallback (when not using project-tar-gz)
    const recordsDir = path.join(pHome, 'records');
    if (opts.archiveFormat !== 'project-tar-gz' && opts.bundle.records && typeof opts.bundle.records === 'object') {
      fs.mkdirSync(recordsDir, { recursive: true });
      for (const name of HANDOVER_RECORD_FILES) {
        if (typeof opts.bundle.records[name] === 'string') {
          fs.writeFileSync(path.join(recordsDir, name), opts.bundle.records[name]);
        }
      }
      const agentsDir = path.resolve(recordsDir, 'agents');
      for (const [key, content] of Object.entries(opts.bundle.records)) {
        if (!key.startsWith('agents/') || typeof content !== 'string') {
          continue;
        }
        if (!isSafeHandoverAgentKey(key)) {
          return { ok: false, error: `Disallowed path in handover records: ${key}` };
        }
        const filename = key.slice('agents/'.length);
        const target = path.resolve(agentsDir, filename);
        if (path.dirname(target) !== agentsDir) {
          return { ok: false, error: `Disallowed path in handover records: ${key}` };
        }
        fs.mkdirSync(agentsDir, { recursive: true });
        fs.writeFileSync(target, content);
      }
    }

    // Ensure handed-over records have a git commit so moveRecordsOutOfProject treats them as imported
    // and never overwrites them with an older `.relay/` from the cloned repository.
    if (fs.existsSync(recordsDir) && !recordsImported(recordsDir)) {
      ensureRecordsRepo(recordsDir);
      commitRecords(recordsDir, 'Imported project records from handover');
    }

    // Remap absolute Mac paths inside relay.db to canonical destination server paths so roadmaps, slices,
    // baselines, chats, and settings work seamlessly immediately after handover.
    const targetRelayHome = opts.targetRelayHome ?? path.resolve(pHome, '..', '..');
    const mappings: { from: string; to: string }[] = [];
    if (opts.bundle.project.sourceProjectHome) {
      mappings.push({ from: opts.bundle.project.sourceProjectHome, to: pHome });
    }
    if (opts.bundle.project.sourceRoot) {
      mappings.push({ from: opts.bundle.project.sourceRoot, to: canonicalTarget });
    }
    if (opts.bundle.project.sourceRelayHome) {
      mappings.push({ from: opts.bundle.project.sourceRelayHome, to: targetRelayHome });
    }
    if (mappings.length > 0 && fs.existsSync(dbPath)) {
      report('remapping', 'Remapping project paths in database…', 78);
      const remapped = await remapHandoverDatabasePaths(dbPath, mappings);
      if (!remapped.ok) {
        return remapped;
      }
    }

    if (opts.bundle.envFiles && typeof opts.bundle.envFiles === 'object') {
      report('env', 'Writing .env files (0600)…', 88);
      for (const name of HANDOVER_ENV_FILES) {
        const content = opts.bundle.envFiles[name];
        if (typeof content === 'string' && Buffer.byteLength(content, 'utf8') <= MAX_ENV_FILE_BYTES) {
          fs.writeFileSync(path.join(canonicalTarget, name), content, { mode: 0o600 });
        }
      }
    }
    return { ok: true, targetDir: canonicalTarget };
  } finally {
    cleanupStaged();
  }
}
