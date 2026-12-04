import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { GitGraphView, layoutGraph, ownersOf, plainSubject } from '../next/GitGraph';
import type { GitCommit } from '../../../src/shared/contracts/git';
import { movedFrom } from '../next/GitPanel';
import { FileRow } from '../kit';
import { NOW } from './shellTestKit';

suite('Git: a changed file', () => {
  test('a moved file says where it is now and where it was; lines added and removed are always green and red', () => {
    assert.deepEqual(movedFrom('.relay/{agents/Blender.agent.md => knowledge/blender/conventions.md}'), { path: '.relay/knowledge/blender/conventions.md', from: '.relay/agents/Blender.agent.md' });
    assert.deepEqual(movedFrom('a/{old => new}/file.ts'), { path: 'a/new/file.ts', from: 'a/old/file.ts' });
    assert.deepEqual(movedFrom('old.md => new.md'), { path: 'new.md', from: 'old.md' });
    assert.deepEqual(movedFrom('src/a.ts'), { path: 'src/a.ts' });
    const row = renderToStaticMarkup(<FileRow path=".relay/knowledge/backend/backend.md" added={47} removed={0} />);
    assert.match(row, /<span class="k-file-name" title="\.relay\/knowledge\/backend\/backend\.md">backend\.md<\/span><span class="k-delta"[^>]*><span class="k-delta-add">\+47<\/span><span class="k-delta-del k-delta-none">−0<\/span><\/span><span class="k-file-dir">\.relay\/knowledge\/backend<\/span>/);
  });
});

suite('Git: the branches as lines and nodes', () => {
  const commit = (hash: string, parents: string[], subject: string, refs: string[] = []): GitCommit => ({ hash, parents, at: NOW - 60_000, subject, refs });
  // main ← milestone/m4 (merged) ← two slices (merged); another slice still open on a second milestone
  const history = [
    commit('s9', ['m9'], 'M5 01: Graph window', ['slice/01-window']),
    commit('m9', ['M2'], 'Start M5', ['milestone/m5']),
    { ...commit('M2', ['r1', 'm3'], 'Milestone: History tape', ['main']), head: true },
    commit('r1', ['M1'], 'Relay: receipt for Tape model'),
    commit('m3', ['m2', 'b2'], 'M4 02: Clipboard'),
    commit('b2', ['b1'], 'clipboard tests'),
    commit('b1', ['m2'], 'clipboard'),
    commit('m2', ['M1', 'a1'], 'M4 01: Tape model'),
    commit('a1', ['M1'], 'tape model'),
    commit('M1', [], 'Start'),
  ];

  test('each commit is on its branch\'s line: your branch first, a milestone merged into it beside it, a slice merged into that beside that', () => {
    const layout = layoutGraph(history);
    const at = (hash: string) => ((placed) => [placed?.col, placed?.level, placed?.merge])(layout.commits.find((candidate) => candidate.hash === hash));
    assert.deepEqual([at('M2'), at('r1'), at('M1')], [[0, 0, true], [0, 0, false], [0, 0, false]], 'your branch runs down the first column');
    assert.deepEqual([at('m3'), at('m2')], [[1, 1, true], [1, 1, true]], 'the milestone that was merged into it');
    assert.deepEqual([at('b2'), at('b1'), at('a1')], [[2, 2, false], [2, 2, false], [2, 2, false]], 'its slices');
    // Branches not merged yet are placed by their names, clear of what runs beside them
    assert.deepEqual([at('m9')[1], at('s9')[1], at('m9')[0] !== at('s9')[0]], [1, 2, true]);
    assert.equal(layout.commits.map((placed) => placed.row).join(), '0,1,2,3,4,5,6,7,8,9');
    assert.equal(layout.cols >= 3, true);
  });

  test('lines join the nodes: along a branch, from a merge into what was merged, and from a branch\'s first commit back to where it started', () => {
    const { edges } = layoutGraph(history);
    const kind = (from: number, to: number) => edges.find((edge) => edge.from.row === from && edge.to.row === to)?.kind;
    assert.deepEqual([kind(2, 3), kind(2, 4), kind(7, 9), kind(8, 9), kind(4, 5), kind(5, 6)], ['straight', 'merge', 'fork', 'fork', 'merge', 'straight']);
    // A parent that is older than what was read is simply not drawn
    assert.deepEqual(layoutGraph([commit('x', ['gone'], 'Only one')]).edges, []);
    assert.deepEqual(layoutGraph([]), { commits: [], edges: [], cols: 1 });
  });

  test('the picture: a legend, a node and a line per commit, branch names where they end, Relay\'s own commits quieter', () => {
    const html = renderToStaticMarkup(<GitGraphView commits={history} now={NOW} />);
    assert.match(html, /Your branch.*A milestone.*A slice.*A merge/);
    assert.equal((html.match(/<circle /g) ?? []).length, 10);
    assert.equal((html.match(/<path /g) ?? []).length, 12);
    assert.match(html, /<li class="gg-row gg-is-merge"[^>]*><span class="gg-ref gg-l0">main<\/span><span class="gg-subject">Milestone: History tape<\/span><code class="gg-hash">M2<\/code><span class="gg-when">1m ago<\/span>/);
    assert.match(html, /<span class="gg-ref gg-l2">slice\/01-window<\/span>[^]*<span class="gg-ref gg-l1">milestone\/m5<\/span>/);
    assert.match(html, /<li class="gg-row gg-own"[^>]*><span class="gg-subject">Relay: receipt for Tape model/);
    assert.match(renderToStaticMarkup(<GitGraphView commits={[]} now={NOW} />), /Nothing has been committed/);
    assert.deepEqual([plainSubject("Merge commit 'bb1f989a3b' into slice/03-ans"), plainSubject('M4 03: Ans key')], ['Brought up to date with what was merged before it (slice/03-ans)', 'M4 03: Ans key']);
  });

  test('a commit can be picked, and says which slice or milestone it belongs to: the merge, the commits it merged, and a branch still open by its name', () => {
    const picked: string[] = [];
    const html = renderToStaticMarkup(<GitGraphView commits={history} now={NOW} selected="m3" onPick={(hash) => picked.push(hash)} />);
    assert.equal((html.match(/class="gg-row[^"]* gg-pick" /g) ?? []).length, 10);
    assert.match(html, /<li class="gg-row gg-is-merge gg-current gg-pick"[^>]*role="button" tabindex="0" aria-current="true"><span class="gg-subject">M4 02: Clipboard/);
    const owners = ownersOf(history, [{ commit: 'm3', owner: 'short id, ignored' }, { commit: 'm3xxxxx', owner: 'no such commit' }], [{ ref: 'milestone/m5', owner: 'milestone:m5' }]);
    assert.deepEqual([...owners], [['m9', 'milestone:m5']], 'a recorded id shorter than seven characters is not matched on');
    const long = history.map((entry) => ({ ...entry, hash: `${entry.hash}0000000`, parents: entry.parents.map((parent) => `${parent}0000000`) }));
    const found = ownersOf(long, [{ commit: 'm300000', owner: 'slice:02' }, { commit: 'm200000', owner: 'slice:01' }, { commit: 'M200000', owner: 'milestone:m4' }], [{ ref: 'milestone/m5', owner: 'milestone:m5' }]);
    const of = (hash: string) => found.get(`${hash}0000000`);
    // The merge and the branch it merged belong to the slice; the milestone's own line to the milestone; main's own commits to nothing
    assert.deepEqual([of('m3'), of('b2'), of('b1'), of('m2'), of('a1'), of('M2'), of('r1'), of('M1'), of('m9'), of('s9')], ['slice:02', 'slice:02', 'slice:02', 'slice:01', 'slice:01', 'milestone:m4', undefined, undefined, 'milestone:m5', undefined]);
  });
});
