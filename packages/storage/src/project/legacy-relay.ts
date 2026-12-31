// A repository's legacy `.relay/` folder, inventoried read-only: the server shows it while a project is added, the engine
// while it is onboarding. Bounded in depth and entries, and no link is followed.
import type { LegacyRelay } from '@relay-v3/contract';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_DEPTH = 4;
const MAX_ENTRIES = 1000;
const MAX_LISTED = 100;

/** The files under `dir` as `/`-separated paths, within the depth and entry bounds. */
async function filesUnder(dir: string): Promise<string[]> {
  const files: string[] = [];
  const queue: { readonly path: string; readonly depth: number }[] = [{ path: '', depth: 0 }];
  let seen = 0;
  for (let at = queue.shift(); at !== undefined && seen < MAX_ENTRIES; at = queue.shift()) {
    const entries = await readdir(join(dir, at.path), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.slice(0, MAX_ENTRIES - seen)) {
      seen += 1;
      const path = at.path === '' ? entry.name : `${at.path}/${entry.name}`;
      if (entry.isFile() && path !== 'rules.md') files.push(path);
      else if (entry.isDirectory() && at.depth + 1 < MAX_DEPTH) queue.push({ path, depth: at.depth + 1 });
    }
  }
  return files.sort();
}

/** Returns null when no legacy files remain after excluding retired rules. */
export async function readLegacyRelay(repoDir: string): Promise<LegacyRelay | null> {
  const dir = join(repoDir, '.relay');
  const found = await lstat(dir).catch(() => null);
  if (found?.isDirectory() !== true) return null;
  const files = await filesUnder(dir);
  if (files.length === 0) return null;
  return {
    releaseFile: files.includes('release.json'),
    knowledgeCount: files.filter((file) => file.startsWith('knowledge/') && file.endsWith('.md')).length,
    files: files.slice(0, MAX_LISTED),
  };
}
