import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { appendNote, createArea, knowledgeBrief, knowledgeDirs, libraryIndex, listAreas, pinnedIn, readArea, refreshContents, setEveryone } from '../team/Knowledge';
import { noteAreas, propose } from '../team/Proposals';
import type { ReviewInbox } from '../team/ReviewInbox';
import type { ModelDirectory } from '../team/ModelDirectory';

function tmp(): { home: string; ws: string; project: string; shared: string } {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-knowledge-'));
  const home = nodePath.join(root, 'home');
  const ws = nodePath.join(root, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  return { home, ws, project: nodePath.join(ws, '.relay', 'knowledge'), shared: nodePath.join(home, '.relay', 'knowledge') };
}

suite('Knowledge areas', () => {
  test('a new area gets its folder, README and notes; the contents page lists its files', () => {
    const { ws, project } = tmp();
    const area = createArea(project, 'LTX 2.5', 'How LTX 2.5 works', 'project', ws);
    assert.strictEqual(area.name, 'ltx-2-5');
    fs.writeFileSync(nodePath.join(area.dir, 'architecture.md'), '# Architecture\n\nA diffusion transformer.\n');
    assert.strictEqual(refreshContents(area.dir, 'project', ws), true);
    assert.strictEqual(refreshContents(area.dir, 'project', ws), false, 'unchanged: no write');
    const readme = fs.readFileSync(nodePath.join(area.dir, 'README.md'), 'utf8');
    assert.match(readme, /^---\ntitle: LTX 2\.5\ndescription: How LTX 2\.5 works/);
    assert.match(readme, /- `architecture\.md`: Architecture \(~\d+ tokens\)/);
    assert.match(readme, /- `notes\.md`: Notes/);
    // The user's text above the marker is kept on the next refresh
    fs.writeFileSync(nodePath.join(area.dir, 'README.md'), readme.replace('How LTX 2.5 works\n\n<!--', 'How LTX 2.5 works\n\nMy own words.\n\n<!--'));
    fs.writeFileSync(nodePath.join(area.dir, 'known-issues.md'), '# Known issues\n');
    refreshContents(area.dir, 'project', ws);
    const next = fs.readFileSync(nodePath.join(area.dir, 'README.md'), 'utf8');
    assert.match(next, /My own words\./);
    assert.match(next, /`known-issues\.md`: Known issues/);
  });

  test('include: adds folders outside the area, relative to the project', () => {
    const { ws, project } = tmp();
    fs.mkdirSync(nodePath.join(ws, 'docs', 'ltx25'), { recursive: true });
    fs.writeFileSync(nodePath.join(ws, 'docs', 'ltx25', 'roadmap.md'), '# Roadmap\n');
    const area = createArea(project, 'ltx25', '', 'project', ws);
    const readme = nodePath.join(area.dir, 'README.md');
    fs.writeFileSync(readme, fs.readFileSync(readme, 'utf8').replace('include: []', 'include: [docs/ltx25/]'));
    const again = readArea(area.dir, 'project', ws);
    assert.ok(again.files.some(f => f.rel === nodePath.join('docs', 'ltx25', 'roadmap.md')));
  });

  test("a project's area wins over a shared one of the same name", () => {
    const { home, ws, project, shared } = tmp();
    createArea(shared, 'rules', 'shared rules', 'shared');
    createArea(shared, 'style', '', 'shared');
    createArea(project, 'rules', 'project rules', 'project', ws);
    const areas = listAreas(knowledgeDirs([ws], home));
    assert.deepStrictEqual(areas.map(a => `${a.name}:${a.scope}`), ['rules:project', 'style:shared']);
  });

  test('the brief gives small areas in full and big ones as a contents page', () => {
    const { ws, project } = tmp();
    const small = createArea(project, 'small', '', 'project', ws);
    fs.writeFileSync(nodePath.join(small.dir, 'fact.md'), '# Fact\n\nThe magic number is 42.\n');
    const big = createArea(project, 'big', '', 'project', ws);
    fs.writeFileSync(nodePath.join(big.dir, 'huge.md'), `# Huge\n\n${'x'.repeat(4000)}\n`);
    const areas = listAreas(knowledgeDirs([ws], nodePath.join(ws, 'nohome')));
    const brief = knowledgeBrief(areas.filter(a => a.name === 'small' || a.name === 'big').sort(a => (a.name === 'small' ? -1 : 1)), 500);
    assert.match(brief, /The magic number is 42\./);
    assert.match(brief, /Too large to include here/);
    assert.ok(brief.includes(nodePath.join(big.dir, 'huge.md')), 'the big area lists its files by path');
    assert.ok(!brief.includes('x'.repeat(100)), 'the big file itself is not pasted');
    assert.match(brief, /propose_note/);
  });

  test('a kept note is a dated line in notes.md, listed on the contents page', () => {
    const { ws, project } = tmp();
    const area = createArea(project, 'training', '', 'project', ws);
    appendNote(area, 'Run 2 plateaued\nat step 600.', 'LTX-Trainer, Plan run 3', new Date('2026-11-16T10:00:00Z'));
    const notes = fs.readFileSync(nodePath.join(area.dir, 'notes.md'), 'utf8');
    assert.match(notes, /- 2026-11-16: Run 2 plateaued at step 600\. _\(LTX-Trainer, Plan run 3\)_/);
  });
});

suite('Knowledge for everyone', () => {
  test('the folder list: one line per other folder, with its owners and contents page', () => {
    const { ws, project } = tmp();
    createArea(project, 'Kraken', 'Kraken API quirks and rate limits', 'project', ws);
    createArea(project, 'Backtesting', 'How runs are scored', 'project', ws);
    const areas = listAreas(knowledgeDirs([ws], nodePath.join(ws, 'nohome')));
    const index = libraryIndex(areas, new Map([['kraken', ['Exchanges']]]), new Set(['backtesting']));
    assert.match(index, /- kraken \(owner: Exchanges\): Kraken\. Kraken API quirks and rate limits \[\d+ files, ~\d+ tokens\] .*kraken\/README\.md/);
    assert.ok(!/backtesting/.test(index.split('\n').slice(2).join('\n')), 'its own folders are not listed again');
    assert.strictEqual(libraryIndex(areas, new Map(), new Set(['kraken', 'backtesting'])), '');
  });

  test('#name pins a folder by its name or its title; other #words do not', () => {
    const { ws, project } = tmp();
    createArea(project, 'WAN 3.0', '', 'project', ws);
    createArea(project, 'kraken', '', 'project', ws);
    const areas = listAreas(knowledgeDirs([ws], nodePath.join(ws, 'nohome')));
    assert.deepStrictEqual(pinnedIn('/feature #wan-3-0 build a prompt builder', areas).map(a => a.name), ['wan-3-0']);
    assert.deepStrictEqual(pinnedIn('fix it #kraken.', areas).map(a => a.name), ['kraken']);
    assert.deepStrictEqual(pinnedIn('issue #123 and #nothing', areas), []);
  });
});

suite('Knowledge for every agent', () => {
  test('everyone: true is set and cleared in the README, keeping the rest', () => {
    const { ws, project } = tmp();
    const area = createArea(project, 'Project overview', 'What WAN Editor is', 'project', ws);
    assert.strictEqual(readArea(area.dir, 'project', ws).everyone, undefined);
    setEveryone(area.dir, true);
    const on = readArea(area.dir, 'project', ws);
    assert.strictEqual(on.everyone, true);
    assert.strictEqual(on.description, 'What WAN Editor is');
    assert.match(fs.readFileSync(nodePath.join(area.dir, 'README.md'), 'utf8'), /# Project overview/);
    setEveryone(area.dir, false);
    assert.strictEqual(readArea(area.dir, 'project', ws).everyone, undefined);
  });
});

suite('Notes into everyone areas', () => {
  const inbox = () => {
    const added: Array<{ payload: unknown }> = [];
    return { added, inbox: { add: (item: { payload: unknown }) => { added.push(item); return item; } } as unknown as ReviewInbox };
  };

  test('a general agent (no own areas) notes into an everyone area, by name and by default', () => {
    const areas = noteAreas([], ['relay-overview']);
    const { added, inbox: box } = inbox();
    assert.strictEqual(propose(box, {} as ModelDirectory, 'note', 'Lead', areas, { note: 'A fact', area: 'relay-overview' }, 'chat').ok, true);
    assert.strictEqual(propose(box, {} as ModelDirectory, 'note', 'Lead', areas, { note: 'Another fact' }, 'chat').ok, true);
    assert.deepStrictEqual(added.map(a => (a.payload as { area: string }).area), ['relay-overview', 'relay-overview']);
    const refused = propose(box, {} as ModelDirectory, 'note', 'Lead', areas, { note: 'x', area: 'chat-surface' }, 'chat');
    assert.strictEqual(refused.ok, false, 'an area it does not own and that is not for everyone');
    assert.strictEqual(propose(box, {} as ModelDirectory, 'note', 'Lead', noteAreas([], []), { note: 'x' }, 'chat').ok, false);
  });

  test('a specialist keeps its own area as the default, everyone areas after it, no duplicates', () => {
    assert.deepStrictEqual(noteAreas(['chat-surface', 'relay-overview'], ['Relay-Overview', 'other']), ['chat-surface', 'relay-overview', 'other']);
    const { added, inbox: box } = inbox();
    propose(box, {} as ModelDirectory, 'note', 'Chat-Surface', noteAreas(['chat-surface'], ['relay-overview']), { note: 'A fact' }, 'chat');
    assert.strictEqual((added[0].payload as { area: string }).area, 'chat-surface');
  });
});
