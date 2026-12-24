import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { structureKey, verifyStructureEvidence, type StructureClaim } from './structure-evidence';

let root: string;
let repo: string;
const inventory = { files: new Set(['a.ts', 'b.ts', 'escape.ts']) };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-arch-evidence-'));
  repo = mkdtempSync(join(root, 'repo-'));
  writeFileSync(join(repo, 'a.ts'), 'export function loadUser() {\n  return db.users.find(id);\n}\nexport function renderInvoice() {\n  return template(invoice);\n}\n');
  writeFileSync(join(repo, 'b.ts'), '  return db.users.find(id);\n');
  writeFileSync(join(root, 'outside.ts'), '  return db.users.find(id);\n');
  symlinkSync(join(root, 'outside.ts'), join(repo, 'escape.ts'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const load = { path: 'a.ts', quote: 'return db.users.find(id);', quoteLine: 9, symbol: 'loadUser' };
const copy = { path: 'b.ts', quote: 'return db.users.find(id);', quoteLine: 1 };
const render = { path: 'a.ts', quote: 'return template(invoice);', quoteLine: 5, symbol: 'renderInvoice' };
const claim = (extra: Partial<StructureClaim> = {}): StructureClaim => ({ kind: 'built_twice', ...load, support: [copy], ...extra });
const verify = (extra: Partial<StructureClaim> = {}) => verifyStructureEvidence(repo, claim(extra), inventory);

test('two files, or two separate jobs in one file, are accepted with their real line numbers', async () => {
  expect(await verify()).toMatchObject({ path: 'a.ts', quoteLine: 2, support: [{ path: 'b.ts', quoteLine: 1 }] });
  expect(await verify({ kind: 'mixed_responsibilities', support: [render] })).toMatchObject({ quoteLine: 2, support: [{ quoteLine: 5 }] });
});

test('a claim is rejected whole when any required location is missing, weak, overlapping or outside the repository', async () => {
  const rejected: Partial<StructureClaim>[] = [
    { support: [] },
    { support: [copy, render, render] },
    { support: [render] },
    { support: [{ ...copy, quote: 'return db.accounts.find(id);' }] },
    { support: [{ ...copy, quote: 'db.users.find' }] },
    { support: [{ ...copy, quote: 'id);' }] },
    { support: [{ ...copy, quote: Array(9).fill(copy.quote).join('\n') }] },
    { support: [{ ...copy, path: '../outside.ts' }] },
    { support: [{ ...copy, path: 'escape.ts' }] },
    { kind: 'mixed_responsibilities', support: [{ ...load, quote: 'export function loadUser() {\nreturn db.users.find(id);' }] },
  ];
  for (const extra of rejected) expect(await verify(extra), JSON.stringify(extra)).toBeNull();
});

test('the ID ignores order, lines and quote width, and tells apart places and reasons', async () => {
  const key = (await verify())!.key;
  expect(key).toMatch(/^structure:v1:[0-9a-f]{64}$/);
  const swapped = await verify({ ...copy, support: [{ ...load, quoteLine: 40 }] });
  const widened = await verify({ quote: 'export function loadUser() {\nreturn db.users.find(id);', kind: 'competing_approaches' });
  expect([swapped!.key, widened!.key]).toEqual([key, key]);
  expect(structureKey('wrong_place', [load, copy])).not.toBe(key);
  expect(structureKey('built_twice', [render, copy])).not.toBe(key);
  expect((await verify({ symbol: 'invented' }))!.symbol).toBeUndefined();
});
