import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectEntry } from '../app/projectList';
import { parseGitHubCloneTarget } from './projectsFs';

const execFileAsync = promisify(execFile);

export interface ProjectHandoverBundle {
  version: 1;
  exportedAt: number;
  project: {
    id: string;
    name: string;
    remoteUrl: string | null;
    branch: string | null;
  };
  dbBase64: string | null;
  records: Record<string, string>;
}

const HANDOVER_RECORD_FILES = ['run.json', 'rules.md', 'worktrees.json', 'release.json'];

/**
 * Exports an atomic, self-contained handover snapshot for one project (git remote/branch + `relay.db`
 * + key records files). Caller should stop or quiesce the project's engine before calling if a clean
 * WAL checkpoint is needed.
 */
export async function exportProjectHandover(entry: ProjectEntry, pHome: string): Promise<ProjectHandoverBundle> {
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
  if (fs.existsSync(dbPath)) {
    dbBase64 = fs.readFileSync(dbPath).toString('base64');
  }

  const records: Record<string, string> = {};
  const recordsDir = path.join(pHome, 'records');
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

  return {
    version: 1,
    exportedAt: Date.now(),
    project: { id: entry.id, name: entry.name, remoteUrl, branch },
    dbBase64,
    records,
  };
}

/**
 * Validates and imports a handover bundle into `projectsRoot` + `projectHome`.
 * Clones from GitHub if folder does not exist yet, writes `relay.db` (clearing stale WAL/SHM) and records.
 */
export async function importProjectHandover(opts: {
  bundle: ProjectHandoverBundle;
  projectsRoot: string;
  resolveProjectHome(targetDir: string): string;
  folderName?: string;
}): Promise<{ ok: true; targetDir: string } | { ok: false; error: string }> {
  const remote = opts.bundle.project?.remoteUrl?.trim() ?? '';
  if (!remote) {
    return { ok: false, error: 'Project has no git remote URL; push to GitHub before moving it.' };
  }
  const parsed = parseGitHubCloneTarget(remote, opts.folderName || opts.bundle.project.name);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  fs.mkdirSync(opts.projectsRoot, { recursive: true });
  const targetDir = path.join(opts.projectsRoot, parsed.folderName);
  if (!fs.existsSync(targetDir)) {
    const args = ['clone', '--', parsed.cloneUrl, targetDir];
    try {
      await execFileAsync('git', args, { timeout: 180_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      if (opts.bundle.project.branch && /^[A-Za-z0-9._/-]+$/.test(opts.bundle.project.branch)) {
        await execFileAsync('git', ['checkout', opts.bundle.project.branch], { cwd: targetDir, timeout: 15_000 }).catch(() => undefined);
      }
    } catch (err) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      return { ok: false, error: err instanceof Error ? err.message : 'git clone failed during handover.' };
    }
  }

  const pHome = opts.resolveProjectHome(targetDir);
  fs.mkdirSync(pHome, { recursive: true });
  if (opts.bundle.dbBase64) {
    const dbBuf = Buffer.from(opts.bundle.dbBase64, 'base64');
    const dbPath = path.join(pHome, 'relay.db');
    fs.writeFileSync(dbPath, dbBuf);
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
  const recordsDir = path.join(pHome, 'records');
  if (opts.bundle.records && typeof opts.bundle.records === 'object') {
    fs.mkdirSync(recordsDir, { recursive: true });
    for (const name of HANDOVER_RECORD_FILES) {
      if (typeof opts.bundle.records[name] === 'string') {
        fs.writeFileSync(path.join(recordsDir, name), opts.bundle.records[name]);
      }
    }
  }
  return { ok: true, targetDir };
}
