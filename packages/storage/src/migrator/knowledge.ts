// v2 knowledge areas carried into v3 Living Docs. A v2 area is a folder holding a `README.md` contents page (front
// matter `title`, `description`, `include`, `everyone`, then a list of files Relay rewrites below a marker) and topic
// `.md` files; a v3 Living Doc is one plain Markdown file `docs/<slug>.md` (frontmatter `title`, `summary`,
// `alwaysInclude`) holding the area's page text and then every topic file, none dropped. The v2 folder is only read.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MigrationReport } from './report';

const PACK_FILE = 'pack.md';
const README = 'README.md';
/** v2's marker above the contents list it regenerates: everything from it down is dropped. */
const CONTENTS_MARK = '<!-- Contents below are kept up to date by Relay -->';
const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const TRUE = /^(true|yes|on)$/i;
const SUMMARY_MAX = 160;
const SLUG_MAX = 60;
/** Between a page's text and each topic file, so a topic's own front matter or headings stay intact. */
const SECTION_BREAK = '\n\n---\n\n';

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

/** A Living Doc slug: lower-case ASCII words joined by `-`, at most 60 characters, `doc` when nothing is left. */
const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX).replace(/-+$/, '') || 'doc';

/** A one-line frontmatter value, JSON-quoted when a plain YAML scalar would not read back as written. */
const scalar = (value: string): string => (value === '' || /^\s|\s$|[:#"']/.test(value) ? JSON.stringify(value) : value);

/** The first line of `text` that is neither blank, a heading nor a rule, as a short plain summary; `''` when there is none. */
function summaryOf(text: string): string {
  const line = text.split(/\r?\n/).map((raw) => raw.trim()).find((raw) => raw !== '' && !/^(#|-{3,}$)/.test(raw));
  return (line ?? '').replace(/\s+/g, ' ').slice(0, SUMMARY_MAX).trim();
}

/** An area folder's top-level `.md` topic files in name order (their text), and the entries it does not carry. */
function readTopics(from: string): { topics: string[]; skipped: string[] } {
  const topics: string[] = [];
  const skipped: string[] = [];
  for (const entry of readdirSync(from, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === PACK_FILE || entry.name === README) continue;
    if (entry.isFile() && entry.name.endsWith('.md')) topics.push(readFileSync(join(from, entry.name), 'utf8'));
    else skipped.push(entry.name);
  }
  return { topics, skipped };
}

/** The area's page: `pack.md`, which wins over a README as it did when packs were folders, else `README.md`. */
function readPage(from: string): ReturnType<typeof readReadme> {
  const page = [PACK_FILE, README].find((file) => statSync(join(from, file), { throwIfNoEntry: false })?.isFile());
  return readReadme(page === undefined ? '' : readFileSync(join(from, page), 'utf8'));
}

/**
 * One v2 area as a Living Doc: the page's front matter gives `title` (else the folder name) and `everyone` (becomes
 * `alwaysInclude`); its text, minus v2's contents list, comes first, then each topic file in name order, all separated
 * by a rule. `paths`, `roles` and `verified` are not carried. Returns the doc and the entries it does not carry.
 */
function docFromArea(from: string, name: string): { text: string; skipped: string[] } {
  const { topics, skipped } = readTopics(from);
  const { meta, body } = readPage(from);
  const marked = body.indexOf(CONTENTS_MARK);
  const text = (marked >= 0 ? body.slice(0, marked) : body).trim();
  const title = (meta['title'] ?? '').replace(/\s+/g, ' ').trim() || name;
  const summary = summaryOf(text) || topics.map((topic) => summaryOf(readReadme(topic).body)).find(Boolean) || '';
  const head = ['---', `title: ${scalar(title)}`, `summary: ${scalar(summary)}`, `alwaysInclude: ${TRUE.test(meta['everyone'] ?? '')}`, '---'];
  const content = [text, ...topics.map((topic) => topic.trim())].filter(Boolean).join(SECTION_BREAK);
  return { text: `${head.join('\n')}\n\n${content}\n`, skipped };
}

/**
 * Migrates the v2 knowledge folder, the first of `sources` that is a folder, into the v3 Living Docs folder `dir`
 * (`records/docs`): one `<slug>.md` per area folder, in name order, a repeated slug suffixed `-2`, `-3`. Entries a doc
 * cannot hold are reported. Returns the number of docs written.
 */
export function migrateKnowledge(sources: readonly string[], dir: string, report: MigrationReport): number {
  const source = sources.find((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
  if (!source) return 0;
  const names = readdirSync(source, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
  if (names.length > 0) mkdirSync(dir, { recursive: true });
  const taken = new Set<string>();
  for (const name of names) {
    const { text, skipped } = docFromArea(join(source, name), name);
    const base = slugOf(name);
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base.slice(0, SLUG_MAX - String(n).length - 1)}-${n}`;
    taken.add(slug);
    writeFileSync(join(dir, `${slug}.md`), text);
    if (skipped.length > 0) report.anomalies.push(`knowledge pack ${name}: ${skipped.join(', ')} not carried (only top-level .md files are)`);
  }
  return names.length;
}
