import { readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

export interface SessionFiles {
  readonly runner: string;
  readonly externalThreadId: string;
  readonly cwd: string;
}

/** Claude names a project folder after its cwd with every non-alphanumeric character as `-`. */
const encodeCwd = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

const remove = (path: string): void => rmSync(path, { recursive: true, force: true });

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Codex files its rollouts under dated folders: year/month/day. */
function codexRollouts(dir: string, threadId: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) codexRollouts(path, threadId, found);
    else if (entry.name.startsWith('rollout-') && entry.name.endsWith(`-${threadId}.jsonl`)) found.push(path);
  }
  return found;
}

function cleanClaude(home: string, { externalThreadId, cwd }: SessionFiles): void {
  const folder = join(home, '.claude', 'projects', encodeCwd(cwd));
  remove(join(folder, `${externalThreadId}.jsonl`));
  // A Relay worktree folder is single-use: drop it once no other transcript is left.
  if (cwd.includes(`${sep}worktrees${sep}`) || cwd.includes('/worktrees/')) {
    if (list(folder).every((name) => !name.endsWith('.jsonl') && name !== externalThreadId)) remove(folder);
  }
}

function cleanCodex(home: string, { externalThreadId }: SessionFiles): void {
  for (const file of codexRollouts(join(home, '.codex', 'sessions'), externalThreadId)) remove(file);
}

function cleanAgy(home: string, { externalThreadId }: SessionFiles): void {
  const root = join(home, '.gemini', 'antigravity-cli');
  const conversations = join(root, 'conversations');
  for (const name of list(conversations)) if (name === `${externalThreadId}.db` || name.startsWith(`${externalThreadId}.db`)) remove(join(conversations, name));
  remove(join(root, 'brain', externalThreadId));
}

/** Best effort: deletes the CLI's local files of a finished single-use session. Never throws; unknown runners and missing files are fine. */
export function cleanupSessionFiles(files: SessionFiles, homeDir: string = homedir()): void {
  if (files.externalThreadId === '' || /[\\/]/.test(files.externalThreadId) || files.externalThreadId.includes('..')) return;
  try {
    if (files.runner === 'claude') cleanClaude(homeDir, files);
    else if (files.runner === 'codex') cleanCodex(homeDir, files);
    else if (files.runner === 'agy') cleanAgy(homeDir, files);
  } catch {
    // The files are a courtesy cleanup: a failure here must never hold up ending the session.
  }
}
