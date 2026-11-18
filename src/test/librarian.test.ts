import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { readArea, type KnowledgeArea } from '../team/Knowledge';
import { applyPathRenameInText, checkLibrarian } from '../team/Librarian';

function setup(): { root: string; area: KnowledgeArea } {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-librarian-'));
  const dir = nodePath.join(root, '.relay', 'knowledge', 'core');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(nodePath.join(dir, 'README.md'), '---\ntitle: Core\n---\n');
  fs.writeFileSync(nodePath.join(dir, 'a.md'), 'Engine in `crates/core/src/lib.rs:10`, jobs in etl/jobs.py and old in src/old/Thing.cs.\n');
  fs.mkdirSync(nodePath.join(root, 'crates', 'core', 'src'), { recursive: true });
  fs.writeFileSync(nodePath.join(root, 'crates', 'core', 'src', 'lib.rs'), 'fn x() {}');
  return { root, area: readArea(dir, 'project', root) };
}

suite('Librarian', () => {
  test('stale references: modified, deleted, renamed; renames applied to text', async () => {
    const { root, area } = setup();
    const r = await checkLibrarian({ root, areas: [area], changedFiles: ['crates/core/src/lib.rs', 'etl/jobs.py'], renames: [{ from: 'src/old/Thing.cs', to: 'src/new/Thing.cs' }], diffStat: [] });
    assert.deepStrictEqual(r.staleRefs.map(s => [s.ref, s.kind, s.renamedTo]).sort(), [
      ['crates/core/src/lib.rs', 'modified', undefined], ['etl/jobs.py', 'deleted', undefined], ['src/old/Thing.cs', 'renamed', 'src/new/Thing.cs']].sort());
    assert.strictEqual(applyPathRenameInText('see `src/old/Thing.cs:4`, src/old/Thing.cs. not xsrc/old/Thing.cs', 'src/old/Thing.cs', 'src/new/Thing.cs'),
      'see `src/new/Thing.cs:4`, src/new/Thing.cs. not xsrc/old/Thing.cs');
  });

  test('a note is suggested after two review rounds', async () => {
    const { root, area } = setup();
    assert.strictEqual((await checkLibrarian({ root, areas: [area], changedFiles: [], diffStat: [], reviewRounds: 2 })).suggestNote, true);
    assert.strictEqual((await checkLibrarian({ root, areas: [area], changedFiles: [], diffStat: [], reviewRounds: 1 })).suggestNote, false);
    assert.strictEqual((await checkLibrarian({ root, areas: [], changedFiles: [], diffStat: [], reviewRounds: 3 })).suggestNote, false);
  });

  test('big uncovered modules are flagged unless covered or ignored', async () => {
    const { root, area } = setup();
    const diffStat = [
      { file: 'crates/billing/src/lib.rs', added: 150, deleted: 0 }, { file: 'crates/billing/src/tax.rs', added: 60, deleted: 0 },
      { file: 'ml/train.py', added: 250, deleted: 0 }, { file: 'src/ui/App.ts', added: 300, deleted: 0 },
      { file: 'crates/core/src/new.rs', added: 500, deleted: 0 }, { file: 'tests/big.rs', added: 900, deleted: 0 },
      { file: 'src/small/x.ts', added: 20, deleted: 0 },
    ];
    const r = await checkLibrarian({ root, areas: [area], changedFiles: [], diffStat });
    assert.deepStrictEqual(r.uncoveredModules.map(m => [m.modulePath, m.addedLines]).sort(), [['crates/billing', 210], ['ml', 250], ['src/ui', 300]]);
    const r2 = await checkLibrarian({ root, areas: [area], changedFiles: [], diffStat, ignoredModules: ['ml'], matchedAreas: ['ui'] });
    assert.deepStrictEqual(r2.uncoveredModules.map(m => m.modulePath), ['crates/billing']);
  });
});
