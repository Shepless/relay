// Living Docs: plain Markdown files in `records/docs/<slug>.md` that open with a graceful 3-field frontmatter (`title`,
// `summary`, `alwaysInclude`). A file with no or broken frontmatter is still a doc: its fields are derived from its
// text, so a hand-written or hand-edited file is never rejected.
import { recordKindOf, recordTitleOf } from '@relay-v3/contract';
import { createHash, randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, opendir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** The folder under `records/` that holds Living Docs. */
export const DOCS_FOLDER = 'docs';

/** How much of a doc's text a summary derived from it keeps. */
const DERIVED_SUMMARY_CHARS = 160;
const SLUG_MAX_CHARS = 60;
const TITLE_MAX_CHARS = 200;
const SUMMARY_MAX_CHARS = 280;
const BODY_MAX_BYTES = 512 * 1024;
/** Room above `BODY_MAX_BYTES` for frontmatter so a max-size doc written by `saveLivingDoc` is never skipped before parsing. */
const FRONTMATTER_MAX_BYTES = 4 * 1024;
const DOC_FILE_MAX_BYTES = BODY_MAX_BYTES + FRONTMATTER_MAX_BYTES;
const READ_BATCH = 4;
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

async function docFolder(recordsDir: string) {
  const dir = join(recordsDir, DOCS_FOLDER);
  try {
    if (!(await lstat(recordsDir)).isDirectory()) return null;
    const info = await lstat(dir, { bigint: true });
    return info.isDirectory() ? { dir, info } : null;
  } catch (error) {
    if (noEntry(error)) return null;
    throw error;
  }
}

type Folder = NonNullable<Awaited<ReturnType<typeof docFolder>>>;

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Never follow a link or let a growing file extend the read. Verify the name and handle around the read. */
async function readVerifiedContent(folder: Folder, file: string, info: BigIntStats) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const unchanged = (value: BigIntStats) => value.isFile() && sameFile(info, value)
      && info.size === value.size && info.ctimeNs === value.ctimeNs && info.mtimeNs === value.mtimeNs;
    const inFolder = async () => sameFile(folder.info, await lstat(folder.dir, { bigint: true }));
    if (!unchanged(await handle.stat({ bigint: true })) || !await inFolder()) return null;
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(info.size) || !unchanged(await handle.stat({ bigint: true }))
      || !unchanged(await lstat(file, { bigint: true })) || !await inFolder()) return null;
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function loadDoc(folder: Folder, path: string) {
  const file = join(folder.dir, basename(path));
  try {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > DOC_FILE_MAX_BYTES) return null;
    const content = await readVerifiedContent(folder, file, info);
    if (!content) return null;
    const raw = content.toString('utf8');
    const doc = parseLivingDoc(path, raw);
    const head = raw.slice(0, raw.length - doc.body.length);
    if (Buffer.byteLength(doc.body) > BODY_MAX_BYTES || Buffer.byteLength(head) > FRONTMATTER_MAX_BYTES) return null;
    return { doc, content, mtimeMs: Number(info.mtimeMs) };
  } catch (error) {
    if (noEntry(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return null;
    throw error;
  }
}

async function* docBatches(recordsDir: string) {
  const folder = await docFolder(recordsDir);
  if (!folder) return;
  const paths: string[] = [];
  const read = async () => (await Promise.all(paths.splice(0).map(path => loadDoc(folder, path))))
    .filter(entry => entry !== null);
  for await (const entry of await opendir(folder.dir)) {
    const path = `${DOCS_FOLDER}/${entry.name}`;
    if (!entry.isFile() || recordKindOf(path) !== 'doc') continue;
    paths.push(path);
    if (paths.length === READ_BATCH) yield await read();
  }
  if (paths.length) yield await read();
}

const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** Every Living Doc under `recordsDir`, alphabetical by path; a missing folder holds none. */
export async function loadLivingDocs(recordsDir: string): Promise<LivingDoc[]> {
  const docs: LivingDoc[] = [];
  for await (const batch of docBatches(recordsDir)) {
    for (const { doc } of batch) docs.push(doc);
  }
  return docs.sort(byPath);
}

type DocHash = { readonly path: string; readonly hash: string };
type DocBatch = readonly (LivingDoc & DocHash)[];

/** Await each page before reading more bodies. Only path/hash pairs survive for the ordered digest. */
export async function readLivingDocsSnapshot(recordsDir: string, visit?: (batch: DocBatch) => Promise<void> | void) {
  const entries: DocHash[] = [];
  for await (const batch of docBatches(recordsDir)) {
    if (!batch.length) continue;
    const docs = batch.map(({ doc, content }) => {
      const hash = createHash('sha256').update(content).digest('hex');
      entries.push({ path: doc.path, hash });
      return { ...doc, hash };
    });
    await visit?.(docs);
  }
  const digest = createHash('sha256');
  for (const { path, hash } of entries.sort(byPath)) digest.update(JSON.stringify([path, hash]));
  return { entries, digest: digest.digest('hex') };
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
  const folder = await docFolder(recordsDir);
  const loaded = folder && await loadDoc(folder, path);
  if (!loaded) throw new Error(`no saved record at ${path}`);
  return { ...loaded.doc, bytes: loaded.content.length, mtimeMs: loaded.mtimeMs };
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
