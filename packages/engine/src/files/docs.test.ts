import { OWNER_VOICE_RULE } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { dispatchProject } from '../acp/fixture';
import { formatLivingDoc, loadLivingDocs, parseLivingDoc, saveLivingDoc, slugOf } from './docs';
import { migrateKnowledgePacksToDocs } from './migrate';
import { assemblePrompt, promptAssembler } from './prompt';

const hooks: { onStat?: ((path: string) => void) | undefined; onReadFile?: ((path: string) => void) | undefined } = {};
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      hooks.onStat?.(String(args[0]));
      return actual.stat(...args);
    },
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      hooks.onReadFile?.(String(args[0]));
      return actual.readFile(...args);
    },
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  hooks.onStat = undefined;
  hooks.onReadFile = undefined;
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
    'records/docs/vanish-stat.md': 'gone before stat',
    'records/docs/vanish-read.md': 'gone before read',
  });
  await saveLivingDoc(join(dir, 'records'), { title: 'Max', summary: 'at limit', alwaysInclude: false, body: 'z'.repeat(512 * 1024) });
  hooks.onStat = (path) => { if (path.endsWith('vanish-stat.md')) rmSync(path, { force: true }); };
  hooks.onReadFile = (path) => { if (path.endsWith('vanish-read.md')) rmSync(path, { force: true }); };
  expect((await docsOf(dir)).map((doc) => doc.path)).toEqual(['docs/max.md', 'docs/ok.md']);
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

const doc = (name: string, alwaysInclude: boolean, body: string) =>
  parseLivingDoc(`docs/${name}.md`, formatLivingDoc({ title: name.toUpperCase(), summary: `${name} summary`, alwaysInclude, body }));
const sources = { instructions: ' You are the Coder. ', globalRules: ' G ', projectRules: ' P ', recordsDir: '/r' };

test('the prompt is rules, then always-included docs alphabetically, then a one-line index of the rest, then the task, with a head that never changes between tasks', () => {
  const docs = [doc('zeta', true, 'Zeta body.'), doc('alpha', true, 'Alpha body.'), doc('beta', false, 'Beta body.')];
  const first = assemblePrompt({ ...sources, docs, task: 'Build one' });
  const order = ['You are the Coder.', '# Rules for every project\n\nG', '# Rules for this project\n\nP', '## Doc: ALPHA (docs/alpha.md)\n\nAlpha body.',
    '## Doc: ZETA (docs/zeta.md)', '# Project docs (read from `/r/` when relevant)\n\n- docs/beta.md — beta summary', OWNER_VOICE_RULE, '# Task\n\nBuild one'].map((part) => first.text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  expect(first.text).not.toContain('Beta body.');
  expect(first.text.split(OWNER_VOICE_RULE)).toHaveLength(2);
  expect(first.text).toContain(`${OWNER_VOICE_RULE}\n\n# Task`);

  const second = assemblePrompt({ ...sources, docs: [...docs].reverse(), task: 'Build two' });
  const head = (text: string) => text.slice(0, text.indexOf('# Task'));
  expect(head(second.text)).toBe(head(first.text));
  expect(assemblePrompt({ ...sources, docs: [], task: 'T' }).text).toBe('You are the Coder.\n\n# Rules for every project\n\nG\n\n# Rules for this project\n\nP\n\n' + `${OWNER_VOICE_RULE}\n\n# Task\n\nT`);
});

test('a doc that does not fit the token budget is only indexed, and a later smaller one may still go in whole', () => {
  const docs = [doc('a', true, 'x'.repeat(400)), doc('b', true, 'y'.repeat(4_000)), doc('c', true, 'z'.repeat(400))];
  const prompt = assemblePrompt({ ...sources, docs, task: 'T', docBudgetTokens: 250 });
  expect(prompt.included.map((d) => d.path)).toEqual(['docs/a.md', 'docs/c.md']);
  expect(prompt.text).toContain('- docs/b.md — b summary');
  expect(prompt.text).not.toContain('y'.repeat(10));
});

test('an agent\'s prompt carries both sets of rules and the docs, and each doc version given whole is recorded once against its session', async () => {
  const dir = projectDir();
  write(dir, { 'records/docs/house.md': formatLivingDoc({ title: 'House', summary: 'h', alwaysInclude: true, body: 'House notes.' }),
    'records/docs/web.md': formatLivingDoc({ title: 'Web', summary: 'Web guide.', alwaysInclude: false, body: 'Web notes.' }) });
  const conn = dispatchProject();
  const assemble = promptAssembler(conn, { recordsDir: join(dir, 'records'), globalRules: async () => '- Be plain.', projectRules: async () => '- v3 only.', now: () => 7 });
  const prompt = () => assemble({ sessionId: 'lead', instructions: 'You are the Coder.', task: 'Build it.' });
  const delivered = () => conn.prepare('SELECT pack_name AS pack, pack_hash AS hash FROM knowledge_deliveries WHERE session_id = ? ORDER BY pack, hash').all('lead');

  const text = await prompt();
  expect(['You are the Coder.', '- Be plain.', '- v3 only.', 'House notes.', '- docs/web.md — Web guide.', 'Build it.'].map((part) => text.indexOf(part)))
    .toSatisfy((at: number[]) => at.every((position, index) => position >= 0 && position > (at[index - 1] ?? -1)));
  expect(delivered()).toEqual([{ pack: 'docs/house.md', hash: sha('House notes.') }]);

  // The same doc again is not recorded twice; a changed doc is a new version.
  write(dir, { 'records/docs/house.md': formatLivingDoc({ title: 'House', summary: 'h', alwaysInclude: true, body: 'House notes, revised.' }) });
  await prompt();
  expect(delivered()).toHaveLength(2);
});
