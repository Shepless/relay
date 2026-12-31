// Living Docs: plain Markdown files in `records/docs/<slug>.md` that open with a graceful 3-field frontmatter (`title`,
// `summary`, `alwaysInclude`). A file with no or broken frontmatter is still a doc: its fields are derived from its
// text, so a hand-written or hand-edited file is never rejected.
import { recordKindOf, recordTitleOf } from '@relay-v3/contract';
import { randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertSavedRecord } from '../tools/records';

/** The folder under `records/` that holds Living Docs. */
export const DOCS_FOLDER = 'docs';

/** How much of a doc's text a summary derived from it keeps. */
const DERIVED_SUMMARY_CHARS = 160;
const SLUG_MAX_CHARS = 60;
const TITLE_MAX_CHARS = 200;
const SUMMARY_MAX_CHARS = 280;
const BODY_MAX_BYTES = 512 * 1024;
/** Room above `BODY_MAX_BYTES` for frontmatter so a max-size doc written by `saveLivingDoc` is never skipped before parsing. */
const DOC_FILE_MAX_BYTES = BODY_MAX_BYTES + 4 * 1024;
/** How many names (`slug`, `slug-2`, …) a new doc tries before giving up. */
const SLUG_TRIES = 999;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)(?:\r?\n)?/;
const FIELD = /^([A-Za-z][\w-]*):[ \t]*(.*)$/;

/** One Living Doc, read whole. `path` is relative to `records/` ("docs/architecture.md"). */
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
  return (line ?? '').slice(0, DERIVED_SUMMARY_CHARS).trim();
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

const noEntry = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Reads one Living Doc; skips files that vanished (`ENOENT`) or exceed the doc size bound. */
async function loadDoc(dir: string, name: string): Promise<LivingDoc | null> {
  const file = join(dir, name);
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > DOC_FILE_MAX_BYTES) return null;
    const doc = parseLivingDoc(`${DOCS_FOLDER}/${name}`, await readFile(file, 'utf8'));
    return Buffer.byteLength(doc.body) > BODY_MAX_BYTES ? null : doc;
  } catch (error) {
    if (noEntry(error)) return null;
    throw error;
  }
}

/** Every Living Doc under `recordsDir`, alphabetical by path; a missing folder holds none. */
export async function loadLivingDocs(recordsDir: string): Promise<LivingDoc[]> {
  const dir = join(recordsDir, DOCS_FOLDER);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (noEntry(error)) return [];
    throw error;
  });
  const names = entries
    .filter((entry) => entry.isFile() && recordKindOf(`${DOCS_FOLDER}/${entry.name}`) === 'doc')
    .map((entry) => entry.name)
    .sort();
  const docs = await Promise.all(names.map((name) => loadDoc(dir, name)));
  return docs.filter((doc): doc is LivingDoc => doc !== null);
}

/**
 * Writes `text` to `file` through a temp file in the same folder, so a reader or a crash never sees half of it. By
 * default it replaces what is there (a rename); `exclusive` links it in instead, failing with EEXIST rather than
 * replacing a file that appeared meanwhile.
 */
export async function writeFileAtomic(file: string, text: string, exclusive = false): Promise<void> {
  const temp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temp, text);
    await (exclusive ? link(temp, file) : rename(temp, file));
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  if (exclusive) await unlink(temp);
}

/** A Living Doc as it stands on disk: its fields, and the file's size and last change. */
interface LivingDocFile extends LivingDoc {
  readonly bytes: number;
  readonly mtimeMs: number;
}

const fileFacts = async (file: string): Promise<Pick<LivingDocFile, 'bytes' | 'mtimeMs'>> => {
  const { size, mtimeMs } = await stat(file);
  return { bytes: size, mtimeMs: Math.floor(mtimeMs) };
};

/** Doc `path` ("docs/x.md") whole; refused for any other path, a file that is not there, or a link leading out of `docs/`. */
export async function readLivingDoc(recordsDir: string, path: string): Promise<LivingDocFile> {
  if (recordKindOf(path) !== 'doc') throw new Error(`${path} is not a Living Doc (docs/<name>.md)`);
  await assertSavedRecord(recordsDir, path);
  const file = join(recordsDir, path);
  const [raw, facts] = await Promise.all([readFile(file, 'utf8'), fileFacts(file)]);
  return { ...parseLivingDoc(path, raw), ...facts };
}

/** What `saveLivingDoc` writes. `path` names the doc to change (or to add at); none adds one named from its title. */
interface LivingDocInput extends Pick<LivingDoc, 'title' | 'summary' | 'alwaysInclude' | 'body'> {
  readonly path?: string | undefined;
}

/**
 * Writes a Living Doc: at `path` when given (replacing what is there), else as a new `docs/<slug>.md` that never replaces
 * another (`slug-2`, `slug-3`, …). Every bound is checked before anything is written.
 */
export async function saveLivingDoc(recordsDir: string, input: LivingDocInput): Promise<LivingDocFile> {
  const title = oneLine(input.title);
  const summary = oneLine(input.summary);
  if (title === '') throw new Error('A doc needs a title');
  if (title.length > TITLE_MAX_CHARS) throw new Error(`A title is at most ${TITLE_MAX_CHARS} characters`);
  if (summary.length > SUMMARY_MAX_CHARS) throw new Error(`A summary is at most ${SUMMARY_MAX_CHARS} characters`);
  if (Buffer.byteLength(input.body) > BODY_MAX_BYTES) throw new Error(`A doc is at most ${BODY_MAX_BYTES / 1024} KB`);
  if (input.path !== undefined && recordKindOf(input.path) !== 'doc') throw new Error(`${input.path} is not a Living Doc (docs/<name>.md)`);
  const text = formatLivingDoc({ title, summary, alwaysInclude: input.alwaysInclude, body: input.body });
  await mkdir(join(recordsDir, DOCS_FOLDER), { recursive: true });
  const path = input.path ?? await addDoc(recordsDir, slugOf(title), text);
  if (input.path !== undefined) await writeFileAtomic(join(recordsDir, path), text);
  return { path, title, summary, alwaysInclude: input.alwaysInclude, body: input.body, ...await fileFacts(join(recordsDir, path)) };
}

/** Writes `text` as the first of `docs/<slug>.md`, `docs/<slug>-2.md`… not there yet, and answers its path. */
async function addDoc(recordsDir: string, slug: string, text: string): Promise<string> {
  for (let n = 1; n <= SLUG_TRIES; n++) {
    const path = `${DOCS_FOLDER}/${n === 1 ? slug : `${slug}-${n}`}.md`;
    try {
      await writeFileAtomic(join(recordsDir, path), text, true);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`There are already ${SLUG_TRIES} docs named like "${slug}"`);
}
