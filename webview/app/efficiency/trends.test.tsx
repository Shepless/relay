// The Trends tab: each panel's own value and pill, the milestone before it within the filter, the marks and the labels.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { MilestoneRow } from '../../../src/shared/contracts/efficiency';
import { createSpatialDom } from '../shell/shellTestKit';
import { Trends } from './Trends';
import type { EfficiencyRows } from './useEfficiency';

const row = (tag: string, at: number, tokens: number | null, first: number | null, minutes: number | null, projectId = 'p'): MilestoneRow => ({
  projectId, milestoneId: tag, name: tag, finishedAt: at, slicesMerged: 2, firstTryMerged: 1, minutesTotal: 5,
  tokens: { input: 1, cached: 0, written: 0, output: 1 }, tag, allMerged: true,
  measures: { tokensPerSlice: tokens, firstTryRate: first, minutesPerSlice: minutes },
});
const data = (rows: MilestoneRow[]): EfficiencyRows => ({ rows, unread: [], loading: false, bridgeOf: () => undefined });

suite('Trends tab', () => {
  let dom: ReturnType<typeof createSpatialDom>;
  let root: Root;
  setup(() => {
    // (the fake DOM's style is a plain object: React sets a custom property through setProperty)
    Object.defineProperty(Object.prototype, 'setProperty', { configurable: true, writable: true, value(this: Record<string, string>, name: string, value: string) { this[name] = value; } });
    dom = createSpatialDom(1440, 900);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(dom.container as unknown as Element);
  });
  teardown(async () => {
    await act(async () => root.unmount());
    dom.restore();
    delete (Object.prototype as { setProperty?: unknown }).setProperty;
  });
  const render = (rows: MilestoneRow[]) => act(async () => root.render(<Trends data={data(rows)} />));
  const text = () => dom.container.textContent;
  const all = (pick: (n: ReturnType<typeof dom.container.findAll>[number]) => boolean) => dom.container.findAll(pick);
  const cls = (name: string) => all((n) => (n.getAttribute('class') ?? '').split(' ').includes(name));

  test('each panel shows the latest value and a pill against the one before; the first has a grey pill (trend-pill)', async () => {
    await render([row('M11', 1, 100, 0.78, 10), row('M12', 2, 80, 0.9, 12)]);
    assert.match(text(), /Latest M12 · against M11/);
    assert.match(text(), /↓ from 100 in M11/);
    assert.match(text(), /↑ from 78% in M11/);
    assert.deepEqual(cls('k-chip').map((n) => /k-chip-(\w+)$/.exec(n.getAttribute('class') ?? '')?.[1]), ['done', 'done', 'bad']);
    await render([row('M1', 1, 100, 0.5, 10)]);
    assert.match(text(), /— nothing before it/);
    assert.match(cls('k-chip')[0].getAttribute('class') ?? '', /^k-chip$/);
  });

  test('the milestone before is the previous one of the rows given, which are the filter\'s own (trend-previous)', async () => {
    await render([row('M2', 1, 100, 1, 1, 'a'), row('M5', 2, 50, 1, 1, 'a')]);
    assert.match(text(), /↓ from 100 in M2/);
  });

  test('a worse bar is striped, a worse point a diamond, no records a gap (trend-marks)', async () => {
    await render([row('M1', 1, 100, 0.9, 10), row('M2', 2, null, null, null), row('M3', 3, 200, 0.5, 20)]);
    assert.equal(cls('tr-bar').filter((n) => /tr-worse/.test(n.getAttribute('class') ?? '')).length, 2);
    assert.equal(cls('tr-first').length, 2);
    assert.equal(cls('tr-dot').filter((n) => /tr-worse/.test(n.getAttribute('class') ?? '')).length, 1);
    assert.equal(cls('tr-gap').length, 3);
    assert.match(text(), /no records/);
  });

  test('each plot is an image whose label lists every value (trend-a11y)', async () => {
    await render([row('M1', 1, 100, 0.9, 10), row('M2', 2, 200, 0.5, 20)]);
    const plots = all((n) => n.getAttribute('role') === 'img').map((n) => n.getAttribute('aria-label'));
    assert.equal(plots.length, 3);
    assert.equal(plots[0], 'Tokens per slice: M1 100, M2 200');
    assert.equal(plots[1], 'Merged first try: M1 90%, M2 50%');
  });

  test('only the newest six are charted; the table under More details has every milestone', async () => {
    await render(Array.from({ length: 8 }, (_, i) => row(`M${i + 1}`, i, 10 + i, 0.5, 5)));
    assert.doesNotMatch(all((n) => n.getAttribute('role') === 'img')[0].getAttribute('aria-label') ?? '', /M2 /);
    assert.equal(all((n) => n.tagName === 'TR').length, 0);
    const more = all((n) => n.tagName === 'BUTTON' && /More details/.test(n.textContent))[0];
    await act(async () => more.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 }));
    assert.equal(all((n) => n.tagName === 'TR').length, 9);
  });
});
