import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { Plan, PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneStanding, needKinds, needsOf } from '../../../src/shared/needs';
import { feedOf, limitRow, startsAgain } from './acts';
import { RoadmapList } from '../next/Roadmap';
import { MilestoneBox, mapLayout, openedOn, readingAt } from './Roadmap';
import { crosses, mapRoutes, pathOf } from './mapRoutes';
import { ActionCards, homeActions } from './Home';
import { MilestonePage } from './Sections';
import { commandsOf } from './Shell';
import { routeFromOpen } from './shellSections';
import type { RelayRoute } from './routes';
import { SliceCard, SliceItem, type SliceActions, SlicePage } from './Slices';
import { startAllOf, milestoneLine, actionOf, boardColumnOf, boardMove, tagOf, entriesOf, standingOf } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entries, entry, sliceAct, bridge } from './shellTestKit';

suite('The full layout: the Roadmap as a list, and a milestone\'s page', () => {
  const noopPlan = { build: noop, tick: noop, open: noop, openChat: noop, planMilestone: noop, planRoadmap: noop };
  const more = { retry: noop, retryMilestone: noop, commitFirst: noop, deleteMilestone: noop, reviewMilestone: noop };

  test('the list marks what is open beside it: a slice, or a milestone', () => {
    const list = (selected: string | undefined) => renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} selected={selected} />);
    assert.match(list('.relay/milestones/v1/03-grid.md'), /<div class="rm-slice rm-failed rm-current">.*?Scrapbook grid/);
    assert.equal((list('.relay/milestones/v1/03-grid.md').match(/rm-current/g) ?? []).length, 1);
    assert.match(list('v1'), /<section class="k-panel k-panel-current" aria-label="Foundation" data-open="true">.*<button type="button" class="k-ph-title k-ph-link k-ph-name" aria-current="true" title="Open Foundation">Foundation<\/button><div class="k-ph-meta"><span class="rm-bar"/);
    assert.doesNotMatch(list(undefined), /rm-current/);
    // As the left list, a milestone is closed until asked for: its name, branch and progress, with its slices one click away
    const closed = renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} opened={new Set()} onToggle={noop} />);
    assert.match(closed, /<button type="button" class="k-ph-toggle" aria-expanded="false" aria-label="Open Foundation"[^>]*><span class="codicon codicon-chevron-right k-chev"/);
    assert.match(closed, /aria-label="1 of 8 slices done"/);
    assert.doesNotMatch(closed, /rm-slice |Each slice is merged into/);
    const opened = renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} opened={new Set(['v1'])} onToggle={noop} />);
    assert.match(opened, /aria-expanded="true".*codicon-chevron-down.*rm-slice rm-done.*Each slice is merged into <code>main<\/code> by itself/);
  });

  test('a milestone\'s page: what it is, how far, the one step asked of the owner, and the Roadmap\'s items for it', () => {
    const page = (m: PlanMilestone, rows = entries) => renderToStaticMarkup(<MilestonePage milestone={m} entries={rows} actions={noopPlan} more={more} now={NOW}><div className="the-items" /></MilestonePage>);
    const open = page(milestone({ summary: ['The scrapbook and the queue.'] }));
    // (a pane of the Roadmap: no page title of its own)
    assert.doesNotMatch(open, /k-page-title/);
    assert.match(open, />Delete<\/button>.*<span class="k-hint">v1<\/span><span class="k-chip k-chip-accent k-chip-work">Being built<\/span>.*<h1 class="k-heading">Foundation<\/h1><p class="k-lede">The scrapbook and the queue\.<\/p>/);
    assert.match(open, /<div class="k-meter ms-meter"><span class="k-bar" role="img" aria-label="1 of 8 merged" title="1 of 8 merged"><i style="width:13%"><\/i><\/span><span>1 of 8 merged<\/span><\/div>/);
    // (its slices are the Roadmap's items, given in: no Slices list or Dependency graph of its own)
    assert.match(open, /<div class="the-items"><\/div><div><button type="button" class="k-disc" aria-expanded="false">.*More details/);
    assert.doesNotMatch(open, /ms-slices|Dependency graph/);
    // What can be built now is offered in the top bar
    assert.match(open, /<footer class="editor-actions">.*<button type="button" class="k-btn k-btn-primary"[^>]*>Build slice 04<\/button><\/footer>/);
    assert.doesNotMatch(page(milestone({ ready: [] })), /Build slice/);
    // How each stands is said the same way there: done, failed, at work, planned, or with no plan yet
    const rows = renderToStaticMarkup(<>{entries.map((one) => <SliceItem key={one.slice.specPath} entry={one} onPick={noop} now={NOW} />)}</>);
    assert.deepEqual([...rows.matchAll(/class="rl-item rl-item-slice rl-is-(\w+)" title="(.*?): /g)].map((m) => `${m[1]}:${m[2]}`), ['done:Done', 'work:Merging', 'bad:Failed', 'quiet:Planned', 'quiet:Planned', 'quiet:Planned', 'work:Building', 'quiet:Planned']);
    assert.deepEqual([standingOf({ ...entry('04'), slice: { ...slices[3], hasSpec: false } }), standingOf({ ...entry('05'), slice: { ...slices[4], status: 'drifted' } }), standingOf({ ...entry('07'), phase: 'test' }), standingOf({ ...entry('07'), phase: 'review' })], [{ word: 'No plan yet', tone: 'quiet' }, { word: 'Planned', tone: 'quiet' }, { word: 'Testing', tone: 'work' }, { word: 'Check', tone: 'work' }]);
    const waiting = page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: 'Merges it again.', output: null, tried: [] } } }));
    assert.match(waiting, /<span class="k-chip k-chip-accent k-chip-bad">Not merged<\/span>.*Waiting on you.*<h3>Commit first: your uncommitted changes to notes\.txt are in the way\.<\/h3>.*>Commit and carry on<\/button>/);
    assert.match(page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'it clashes with main in a.txt', mergeCommit: null, mergedAt: null } })), /k-chip-bad">Not merged<\/span>.*k-box k-box-bad.*>Try again<\/button>/);
    // (merged: every slice of it done. One given a new slice after it was merged is not "Merged" as it stands)
    const allDone = slices.map((one) => ({ ...one, record: record('done') as never }));
    assert.match(page(milestone({ slices: allDone, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } }), entriesOf(plan(milestone({ slices: allDone })))), /k-chip-done">Merged<\/span>.*Merged into <code>main<\/code> as <code>abc1234<\/code>/);
    assert.doesNotMatch(page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } })), /k-chip-done">Merged<\/span>/);
    const unplanned = page(milestone({ slices: [], canPlan: true, record: null }), []);
    assert.match(unplanned, />Delete<\/button>.*Review plan<\/button><button type="button" class="k-btn k-btn-primary">Plan its slices<\/button><\/footer>.*<h3>Not broken into slices yet<\/h3>/);
    assert.doesNotMatch(unplanned, /Slices done|Its slices/);
    assert.match(page(milestone({ slices: [], planning: 's1', record: null }), []), />Open its chat<\/button><\/footer>.*Being broken into slices now/);
  });

  test('⌘K lists each unfinished milestone and opens it on the Roadmap; a finished one is not offered', () => {
    const allDone = slices.map((one) => ({ ...one, record: record('done') as never }));
    const done = milestone({ id: 'v0', tag: 'v0', title: 'Done already', slices: allDone, record: { branch: 'milestone/v0', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } });
    const went: RelayRoute[] = [];
    const commands = commandsOf({ entries: [...entries, ...entriesOf(plan(done))], milestones: [milestone(), done], chats: [], projectId: 'p1', go: (route) => went.push(route), full: noop, narrow: false, inApp: true });
    const opens = commands.filter((command) => command.label.startsWith('Milestone '));
    assert.deepEqual(opens.map((command) => command.label), ['Milestone v1: Foundation']);
    opens[0].run();
    assert.deepEqual(went, [{ kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'v1' }]);
  });

  test('an old open string for a milestone is the Roadmap at it, not a drawer', () => {
    assert.deepEqual(routeFromOpen('milestone/M1', 'p1'), { kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M1' });
  });
});

suite('The Board and the Roadmap canvas (the owner, 2026-11-27)', () => {
  test('a slice started from a chat is a compact card in the reply: how it stands, where it belongs and its title on one line, its steps, and its checks folded into one line (Change the plan and Stop under the fold)', () => {
    const calls: string[] = [];
    const act = { refine: (specPath: string) => calls.push(`refine ${specPath}`), stop: (specPath: string) => calls.push(`stop ${specPath}`) } as unknown as SliceActions;
    const html = renderToStaticMarkup(<SliceCard entry={entry('07')} act={act} now={NOW} onOpen={() => undefined} />);
    assert.match(html, /^<section class="k-ccard" aria-label="Timeline"><div class="k-ccard-top"><button type="button" class="k-ccard-head" title="Open Timeline"><span class="k-chip k-chip-work">Building<\/span><span class="k-ccard-where">v1 · 07<\/span><b class="k-ccard-title">Timeline<\/b><\/button><div class="k-ccard-strip"><ol class="rl-steps"/);
    assert.match(html, /<button type="button" class="k-ccard-fold" aria-expanded="false"><span>\d+ checks? · [^<]+<\/span>/);
    // (folded: no check and no button shows)
    assert.doesNotMatch(html, /k-ccard-row|>Stop<|>Change the plan</);
  });

  test('a milestone is shown by the short tag the plan gives it, never worked out by a screen; Side Requests is Side', () => {
    assert.deepEqual([tagOf({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5' }), tagOf({ id: 'side-requests', tag: 'Side' }), tagOf({ id: 'M1', tag: 'M1' })], ['M5', 'Side', 'M1']);
    // (a plan from before tags were given: as it was shown then)
    assert.deepEqual([tagOf({ id: 'side-requests' }), tagOf({ id: 'M1' })], ['Side', 'M1']);
    // Home, the Board and the Roadmap all read it: the long id is on none of them
    const long = milestone({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5', title: 'A-Pose' });
    const shown = entriesOf(plan(long));
    const [card] = homeActions(shown, [], { retry: noop, open: noop });
    assert.match(card.where, /^M5 · \d\d$/);
  });

  test('a card says Failed once, with why', () => {
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={entries} act={{} as never} />);
    const card = (title: string) => html.split('k-bcard-title').find((part) => part.startsWith(`">${title}`)) ?? '';
    const failed = html.slice(html.lastIndexOf('<', html.indexOf('>Scrapbook grid<') - 400), html.indexOf('>Scrapbook grid<') + 300);
    assert.equal((failed.match(/>Failed</g) ?? []).length, 1, failed);
    assert.match(card('Scrapbook grid'), /the tests still fail after 3 tries \(npm test\)/);
  });

  test('the Board has four columns: To do, In progress, Failed, Done; each slice is in one, read from where it stands; there is no "In review", and no plan to agree on a card', () => {
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={entries} act={{} as never} />);
    assert.deepEqual([...html.matchAll(/<header class="k-bcol-head"><b>([^<]+)<\/b><span class="k-bcol-n">(\d+)<\/span>/g)].map((m) => `${m[1]} ${m[2]}`), ['To do 4', 'In progress 2', 'Failed 1', 'Done 1']);
    assert.doesNotMatch(html, /In review|Agree the plan|Plan to agree|approve/i);
    assert.match(html, /Drag a card to build, stop or try again\. Relay moves the rest\./);
    assert.deepEqual(
      entries.map((one) => [one.n, boardColumnOf(one)]),
      [['01', 'done'], ['02', 'progress'], ['03', 'failed'], ['04', 'todo'], ['05', 'todo'], ['06', 'todo'], ['07', 'progress'], ['08', 'todo']],
    );
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'stopped' }), 'todo');
    // (being merged is a machine step: In progress, until it is in)
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'merging' }), 'progress');
    // (Failed only while its failure is unsettled: tried again it is In progress, merged it is Done)
    assert.equal(boardColumnOf({ ...entry('03'), phase: 'build' }), 'progress');
  });

  test('"Start all", at the top of To do (the owner, 2026-11-30): every planned slice the column shows, in the order they can be built, each through Build; hidden with nothing planned, or all of it queued', async () => {
    // What it starts is one rule (startAllOf): planned, with a plan, not queued; never done, failed, at work or stopped
    assert.deepEqual(startAllOf(entries).map((one) => one.n), ['04', '05', '06', '08']);
    // In the order they can be built: a slice after those it needs, whatever the plan's order
    const needing = (n: string, needs: string[]) => ({ ...entry(n), slice: { ...entry(n).slice, needs: needs.map((other) => entry(other).slice.specPath) } });
    const tangled = entries.map((one) => (one.n === '04' ? needing('04', ['08']) : one.n === '08' ? needing('08', ['06']) : one));
    assert.deepEqual(startAllOf(tangled).map((one) => one.n), ['06', '08', '04', '05']);
    // (a loop in what needs what is not followed for ever)
    assert.equal(startAllOf(entries.map((one) => (one.n === '04' ? needing('04', ['05']) : one.n === '05' ? needing('05', ['04']) : one))).length, 4);
    const queued = (list: typeof entries, which: string[]) => list.map((one) => (which.includes(one.n) ? { ...one, slice: { ...one.slice, queued: true } } : one));
    assert.deepEqual(startAllOf(queued(entries, ['04', '06'])).map((one) => one.n), ['05', '08']);
    assert.deepEqual(startAllOf(queued(entries, ['04', '05', '06', '08'])), []);
    assert.deepEqual(startAllOf([{ ...entry('07'), phase: 'stopped' }, { ...entry('04'), slice: { ...entry('04').slice, hasSpec: false } }]), [], 'never one the owner stopped, nor one with no plan');
    // The button: the kit's small one, in To do's header only, and only while it has something to start
    const draw = (list: typeof entries) => renderToStaticMarkup(<Board milestones={[milestone()]} entries={list} act={{} as never} />);
    const head = (html: string, name: string) => html.slice(html.indexOf(`<header class="k-bcol-head"><b>${name}</b>`), html.indexOf('</header>', html.indexOf(`<header class="k-bcol-head"><b>${name}</b>`)));
    assert.match(head(draw(entries), 'To do'), /<button type="button" class="k-btn k-btn-sm" title="Builds the 4 planned slices shown here, in the order they can be built\. One that needs another first waits its turn\.">Start all<\/button>$/);
    assert.equal((draw(entries).match(/Start all/g) ?? []).length, 1);
    for (const name of ['In progress', 'Failed', 'Done']) {
      assert.doesNotMatch(head(draw(entries), name), /<button/);
    }
    assert.doesNotMatch(draw(queued(entries, ['04', '05', '06', '08'])), /Start all/, 'everything planned is queued already');
    assert.doesNotMatch(draw(entries.filter((one) => one.phase !== 'plan')), /Start all/, 'nothing is planned');
  });

  test('the Board\'s columns share the page\'s whole width: as many equal columns as there are, never a fixed count with an empty track', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'kit', 'kit.css'), 'utf8');
    const board = /\n\.k-board \{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(board, /grid-auto-flow: column;\s*grid-auto-columns: minmax\(180px, 1fr\);/);
    assert.doesNotMatch(board, /grid-template-columns|repeat\(/);
  });

  test('what the owner has to do about a slice, by kind, each in its own colour: a question or a failure, and nothing else', () => {
    assert.deepEqual(
      entries.map((one) => [one.n, actionOf(one)]),
      [['01', null], ['02', null], ['03', 'failed'], ['04', null], ['05', null], ['06', null], ['07', null], ['08', null]],
    );
    assert.equal(actionOf({ ...entry('07'), phase: 'merging' }), null);
    assert.equal(actionOf({ ...entry('07'), question: { key: 'q', title: 'Which?', actions: [] } }), 'question');
  });

  test('a drag is one of the owner\'s own actions (build, stop, try again), or it is refused and says why', () => {
    assert.deepEqual(boardMove(entry('04'), 'progress'), { do: 'build' });
    // (a plan nobody agreed builds like any other)
    assert.deepEqual(boardMove(entry('05'), 'progress'), { do: 'build' });
    // (one that waits for another is built when ready: queued, and started by itself; asked twice, it says so)
    assert.deepEqual(boardMove(entry('06'), 'progress'), { do: 'build' });
    assert.deepEqual(boardMove({ ...entry('06'), slice: { ...entry('06').slice, queued: true } }, 'progress'), { no: 'Already queued: it starts by itself when Prompts is in.' });
    assert.deepEqual(boardMove(entry('07'), 'todo'), { do: 'stop' });
    assert.deepEqual(boardMove(entry('03'), 'progress'), { do: 'retry' });
    for (const to of ['done', 'failed', 'todo'] as const) {
      assert.deepEqual(boardMove({ ...entry('07'), phase: 'merging' }, to), { no: 'It is being merged now: it moves to Done when that finishes.' });
    }
    assert.deepEqual(boardMove(entry('04'), 'todo'), { no: null }, 'put back where it was: nothing to say');
    for (const [n, to] of [['07', 'done'], ['04', 'done'], ['04', 'failed'], ['01', 'todo'], ['03', 'todo']] as const) {
      const move = boardMove(entry(n), to);
      assert.ok('no' in move && move.no, `${n} → ${to} is refused, with why`);
    }
  });

  test('the canvas: a milestone a band, its slices left to right by what they wait for; a folded one and one not planned yet are one line each', () => {
    const one = (file: string, needs: string[] = []) => ({ ...slices[3], specPath: file, specFile: file, needs });
    const m1 = milestone({ id: 'A', slices: [one('a'), one('b', ['a']), one('c', ['a', 'b']), one('d')] });
    const m2 = milestone({ id: 'B', slices: [one('e')] });
    const { bands, at } = mapLayout([m1, m2]);
    assert.deepEqual(['a', 'b', 'c', 'd'].map((id) => (at.get(id) as { x: number }).x), [20, 286, 552, 20]);
    assert.ok((at.get('a') as { y: number }).y < (at.get('d') as { y: number }).y, 'two that need nothing: one under the other');
    assert.deepEqual(bands.map((band) => [band.id, band.kind]), [['A', 'open'], ['B', 'open']]);
    assert.ok(bands[1].y >= bands[0].y + bands[0].h, 'the next milestone is under the last');
    // Folded: one line, as wide as every other line, none of its slices placed; what is under it moves up
    const m3 = milestone({ id: 'C', slices: [] });
    const m4 = milestone({ id: 'D', slices: [] });
    const folded = mapLayout([m1, m2, m3, m4], new Set(['A']));
    assert.deepEqual(folded.bands.map((band) => [band.id, band.kind, band.w, band.h]), [['A', 'folded', 782, 46], ['B', 'open', 782, bands[1].h], ['C', 'line', 782, 46], ['D', 'line', 782, 46]]);
    assert.deepEqual([...folded.at.keys()], ['e']);
    assert.ok(folded.bands[1].y < bands[1].y, 'the milestone under a folded one is nearer the top');
    // (lines sit close together; an open milestone has more room around it)
    const gaps = folded.bands.slice(1).map((band, index) => band.y - (folded.bands[index].y + folded.bands[index].h));
    assert.deepEqual(gaps, [28, 28, 12]);
    // A milestone with no slices is a line whether or not it is said to be folded; an open one is never narrower than a line
    assert.deepEqual(mapLayout([m3], new Set()).bands.map((band) => band.kind), ['line']);
    assert.ok(bands.every((band) => band.w >= 782));
    // Folding changes no slice's place inside its own milestone
    assert.deepEqual(folded.at.get('e'), at.get('e'));
  });

  test('the arrows go around the boxes, never over one (the owner, 2026-11-30): out at the right edge, through the gaps between columns and rows, in at the left edge; arrows that share a gap are apart', () => {
    const one = (file: string, needs: string[] = []) => ({ ...slices[3], specPath: file, specFile: file, title: file, needs });
    // A real-shaped milestone: twelve slices in five columns, with arrows to the next column and long ones that skip columns
    const real = milestone({
      id: 'A',
      slices: [
        one('01'), one('02', ['01', '04']), one('03', ['02']), one('04'), one('05', ['02']), one('06', ['03', '05', '01', '08']),
        one('07', ['06', '12', '11', '01', '10']), one('08'), one('09', ['08']), one('10', ['01']), one('11'), one('12', ['03', '05', '04']),
      ],
    });
    // (and under it: a milestone that needs a slice of the first, and one with a loop in what needs what)
    const other = milestone({ id: 'B', slices: [one('b1', ['07', '01']), one('b2', ['b1'])] });
    const loop = milestone({ id: 'C', slices: [one('c1', ['c3']), one('c2', ['c1']), one('c3', ['c2']), one('c4', ['c4x']), one('c5', ['c2', 'c1'])] });
    const check = (milestones: PlanMilestone[], folded: string[] = []) => {
      const places = mapLayout(milestones, new Set(folded));
      const routes = mapRoutes(milestones, places);
      const bandOf = (id: string) => places.bands.find((band) => milestones.find((m) => m.id === band.id)?.slices.some((slice) => slice.specPath === id)) as (typeof places.bands)[number];
      const boxes = [...places.at.entries()].map(([id, at]) => ({ id, x: bandOf(id).x + at.x, y: bandOf(id).y + at.y, w: 210, h: 90 }));
      const box = (id: string) => boxes.find((candidate) => candidate.id === id) as (typeof boxes)[number];
      const runs = routes.flatMap((route) => route.points.slice(1).map((point, index) => ({ route, a: route.points[index], b: point })));
      for (const route of routes) {
        const [from, to, first, last] = [box(route.from), box(route.to), route.points[0], route.points.at(-1) as { x: number; y: number }];
        // Out at the right edge, in at the left, each within its box's height; out to the right and in from the left
        assert.deepEqual([first.x, last.x], [from.x + from.w, to.x], route.id);
        assert.ok(first.y > from.y + 10 && first.y < from.y + from.h - 10 && last.y > to.y + 10 && last.y < to.y + to.h - 10, `${route.id}: its ends are on its boxes' sides`);
        assert.ok(route.points[1].x > first.x && (route.points.at(-2) as { x: number }).x < last.x && last.x - (route.points.at(-2) as { x: number }).x >= 16, `${route.id}: room for its head`);
      }
      for (const { route, a, b } of runs) {
        assert.ok(a.x === b.x || a.y === b.y, `${route.id}: every run is straight across or straight down`);
        assert.ok(a.x !== b.x || a.y !== b.y, `${route.id}: no run of no length`);
        // THE rule: no run is over, or within 2px of, any box but the arrow's own two; and it only touches those at its ends
        for (const other of boxes) {
          const own = other.id === route.from || other.id === route.to;
          assert.equal(crosses(a, b, other, own ? -0.5 : 2), false, `${route.id} passes over ${other.id}: ${JSON.stringify([a, b])} over ${JSON.stringify(other)}`);
        }
      }
      // Two arrows never lie on top of one another along a gap: each has a place of its own in it
      for (const [index, one] of runs.entries()) {
        for (const two of runs.slice(index + 1)) {
          if (one.route === two.route) {
            continue;
          }
          const along = one.a.x === one.b.x && two.a.x === two.b.x && one.a.x === two.a.x ? 'y' : one.a.y === one.b.y && two.a.y === two.b.y && one.a.y === two.a.y ? 'x' : null;
          if (along) {
            const overlap = Math.min(Math.max(one.a[along], one.b[along]), Math.max(two.a[along], two.b[along])) - Math.max(Math.min(one.a[along], one.b[along]), Math.min(two.a[along], two.b[along]));
            assert.ok(overlap <= 0, `${one.route.id} and ${two.route.id} lie on one another`);
          }
        }
      }
      return { places, routes, box, bandOf };
    };
    const { routes, places, box } = check([real]);
    assert.equal(routes.length, 18, 'an arrow for each slice a slice needs');
    // (inside its milestone an arrow stays under the heading, and inside the milestone's box)
    const band = places.bands[0];
    assert.ok(routes.every((route) => route.points.every((point) => point.y > band.y + 46 + 2 && point.y < band.y + band.h - 2 && point.x > band.x && point.x < band.x + band.w)));
    // To the next column, in one row: straight across, or down the one gap between the two columns and across
    const next = routes.find((route) => route.id === '02->03') as (typeof routes)[number];
    assert.ok(next.points.length <= 4 && next.points.every((point) => point.x >= box('02').x + 210 && point.x <= box('03').x));
    // A long one (01 → 07, four columns on) is not a line across: it turns through the gaps, and passes no box (above)
    const long = routes.find((route) => route.id === '01->07') as (typeof routes)[number];
    assert.ok(long.points.length >= 4, JSON.stringify(long.points));
    // Other shapes of plan: another milestone's slice needed (the arrow leaves one milestone and enters the other, over
    // no slice), a loop in what needs what, a slice needed that is not on the plan, and a folded milestone (no arrows)
    assert.equal(check([real, other, loop]).routes.length, 18 + 3 + 5);
    assert.deepEqual(check([real, other, loop], ['A']).routes.map((route) => route.id).filter((id) => /0\d|1\d/.test(id)), [], 'none into or out of a milestone on one line');
    assert.equal(check([milestone({ id: 'A', slices: [one('a'), one('b', ['a']), one('c', ['a', 'b']), one('d')] })]).routes.length, 3);
    // The line the canvas draws is those corners, rounded inside each corner
    assert.equal(pathOf([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 40 }, { x: 60, y: 40 }]), 'M 0 0 L 14 0 Q 20 0 20 6 L 20 34 Q 20 40 26 40 L 60 40');
    assert.equal(pathOf([{ x: 0, y: 5 }, { x: 60, y: 5 }]), 'M 0 5 L 60 5');
  });

  test('a milestone\'s heading on the canvas is two controls: an arrow that folds a finished one to a line, and its name; a line says Done and how many, or Not planned yet', () => {
    const one = (file: string) => ({ ...slices[3], specPath: file, specFile: file, needs: [], checked: true, record: record('done') as never });
    const done = milestone({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5', title: 'A-Pose', slices: [one('a'), one('b')] });
    const box = (kind: 'open' | 'folded' | 'line', folds: boolean, m = done) => renderToStaticMarkup(<MilestoneBox data={{ milestone: m, current: false, kind, folds }} width={782} height={46} />);
    assert.equal(
      box('folded', true),
      '<div class="k-map-ms k-map-ms-line" style="width:782px;height:46px"><div class="k-map-msh"><button type="button" class="k-map-fold" aria-expanded="false" aria-label="Show its slices" title="Show its slices"><svg class="k-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6"></path></svg></button><button type="button" class="k-map-name" title="Open A-Pose"><span class="k-map-id">M5</span><b>A-Pose</b></button><span class="k-map-prog"><span class="k-map-dot k-map-dot-done" aria-hidden="true"></span>Done · 2 slices</span></div></div>',
    );
    // Unfolded: the arrow folds it again, and its bar is back
    assert.match(box('open', true), /^<div class="k-map-ms" [^>]*><div class="k-map-msh"><button type="button" class="k-map-fold" aria-expanded="true" aria-label="Fold it to one line".*<span class="k-map-track"><i style="width:100%"><\/i><\/span>2 \/ 2<\/span>/);
    // One under way has no arrow; one not planned yet is a line that says so
    assert.match(box('open', false), /<div class="k-map-msh"><span class="k-map-nofold"><\/span><button type="button" class="k-map-name"/);
    assert.match(box('line', false, milestone({ id: 'voices', tag: 'M12', title: 'Voices', slices: [] })), /k-map-ms-line.*<span class="k-map-nofold"><\/span>.*<span class="k-map-id">M12<\/span><b>Voices<\/b><\/button><span class="k-map-prog">Not planned yet<\/span>/);
    assert.doesNotMatch(box('folded', true), /a-pose-character-pipeline/, 'its long id is nowhere on it');
  });

  test('the Roadmap opens at 100% on the milestone under way: what is above it stays in view when both fit, else it starts under the window\'s top', () => {
    const one = (file: string, done: boolean) => ({ ...slices[3], specPath: file, specFile: file, needs: [], checked: done, record: done ? (record('done') as never) : null });
    const done1 = milestone({ id: 'A', slices: [one('a', true)] });
    const done2 = milestone({ id: 'B', slices: [one('b', true)] });
    const now = milestone({ id: 'C', slices: [one('c', true), one('d', false)] });
    const later = milestone({ id: 'D', slices: [] });
    const all = [done1, done2, now, later];
    const shown = entriesOf({ ...plan(), milestones: all } as Plan);
    assert.equal(openedOn(all, shown)?.id, 'C');
    // (every slice in: the next to plan; nothing left at all: the last)
    assert.equal(openedOn([done1, later], shown)?.id, 'D');
    assert.equal(openedOn([done1, done2], shown)?.id, 'B');
    const { bands } = mapLayout(all, new Set(['A', 'B']));
    const c = bands[2];
    assert.deepEqual(readingAt(bands, 'C', 900), { x: 28, y: 20, zoom: 1 }, 'the folded lines above it are in view');
    assert.deepEqual(readingAt(bands, 'C', c.h + 60), { x: 28, y: 20 - c.y, zoom: 1 }, 'a short window: it starts just under the top');
    assert.deepEqual(readingAt(bands, 'nowhere', 900), { x: 28, y: 20, zoom: 1 });
  });

  test('Needs you: one card each, the stuck first, then a usage limit that stopped work, then questions; each with buttons that name what they do', () => {
    const asked: string[] = [];
    const act = { fix: (p: string) => void asked.push(`fix ${p}`), retry: (p: string) => void asked.push(`retry ${p}`), open: noop };
    const limit = limitRow({ runnerKind: 'claude', tool: 'Claude Code', agents: ['Lead', 'Coder'], sessions: ['s1', 's2'], resetsAt: new Date(2026, 10, 20, 19, 30).getTime() }, { carryOnLimit: (kind) => void asked.push(`carry on ${kind}`), openUsage: () => void asked.push('usage') }, NOW);
    const question = { key: 'need:c9:q1', status: 'needs' as const, title: 'Lead asks', meta: 'Which colour?', actions: [{ label: 'Blue', run: noop }] };
    const list = homeActions(entries, [question, limit], act);
    assert.deepEqual(list.map((action) => [action.kind, action.where, action.title]), [['failed', 'v1 · 03', 'Scrapbook grid'], ['limit', 'AI tool', 'Claude Code is out of usage'], ['question', 'Chat', 'Lead asks']]);
    // A failure: never a bare Retry. Lead looks first; trying again is named
    assert.deepEqual(list[0].buttons.map((button) => button.label), ['Fix it with Lead', 'Try again']);
    list[0].buttons.forEach((button) => button.run());
    // A usage limit: which tool, who stopped, when it starts again, and what Relay does then
    assert.equal(list[1].why, 'Lead and Coder stopped part-way, with nothing else to run on. Its usage starts again at 19:30: Relay carries on by itself then.');
    assert.deepEqual(list[1].buttons.map((button) => button.label), ['Carry on now', 'See usage']);
    list[1].buttons.forEach((button) => button.run());
    assert.deepEqual(asked, ['fix .relay/milestones/v1/03-grid.md', 'retry .relay/milestones/v1/03-grid.md', 'carry on claude', 'usage']);
    // (a tool that does not say when: said, and left to the owner)
    assert.equal(limitRow({ runnerKind: 'agy', tool: 'Antigravity', agents: ['Coder'], sessions: ['s3'], resetsAt: null }, {}, NOW).meta, 'Coder stopped part-way, with nothing else to run on. Antigravity does not say when its usage starts again: carry on when it is back.');
    assert.equal(startsAgain(new Date(2026, 10, 24, 9, 5).getTime(), NOW), 'on Tuesday at 09:05');
    const html = renderToStaticMarkup(<ActionCards actions={list} />);
    assert.match(html, /<article class="k-acard k-act k-act-limit" aria-label="Usage limit: Claude Code is out of usage"><div class="k-acard-head"><span class="k-actpill k-act-limit">Usage limit<\/span>/);
    assert.doesNotMatch(html, /Plan to agree|Ready to approve|Approve|Agree the plan|Ask for changes/);
  });
});

suite('Release is the last step, and pull requests (docs/plans/relay-core.md, rule 7 and decision 6)', () => {
  const done = slices.map((one) => ({ ...one, record: record('done', { mergedAt: NOW - 30 * MIN, updatedAt: NOW - 30 * MIN }) as never }));
  const release = (more: Partial<NonNullable<PlanMilestone['release']>> = {}): NonNullable<PlanMilestone['release']> => ({ state: 'ready', version: null, notes: '# M5 · Foundation\n\n## New\n- The sum of two numbers is shown.\n\n## Fixed\n- Totals round to two places.', runs: 'Runs npm run release in the project\'s folder. It can push to GitHub.', notYet: false, found: null, safe: null, already: null, output: null, releasedAt: null, ...more });
  const finished = (more: Partial<NonNullable<PlanMilestone['release']>> = {}) => milestone({ tag: 'M5', slices: done, record: null, release: release(more) });
  const calls: string[] = [];
  const more = { retry: noop, retryMilestone: noop, commitFirst: noop, release: (id: string) => void calls.push(`release ${id}`), releaseNotYet: (id: string) => void calls.push(`not yet ${id}`), fixRelease: (id: string) => void calls.push(`fix ${id}`) };
  const cards = (m: PlanMilestone) => {
    const { entries: drawn, others } = feedOf(plan(m), undefined, new Proxy({}, { get: () => noop }) as never, more);
    return homeActions(drawn, others, { retry: noop, open: noop });
  };

  test('a milestone whose every slice is merged is ready to release: one card, "Release", with its notes folded, what will run in one plain line, and Release or Not yet', () => {
    const ready = finished();
    assert.deepEqual(needsOf(plan(ready), undefined).map((need) => [need.key, need.why]), [['release:v1', 'release']]);
    assert.deepEqual(needKinds(needsOf(plan(ready), undefined)), { failed: 0, question: 0, limit: 0, release: 1 });
    const [card] = cards(ready);
    assert.deepEqual([card.key, card.kind, card.where, card.title, card.why, card.buttons.map((button) => button.label)], ['release:v1', 'release', 'Milestone', 'M5 · Foundation is ready to release', 'Runs npm run release in the project\'s folder. It can push to GitHub.', ['Release', 'Not yet']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(calls.splice(0), ['release v1', 'not yet v1']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />);
    assert.match(html, /<article class="k-acard k-act k-act-release" aria-label="Release: M5 · Foundation is ready to release"><div class="k-acard-head"><span class="k-actpill k-act-release">Release<\/span><span class="k-acard-where">Milestone<\/span><\/div>/);
    assert.match(html, /<p class="k-acard-why">Runs npm run release in the project&#x27;s folder\. It can push to GitHub\.<\/p><details class="k-fold"><summary><b>Release notes<\/b><\/summary>.*<h2[^>]*>New<\/h2>.*The sum of two numbers is shown\..*<\/details><div class="k-acard-do"><button type="button" class="k-btn k-btn-primary k-btn-sm">Release<\/button><button type="button" class="k-btn k-btn-sm">Not yet<\/button><\/div>/);
    // A tagged release says the version it would be
    assert.equal(cards(finished({ version: 'v1.4.0', runs: 'Tags v1.4.0 and pushes main and the tag to GitHub.' }))[0].why, 'It would be v1.4.0. Tags v1.4.0 and pushes main and the tag to GitHub.');
    // Not before its last slice is merged, and never once it is released or put off
    assert.deepEqual([cards(milestone({ release: null })).filter((one) => one.kind === 'release'), cards(finished({ notYet: true })), cards(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), cards(finished({ state: 'releasing' }))], [[], [], [], []]);
  });

  test('how a milestone\'s release stands is one word on every screen: Ready to release, Releasing, Released with its version, Release failed', () => {
    const said = (m: PlanMilestone) => [milestoneStanding(m), milestoneLine(m, entriesOf(plan(m)), NOW)];
    assert.deepEqual(said(finished()), [{ word: 'Ready to release', tone: 'needs' }, 'Ready to release']);
    assert.deepEqual(said(finished({ notYet: true })), [{ word: 'Ready to release', tone: 'quiet' }, 'Ready to release']);
    assert.deepEqual(said(finished({ state: 'releasing' })), [{ word: 'Releasing', tone: 'work' }, 'Releasing']);
    assert.deepEqual(said(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), [{ word: 'Released v1.4.0', tone: 'done' }, 'Released v1.4.0 · 2h ago']);
    assert.deepEqual(said(finished({ state: 'failed' })), [{ word: 'Release failed', tone: 'bad' }, 'Release failed']);
    // (a milestone with a slice still to come is never any of these, whatever an old release of it says)
    assert.equal(milestoneStanding(milestone({ release: release({ state: 'released', version: 'v1.3.0' }) })).word, 'Being built');
    // The Roadmap's folded line says it too
    assert.match(renderToStaticMarkup(<MilestoneBox data={{ milestone: finished({ state: 'released', version: 'v1.4.0' }), current: false, kind: 'folded', folds: true }} />), /Released v1\.4\.0 · 8 slices/);
  });

  test('the milestone\'s page: Ready to release with what will run, its notes and Release; "Not yet" keeps it there, quietly; Released says its version and when', () => {
    const page = (m: PlanMilestone) => renderToStaticMarkup(<MilestonePage milestone={m} entries={entriesOf(plan(m))} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={more} now={NOW} />);
    assert.match(page(finished()), /<span class="k-chip k-chip-accent k-chip-release">Ready to release<\/span>.*<section class="k-box k-box-release" aria-label="Its release"><h3>Ready to release<\/h3><p class="rl-muted">Runs npm run release in the project&#x27;s folder\. It can push to GitHub\.<\/p><details class="k-fold"><summary><b>Release notes<\/b><\/summary>.*<\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary">Release<\/button><button type="button" class="k-btn">Not yet<\/button><\/div><\/section>/);
    const quiet = page(finished({ notYet: true }));
    assert.match(quiet, /<section class="k-box" aria-label="Its release"><h3>Ready to release<\/h3>.*<button type="button" class="k-btn k-btn-primary">Release<\/button><\/div><\/section>/);
    assert.doesNotMatch(quiet, />Not yet</);
    assert.match(page(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), /<span class="k-chip k-chip-accent k-chip-done">Released v1\.4\.0<\/span>.*<section class="k-box" aria-label="Its release"><div class="k-line">.*<b>Released v1\.4\.0<\/b><span class="k-hint">2h ago<\/span><\/div><details class="k-fold">/);
    assert.doesNotMatch(page(milestone()), /Its release/);
  });

  test('a release that failed: what Lead found and what was already done, with buttons that name what they do; never a bare Retry, and no trying again where it is not safe', () => {
    const failed = finished({ state: 'failed', version: 'v1.4.0', found: 'The remote refused the push: this computer is not signed in.', safe: false, already: 'The tag v1.4.0 was made here, but is not on GitHub.', output: 'remote: Permission denied' });
    const [card] = cards(failed);
    assert.deepEqual([card.kind, card.word, card.title, card.why, card.buttons.map((button) => button.label)], ['release', 'Release failed', 'The release of M5 · Foundation failed', 'The remote refused the push: this computer is not signed in. The tag v1.4.0 was made here, but is not on GitHub.', ['Ask Lead to fix the release', 'Not yet']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(calls.splice(0), ['fix v1', 'not yet v1']);
    // Safe to try again (or not known): trying again is offered, by name
    assert.deepEqual(cards(finished({ state: 'failed', found: 'The network dropped.', safe: true }))[0].buttons.map((button) => button.label), ['Try the release again', 'Ask Lead to fix the release', 'Not yet']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />) + renderToStaticMarkup(<MilestonePage milestone={failed} entries={entriesOf(plan(failed))} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={more} now={NOW} />);
    assert.match(html, /<span class="k-actpill k-act-release">Release failed<\/span>/);
    assert.match(html, /<section class="k-box k-box-bad" aria-label="Its release"><h3>The release failed<\/h3><p>The remote refused the push: this computer is not signed in\.<\/p><p class="rl-muted">The tag v1\.4\.0 was made here, but is not on GitHub\.<\/p><details class="k-fold"><summary><b>The output<\/b>.*<pre class="rl-out">remote: Permission denied<\/pre><\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary">Ask Lead to fix the release<\/button><\/div><\/section>/);
    assert.doesNotMatch(html, />Retry<|>Try again</);
  });

  test('pull-request mode: a slice whose pull request is open says so and waits on nobody; closed without being merged, it offers Build it again or Drop the slice', () => {
    const put = slice('11-pr.md', 'Export', 'Merging', { record: record('merging', { pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'open' } }) as never });
    const open = entriesOf(plan(milestone({ slices: [put] })))[0];
    assert.deepEqual([standingOf(open), open.group, boardColumnOf(open), needsOf(plan(milestone({ slices: [put] })), undefined)], [{ word: 'Pull request open', tone: 'work' }, 'active', 'progress', []]);
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={open} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />), /<span class="k-chip k-chip-work">Pull request open<\/span>.*class="k-disc" aria-expanded="false">.*More details/);
    const closed = slice('11-pr.md', 'Export', 'Failed', { record: record('failed', { reason: 'its pull request #7 was closed without being merged', retry: 'build', pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'closed' }, failure: { owner: 'closed', branch: null, again: '', output: null, tried: [] } }) as never });
    const entry = entriesOf(plan(milestone({ slices: [closed] })))[0];
    const asked: string[] = [];
    const [card] = homeActions([entry], [], { retry: (p) => void asked.push(`build ${p}`), drop: (p) => void asked.push(`drop ${p}`), open: noop });
    assert.deepEqual([card.kind, card.word, card.why, card.buttons.map((button) => button.label)], ['failed', 'Pull request closed', 'Its pull request #7 was closed without being merged.', ['Build it again', 'Drop the slice']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(asked, ['build .relay/milestones/v1/11-pr.md', 'drop .relay/milestones/v1/11-pr.md']);
    const page = renderToStaticMarkup(<SlicePage bridge={bridge} entry={entry} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.match(page, /<h3>Its pull request #7 was closed without being merged\.<\/h3>.*<button type="button" class="k-btn k-btn-primary">Build it again<\/button><button type="button" class="k-btn">Drop the slice<\/button>/);
    assert.doesNotMatch(page, />Try again<|Fix it with Lead/);
  });
});
