// v2 knowledge areas carried into v3 knowledge packs. A v2 area is a folder holding a `README.md` contents page (front
// matter `title`, `description`, `include`, `everyone`, then a list of files Relay rewrites below a marker) and topic
// `.md` files; a v3 pack is the same folder with a `pack.md` (frontmatter `title`, `paths`, `roles`, `everyone`,
// `verified`) in place of the README. The v2 folder is only read.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { MigrationReport } from './report';

const PACK_FILE = 'pack.md';
const README = 'README.md';
/** v2's marker above the contents list it regenerates: everything from it down is dropped. */
const CONTENTS_MARK = '<!-- Contents below are kept up to date by Relay -->';
const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const TRUE = /^(true|yes|on)$/i;

/** A scalar as v2 read it: a JSON-escaped `"..."`, or one without its surrounding quotes. */
function unquote(raw: string): string {
  const value = raw.trim();
  if (/^".*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      // not JSON-escaped: only the quotes go, as v2 did
    }
  }
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

/** `[a, b]` (or `a, b`) as a list, as v2 read it. */
const listOf = (value: string | undefined): string[] =>
  (value ?? '').replace(/^\[|\]$/g, '').split(',').map((item) => item.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);

/** A README's front matter keyed in lower case, and the text after it, as v2 read them. */
function readReadme(text: string): { meta: Record<string, string>; body: string } {
  const head = FRONT_MATTER.exec(text);
  if (!head) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of (head[1] ?? '').split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (field) meta[(field[1] ?? '').toLowerCase()] = unquote(field[2] ?? '');
  }
  return { meta, body: text.slice(head[0].length) };
}

/** v2 `include` entries as v3 repository paths (a plain path is that file or folder); ones outside the project are reported. */
function pathsOf(name: string, include: readonly string[], report: MigrationReport): string[] {
  const paths: string[] = [];
  for (const entry of include) {
    const path = entry.replace(/^\.\//, '').replace(/\/+$/, '');
    if (isAbsolute(path) || path.startsWith('~') || path.split('/').includes('..')) {
      report.anomalies.push(`knowledge pack ${name}: include "${entry}" lies outside the project, dropped`);
    } else if (path !== '') paths.push(path);
  }
  return paths;
}

/** A front matter's commit id, under `verified` or `verified_at_commit`; a date or anything else is not one. */
function commitOf(meta: Readonly<Record<string, string>>): string | undefined {
  return [meta['verified'], meta['verified_at_commit']].find((value) => value !== undefined && COMMIT.test(value));
}

/**
 * A v2 README as a v3 `pack.md`: `include` becomes `paths`; a pack for no paths and not everyone's goes to Lead; only a
 * commit id is kept as `verified`, the README's or else `topicCommit()`; the description stays in the body v2 wrote it
 * into; the contents list is dropped.
 */
function packFromReadme(name: string, readme: string, topicCommit: () => string | undefined, report: MigrationReport): string {
  const { meta, body } = readReadme(readme);
  const paths = pathsOf(name, listOf(meta['include']), report);
  const everyone = TRUE.test(meta['everyone'] ?? '');
  const verified = commitOf(meta) ?? topicCommit();
  const title = (meta['title'] ?? '').replace(/\s+/g, ' ').trim() || name;
  const head = [`title: ${title}`];
  if (paths.length > 0) head.push(`paths: [${paths.join(', ')}]`);
  if (everyone) head.push('everyone: true');
  else if (paths.length === 0) head.push('roles: [lead]');
  if (verified !== undefined) head.push(`verified: ${verified}`);
  const marked = body.indexOf(CONTENTS_MARK);
  const text = (marked >= 0 ? body.slice(0, marked) : body).trim();
  return ['---', ...head, '---', ...(text ? [text] : [])].join('\n') + '\n';
}

/** Migrates one v2 area folder into the v3 pack folder `to`; returns the v2 entries it does not carry. */
function migratePack(from: string, to: string, name: string, report: MigrationReport): string[] {
  mkdirSync(to, { recursive: true });
  const entries = readdirSync(from, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  const topics: string[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    if (entry.name === PACK_FILE || entry.name === README) continue;
    if (entry.isFile() && entry.name.endsWith('.md')) topics.push(entry.name);
    else skipped.push(entry.name);
  }
  for (const topic of topics) copyFileSync(join(from, topic), join(to, topic));
  if (existsSync(join(from, PACK_FILE))) copyFileSync(join(from, PACK_FILE), join(to, PACK_FILE));
  else {
    const readme = existsSync(join(from, README)) ? readFileSync(join(from, README), 'utf8') : '';
    // The first topic, in name order, whose front matter holds a commit id; read only when the README has none.
    const topicCommit = (): string | undefined => {
      for (const topic of topics) {
        const commit = commitOf(readReadme(readFileSync(join(from, topic), 'utf8')).meta);
        if (commit !== undefined) return commit;
      }
      return undefined;
    };
    writeFileSync(join(to, PACK_FILE), packFromReadme(name, readme, topicCommit, report));
  }
  return skipped;
}

/**
 * Migrates the v2 knowledge folder, the first of `sources` that is a folder, into the v3 knowledge folder `dir`: one pack per
 * area folder, by name, with its `pack.md` and top-level `.md` files. Entries a pack cannot hold are reported. Returns
 * the number of packs written.
 */
export function migrateKnowledge(sources: readonly string[], dir: string, report: MigrationReport): number {
  const source = sources.find((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
  if (!source) return 0;
  const names = readdirSync(source, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const skipped = migratePack(join(source, name), join(dir, name), name, report);
    if (skipped.length > 0) report.anomalies.push(`knowledge pack ${name}: ${skipped.join(', ')} not carried (only top-level .md files are)`);
  }
  return names.length;
}
