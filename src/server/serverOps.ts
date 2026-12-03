import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ColdBackupEntry {
  stamp: string;
  dir: string;
  files: number;
  totalBytes: number;
  at: number;
}

export interface CliAuthStatus {
  id: 'gh' | 'claude' | 'codex' | 'gemini';
  label: string;
  ok: boolean;
  detail: string;
}

/** Reads a child process's resident memory (bytes) on Linux via `/proc/<pid>/statm` without spawning a subprocess. */
export function readProcessRssBytes(pid: number | undefined): number | null {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || process.platform !== 'linux') {
    return null;
  }
  try {
    const raw = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
    const rssPages = Number(raw[1]);
    if (!Number.isFinite(rssPages) || rssPages < 0) {
      return null;
    }
    return rssPages * 4096;
  } catch {
    return null;
  }
}

/** Lists newest-first SQLite cold backups from the configured ZFS/local backup roots. */
export function listColdBackups(backupDirs: string[], limit = 10): ColdBackupEntry[] {
  const entries: ColdBackupEntry[] = [];
  const seen = new Set<string>();
  for (const root of backupDirs) {
    if (!root || !fs.existsSync(root)) {
      continue;
    }
    let dirs: fs.Dirent[] = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirs) {
      if (!dirent.isDirectory() || !/^\d{8}-\d{6}(?:-\d+)?$/.test(dirent.name) || seen.has(dirent.name)) {
        continue;
      }
      seen.add(dirent.name);
      const dir = path.join(root, dirent.name);
      try {
        const st = fs.statSync(dir);
        let files = 0;
        let totalBytes = 0;
        const walk = (at: string) => {
          for (const item of fs.readdirSync(at, { withFileTypes: true })) {
            const full = path.join(at, item.name);
            if (item.isDirectory()) {
              walk(full);
            } else if (item.isFile()) {
              files += 1;
              totalBytes += fs.statSync(full).size;
            }
          }
        };
        walk(dir);
        entries.push({ stamp: dirent.name, dir, files, totalBytes, at: st.mtimeMs });
      } catch {
        // skip unreadable backup dir
      }
    }
  }
  return entries.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Prunes unused Docker build cache older than 24h (never touches images or rollback snapshots). */
export async function pruneDockerBuildCache(): Promise<{ ok: boolean; reclaimed?: string; message: string }> {
  try {
    const { stdout } = await execFileAsync('docker', ['builder', 'prune', '-f', '--filter', 'until=24h'], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const match = /Total reclaimed space:\s*(.+)/i.exec(stdout);
    const reclaimed = match?.[1]?.trim() || '0B';
    return { ok: true, reclaimed, message: `Build cache pruned (reclaimed ${reclaimed}).` };
  } catch (err) {
    const stderr = typeof (err as { stderr?: unknown })?.stderr === 'string' ? (err as { stderr: string }).stderr.trim() : '';
    return { ok: false, message: stderr || (err instanceof Error ? err.message : 'Docker prune failed.') };
  }
}

let cachedCliHealth: { at: number; results: CliAuthStatus[] } | null = null;

function inspectJsonTokenExpiry(file: string): { present: boolean; expired?: boolean; detail: string } {
  if (!fs.existsSync(file)) {
    return { present: false, detail: 'Not signed in' };
  }
  try {
    const st = fs.statSync(file);
    if (st.size === 0) {
      return { present: false, detail: 'Empty credential file' };
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const exp =
      typeof raw.expiresAt === 'number'
        ? raw.expiresAt
        : typeof raw.expiry_date === 'number'
          ? raw.expiry_date
          : typeof (raw.claudeAiOauth as { expiresAt?: unknown } | undefined)?.expiresAt === 'number'
            ? (raw.claudeAiOauth as { expiresAt: number }).expiresAt
            : null;
    if (exp !== null) {
      const ms = exp > 1e12 ? exp : exp * 1000;
      const leftMs = ms - Date.now();
      if (leftMs <= 0) {
        return { present: true, expired: true, detail: 'Token expired — re-sign in' };
      }
      const hrs = Math.round(leftMs / 3_600_000);
      return { present: true, expired: false, detail: hrs > 48 ? `Authenticated (~${Math.round(hrs / 24)}d left)` : `Authenticated (~${hrs}h left)` };
    }
    return { present: true, expired: false, detail: 'Credentials present' };
  } catch {
    return { present: true, expired: false, detail: 'Config present' };
  }
}

/** Checks auth health of GitHub CLI and AI CLIs without hanging (cached 30s unless `force` is true). */
export async function checkCliAuthHealth(userHome = os.homedir(), force = false): Promise<CliAuthStatus[]> {
  if (!force && cachedCliHealth && Date.now() - cachedCliHealth.at < 30_000) {
    return cachedCliHealth.results;
  }

  const checkGh = async (): Promise<CliAuthStatus> => {
    try {
      const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status'], { timeout: 4_000 });
      const text = `${stdout}\n${stderr}`;
      const acct = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(text)?.[1];
      return { id: 'gh', label: 'GitHub CLI (gh)', ok: true, detail: acct ? `Signed in as ${acct}` : 'Signed in' };
    } catch {
      return { id: 'gh', label: 'GitHub CLI (gh)', ok: false, detail: 'Not authenticated (run gh auth login)' };
    }
  };

  const claudeCreds = [path.join(userHome, '.claude', '.credentials.json'), path.join(userHome, '.claude.json')];
  const claudeHit = claudeCreds.map(inspectJsonTokenExpiry).find((r) => r.present) ?? { present: false, detail: 'Not signed in' };
  const claude: CliAuthStatus = {
    id: 'claude',
    label: 'Claude Code',
    ok: claudeHit.present && !claudeHit.expired,
    detail: claudeHit.detail,
  };

  const codexHit = inspectJsonTokenExpiry(path.join(userHome, '.codex', 'auth.json'));
  const codex: CliAuthStatus = {
    id: 'codex',
    label: 'Codex CLI',
    ok: codexHit.present && !codexHit.expired,
    detail: codexHit.detail,
  };

  const geminiFiles = [path.join(userHome, '.gemini', 'oauth_creds.json'), path.join(userHome, '.gemini', 'settings.json')];
  const geminiHit = geminiFiles.map(inspectJsonTokenExpiry).find((r) => r.present) ?? { present: false, detail: 'Not signed in' };
  const gemini: CliAuthStatus = {
    id: 'gemini',
    label: 'Gemini / Antigravity',
    ok: geminiHit.present && !geminiHit.expired,
    detail: geminiHit.detail,
  };

  const results = [await checkGh(), claude, codex, gemini];
  cachedCliHealth = { at: Date.now(), results };
  return results;
}
