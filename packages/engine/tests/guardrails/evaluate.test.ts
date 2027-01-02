import type { SubsystemOwner } from '@relay-v3/contract';
import { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commit, guardInput, tempRepo } from '../_helpers/git';
import { visitGuardChanges } from '../../src/git/guard-input';
import { createGuardrailEvaluator, evaluateGuardrails } from '../../src/guardrails/evaluate';

const midnight = Date.UTC(2028, 1, 29);
const owner: SubsystemOwner = {
  id: 'db', job: 'Database', paths: ['src/db/', 'setup'], protectedPatterns: ['connect(', 'import db'],
  pureRoots: [{ path: 'src/db/', forbiddenPatterns: [
    'import node:fs', 'import node:fs/promises', 'fetch(', 'Date.now()', 'new Date()', 'Math.random()',
  ] }],
};
const tree = new Map([['src', '040000'], ['src/db', '040000'], ['setup', '100755']]);

function check(before: string, after: string, path = 'src/db2/run', now = midnight) {
  const file = (text: string) => ({ mode: '100644', oid: '', bytes: Buffer.from(text) });
  return evaluateGuardrails({ changes: [
    { path, before: file(before), after: file(after), status: 'M' },
  ] }, [owner], tree, now);
}

test('five-rule-eval keeps only surviving outside spans, exempts test paths only there, and checks pure roots everywhere', () => {
  const old = 'connect(a); connect(b);';
  expect(check(old, '\n// shift\nconnect(b);')).toEqual([]);
  expect(check(old, 'connect(b); connect(c);')).toMatchObject([{ rule: 'outside', column: 13 }]);
  expect(check('connect(a);', 'connect(a); connect(a);')).toEqual([{
    rule: 'outside', job: owner.job, paths: owner.paths, path: 'src/db2/run', pattern: 'connect(', line: 1, column: 13,
  }]);
  expect(check('connect(connect(a));', 'connect(connect(b));')).toMatchObject([
    { rule: 'outside', column: 1 }, { rule: 'outside', column: 9 },
  ]);
  expect(check('const unused = 1;\nconnect(a);', 'connect(a);\nreturn;')).toEqual([]);
  expect(check('items.forEach(a => { const unused = 1; connect(a); });', 'items.forEach(a => { connect(a); return; });'))
    .toEqual([]);
  expect(check('connect(a); run();', 'run(); connect(a);')).toMatchObject([{ rule: 'outside' }]);
  expect(check('import { one } from "db"', 'import { two } from "db"')).toMatchObject([{ rule: 'outside' }]);
  expect(check('', old, 'setup')).toEqual([]);
  expect(check('for (connect(a);;) { work(); }', 'for (;;connect(a)) { work(); }'))
    .toMatchObject([{ rule: 'outside', column: 8 }]);
  expect(check('[connect(a),,]', '[,connect(a),]')).toMatchObject([{ rule: 'outside', column: 3 }]);
  const middle = 'value '.repeat(750) + 'connect(a); ' + 'value '.repeat(750);
  expect(check('first ' + middle + 'last', 'start ' + middle + 'end')).toEqual([]);

  const owners = Array.from({ length: 64 }, (_, i) => ({ ...owner, id: 'db' + i, job: 'Database ' + i }));
  const changes = ['one', 'two'].map(path => ({
    path, before: null, status: 'A', after: { mode: '100644', oid: '', bytes: Buffer.from('connect(a);'.repeat(9)) },
  }));
  expect(evaluateGuardrails({ changes: changes.slice(0, 1) }, owners, tree, midnight)).toHaveLength(576);
  // Past the listed 1,024 the rest are counted, never turned into a check that did not run.
  const capped = createGuardrailEvaluator(owners, tree, midnight);
  changes.forEach(capped.checkChange);
  expect(capped.findings).toHaveLength(1024);
  expect(capped.omitted()).toBe(128);

  // Test and fixture paths exempt only outside uses.
  {
    const code = 'import "db"; connect()';
    for (const path of ['run.test.tsx', 'src/run.spec.js', 'src/run_test.go', 'test_run.py', 'run.fixture.ts',
      'run.mock.ts', 'run.snap', '__tests__/a', 'src/test/a', 'tests/a', 'spec/a', 'specs/a', 'fixture/a',
      'fixtures/a', '__fixtures__/a', '__snapshots__/a', 'testdata/a']) {
      expect(check('', code, path), path).toEqual([]);
    }
    for (const path of ['contest/latest.ts', 'src/test_utils/run.ts', 'specimen/fixture.ts', 'build.config.js']) {
      expect(check('', code, path), path).toMatchObject([{ rule: 'outside' }, { rule: 'outside' }]);
    }
    expect(check('', 'connect(); // compat: remove 2028-02-29', 'fixtures/migrations/001.ts'))
      .toMatchObject([{ rule: 'migration' }, { rule: 'shim' }]);
  }

  // One site reaches both rule types once per owner, including overlapping pure folders.
  {
    const pureRoots = ['src/', 'src/db/'].map(path => ({ path, forbiddenPatterns: ['connect('] }));
    const rows = [{ ...owner, paths: ['setup'], pureRoots }];
    const after = { mode: '100644', oid: '', bytes: Buffer.from('connect()') };
    const rules = (path: string) => evaluateGuardrails({
      changes: [{ path, status: 'A', before: null, after }],
    }, rows, tree, midnight).map(hit => hit.rule);
    expect(rules('src/db/run')).toEqual(['outside', 'pure']);
    expect(rules('src/db/fixtures/run')).toEqual(['pure']);
    expect(rules('src/db/.relay/run')).toEqual([]);
  }

  // Pure roots check all resulting literal imports and calls, even in owned tests and scripts.
  {
    const code = 'require("node:fs"); import "node:fs/promises"; global.fetch(url); Date.now(); new Date(); Math.random();';
    for (const path of ['src/db/run.test.odd', 'src/db/run']) {
      expect(check(code, code + '\nconnect(a); new Date(0); "fetch()"; // Date.now()', path))
        .toMatchObject(owner.pureRoots[0]!.forbiddenPatterns.map(pattern => ({ rule: 'pure', pattern })));
    }
    expect(check('', code)).toEqual([]);
  }
});

test('owner paths need their committed type, shim comments expire on their day and test files in migration folders may change', () => {
  expect(evaluateGuardrails({ changes: [] }, [{ ...owner, paths: ['missing.test.ts'] }], tree, midnight))
    .toEqual([{ rule: 'owner', job: owner.job, path: 'missing.test.ts' }]);
  for (const [path, mode] of [['setup', null], ['setup', '040000'], ['src/db', '100644'],
    ['src/db', '120000'], ['src', '120000'], ['src', '160000']] as const) {
    const modes = new Map(tree);
    if (mode) modes.set(path, mode);
    else modes.delete(path);
    modes.set('Setup', '100644');
    expect(evaluateGuardrails({ changes: [] }, [owner], modes, midnight))
      .toEqual([{ rule: 'owner', job: owner.job, path: path === 'setup' ? path : 'src/db/' }]);
  }

  // Shim comments expire at the first millisecond of their single real UTC day.
  {
    const leap = '// compat: remove 2028-02-29';
    expect(check('', leap, 'run', midnight - 1)).toEqual([]);
    expect(check('', [leap, '// legacy-shim: 2028-03-01', '"// compat:"', '// legacy-shim: 2027-02-29',
      '// compat:', '// compat: 2029-1-01', '// legacy-shim: 2029-01-01 2030-01-01'].join('\n')))
      .toMatchObject([1, 4, 5, 6, 7].map(line => ({ rule: 'shim', line, expiresAt: line === 1 ? midnight : null })));
  }

  // Test files inside migration folders may change while real and fixture migrations stay protected.
  {
    for (const path of ['migrations/001_init.test.ts', 'db/Migrations/002/up.SPEC.ts']) {
      expect(check('old', 'new', path), path).toEqual([]);
    }
    for (const path of ['migrations/001_init.ts', 'migrations/001.test', 'migrations/001.test.d/up', 'fixtures/migrations/001.ts']) {
      expect(check('old', 'new', path), path).toEqual([{ rule: 'migration', path }]);
    }
  }
});

test('destination migrations are immutable, and a diff over 8 MiB is inspected in chunks with late violations caught', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);

  // Migrations are immutable before text filtering, even without owners.
  {
    const paths = ['db/migrations/global/001_edit', 'other/Migrations/V2.1__mode.sql', 'migrations/003_folder/up',
      'nested/migration/04-delete', 'migrations/005_binary', 'migrations/006_type'];
    const destination = commit(repo, Object.fromEntries([...paths, 'docs/001_example', 'migrations/index']
      .map(path => [path, 'original'])));
    chmodSync(join(repo, paths[1]!), 0o755);
    renameSync(join(repo, paths[2]!), join(repo, 'moved'));
    unlinkSync(join(repo, paths[3]!));
    writeFileSync(join(repo, paths[4]!), Buffer.from([0, 255]));
    unlinkSync(join(repo, paths[5]!));
    symlinkSync('../shared.txt', join(repo, paths[5]!));
    const candidate = commit(repo, { [paths[0]!]: 'edited', 'docs/001_example': '', 'migrations/index': '', 'migrations/007_new': 'new' });
    const input = await guardInput(repo, destination, candidate);
    if (!input.complete) throw new Error(input.reason);
    expect(evaluateGuardrails(input, [], new Map(), midnight)).toEqual(paths.sort().map(path => ({ rule: 'migration', path })));
  }

  const from = commit(repo, { 'z/migrations/001_init': 'original' });
  const filler = `// ${'filler '.repeat(140)}\n`.repeat(1_800);
  const large = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/db/${i}.ts`, `// ${i}\n${filler}`]));
  const to = commit(repo, { ...large, 'z/migrations/001_init': 'edited',
    'z/shim.ts': '// compat: remove 2028-02-29', 'src/db/z.ts': 'import "node:fs"' });
  const { checkChange, findings } = createGuardrailEvaluator([owner], tree, midnight);
  let bytes = 0;
  const result = await visitGuardChanges(repo, from, to, new AbortController().signal, change => {
    bytes += change.after?.bytes?.length ?? 0;
    checkChange(change);
  });
  expect(result).toEqual({ complete: true });
  expect(bytes).toBeGreaterThan(9 * 1024 * 1024);
  expect(findings.map(({ rule, path }) => [rule, path])).toEqual([
    ['pure', 'src/db/z.ts'], ['migration', 'z/migrations/001_init'], ['shim', 'z/shim.ts'],
  ]);
});

test('source files over 2 MiB are checked in pieces, past the old limit and across piece edges', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  // Calls, block comments and template text long enough that piece edges fall inside every kind of them.
  const block = '/* connect(comment) ' + 'y'.repeat(2_000) + ' */\nconst t = `connect(quoted) ${run(`a`)}\n`;\n';
  const filler = block.repeat(1_500);
  const minified = 'value(1);'.repeat(300_000);
  const old = 'connect(kept);\n' + filler + 'connect(moved);\n';
  const from = commit(repo, { 'big.ts': old, 'min.js': minified });
  const to = commit(repo, {
    'big.ts': 'connect(moved);\n' + filler + 'connect(kept);\nconnect(added); // compat: remove 2028-02-29\n',
    'min.js': minified + 'connect(tail);',
  });
  expect(Buffer.byteLength(filler)).toBeGreaterThan(2 * 1024 * 1024);
  const { checkChange, findings } = createGuardrailEvaluator([owner], tree, midnight);
  const result = await visitGuardChanges(repo, from, to, new AbortController().signal, checkChange);
  expect(result).toEqual({ complete: true });
  const line = old.split('\n').length;
  expect(findings.map(hit => hit.rule === 'outside' || hit.rule === 'shim' ? [hit.rule, hit.path, hit.line, hit.column] : hit))
    .toEqual([['shim', 'big.ts', line, 17], ['outside', 'big.ts', line, 1], ['outside', 'min.js', 1, minified.length + 1]]);
});
