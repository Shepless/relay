import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { MilestoneGraph } from '../roadmap/MilestoneGraph';
import { milestoneFilterKind, roadmapMilestoneStanding, sliceRowStatus } from '../roadmap/standing';
import { crosses, milestoneGraphLayout } from './mapRoutes';
import { entriesOf } from './model';

const noop = () => undefined;
const NOW = new Date(2026, 11, 4, 12, 0).getTime();
const MIN = 60_000;

const record = (state: 'building' | 'checking' | 'reviewing' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({
  id: `rec-${state}`,
  project: '/w',
  specPath: 'x',
  state,
  reason: null,
  runId: `run-${state}`,
  mergeCommit: null,
  mergedInto: null,
  mergedAt: null,
  createdAt: NOW - 60 * MIN,
  updatedAt: NOW - 3 * MIN,
  detail: '',
  tries: null,
  retry: null,
  ...extra,
});

const makeSlice = (msId: string, file: string, title: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({
  specPath: `.relay/milestones/${msId}/${file}`,
  specFile: file,
  title,
  hasSpec: true,
  step: 1,
  needs: [],
  unlocks: [],
  status: 'agreed',
  checked: false,
  blockedOn: [],
  acceptance: { total: 3 },
  report: null,
  landing: null,
  noTests: false,
  runId: null,
  sessionId: null,
  line: 'Plan · ready to build',
  ...extra,
});

const makeMilestone = (id: string, tag: string, title: string, slices: PlanSlice[], extra: Partial<PlanMilestone> = {}): PlanMilestone => ({
  id,
  tag,
  title,
  status: 'In progress',
  tone: 'working',
  hint: '',
  summary: [],
  roadmapPath: `.relay/milestones/${id}/roadmap.md`,
  total: slices.length,
  done: slices.filter((s) => s.record?.state === 'done' || s.checked).length,
  canPlan: false,
  ready: slices.filter((s) => !s.record && !s.checked && !s.needs.length).map((s) => s.specPath),
  serial: false,
  next: null,
  planning: null,
  slices,
  record: { branch: `milestone/${id}`, baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
  ...extra,
});

suite('Roadmap standing rules + per-milestone graph layout', () => {
  test('classifies milestone merge/release failures and merging states as Unfinished, and keeps phase prefixes in a slice row\'s status', () => {
    const doneSlices = [makeSlice('M1', '01-init.md', 'Init', { record: record('done') as never })];
    const notMerged = makeMilestone('M-nm', 'M1', 'Not merged ms', doneSlices, {
      record: { branch: 'milestone/M-nm', baseBranch: 'main', state: 'failed', reason: 'merge conflict', mergeCommit: null, mergedAt: null },
    });
    const merging = makeMilestone('M-mg', 'M2', 'Merging ms', doneSlices, {
      record: { branch: 'milestone/M-mg', baseBranch: 'main', state: 'merging', reason: null, mergeCommit: null, mergedAt: null },
    });
    const releaseFailed = makeMilestone('M-rf', 'M3', 'Release fail ms', doneSlices, {
      record: { branch: 'milestone/M-rf', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc', mergedAt: NOW },
      release: { state: 'failed', version: 'v1.0.0', notes: '', runs: '', notYet: false, found: 'push failed', safe: true, already: null, output: null, releasedAt: null },
    });
    const zeroMergedFailed = makeMilestone('M-zf', 'M4', 'Failed early', [
      makeSlice('M-zf', '01-fail.md', 'Broken', { record: record('failed', { reason: 'tests failed' }) as never, line: 'Failed · tests failed' }),
    ]);
    const idleInProgress = makeMilestone('M-ip', 'M5', 'Idle partial', [
      makeSlice('M-ip', '01-done.md', 'Done one', { record: record('done') as never, line: 'Done · merged' }),
      makeSlice('M-ip', '02-plan.md', 'Planned next', { line: 'Plan · ready to build' }),
    ]);
    const planning = makeMilestone('M-pl', 'M6', 'Being planned', [], { planning: 'chat-1' });
    const finished = makeMilestone('M-fin', 'M7', 'Shipped', [makeSlice('M-fin', '01-ship.md', 'Shipped slice', { record: record('done') as never, line: 'Done · merged' })], {
      record: { branch: 'milestone/M-fin', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'def', mergedAt: NOW },
    });

    const all = [notMerged, merging, releaseFailed, zeroMergedFailed, idleInProgress, planning, finished];
    const allEntries = entriesOf({
      title: 'Test',
      hasRoadmap: true,
      hasProject: true,
      planning: null,
      parallel: true,
      limit: 3,
      check: 'npm test',
      news: [],
      recent: [],
      problems: [],
      total: 6,
      done: 4,
      milestones: all,
    });

    assert.equal(milestoneFilterKind(notMerged, allEntries), 'failed');
    assert.equal(milestoneFilterKind(merging, allEntries), 'active');
    assert.equal(milestoneFilterKind(releaseFailed, allEntries), 'failed');
    assert.equal(milestoneFilterKind(finished, allEntries), 'done');

    assert.deepEqual(roadmapMilestoneStanding(zeroMergedFailed, allEntries.filter((e) => e.milestone.id === 'M-zf')), { word: 'Failed', tone: 'bad', spin: false });
    assert.deepEqual(roadmapMilestoneStanding(idleInProgress, allEntries.filter((e) => e.milestone.id === 'M-ip')), { word: 'In progress', tone: 'work', spin: false });
    assert.deepEqual(roadmapMilestoneStanding(planning, []), { word: 'Planning', tone: 'work', spin: true });

    // Slice row status preserves phase prefix and question prompt
    const questionEntry = { ...allEntries.find((e) => e.milestone.id === 'M-zf')!, group: 'needs' as const, question: { key: 'q1', title: 'Coder asks', actions: [] } };
    assert.equal(sliceRowStatus(questionEntry), 'Waits for your answer · Coder asks');
    assert.equal(sliceRowStatus(allEntries.find((e) => e.milestone.id === 'M-zf')!), 'Failed · tests failed');
  });

  test('milestoneGraphLayout routes around intermediate nodes in horizontal/vertical modes, keeps back-edges inside viewBox, and falls back to vertical for deep graphs', () => {
    const p = (n: string) => `.relay/milestones/G/${n}.md`;
    // A three-slice chain flows left to right on desktop, top to bottom on mobile, and stays narrow on mobile
    const chain = [
      makeSlice('G', '01-tokens.md', 'Tokens'),
      makeSlice('G', '02-outline.md', 'Outline', { needs: [p('01-tokens')] }),
      makeSlice('G', '03-canvas.md', 'Canvas', { needs: [p('02-outline')] }),
    ];
    const horiz = milestoneGraphLayout(chain, 'horizontal');
    assert.equal(horiz.orientation, 'horizontal');
    assert.equal(horiz.nodes.length, 3);
    assert.equal(horiz.edges.length, 2);
    assert.ok(horiz.nodes[1].x > horiz.nodes[0].x && horiz.nodes[2].x > horiz.nodes[1].x, 'desktop flows left to right');
    const vert = milestoneGraphLayout(chain, 'vertical');
    assert.equal(vert.orientation, 'vertical');
    assert.ok(vert.nodes[1].y > vert.nodes[0].y && vert.nodes[2].y > vert.nodes[1].y, 'mobile flows top to bottom');
    assert.ok(vert.width <= 340, 'mobile vertical graph stays narrow with zero horizontal overflow');

    // Horizontal skip edge A -> C must avoid intermediate node B in col 1
    const skipSlices = [
      makeSlice('G', 'a.md', 'A'),
      makeSlice('G', 'b.md', 'B', { needs: [p('a')] }),
      makeSlice('G', 'c.md', 'C', { needs: [p('a'), p('b')] }),
    ];
    const hLayout = milestoneGraphLayout(skipSlices, 'horizontal');
    const nodeB = hLayout.nodes.find((n) => n.specPath === p('b'))!;
    const acEdge = hLayout.edges.find((e) => e.id === `${p('a')}->${p('c')}`)!;
    assert.ok(acEdge.points.length >= 4, 'skip edge A->C detours around B');
    for (let i = 1; i < acEdge.points.length; i += 1) {
      assert.equal(crosses(acEdge.points[i - 1], acEdge.points[i], nodeB, 2), false, 'horizontal skip edge never crosses B');
    }

    // Vertical multi-subrow layer (3 slices in layer 0) feeding layer 1 must avoid subRow 1 node
    const multiSubrow = [
      makeSlice('G', '1.md', 'One'),
      makeSlice('G', '2.md', 'Two'),
      makeSlice('G', '3.md', 'Three'),
      makeSlice('G', '4.md', 'Four', { needs: [p('1'), p('3')] }),
    ];
    const vLayout = milestoneGraphLayout(multiSubrow, 'vertical');
    const subRow1Box = vLayout.nodes.find((n) => n.specPath === p('3'))!;
    const oneToFour = vLayout.edges.find((e) => e.id === `${p('1')}->${p('4')}`)!;
    for (let i = 1; i < oneToFour.points.length; i += 1) {
      assert.equal(crosses(oneToFour.points[i - 1], oneToFour.points[i], subRow1Box, 2), false, 'vertical edge never crosses subRow 1 node');
    }

    // Cyclic back-edge points all lie strictly within SVG viewBox
    const cyclicSlices = [
      makeSlice('G', '01-a.md', 'A', { needs: [p('02-b')] }),
      makeSlice('G', '02-b.md', 'B', { needs: [p('01-a')] }),
    ];
    for (const orient of ['horizontal', 'vertical'] as const) {
      const cyc = milestoneGraphLayout(cyclicSlices, orient);
      assert.equal(cyc.nodes.length, 2, `${orient} cyclic graph keeps both nodes`);
      const [vx, vy, vw, vh] = cyc.viewBox.split(' ').map(Number);
      for (const edge of cyc.edges) {
        for (const pt of edge.points) {
          assert.ok(pt.x >= vx && pt.x <= vx + vw && pt.y >= vy && pt.y <= vy + vh, `${orient} point (${pt.x},${pt.y}) inside viewBox ${cyc.viewBox}`);
        }
      }
    }

    // Deep 6-layer milestone on desktop falls back to vertical orientation in MilestoneGraph so text stays readable
    const deepSlices = [
      makeSlice('D', '01.md', 'Step 1'),
      makeSlice('D', '02.md', 'Step 2', { needs: ['.relay/milestones/D/01.md'] }),
      makeSlice('D', '03.md', 'Step 3', { needs: ['.relay/milestones/D/02.md'] }),
      makeSlice('D', '04.md', 'Step 4', { needs: ['.relay/milestones/D/03.md'] }),
      makeSlice('D', '05.md', 'Step 5', { needs: ['.relay/milestones/D/04.md'] }),
      makeSlice('D', '06.md', 'Step 6', { needs: ['.relay/milestones/D/05.md'] }),
    ];
    const deepMs = makeMilestone('D', 'D', 'Deep', deepSlices);
    const deepEntries = entriesOf({
      title: 'Deep',
      hasRoadmap: true,
      hasProject: true,
      planning: null,
      parallel: true,
      limit: 3,
      check: 'npm test',
      news: [],
      recent: [],
      problems: [],
      total: 6,
      done: 0,
      milestones: [deepMs],
    });
    const deepHtml = renderToStaticMarkup(<MilestoneGraph milestone={deepMs} entries={deepEntries} mobile={false} onSlice={noop} />);
    assert.match(deepHtml, /data-milestone-graph="D" data-orientation="vertical"/, '6-layer graph falls back to vertical to preserve readable node text');
  });
});
