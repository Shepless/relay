// Living Docs: plain Markdown files in `records/docs/<slug>.md` that open with a graceful 3-field frontmatter (`title`,
// `summary`, `alwaysInclude`). A file with no or broken frontmatter is still a doc: its fields are derived from its
// text, so a hand-written or hand-edited file is never rejected.
import { recordTitleOf } from '@relay-v3/contract';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The folder under `records/` that holds Living Docs. */
export const DOCS_FOLDER = 'docs';

const SUMMARY_MAX_CHARS = 160;
const SLUG_MAX_CHARS = 60;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)(?:\r?\n)?/;
const FIELD = /^([A-Za-z][\w-]*):[ \t]*(.*)$/;

/** One Living Doc, read whole. `path` is relative to `records/` ("docs/house-rules.md"). */
export interface LivingDoc {
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly alwaysInclude: boolean;
  readonly body: string;
}

/** A file name stem for `title`: lowercase ASCII words joined by dashes, `doc` when it has none. */
export const slugOf = (title: string): string =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX_CHARS).replace(/-+$/, '') || 'doc';

/** A scalar without its quotes: `"..."` is JSON (as `formatLivingDoc` writes it), `'...'` is plain. */
function unquote(value: string): string {
  const text = value.trim();
  if (text.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'string') return parsed;
    } catch { /* not JSON after all: read it as written */ }
  }
  return text.replace(/^(["'])(.*)\1$/, '$2');
}

/** A text's frontmatter fields (`key: value` lines only; list items and unreadable lines are ignored) and the text after it. */
export function frontmatterOf(raw: string): { readonly fields: ReadonlyMap<string, string>; readonly body: string } {
  const head = FRONTMATTER.exec(raw);
  const fields = new Map<string, string>();
  if (!head) return { fields, body: raw };
  for (const line of (head[1] ?? '').split(/\r?\n/)) {
    const [, key, value] = FIELD.exec(line) ?? [];
    if (key !== undefined && value !== undefined) fields.set(key, unquote(value));
  }
  return { fields, body: raw.slice(head[0].length) };
}

/** The first line of `text` that is neither blank nor a heading, as one short summary. */
export function summaryOf(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '' && !part.startsWith('#'));
  return (line ?? '').slice(0, SUMMARY_MAX_CHARS).trim();
}

const headingOf = (body: string): string | undefined => /^#[ \t]+(.+?)[ \t]*$/m.exec(body)?.[1];

/** Reads a doc at `path`; never throws: whatever frontmatter is missing is derived from the text. */
export function parseLivingDoc(path: string, raw: string): LivingDoc {
  const { fields, body } = frontmatterOf(raw);
  return {
    path,
    title: fields.get('title')?.trim() || headingOf(body) || recordTitleOf(path),
    summary: fields.get('summary')?.trim() ?? summaryOf(body),
    alwaysInclude: fields.get('alwaysInclude') === 'true',
    body,
  };
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** Quoted (as JSON, so it reads back exactly) only when plain YAML would not. */
const scalar = (text: string): string => (/^[\s"'\-?!&*|>%@`]|[:#]|\s$/.test(text) ? JSON.stringify(text) : text);

/** A doc's file text: the 3-field frontmatter, a blank line, then `body`. */
export function formatLivingDoc(doc: Pick<LivingDoc, 'title' | 'summary' | 'alwaysInclude' | 'body'>): string {
  return `---\ntitle: ${scalar(oneLine(doc.title))}\nsummary: ${scalar(oneLine(doc.summary))}\nalwaysInclude: ${doc.alwaysInclude}\n---\n\n${doc.body}`;
}

/** Every Living Doc under `recordsDir`, alphabetical by path; a missing folder holds none. */
export function loadLivingDocs(recordsDir: string): LivingDoc[] {
  const dir = join(recordsDir, DOCS_FOLDER);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()
    .map((name) => parseLivingDoc(`${DOCS_FOLDER}/${name}`, readFileSync(join(dir, name), 'utf8')));
}

/** Writes `text` to `file` through a temp file in the same folder and a rename, so a reader or a crash never sees half of it. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}
