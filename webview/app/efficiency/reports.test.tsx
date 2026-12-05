// The Reports tab: the milestone list and its choice, a panel's figures and arrows, the ranked slices and the usage drawer.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { MilestoneReport, MilestoneRow, SliceUsage } from '../../../src/shared/contracts/efficiency';
import type { Bridge } from '../bridge';
import { createSpatialDom, noop } from '../shell/shellTestKit';
import type { EfficiencyRoute, RelayRoute } from '../shell/routes';
import { Reports } from './Reports';
import type { EfficiencyRows } from './useEfficiency';

const tokens = { input: 1000, cached: 0, written: 0, output: 500 };
const row = (milestoneId: string, finishedAt: number, firstTry: number, extra: Partial<MilestoneRow> = {}): MilestoneRow => ({
  projectId: 'p', milestoneId, name: `Name ${milestoneId}`, finishedAt, slicesMerged: 2, firstTryMerged: 1, minutesTotal: 10, tokens, tag: milestoneId, allMerged: true,
  measures: { tokensPerSlice: 1000, firstTryRate: firstTry, minutesPerSlice: 5 }, ...extra,
});
const report: MilestoneReport = {
  projectId: 'p', milestoneId: 'M2', tokens, stepMinutes: { build: 5, test: 2, review: 2, merge: 1 },
  slices: [
    { sliceId: '01', specPath: 'm/M2/01-small.md', title: 'Small one', tokensTotal: 100, tokensRecorded: true, minutes: 2, retries: 0 },
    { sliceId: '02', specPath: 'm/M2/02-big.md', title: 'Big one', tokensTotal: 900, tokensRecorded: true, minutes: 8, retries: 2 },
    { sliceId: '03', specPath: 'm/M2/03-none.md', title: 'No records', tokensTotal: 0, tokensRecorded: false, minutes: 1, retries: 0 },
  ],
};
const usage: SliceUsage = { sliceId: '02', tokens, tokensRecorded: true, stepMinutes: { build: 5, test: 1, review: 1, merge: 1 }, minutes: 8, heldMinutes: 0, retries: 0, tries: [{ n: 1, tokens: 1500, minutes: 8, outcome: 'merged' }], findings: [] };

suite('Reports tab', () => {
  let dom: ReturnType<typeof createSpatialDom>;
  let root: Root;
  let asked: string[];
  setup(() => {
    dom = createSpatialDom(1440, 900);
    asked = [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(dom.container as unknown as Element);
    (Object.getPrototypeOf(dom.container) as { scrollIntoView?: () => void }).scrollIntoView = noop;
  });
  teardown(async () => {
    await act(async () => root.unmount());
    dom.restore();
  });

  const bridge = (): Bridge => {
    const answer = (view: string) => (view === 'efficiency:report:M2' ? report : view.startsWith('efficiency:slice:') ? usage : undefined);
    return { peekView: (view: string) => answer(view), watchView: (view: string, fn: (v: unknown) => void) => (asked.push(view), fn(answer(view)), noop) } as unknown as Bridge;
  };
  const data = (rows: MilestoneRow[]): EfficiencyRows => ({ rows, unread: [], loading: false, bridgeOf: bridge });
  const base: EfficiencyRoute = { kind: 'efficiency', tab: 'reports', scope: 'all' };
  const rows = [row('M1', 100, 0.78), row('M2', 200, 0.5)];
  const went: RelayRoute[] = [];
  async function show(route: EfficiencyRoute, list = rows) {
    await act(async () => root.render(<Reports data={data(list)} route={route} onRoute={(next) => void went.push(next)} />));
  }
  const text = () => dom.container.textContent;
  const click = (found: ReturnType<typeof dom.container.findAll>[number]) => act(async () => found.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 }));
  const buttons = (pattern: RegExp) => dom.container.ownerDocument.findAll((n) => n.tagName === 'BUTTON' && pattern.test(`${n.getAttribute('aria-label') ?? ''}${n.textContent}`));

  test('with no milestone in the address the newest is shown and marked, and choosing one changes the address (rep-default)', async () => {
    went.length = 0;
    await show(base);
    const current = dom.container.findAll((n) => n.getAttribute('aria-current') === 'true');
    assert.equal(current.length, 1);
    assert.match(current[0].getAttribute('aria-label') ?? '', /^M2 /);
    assert.deepEqual(dom.container.findAll((n) => n.tagName === 'BUTTON' && n.className === 'k-ld-row').map((n) => n.getAttribute('aria-label')?.slice(0, 2)), ['M2', 'M1'], 'newest first');
    await click(buttons(/^M1 /)[0]);
    assert.deepEqual(went.at(-1), { ...base, report: { projectId: 'p', milestoneId: 'M1' } });
  });

  test('chosen is true only with a milestone in the address, and the back control clears it (rep-narrow)', async () => {
    went.length = 0;
    await show(base);
    assert.equal(dom.container.findAll((n) => n.getAttribute('data-chosen') !== null)[0].getAttribute('data-chosen'), 'false');
    await show({ ...base, report: { projectId: 'p', milestoneId: 'M1' } });
    assert.equal(dom.container.findAll((n) => n.getAttribute('data-chosen') !== null)[0].getAttribute('data-chosen'), 'true');
    await click(buttons(/All milestones/)[0]);
    assert.deepEqual(went.at(-1), { ...base, report: undefined });
  });

  test('a panel shows its figures with an arrow saying where it came from; the first has none (rep-panel)', async () => {
    await show(base);
    const arrows = dom.container.findAll((n) => n.className.includes('rp-arrow'));
    assert.ok(arrows.some((a) => a.getAttribute('aria-label') === '↓ from 78% in M1' && a.getAttribute('title') === '↓ from 78% in M1'));
    const first = dom.container.findAll((n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').startsWith('M1 '))[0];
    assert.ok(first.findAll((n) => n.className.includes('rp-arrow')).every((a) => a.getAttribute('aria-label') === '— nothing before it'));
    await show(base, [row('M1', 100, 0.78), row('M2', 200, 0.5, { allMerged: false })]);
    assert.match(text(), /so far/);
  });

  test('slices are ranked by tokens with retries, tokens and minutes, and one without token records says so (rep-rows)', async () => {
    await show(base);
    const names = dom.container.findAll((n) => n.className === 'rp-slice-name').map((n) => n.textContent);
    assert.deepEqual(names, ['Big one', 'Small one', 'No records']);
    assert.match(text(), /↻ 2 retries/);
    assert.match(text(), /900/);
    assert.match(text(), /8 min/);
    assert.match(text(), /no token records/);
  });

  test('a slice opens the drawer with its usage over its own line, and closing returns to the report (rep-drawer)', async () => {
    went.length = 0;
    await show(base);
    await click(buttons(/Big one, opens/)[0]);
    assert.deepEqual(went.at(-1), { ...base, report: { projectId: 'p', milestoneId: 'M2', slice: '02-big.md' } });
    await show({ ...base, report: { projectId: 'p', milestoneId: 'M2', slice: '02-big.md' } });
    assert.ok(asked.includes('efficiency:slice:m/M2/02-big.md'));
    assert.match(text(), /M2 · 02/);
    assert.match(text(), /Tokens/);
    await click(buttons(/Open the slice/)[0]);
    assert.deepEqual(went.at(-1), { kind: 'project', projectId: 'p', section: 'roadmap', drawer: { kind: 'slice', specPath: 'm/M2/02-big.md', tab: 'usage' } });
  });
});
