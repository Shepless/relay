import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceKind } from '../../../src/shared/sliceKinds';
import { entriesOf, type SliceEntry } from '../shell/model';
import { createSpatialDom } from '../shell/shellTestKit';
import { MilestoneItems, NEXT_SHOWN, itemGroups, type MilestoneItemsProps } from './MilestoneItems';

const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'roadmap', 'milestoneItems.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const noop = () => undefined;

const slice = (file: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({
  specPath: `.relay/milestones/m1/${file}`,
  specFile: file,
  title: `Slice ${file}`,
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

const building = { record: { id: 'r', project: '/w', specPath: 'x', state: 'building', reason: null, runId: 'run', mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: 1, updatedAt: 2, detail: '', tries: null, retry: null } } as unknown as Partial<PlanSlice>;

interface Shape {
  done?: number;
  work?: number;
  ready?: number;
  waiting?: number;
  /** Each slice's kind, in order (done, work, ready, waiting); none past its end. */
  kinds?: (SliceKind | null)[];
}

/** A milestone of merged, being-built, ready and waiting slices, in that order. */
const ms = ({ done = 0, work = 0, ready = 0, waiting = 0, kinds = [] }: Shape): PlanMilestone => {
  const n = (i: number) => String(i + 10);
  let i = 0;
  const next = (extra: Partial<PlanSlice>) => {
    const at = i++;
    return slice(`${n(at)}-s.md`, { ...extra, kind: kinds[at] ?? null });
  };
  const slices = [
    ...Array.from({ length: done }, () => next({ checked: true, line: 'Merged' })),
    ...Array.from({ length: work }, () => next(building)),
    ...Array.from({ length: ready }, () => next({})),
    ...Array.from({ length: waiting }, (_, w) => next({ needs: [`.relay/milestones/m1/${n(done + work)}-s.md`], line: `Waits ${w}` })),
  ];
  return {
    id: 'm1',
    tag: 'M1',
    title: 'Milestone 1',
    status: 'In progress',
    tone: 'working',
    hint: '',
    summary: [],
    roadmapPath: null,
    total: slices.length,
    done,
    canPlan: false,
    ready: slices.slice(done + work, done + work + ready).map((s) => s.specPath),
    serial: false,
    next: null,
    planning: null,
    slices,
    record: { branch: 'milestone/m1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
  };
};

const entriesFor = (milestone: PlanMilestone): SliceEntry[] => entriesOf({ milestones: [milestone] } as unknown as Plan);
const render = (milestone: PlanMilestone, props: Partial<MilestoneItemsProps> = {}, entries = entriesFor(milestone)) =>
  renderToStaticMarkup(<MilestoneItems milestone={milestone} entries={entries} view="list" onView={noop} onSlice={noop} {...props} />);
const rowsOf = (html: string) => [...html.matchAll(/data-item="\.relay\/milestones\/m1\/(\d+)-s\.md"/g)].map((m) => m[1]);
const chipsOf = (html: string) => [...html.matchAll(/class="k-fchip" aria-pressed="(true|false)"><span>([\w-]+)<\/span><span class="k-fchip-n">(\d+)<\/span>/g)].map((m) => `${m[2]} ${m[3]}${m[1] === 'true' ? '*' : ''}`);
const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

async function mounted(milestone: PlanMilestone, props: Partial<MilestoneItemsProps>, run: (container: any) => Promise<void>) {
  const dom = createSpatialDom(1440, 900);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () => {
      root.render(<MilestoneItems milestone={milestone} entries={entriesFor(milestone)} view="list" onView={noop} onSlice={noop} {...props} />);
    });
    await run(dom.container);
  } finally {
    await act(async () => root.unmount());
  }
}

suite('MilestoneItems: a milestone\'s items, Now, Next and Done', () => {
  test('items-groups: every slice is in exactly one of Now, Next and Done', () => {
    const milestone = ms({ done: 3, work: 2, ready: 2, waiting: 2 });
    const entries = entriesFor(milestone);
    const asked = entries.map((entry, i) => (i === 7 ? { ...entry, group: 'needs' as const, question: { key: 'q', title: 'Which?', actions: [] } } : entry));
    const groups = itemGroups(asked);
    const names = (list: SliceEntry[]) => list.map((entry) => entry.n);
    assert.deepEqual(names(groups.now), ['17', '13', '14'], 'needs you first, then being worked on');
    assert.deepEqual(names(groups.next), ['15', '16', '18']);
    assert.deepEqual(names(groups.done), ['10', '11', '12']);
    const all = [...groups.now, ...groups.next, ...groups.done].map((entry) => entry.slice.specPath);
    assert.equal(all.length, entries.length);
    assert.equal(new Set(all).size, entries.length);
  });

  test('items-folds: Done starts folded with its count; Next shows six, then "and n more"', async () => {
    const milestone = ms({ done: 4, work: 1, ready: 9 });
    const html = render(milestone);
    assert.match(html, /<h4 class="mi-group">Now <span class="mi-n">1<\/span><\/h4>/);
    assert.match(html, /<h4 class="mi-group">Next <span class="mi-n">9<\/span><\/h4>/);
    assert.match(html, /aria-expanded="false">.*<span>Show 4 done<\/span>/);
    assert.equal(rowsOf(html).length, 1 + NEXT_SHOWN, 'no done row, six Next rows');
    assert.match(html, /<button type="button" class="mi-more">and 3 more<\/button>/);
    assert.equal(rowsOf(render(milestone, { selected: { kind: 'slice', specPath: milestone.slices[0].specPath } })).length, 1 + NEXT_SHOWN + 4, 'a chosen done row is never folded away');

    await mounted(milestone, {}, async (container) => {
      await act(async () => click(container.querySelector('.mi-more')));
      assert.equal(container.querySelector('.mi-more'), null);
      await act(async () => click(container.querySelector('.k-disc')));
      assert.equal(container.findAll((n: any) => n.matches('.mi-row')).length, 14);
      assert.ok(container.querySelector('.k-disc').textContent.includes('Hide the 4 done'));
    });
  });

  test('items-folds: closing the Done fold works while a done slice is selected', async () => {
    const milestone = ms({ done: 3, ready: 2 });
    await mounted(milestone, { selected: { kind: 'slice', specPath: milestone.slices[0].specPath } }, async (container) => {
      assert.equal(container.findAll((n: any) => n.matches('.mi-row')).length, 5, 'open for the chosen done row');
      await act(async () => click(container.querySelector('.k-disc')));
      assert.equal(container.findAll((n: any) => n.matches('.mi-row')).length, 2, 'the owner closed it');
    });
  });

  test('items-kinds: chips only above 12 items and only for kinds present; one picked flattens the groups and shows done rows', async () => {
    const small = ms({ done: 4, ready: 8, kinds: Array(12).fill('bug') });
    assert.doesNotMatch(render(small), /k-fchip/, '12 items: no chips');

    const kinds: SliceKind[] = ['bug', 'feature', 'bug', 'tidy', 'feature', 'bug', 'tidy', 'tidy', 'tidy', 'tidy', 'tidy', 'tidy'];
    const milestone = ms({ done: 4, work: 1, ready: 8, kinds: [...kinds, null] });
    const html = render(milestone);
    assert.deepEqual(chipsOf(html), ['All 13*', 'Feature 2', 'Bug 3', 'Tidy-up 7'], 'no Chore chip; the slice with no kind counts only under All');

    await mounted(milestone, {}, async (container) => {
      const chip = (word: string) => container.findAll((n: any) => n.matches('.k-fchip') && n.textContent.startsWith(word))[0];
      await act(async () => click(chip('Bug')));
      assert.equal(container.querySelector('.mi-group'), null, 'no Now / Next headings');
      assert.equal(container.querySelector('.k-disc'), null, 'no Done fold');
      const shown = container.findAll((n: any) => n.matches('.mi-row')).map((n: any) => n.getAttribute('data-item').match(/(\d+)-s/)[1]);
      assert.deepEqual(shown, ['15', '10', '12'], 'what is to do first, then the done bugs');
      await act(async () => click(chip('All')));
      assert.ok(container.querySelector('.mi-group'));
    });
  });

  test('items-row: a row is a button with dot, number, title, one line and its kind mark; clicking calls onSlice', async () => {
    const milestone = ms({ done: 1, work: 1, ready: 1, kinds: ['feature', 'bug', null] });
    const html = render(milestone, { selected: { kind: 'slice', specPath: milestone.slices[1].specPath } });
    const row = html.match(/<button type="button" class="mi-row" data-item="[^"]*11-s\.md"[^>]*>.*?<\/button>/)?.[0] ?? '';
    assert.match(row, /aria-current="true"/);
    assert.match(row, /aria-label="11 Slice 11-s\.md, /);
    assert.match(row, /class="mi-dot"><span class="k-spinner|class="mi-dot"><span[^>]*k-spin/, 'a spinner while worked on');
    assert.match(row, /<span class="mi-num">11<\/span>/);
    assert.match(row, /<span class="mi-name">Slice 11-s\.md<\/span><span class="mi-line">[^<]+<\/span>/);
    assert.match(row, /class="k-kd k-kd-bug"/);
    assert.doesNotMatch(html.match(/<button type="button" class="mi-row" data-item="[^"]*12-s\.md"[^>]*>.*?<\/button>/)?.[0] ?? '', /k-kd/, 'no kind, no mark');

    const opened: string[] = [];
    await mounted(milestone, { onSlice: (p) => opened.push(p) }, async (container) => {
      await act(async () => click(container.querySelector('.mi-row')));
    });
    assert.deepEqual(opened, [milestone.slices[1].specPath]);
  });

  test('items-graph: Graph draws only what is still to do, says how many done are left out, and hides the kind chips', async () => {
    const milestone = ms({ done: 24, work: 2, ready: 6, waiting: 5, kinds: Array(37).fill('tidy') });
    assert.match(render(milestone), /k-fchip/);
    const html = render(milestone, { view: 'graph' });
    assert.doesNotMatch(html, /k-fchip/);
    assert.doesNotMatch(html, /class="mi-row"/);
    const nodes = [...html.matchAll(/data-graph-slice="[^"]*\/(\d+)-s\.md"/g)].map((m) => Number(m[1]));
    assert.equal(nodes.length, 13);
    assert.ok(nodes.every((n) => n >= 34), 'no merged slice is drawn');
    assert.match(html, /<p class="mi-left">24 done are left out<\/p>/);
    assert.match(render(ms({ done: 2 }), { view: 'graph' }), /Nothing left to do\./);

    const views: string[] = [];
    await mounted(milestone, { onView: (v) => views.push(v) }, async (container) => {
      const graph = container.findAll((n: any) => n.tagName?.toLowerCase() === 'button' && n.getAttribute('aria-pressed') === 'false' && n.textContent === 'Graph')[0];
      await act(async () => click(graph));
    });
    assert.deepEqual(views, ['graph']);
  });

  test('items-phone: 37 items render with no fixed width wider than a 390px screen', () => {
    const milestone = ms({ done: 24, work: 2, ready: 6, waiting: 5, kinds: Array(37).fill('chore') });
    const html = render(milestone);
    assert.equal(rowsOf(html).length, 2 + NEXT_SHOWN);
    assert.doesNotMatch(html, /style="[^"]*width:\s*\d{3,}px/, 'no inline width of 100px or more');
    for (const [, prop, px] of css.matchAll(/(?:^|[;{\s])((?:min-|max-)?width|flex-basis)\s*:\s*(\d+)px/g)) {
      assert.ok(Number(px) <= 390, `${prop}: ${px}px fits a phone`);
    }
    assert.match(css, /\.mi-row\{[^}]*min-width:0/, 'a row may shrink');
    assert.match(css, /\.mi-name,\.mi-line\{[^}]*text-overflow:ellipsis/, 'long titles are cut, never scroll');
    assert.match(css, /@media \(max-width:899px\)\{\s*\.mi-row,\.mi-more\{min-height:44px\}/, 'touch-sized rows on a phone');
  });
});
