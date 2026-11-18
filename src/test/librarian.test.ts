import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { readArea, type KnowledgeArea } from '../team/Knowledge';
import { applyPathRenameInText, checkLibrarian, isModuleCoveredByAreas } from '../team/Librarian';
import { KnowledgePanel } from '../team/KnowledgePanel';
import type { ReviewInbox } from '../team/ReviewInbox';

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

  /** A pack folder under `.relay/knowledge/<name>` with one topic file. */
  function pack(root: string, name: string, title: string, topic: string): KnowledgeArea {
    const dir = nodePath.join(root, '.relay', 'knowledge', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, 'README.md'), `---\ntitle: ${title}\n---\n`);
    fs.writeFileSync(nodePath.join(dir, 'topic.md'), topic);
    return readArea(dir, 'project', root);
  }

  test('isModuleCoveredByAreas: by anchor, by pack name (singular or plural), or ignored', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-librarian-'));
    const anchored = pack(root, 'plans', 'Planning', 'Board in `src/roadmap/RoadmapBoard.ts:117`.\n');
    const named = pack(root, 'webviews', 'Webviews', 'No code references.\n');
    const other = pack(root, 'misc', 'Misc', 'Nothing here.\n');
    assert.strictEqual(isModuleCoveredByAreas('src/roadmap', [anchored]), true, 'a path:line anchor inside the module');
    assert.strictEqual(isModuleCoveredByAreas('./src/roadmap/', [anchored]), true, 'paths are normalised');
    assert.strictEqual(isModuleCoveredByAreas('webview', [named]), true, '`webview` module, `webviews` pack');
    assert.strictEqual(isModuleCoveredByAreas('src/webview', [named]), true, 'by the module\'s last folder');
    const singular = pack(root, 'webview', 'Webview', 'No code references.\n');
    assert.strictEqual(isModuleCoveredByAreas('webviews', [singular]), true, '`webviews` module, `webview` pack');
    assert.strictEqual(isModuleCoveredByAreas('webview', [other]), false);
    assert.strictEqual(isModuleCoveredByAreas('src/roadmapper', [anchored]), false, 'a prefix of a folder name is not inside it');
    const anchorWebview = pack(root, 'pages', 'Pages', 'Entry `webview/plan/index.tsx:11`.\n');
    assert.strictEqual(isModuleCoveredByAreas('webview', [anchorWebview]), true, 'anchor at the top folder');
    assert.strictEqual(isModuleCoveredByAreas('ml', [other], ['ml']), true, 'ignored');
  });

  test('the Knowledge tab drops a listed module as soon as a pack covers it', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-librarian-'));
    let areas: KnowledgeArea[] = [];
    const inbox = { onDidChange: () => ({ dispose() { /* none */ } }) } as unknown as ReviewInbox;
    const panel = new KnowledgePanel(vscode.Uri.file(root), inbox, undefined, undefined, () => areas);
    try {
      let fired = 0;
      const sub = panel.onDidChange(() => { fired++; });
      panel.setUncoveredModules([
        { modulePath: 'src/roadmap', addedLines: 400, files: ['src/roadmap/Roadmap.ts'] },
        { modulePath: 'webview', addedLines: 300, files: ['webview/plan/index.tsx'] },
        { modulePath: 'ml', addedLines: 250, files: ['ml/train.py'] },
      ]);
      assert.strictEqual(panel.uncoveredModuleCount(), 3);
      // A pack adopted from the Inbox lands on disk
      areas = [pack(root, 'roadmap-pack', 'Plans', 'See `src/roadmap/Roadmap.ts:89`.\n'), pack(root, 'webviews', 'Webviews', 'Pages.\n')];
      fired = 0;
      assert.strictEqual(panel.uncoveredModuleCount(), 1, 'covered modules are pruned at once');
      assert.ok(fired > 0, 'the Dashboard is told the count changed');
      panel.setIgnoredModules(() => ['ml']);
      assert.strictEqual(panel.pruneCoveredModules(), true);
      assert.strictEqual(panel.uncoveredModuleCount(), 0);
      sub.dispose();
    } finally {
      panel.dispose();
    }
  });
});
