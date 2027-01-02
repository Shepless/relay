import { EngineeringStandardsStore, OwnersStore } from '@relay-v3/storage';
import { GUIDE_INDEX } from '../../src/guardrails/guides';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { dispatchProject } from '../_helpers/acp';
import { formatLivingDoc, loadLivingDocs, parseLivingDoc, readLivingDocsSnapshot, saveLivingDoc, slugOf } from '../../src/files/docs';
import { migrateKnowledgePacksToDocs } from '../../src/files/migrate';
import { promptAssembler } from '../../src/files/prompt';

const hooks: { onStat?: ((path: string) => void) | undefined; onOpen?: ((path: string) => void) | undefined } = {};
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) => {
      hooks.onStat?.(String(args[0]));
      return actual.lstat(...args);
    },
    open: (...args: Parameters<typeof actual.open>) => {
      hooks.onOpen?.(String(args[0]));
      return actual.open(...args);
    },
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  hooks.onStat = undefined;
  hooks.onOpen = undefined;
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

/** A project folder, removed after the test. */
function projectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-docs-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes `files` (path relative to `dir` to text), creating folders. */
function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const docsOf = (dir: string) => loadLivingDocs(join(dir, 'records'));

test('a doc reads back exactly as written, awkward one-line fields included, and slugs are plain ASCII words', () => {
  const doc = { title: 'Rules: "the" #1 — ünï', summary: '- starts with a dash, has: a colon', alwaysInclude: true, body: '# Heading\n\nText with --- inside.\n' };
  expect(parseLivingDoc('docs/x.md', formatLivingDoc(doc))).toEqual({ path: 'docs/x.md', ...doc });
  expect(parseLivingDoc('docs/x.md', formatLivingDoc({ ...doc, title: 'Two\nlines', summary: '' }))).toMatchObject({ title: 'Two lines', summary: '' });
  expect(['Relay v3 architecture', '  --Ünï--  ', '', 'a'.repeat(100) + '-b'].map(slugOf)).toEqual(['relay-v3-architecture', 'n', 'doc', 'a'.repeat(60)]);
});

test('a doc with no, partial or unreadable frontmatter is still a doc: its fields come from its text, unknown keys and CRLF are fine', () => {
  expect(parseLivingDoc('docs/house-rules.md', '# Our house\n\nBe kind.\nAlways.\n'))
    .toEqual({ path: 'docs/house-rules.md', title: 'Our house', summary: 'Be kind.', alwaysInclude: false, body: '# Our house\n\nBe kind.\nAlways.\n' });
  expect(parseLivingDoc('docs/house-rules.md', 'Just text.')).toMatchObject({ title: 'House rules', summary: 'Just text.' });
  expect(parseLivingDoc('docs/a.md', '---\r\ntitle: "Broken\r\nowner: me\r\nalwaysInclude: true\r\n---\r\n\r\nBody.\r\n'))
    .toEqual({ path: 'docs/a.md', title: '"Broken', summary: 'Body.', alwaysInclude: true, body: 'Body.\r\n' });
  expect(parseLivingDoc('docs/b.md', '---\nalwaysInclude: yes\n---\nBody.')).toMatchObject({ alwaysInclude: false, body: 'Body.' });
});

test('loading reads only valid doc files of the docs folder, alphabetically, and none from a missing folder', async () => {
  const dir = projectDir();
  expect(await docsOf(dir)).toEqual([]);
  write(dir, {
    'records/docs/b.md': 'B',
    'records/docs/a.md': 'A',
    'records/docs/.draft.md': 'hidden',
    [`records/docs/${'x'.repeat(198)}.md`]: 'too long',
    'records/docs/a.md.tmp.1.ff': 'half',
    'records/docs/notes.txt': 'no',
    'records/docs/sub.md/nested.md': 'dir',
    'records/reports/r.md': 'no',
  });
  expect((await docsOf(dir)).map((doc) => doc.path)).toEqual(['docs/a.md', 'docs/b.md']);
});

test('loading skips oversized files and tolerates ENOENT races without throwing', async () => {
  const dir = projectDir();
  write(dir, {
    'records/docs/ok.md': 'OK',
    'records/docs/huge.md': 'x'.repeat(600 * 1024),
    'records/docs/over-body.md': 'y'.repeat(512 * 1024 + 1),
    'records/docs/over-head.md': '---\n' + 'x'.repeat(4096 - 8) + '\n---\nshort',
    'records/docs/limit.md': '---\n' + 'x'.repeat(4096 - 9) + '\n---\n' + 'z'.repeat(512 * 1024),
    'records/docs/vanish-stat.md': 'gone before stat',
    'records/docs/vanish-read.md': 'gone before read',
  });
  await saveLivingDoc(join(dir, 'records'), { title: 'Max', summary: 'at limit', alwaysInclude: false, body: 'z'.repeat(512 * 1024) });
  hooks.onStat = (path) => { if (path.endsWith('vanish-stat.md')) rmSync(path, { force: true }); };
  hooks.onOpen = (path) => { if (path.endsWith('vanish-read.md')) rmSync(path, { force: true }); };
  expect((await docsOf(dir)).map((doc) => doc.path)).toEqual(['docs/limit.md', 'docs/max.md', 'docs/ok.md']);
});

test('snapshots page every doc and hash the exact bytes, including equal-size frontmatter edits', async () => {
  const dir = projectDir();
  const raw = '---\r\ntitle: Old\r\n---\r\nBody';
  write(dir, { 'docs/z.md': raw, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`docs/${i}.md`, 'Text'])) });
  const pages: number[] = [];
  const first = await readLivingDocsSnapshot(dir, batch => {
    pages.push(batch.length);
    for (const doc of batch) expect(doc.alwaysInclude).toBe(false);
  });
  expect(pages).toEqual([4, 4, 1]);
  expect(first.entries.at(-1)).toEqual({ path: 'docs/z.md', hash: sha(raw) });
  expect(await readLivingDocsSnapshot(dir)).toEqual(first);
  write(dir, { 'docs/z.md': raw.replace('Old', 'New') });
  expect((await readLivingDocsSnapshot(dir)).digest).not.toBe(first.digest);
});

test('the reader excludes linked files, linked folders and same-size replacements during open', async () => {
  const dir = projectDir();
  write(dir, { 'private.md': 'secret', 'docs/swap.md': 'before' });
  symlinkSync(join(dir, 'private.md'), join(dir, 'docs/link.md'));
  linkSync(join(dir, 'private.md'), join(dir, 'docs/hard.md'));
  hooks.onOpen = path => {
    if (path.endsWith('swap.md')) {
      writeFileSync(path + '.tmp', 'second');
      renameSync(path + '.tmp', path);
    }
  };
  expect((await readLivingDocsSnapshot(dir)).entries).toEqual([]);
  const other = projectDir();
  symlinkSync(dir, join(other, 'docs'), 'junction');
  expect((await readLivingDocsSnapshot(other)).entries).toEqual([]);
});

/** The shipped packs' shape: a `pack.md` with list frontmatter, plus topic files. */
const PACKS = {
  'knowledge/v3-architecture/pack.md': '---\ntitle: Architecture\neveryone: true\npaths:\n  - "**/*.ts"\nverified: abc1234\n---\n# Architecture\n\nLocked roles.\n',
  'knowledge/v3-architecture/b-storage.md': '\n## Storage\n\nSTRICT tables.\n\n',
  'knowledge/v3-architecture/a-runtime.md': '## Runtime\n\nFour roles.\n',
  'knowledge/V3 Frontend/pack.md': '---\ntitle: Frontend\nroles: [coder]\n---\n',
  'knowledge/V3 Frontend/shell.md': '# Shell\n\nPrimitives and tokens.\n',
  'knowledge/.hidden/pack.md': '---\ntitle: Hidden\n---\nNo.',
};

test('startup moves every pack, all its text and its everyone flag, into docs, sets knowledge aside once and removes the stale roadmap folders', async () => {
  const dir = projectDir();
  write(dir, { ...PACKS, 'records/milestones/m1.md': 'old', 'records/slices/s1.md': 'old', 'records/reports/keep.md': 'kept' });
  await migrateKnowledgePacksToDocs(dir);

  const docs = await docsOf(dir);
  expect(docs.map(({ path, title, summary, alwaysInclude }) => ({ path, title, summary, alwaysInclude }))).toEqual([
    { path: 'docs/v3-architecture.md', title: 'Architecture', summary: 'Locked roles.', alwaysInclude: true },
    { path: 'docs/v3-frontend.md', title: 'Frontend', summary: 'Primitives and tokens.', alwaysInclude: false },
  ]);
  // Not a byte of any file's text is lost: the pack.md body, then each topic file alphabetically.
  expect(docs[0]?.body).toBe('# Architecture\n\nLocked roles.\n\n---\n\n## Runtime\n\nFour roles.\n\n---\n\n## Storage\n\nSTRICT tables.');
  expect(docs[1]?.body).toBe('# Shell\n\nPrimitives and tokens.');

  expect(existsSync(join(dir, 'knowledge'))).toBe(false);
  expect(readFileSync(join(dir, 'knowledge.migrated', 'v3-architecture', 'b-storage.md'), 'utf8')).toBe('\n## Storage\n\nSTRICT tables.\n\n');
  expect(existsSync(join(dir, 'records', 'milestones')) || existsSync(join(dir, 'records', 'slices'))).toBe(false);
  expect(readFileSync(join(dir, 'records', 'reports', 'keep.md'), 'utf8')).toBe('kept');
  expect(readdirSync(join(dir, 'records', 'docs')).sort()).toEqual(['v3-architecture.md', 'v3-frontend.md']);

  // A second start has nothing to do, and an edited doc is never overwritten.
  write(dir, { 'records/docs/v3-frontend.md': 'My edit.' });
  await migrateKnowledgePacksToDocs(dir);
  expect((await docsOf(dir)).map((doc) => doc.body)).toEqual([docs[0]?.body, 'My edit.']);
});

test('a doc already on disk is kept and its pack still set aside; packs that share a slug get their own docs; a stale knowledge.migrated is not replaced', async () => {
  const dir = projectDir();
  write(dir, {
    'knowledge/Same Name/pack.md': '---\ntitle: One\n---\nOne.', 'knowledge/same-name/pack.md': '---\ntitle: Two\n---\nTwo.',
    'records/docs/same-name.md': 'Mine.', 'knowledge.migrated/old.md': 'older',
  });
  await migrateKnowledgePacksToDocs(dir);
  expect((await docsOf(dir)).map((doc) => [doc.path, doc.body])).toEqual([['docs/same-name-2.md', 'Two.'], ['docs/same-name.md', 'Mine.']]);
  expect(readFileSync(join(dir, 'knowledge.migrated', 'old.md'), 'utf8')).toBe('older');
  expect(readdirSync(dir).filter((name) => name.startsWith('knowledge.migrated-'))).toHaveLength(1);
});

test('a pack that cannot be read leaves knowledge in place, the others converted, and is tried again next start', async () => {
  const dir = projectDir();
  write(dir, { 'knowledge/good/pack.md': '---\ntitle: Good\n---\nGood.', 'knowledge/bad/pack.md/x': '' });
  await expect(migrateKnowledgePacksToDocs(dir)).rejects.toThrow('knowledge packs not migrated (knowledge/ left in place): bad:');
  expect(existsSync(join(dir, 'knowledge', 'bad'))).toBe(true);
  expect((await docsOf(dir)).map((doc) => doc.path)).toEqual(['docs/good.md']);
  rmSync(join(dir, 'knowledge', 'bad'), { recursive: true });
  await migrateKnowledgePacksToDocs(dir);
  expect(existsSync(join(dir, 'knowledge.migrated', 'good'))).toBe(true);
});

test('an agent\'s prompt carries both standards scopes, only the guide index, owners and docs, and each doc version given whole is recorded once against its session', async () => {
  const dir = projectDir();
  write(dir, { 'records/docs/house.md': formatLivingDoc({ title: 'House', summary: 'h', alwaysInclude: true, body: 'House notes.' }),
    'records/docs/web.md': formatLivingDoc({ title: 'Web', summary: 'Web guide.', alwaysInclude: false, body: 'Web notes.' }) });
  const conn = dispatchProject();
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: 'v3 only.', dont: 'Support v2.' }]);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], new Map([['io', new Map([['read(', 1]])]]));
  const assemble = promptAssembler(conn, { recordsDir: join(dir, 'records'), readHost: async () => ({ rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] }), now: () => 7 });
  const input = { sessionId: 'lead', instructions: 'You are the Coder.', task: 'Build it.' };
  const delivered = () => conn.prepare('SELECT pack_name AS pack, pack_hash AS hash FROM knowledge_deliveries WHERE session_id = ? ORDER BY pack, hash').all('lead');

  let record: (() => void) | undefined;
  const text = await assemble({ ...input,
    onAssembled: labels => expect(labels).toEqual(['Engineering standards', 'Practice guides (read when relevant)', 'Subsystem Owner List', 'docs/house.md']),
    onRecord: save => { record = save; } });
  expect(delivered()).toEqual([]);
  record?.();
  expect(text.split('## Doc:')[0]).toBe([
    input.instructions,
    '# Engineering standards',
    '| Do | Don’t |\n| --- | --- |\n| Be plain. | Use jargon. |\n| v3 only. | Support v2. |',
    '# Practice guides (read when relevant)',
    GUIDE_INDEX,
    '# Subsystem Owner List',
    '- `Read files` — `src/io/`',
    '',
  ].join('\n\n'));
  expect(text).toMatch(/House notes\.[\s\S]*- docs\/web.md — Web guide\.[\s\S]*Build it\./);
  expect(delivered()).toEqual([{ pack: 'docs/house.md', hash: sha('House notes.') }]);

  await assemble(input);
  expect(delivered()).toHaveLength(1);
  write(dir, { 'records/docs/house.md': formatLivingDoc({ title: 'House', summary: 'h', alwaysInclude: true, body: 'House notes, revised.' }) });
  await assemble(input);
  expect(delivered()).toHaveLength(2);
});
