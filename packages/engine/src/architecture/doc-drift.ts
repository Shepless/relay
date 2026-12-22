// Living Doc freshness: finds docs that cite files missing from the repository or changed since the doc was last edited.
import type { RpcOutput } from '@relay-v3/contract';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadLivingDocs } from '../files/docs';

export type ArchitectureOutdatedDoc = RpcOutput<'architecture.get'>['outdatedDocs'][number];

interface RepoFacts {
  readonly repoDir: string;
  readonly filePaths: readonly string[];
  readonly lastCommitMs: ReadonlyMap<string, number>;
}

const MS_PER_DAY = 86_400_000;
const DOC_PATH_RE = /(?:https?:\/\/[^\s"'`)>]+)|(?<![A-Za-z0-9_./:-])([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|py|go|rs|java|kt|kts|scala|c|h|cc|cpp|cxx|hpp|hh|hxx|cs|swift|dart|rb|php|ex|exs|lua|sh|bash))\b/g;

/**
 * Docs often cite package-relative shorthand (`acp/session.ts`), so a ref is only missing when it starts at a real
 * top-level folder and no scanned file ends with it. Anything else cannot be told apart from shorthand or prose.
 */
function isMissing(ref: string, { repoDir, filePaths }: RepoFacts): boolean {
  if (existsSync(join(repoDir, ref)) || !existsSync(join(repoDir, ref.slice(0, ref.indexOf('/'))))) return false;
  return !filePaths.some((file) => file.endsWith(`/${ref}`));
}

function detectDocPathDrift(body: string, docMtimeMs: number, repo: RepoFacts): string | null {
  const refs = new Set<string>();
  for (const match of body.matchAll(DOC_PATH_RE)) {
    const candidate = match[1];
    if (candidate && !candidate.split('/').includes('..')) refs.add(candidate);
  }
  const missing = [...refs].filter((ref) => isMissing(ref, repo)).length;
  if (missing > 0) return `References ${missing} ${missing === 1 ? 'file' : 'files'} no longer in the code.`;
  const newer = [...refs].filter((ref) => (repo.lastCommitMs.get(ref) ?? 0) > docMtimeMs + MS_PER_DAY).length;
  return newer > 0 ? `Describes ${newer} ${newer === 1 ? 'file' : 'files'} updated more recently than this doc.` : null;
}

export async function detectOutdatedDocs(input: RepoFacts & { readonly recordsDir: string | undefined; readonly nowMs: number }): Promise<ArchitectureOutdatedDoc[]> {
  const { recordsDir, nowMs } = input;
  if (!recordsDir) return [];
  const docs = await loadLivingDocs(recordsDir);
  const outdated: ArchitectureOutdatedDoc[] = [];
  for (const doc of docs) {
    let mtimeMs = nowMs;
    try { mtimeMs = Math.floor(statSync(join(recordsDir, doc.path)).mtimeMs); } catch { continue; }
    const reason = detectDocPathDrift(doc.body, mtimeMs, input);
    if (!reason) continue;
    const daysOld = Math.max(0, Math.floor((nowMs - mtimeMs) / MS_PER_DAY));
    outdated.push({ path: doc.path, title: doc.title, reason, detail: daysOld === 0 ? 'updated today' : `updated ${daysOld} ${daysOld === 1 ? 'day' : 'days'} ago`, daysOld });
  }
  return outdated.sort((a, b) => b.daysOld - a.daysOld || a.path.localeCompare(b.path));
}
