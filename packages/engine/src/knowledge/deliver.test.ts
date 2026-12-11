import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { dispatchProject } from '../acp/fixture';
import { promptAssembler } from './deliver';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A knowledge folder holding `packs` (folder name to `pack.md` head lines and body). */
function knowledgeDir(packs: Record<string, { head: string[]; body: string }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-deliver-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, pack] of Object.entries(packs)) writePack(dir, name, pack);
  return dir;
}

const writePack = (dir: string, name: string, pack: { head: string[]; body: string }): void => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'pack.md'), ['---', ...pack.head, '---', pack.body, ''].join('\n'));
};

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

test('an agent\'s prompt carries both sets of rules and the packs for its role and lanes, and each pack version given is recorded once against its session', async () => {
  const engine = { head: ['title: Engine', 'paths: [relay-v3/packages/engine/src/**]'], body: 'Engine notes.' };
  const dir = knowledgeDir({
    engine,
    house: { head: ['title: House', 'everyone: true'], body: 'House notes.' },
    web: { head: ['title: Web', 'paths: [relay-v3/packages/web/**]'], body: 'Web notes.' },
  });
  const conn = dispatchProject();
  const assemble = promptAssembler(conn, { knowledgeDir: dir, globalRules: async () => '- Be plain.', projectRules: async () => '- v3 only.', now: () => 7 });
  const prompt = () => assemble({ sessionId: 'lead', role: 'coder', instructions: 'You are the Coder.', lanes: ['relay-v3/packages/engine/src/main.ts'], task: 'Build it.' });
  const delivered = () => conn.prepare('SELECT pack_name AS pack, pack_hash AS hash FROM knowledge_deliveries WHERE session_id = ? ORDER BY pack, hash').all('lead');

  const text = await prompt();
  expect(['You are the Coder.', '- Be plain.', '- v3 only.', 'Engine notes.', 'House notes.', '- web: Web', 'Build it.'].map((part) => text.indexOf(part)))
    .toSatisfy((at: number[]) => at.every((position, index) => position >= 0 && position > (at[index - 1] ?? -1)));
  expect(text).not.toContain('Web notes.');
  expect(delivered()).toEqual([{ pack: 'engine', hash: sha('Engine notes.') }, { pack: 'house', hash: sha('House notes.') }]);

  // The same pack again is not recorded twice; a changed pack is a new version.
  writePack(dir, 'engine', { ...engine, body: 'Engine notes, revised.' });
  await prompt();
  expect(delivered()).toEqual([
    ...[sha('Engine notes, revised.'), sha('Engine notes.')].sort().map((hash) => ({ pack: 'engine', hash })),
    { pack: 'house', hash: sha('House notes.') },
  ]);
});

test('a lean step with no role still gets everyone, path and worker-role packs, recorded against its session, but not Lead-only packs', async () => {
  const dir = knowledgeDir({
    house: { head: ['title: House', 'everyone: true'], body: 'House notes.' },
    workers: { head: ['title: Workers', 'roles: [coder]'], body: 'Worker notes.' },
    lead: { head: ['title: Lead', 'roles: [lead]'], body: 'Lead notes.' },
  });
  const conn = dispatchProject();
  const assemble = promptAssembler(conn, { knowledgeDir: dir, globalRules: async () => '', projectRules: async () => '', now: () => 7 });
  const text = await assemble({ sessionId: 'lead', instructions: 'Do it.', lanes: [], task: 'Build it.' });
  expect(text).toContain('House notes.');
  expect(text).toContain('Worker notes.');
  expect(text).not.toContain('Lead notes.');
  expect(conn.prepare('SELECT pack_name AS pack FROM knowledge_deliveries WHERE session_id = ? ORDER BY pack').all('lead'))
    .toEqual([{ pack: 'house' }, { pack: 'workers' }]);
});
