// The engine's one-time, idempotent startup migration to Living Docs: every `knowledge/<pack>/` folder becomes
// `records/docs/<slug>.md` with all of its text, and the folders `RoadmapExporter` once wrote are removed. Safe to run on
// every boot: a doc already on disk is never overwritten, and once `knowledge/` has been moved aside there is nothing to do.
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCS_FOLDER, formatLivingDoc, frontmatterOf, slugOf, summaryOf, writeFileAtomic } from './docs';

const KNOWLEDGE = 'knowledge';
const MIGRATED = 'knowledge.migrated';
const PACK_FILE = 'pack.md';
const SEPARATOR = '\n\n---\n\n';
/** Folders the retired `RoadmapExporter` wrote under `records/`. */
const STALE_RECORD_FOLDERS = ['milestones', 'slices'] as const;

const isDirectory = (path: string): Promise<boolean> => stat(path).then((info) => info.isDirectory(), () => false);
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** The names of the folders in `dir` that are not dotfiles, alphabetical. */
async function packNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name).sort();
}

/** The Living Doc a pack folder becomes: `pack.md` first, then its other `.md` files alphabetically (the order packs were always read in). */
async function docOfPack(folder: string, name: string): Promise<string> {
  const files = (await readdir(folder)).filter((file) => file.endsWith('.md')).sort();
  const others = files.filter((file) => file !== PACK_FILE);
  const head = files.includes(PACK_FILE) ? frontmatterOf(await readFile(join(folder, PACK_FILE), 'utf8')) : { fields: new Map<string, string>(), body: '' };
  const texts = [head.body, ...(await Promise.all(others.map((file) => readFile(join(folder, file), 'utf8'))))].map((text) => text.trim());
  const summary = texts.map(summaryOf).find((line) => line !== '') ?? '';
  return formatLivingDoc({
    title: head.fields.get('title')?.trim() || name, summary, alwaysInclude: head.fields.get('everyone') === 'true',
    body: texts.filter(Boolean).join(SEPARATOR),
  });
}

/** Where `name`'s doc goes: its slug, or the next free `-2`, `-3`... when another pack of this run already took it. */
function claimSlug(name: string, taken: Set<string>): string {
  const base = slugOf(name);
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  taken.add(slug);
  return slug;
}

/** Converts every pack folder; `knowledge/` is moved aside only once all of them are docs. Throws after trying all if any failed. */
async function migratePacks(projectDir: string): Promise<void> {
  const knowledgeDir = join(projectDir, KNOWLEDGE);
  if (!(await isDirectory(knowledgeDir))) return;
  const docsDir = join(projectDir, 'records', DOCS_FOLDER);
  await mkdir(docsDir, { recursive: true });
  const taken = new Set<string>();
  const failures: string[] = [];
  for (const name of await packNames(knowledgeDir)) {
    const target = join(docsDir, `${claimSlug(name, taken)}.md`);
    try {
      if (!(await exists(target))) await writeFileAtomic(target, await docOfPack(join(knowledgeDir, name), name));
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) throw new Error(`knowledge packs not migrated (knowledge/ left in place): ${failures.join('; ')}`);
  const aside = (await exists(join(projectDir, MIGRATED))) ? `${MIGRATED}-${Date.now()}` : MIGRATED;
  await rename(knowledgeDir, join(projectDir, aside));
}

/** Converts the project's knowledge packs to Living Docs and removes the stale `records/milestones` and `records/slices` folders. */
export async function migrateKnowledgePacksToDocs(projectDir: string): Promise<void> {
  await Promise.all(STALE_RECORD_FOLDERS.map((folder) => rm(join(projectDir, 'records', folder), { recursive: true, force: true })));
  await migratePacks(projectDir);
}
