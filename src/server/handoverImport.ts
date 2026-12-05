import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { canonicalProjectRoot } from '../app/projectList';
import { commitRecords, ensureRecordsRepo, recordsImported } from '../app/engine/records';
import { parseGitHubCloneTarget } from './projectsFs';
import { extractProjectHandoverArchive } from './handoverArchive';
import { HANDOVER_ENV_FILES, isSafeHandoverAgentKey, MAX_ENV_FILE_BYTES } from './handoverUpload';
import { remapHandoverDatabasePaths } from './handoverRemap';
import type { HandoverArchiveFormat, ProjectHandoverBundle } from './handover';

const execFileAsync = promisify(execFile);

export const HANDOVER_RECORD_FILES = ['run.json', 'rules.md', 'worktrees.json', 'release.json', 'settings.json'] as const;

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
