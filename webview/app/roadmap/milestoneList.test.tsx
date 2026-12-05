import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { entriesOf, type SliceEntry } from '../shell/model';
import { createSpatialDom } from '../shell/shellTestKit';
import { MilestoneList, defaultMilestone, panelLine, type MilestoneListProps } from './MilestoneList';

const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'roadmap', 'milestoneList.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const noop = () => undefined;

const slice = (ms: string, file: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({
  specPath: `.relay/milestones/${ms}/${file}`,
  specFile: file,
  title: file,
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

/** A milestone of `done` merged and `todo` planned slices; `work` of the planned are being built. */
const ms = (n: number, done: number, todo: number, extra: Partial<PlanMilestone> & { work?: number } = {}): PlanMilestone => {
  const id = `m${n}`;
  const { work = 0, ...rest } = extra;
  const slices = [
    ...Array.from({ length: done }, (_, i) => slice(id, `0${i}-d.md`, { checked: true })),
    ...Array.from({ length: todo }, (_, i) => slice(id, `1${i}-t.md`, i < work ? building : {})),
  ];
  return {
    id,
    tag: `M${n}`,
    title: `Milestone ${n}`,
    status: 'In progress',
    tone: 'working',
    hint: '',
    summary: [],
    roadmapPath: null,
    total: slices.length,
    done,
    canPlan: false,
    ready: slices.filter((s) => !s.checked && !s.record).map((s) => s.specPath),
    serial: false,
    next: null,
    planning: null,
    slices,
    record: todo ? { branch: `milestone/${id}`, baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null } : { branch: `milestone/${id}`, baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc', mergedAt: 1 },
    ...rest,
  };
};

const release = (state: 'ready' | 'released', version: string) => ({ state, version, notes: '', runs: '', notYet: false, found: null, safe: null, already: null, output: null, releasedAt: null });
const entriesFor = (milestones: PlanMilestone[]): SliceEntry[] => entriesOf({ milestones } as unknown as Plan);
const asking = (entries: SliceEntry[], count: number): SliceEntry[] => {
  let left = count;
  return entries.map((entry) => (entry.phase !== 'done' && left-- > 0 ? { ...entry, question: { key: entry.slice.specPath, title: 'Which?', actions: [] } } : entry));
};
const render = (milestones: PlanMilestone[], props: Partial<MilestoneListProps> = {}, entries = entriesFor(milestones)) =>
  renderToStaticMarkup(<MilestoneList milestones={milestones} entries={entries} selected={null} onPick={noop} filter="all" onFilter={noop} {...props} />);
const rows = (html: string) => [...html.matchAll(/<button type="button" class="k-ld-row" aria-label="([^"]*)"( aria-current="true")?/g)].map((m) => ({ label: m[1], current: !!m[2] }));

suite('MilestoneList: the Roadmap\'s milestone list', () => {
  test('list-two-shapes: an unfinished milestone is a panel with tag, name, chip, bar and count; a finished one is a line with its version', () => {
    const list = [ms(1, 2, 0, { release: release('released', 'v1.0.0') }), ms(2, 3, 0, { release: release('ready', 'v1.1.0') }), ms(3, 22, 12)];
    const html = render(list);
    assert.match(html, /<span class="ml-item" data-milestone-id="m3"><span class="ml-top"><span class="ml-code">M3<\/span><span class="ml-name">Milestone 3<\/span><span class="k-chip[^"]*">/);
    assert.match(html, /data-milestone-id="m3"[\s\S]*role="img" aria-label="22 of 34 merged"[\s\S]*<span class="ml-count">22 of 34<\/span>/);
    assert.match(html, /<span class="ml-done" data-milestone-id="m1"><span class="ml-dot" aria-hidden="true"><\/span><span class="ml-code">M1<\/span><span class="ml-name">Milestone 1<\/span><span class="ml-ver">v1.0.0<\/span>/);
    assert.match(html, /data-milestone-id="m2"[\s\S]*?<span class="ml-ver ml-ready">ready to release<\/span>/);
    assert.ok(html.indexOf('>Unfinished<') < html.indexOf('data-milestone-id="m3"') && html.indexOf('>Finished<') < html.indexOf('data-milestone-id="m2"'));
    assert.doesNotMatch(html.slice(html.indexOf('class="ml-done"')), /k-chip|role="img"/, 'a finished line has no chip and no bar');
    const notYet = ms(4, 2, 0, { release: { ...release('ready', 'v1.2.0'), notYet: true } });
    const held = render([notYet]);
    assert.doesNotMatch(held, /v1\.2\.0|ml-ver/, 'a release held back with "Not yet" shows no version');
    assert.deepEqual(rows(held).map((r) => r.label), ['M4 Milestone 4, finished']);
  });

  test('list-one-line: the quiet line is needs you, else being worked on, else the plan\'s hint, and never more than one', () => {
    const m = ms(1, 1, 4, { work: 2, hint: 'Starts when M0 is released' });
    const all = entriesFor([m]);
    assert.deepEqual(panelLine(m, asking(all, 2)), { text: '● 2 needs you', needs: true });
    assert.deepEqual(panelLine(m, all), { text: '2 being worked on', needs: false });
    const idle = ms(1, 1, 4, { hint: 'Starts when M0 is released' });
    assert.deepEqual(panelLine(idle, entriesFor([idle])), { text: 'Starts when M0 is released', needs: false });
    const bare = ms(1, 1, 4);
    assert.equal(panelLine(bare, entriesFor([bare])), null);
    const html = render([m], {}, asking(all, 1));
    assert.equal(html.match(/class="ml-line/g)?.length, 1);
    assert.match(html, /<span class="ml-line ml-needs">● 1 needs you<\/span>/);
    assert.equal(render([bare]).match(/class="ml-line/g), null);
  });

  test('list-folds: the three newest finished show, newest first; "Show n older" shows the rest; the chips filter and carry counts', async () => {
    const list = [...Array.from({ length: 6 }, (_, i) => ms(i + 1, 2, 0)), ms(7, 1, 3, { work: 1 }), ms(8, 0, 2)];
    const html = render(list);
    assert.deepEqual([...html.matchAll(/class="ml-done" data-milestone-id="(m\d)"/g)].map((m) => m[1]), ['m6', 'm5', 'm4']);
    assert.match(html, /<button type="button" class="ml-older">Show 3 older<\/button>/);
    assert.match(render(list, { selected: 'm1' }), /data-milestone-id="m1"/, 'an older one that is chosen is shown');
    const chips = [...html.matchAll(/class="k-fchip" aria-pressed="(true|false)"><span>(\w+)<\/span><span class="k-fchip-n">(\d+)<\/span>/g)].map((m) => `${m[2]} ${m[3]}${m[1] === 'true' ? '*' : ''}`);
    assert.deepEqual(chips, ['All 8*', 'Active 1', 'Planned 1', 'Failed 0', 'Done 6']);
    const planned = render(list, { filter: 'planned' });
    assert.deepEqual(rows(planned).map((r) => r.label.split(',')[0]), ['M8 Milestone 8']);
    assert.doesNotMatch(planned, />Finished</);
    assert.match(render(list, { filter: 'failed' }), /No milestones here\./);

    const dom = createSpatialDom(1440, 900);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const picked: string[] = [];
    try {
      await act(async () => {
        root.render(<MilestoneList milestones={list} entries={entriesFor(list)} onPick={(id) => picked.push(id)} filter="all" onFilter={(f) => picked.push(f)} />);
      });
      const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
      await act(async () => click(dom.container.querySelector('.ml-older')));
      assert.equal(dom.container.findAll((n: any) => n.matches('.ml-done')).length, 6);
      assert.equal(dom.container.querySelector('.ml-older'), null);
      await act(async () => {
        click(dom.container.querySelector('.k-ld-row'));
        click(dom.container.findAll((n: any) => n.matches('.k-fchip'))[4]);
      });
      assert.deepEqual(picked, ['m7', 'done']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test('list-default: the first Active, else the first Planned, else the newest Finished', () => {
    const done1 = ms(1, 2, 0);
    const done2 = ms(2, 2, 0);
    const planned = ms(3, 0, 2);
    const active = ms(4, 1, 2, { work: 1 });
    const active2 = ms(5, 1, 2, { work: 1 });
    const pick = (list: PlanMilestone[]) => defaultMilestone(list, entriesFor(list))?.id;
    assert.equal(pick([done1, done2, planned, active, active2]), 'm4');
    assert.equal(pick([done1, done2, planned]), 'm3');
    assert.equal(pick([done1, done2]), 'm2');
    assert.equal(pick([]), undefined);
  });

  test('list-a11y: the chosen row has aria-current, and every row is a button labelled with its full facts', () => {
    const list = [ms(1, 2, 0, { release: release('released', 'v1.0.0') }), ms(2, 22, 12, { work: 3 })];
    const found = rows(render(list, { selected: 'm2' }));
    assert.deepEqual(found, [
      { label: 'M2 Milestone 2, Being built, 22 of 34 merged, 3 being worked on', current: true },
      { label: 'M1 Milestone 1, finished, v1.0.0', current: false },
    ]);
  });

  test('list-scales: with 40 milestones, 30 finished, the list is under two screens tall at 1440', () => {
    const list = [...Array.from({ length: 30 }, (_, i) => ms(i + 1, 2, 0)), ...Array.from({ length: 10 }, (_, i) => ms(i + 31, 1, 3, { hint: 'Next up' }))];
    const html = render(list);
    const panels = html.match(/class="ml-item"/g)?.length ?? 0;
    const lines = html.match(/class="ml-done"/g)?.length ?? 0;
    assert.deepEqual([panels, lines], [10, 3]);
    assert.match(css, /\.k-ld-row:has\(> \.ml-done\)\{min-height:36px/);
    // (not measured: counts times assumed heights; the real height is for the screenshot audit once the page mounts the list)
    // A panel is three lines of text in a padded row (about 84px), a finished line 36px; the chips, two headings and the fold about 160px
    const tall = panels * 84 + lines * 36 + 160;
    assert.ok(tall < 2 * 900, `about ${tall}px tall by the assumed heights`);
  });
});
