import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectEntry } from '../app/projectList';
import { checkpointSqliteWal } from './handoverArchive';
import { HANDOVER_RECORD_FILES } from './handoverImport';
import { detectHandoverEnvFiles, isSafeHandoverAgentKey } from './handoverUpload';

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
export { remapHandoverDatabasePaths } from './handoverRemap';
export { importProjectHandover } from './handoverImport';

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

