import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateV2ToV3 } from '@relay-v3/storage';
import { V2_FOUNDATION_DESCRIPTION, V2_PACKS, writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { commit, tempRepo } from '../git/fixture';
import { testProject, workflow } from '../pipeline/fixture';
import { assemblePrompt, checkPacks, KnowledgeProposals, loadPacks, matchPacks, planRefresh } from '../index';
import type { KnowledgePack } from './packs';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A repository whose `knowledge/` folder holds `packs` (folder name to `pack.md` head lines and body), lines ending `eol`. */
function repoWithPacks(packs: Record<string, { head: string[]; body: string; extra?: Record<string, string> }>, eol = '\n'): string {
  const { repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  for (const [name, pack] of Object.entries(packs)) {
    mkdirSync(join(repo, 'knowledge', name), { recursive: true });
    writeFileSync(join(repo, 'knowledge', name, 'pack.md'), ['---', ...pack.head, '---', pack.body, ''].join(eol));
    for (const [file, text] of Object.entries(pack.extra ?? {})) writeFileSync(join(repo, 'knowledge', name, file), text);
  }
  return repo;
}

test('packs are matched only by their frontmatter (everyone, roles, paths against lanes), given alphabetically within the token cap, and the prompt head is cache-stable', () => {
  const repo = repoWithPacks({
    zeta: { head: ['title: Engine', 'paths:', '  - relay-v3/packages/engine/src/**'], body: 'Engine notes.', extra: { 'b.md': 'Second.', 'a.md': 'First.' } },
    alpha: { head: ['title: Storage', 'paths: [relay-v3/packages/storage/src/**]'], body: 'Storage notes.' },
    big: { head: ['title: Huge', 'roles: [coder]'], body: 'x'.repeat(40_000) },
    house: { head: ['title: House', 'everyone: true'], body: 'House notes.' },
    web: { head: ['title: Web', 'paths: [relay-v3/packages/web/**]'], body: 'Web notes.' },
    broken: { head: ['paths: [src/**]'], body: 'No title.' },
  });
  const { packs, invalid } = loadPacks(join(repo, 'knowledge'));
  expect(invalid).toEqual([{ name: 'broken', problems: ['title is missing'] }]);
  expect(packs.find((pack) => pack.name === 'zeta')?.text).toBe('Engine notes.\n\nFirst.\n\nSecond.');

  const matched = matchPacks(packs, { lanes: ['relay-v3/packages/engine/src/knowledge/**', 'relay-v3/packages/storage/src/index.ts'], role: 'coder' });
  expect(matched.map((pack) => pack.name)).toEqual(['alpha', 'big', 'house', 'zeta']);
  // Roles ignore case and surrounding space; a pack whose frontmatter names neither the role nor a lane is never given.
  const byRole = matchPacks(packs, { lanes: ['relay-v3/packages/storage/src/index.ts'], role: ' Coder ' });
  expect(byRole.map((pack) => pack.name)).toEqual(['alpha', 'big', 'house']);

  const prompt = (task: string) => assemblePrompt({ role: 'You are the Coder.', globalRules: 'G', projectRules: 'P', packs, matched, task });
  const first = prompt('Build slice one');
  expect(first.included).toEqual(['alpha', 'house', 'zeta']);
  expect(first.overBudget).toEqual(['big']);
  const order = ['You are the Coder.', 'Rules for every project', 'Rules for this project', 'Knowledge: alpha', 'Knowledge: house',
    'Knowledge: zeta', '- big: Huge\n- web: Web', '# Task'].map((part) => first.text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);

  const second = prompt('Build slice two');
  const head = (text: string) => text.slice(0, text.indexOf('# Task'));
  expect(head(second.text)).toBe(head(first.text));
});

test('check finds stale packs from git alone, and refresh runs only when asked, on the research investigate models', async () => {
  const repo = repoWithPacks({
    engine: { head: ['title: Engine', 'paths: [src/engine/**]', 'verified: PLACEHOLDER'], body: 'E' },
    storage: { head: ['title: Storage', 'paths: [src/storage/**]', 'verified: PLACEHOLDER'], body: 'S' },
    folder: { head: ['title: Folder', 'paths: [src/engine]', 'verified: "PLACEHOLDER"'], body: 'F' },
    rebased: { head: ['title: Gone', 'paths: [src/engine/**]', 'verified: deadbeef1234567'], body: 'R' },
    unverified: { head: ['title: New', 'paths: [src/new/**]'], body: 'N' },
  });
  const base = commit(repo, { 'src/engine/a.ts': '1', 'src/storage/b.ts': '1' }, 'base');
  for (const name of ['engine', 'folder', 'storage']) {
    const file = join(repo, 'knowledge', name, 'pack.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace('PLACEHOLDER', base));
  }
  commit(repo, { 'src/engine/a.ts': '2', 'src/engine/é.ts': '1' }, 'engine changes');
  const { packs } = loadPacks(join(repo, 'knowledge'));

  expect(await checkPacks(repo, packs)).toEqual([
    { pack: 'engine', standing: 'stale', changed: ['src/engine/a.ts', 'src/engine/é.ts'] },
    { pack: 'folder', standing: 'stale', changed: ['src/engine/a.ts', 'src/engine/é.ts'] },
    { pack: 'rebased', standing: 'orphaned', changed: [] },
    { pack: 'storage', standing: 'fresh', changed: [] },
    { pack: 'unverified', standing: 'unverified', changed: [] },
  ]);
  await expect(checkPacks(repo, packs, 'nope')).rejects.toThrow('No knowledge pack named "nope"');

  const investigateModel = { runner: 'codex', model: 'gpt' } as const;
  const workflows = [workflow('feature'), workflow('research', {}, { investigate: { models: [investigateModel] } })];
  expect(planRefresh({ op: 'refresh', pack: 'engine' }, packs, workflows)).toEqual({ packs: ['engine'], models: [investigateModel] });
  const asked = { runner: 'agy', model: 'gemini' } as const;
  expect(planRefresh({ op: 'refresh', slot: asked }, packs, workflows).models).toEqual([asked]);
  // a `knowledge` step an owner kept on their feature workflow is the fallback when research has no models
  const kept = { runner: 'claude', model: 'haiku' } as const;
  const feature = workflow('feature');
  const custom = { ...feature, steps: [...feature.steps, { ...feature.steps[0]!, step_name: 'knowledge', models: [kept] }] };
  expect(planRefresh({ op: 'refresh' }, packs, [custom, workflow('research', {}, { investigate: { models: [] } })]).models).toEqual([kept]);
  expect(() => planRefresh({ op: 'refresh' }, packs, [])).toThrow('No model is set for knowledge refresh');
});

test('a worker proposal waits until the owner answers it once; taking it returns the change to write', () => {
  const conn = testProject();
  let now = 10;
  const proposals = new KnowledgeProposals(conn, () => now);
  const announced: unknown[] = [];
  conn.onChange((change) => announced.push(change));
  expect(() => proposals.propose({ id: 'x', agent: 'Coder', sessionId: null, pack: '..', file: 'a.md', summary: '', content: '' }))
    .toThrow('must be a plain name');
  expect(() => proposals.propose({ id: 'x', agent: 'Coder', sessionId: null, pack: 'engine', file: '../a.md', summary: '', content: '' }))
    .toThrow('must be a plain name');
  proposals.propose({ id: 'p1', agent: 'Coder', sessionId: null, pack: 'engine', file: 'notes.md', summary: 'Add a note', content: 'Note.' });
  now = 20;
  proposals.propose({ id: 'p2', agent: 'Coder', sessionId: null, pack: 'web', file: 'notes.md', summary: 'Other', content: 'Web.' });
  expect(proposals.pending()).toEqual([
    { id: 'p1', pack: 'engine', summary: 'Add a note', at: 10 },
    { id: 'p2', pack: 'web', summary: 'Other', at: 20 },
  ]);

  expect(proposals.resolve('p1', true)).toEqual({ pack: 'engine', file: 'notes.md', content: 'Note.' });
  expect(proposals.resolve('p2', false)).toBeNull();
  expect(() => proposals.resolve('p1', true)).toThrow('No pending knowledge proposal "p1"');
  expect(proposals.pending()).toEqual([]);
  expect(announced).toEqual(['p1', 'p2', 'p1', 'p2'].map((entityId) => ({ table: 'proposals', entityId })));
});

test('CRLF and quoted frontmatter is read, and plain or recursive pack paths meet plain or wildcard lanes both ways', () => {
  const repo = repoWithPacks({
    file: { head: ['title: File', 'paths: [relay-v3/packages/engine/src/index.ts]'], body: 'F' },
    ts: { head: ['title: "TS"', 'paths: ["relay-v3/packages/engine/**/*.ts"]'], body: 'T' },
    sql: { head: ['title: SQL', 'paths:', '  - "**/*.sql"', "verified: 'abc1234'"], body: 'S' },
    web: { head: ['title: Web', 'paths: [relay-v3/packages/web]'], body: 'W' },
  }, '\r\n');
  const { packs, invalid } = loadPacks(join(repo, 'knowledge'));
  expect(invalid).toEqual([]);
  expect(packs.find((pack) => pack.name === 'sql')).toMatchObject({ paths: ['**/*.sql'], verified: 'abc1234', text: 'S' });
  expect(packs.find((pack) => pack.name === 'ts')?.title).toBe('TS');

  const names = (lanes: string[]) => matchPacks(packs, { lanes, role: 'coder' }).map((pack) => pack.name);
  expect(names(['relay-v3/packages/engine'])).toEqual(['file', 'sql', 'ts']);
  expect(names(['relay-v3/packages/engine/src'])).toEqual(['file', 'sql', 'ts']);
  expect(names(['relay-v3/packages/web/src/**'])).toEqual(['sql', 'web']);
  expect(names(['relay-v3/packages/storage'])).toEqual(['sql']);
});

test('without a role, packs for everyone, matching paths and non-Lead roles are given and Lead-only or unmatched path packs are not; role "lead" is unchanged', () => {
  const pack = (name: string, meta: { paths?: string[]; roles?: string[]; everyone?: boolean }): KnowledgePack =>
    ({ name, title: name, text: name, verified: null, paths: [], roles: [], everyone: false, ...meta });
  const packs = [
    pack('house', { everyone: true }),
    pack('engine', { paths: ['relay-v3/packages/engine/**'] }),
    pack('workers', { roles: ['coder'] }),
    pack('mixed', { roles: ['lead', 'coder'] }),
    pack('lead-only', { roles: ['lead'] }),
    pack('web-coder', { roles: ['coder'], paths: ['relay-v3/packages/web/**'] }),
  ];
  const lanes = ['relay-v3/packages/engine/src/main.ts'];
  const names = (role?: string) => matchPacks(packs, { lanes, role }).map((p) => p.name);
  expect(names()).toEqual(['engine', 'house', 'mixed', 'workers']);
  expect(names('lead')).toEqual(['engine', 'house', 'lead-only', 'mixed']);
});

test('v2 knowledge areas migrated by migrateV2ToV3 load as valid v3 packs, scoped and with the contents list gone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-knowledge-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const v2 = writeV2Home(root);
  writeV2Packs(join(v2, 'projects', 'p1', 'records', 'knowledge'), V2_PACKS);

  await migrateV2ToV3(v2, join(root, 'v3'), () => 1_000_000);
  const { packs, invalid } = loadPacks(join(root, 'v3', 'projects', 'p1', 'knowledge'));

  expect(invalid).toEqual([]);
  expect(packs).toEqual([
    { name: 'checked', title: 'Checked', paths: ['src'], roles: [], everyone: false, verified: '0114675', text: '# Checked' },
    { name: 'dated', title: 'Dated "pack"', paths: ['backend'], roles: [], everyone: false, verified: null,
      text: '# Dated\n\n---\nverified: 2026-12-02\n---\n# A' },
    { name: 'foundation-register', title: 'Foundation register', paths: [], roles: ['lead'], everyone: false, verified: null,
      text: `# Foundation register\n\n${V2_FOUNDATION_DESCRIPTION}\n\n# Notes\n\n# Register` },
    { name: 'layers', title: 'Architecture and layer boundaries', paths: ['src/shared', 'webpack.config.js', 'docs'], roles: [], everyone: true,
      verified: null, text: '# Layers\n\n# Overview' },
  ]);
});

test('the shipped v3 house rules are lean, and the three v3 packs are valid, fit the pack budget and meet only their lanes', () => {
  const knowledge = join(dirname(fileURLToPath(import.meta.url)), '../../../../knowledge');
  const ruleTokens = Math.ceil(readFileSync(join(knowledge, 'rules.md'), 'utf8').length / 4);
  expect(ruleTokens).toBeGreaterThanOrEqual(800);
  expect(ruleTokens).toBeLessThanOrEqual(1_200);

  const { packs, invalid } = loadPacks(knowledge);
  expect(invalid).toEqual([]);
  expect(packs.map((pack) => pack.name)).toEqual(['v3-architecture', 'v3-frontend', 'v3-storage']);
  const all = assemblePrompt({ role: 'R', globalRules: 'G', projectRules: 'P', packs, matched: packs, task: 'T' });
  expect(all.overBudget).toEqual([]);

  const names = (lane: string) => matchPacks(packs, { lanes: [lane], role: 'coder' }).map((pack) => pack.name);
  expect(names('packages/storage/src/**')).toEqual(['v3-architecture', 'v3-storage']);
  expect(names('packages/web/src/screens/Work.tsx')).toEqual(['v3-architecture', 'v3-frontend']);
  expect(names('packages/engine/src/**')).toEqual(['v3-architecture']);
  expect(names('src/engine/**')).toEqual([]);
});
