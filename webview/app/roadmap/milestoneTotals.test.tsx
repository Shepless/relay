import * as assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import type { MilestoneReport } from '../../../src/shared/contracts/efficiency';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Trace } from '../../../src/shared/contracts/trace';
import { usageTotal } from '../efficiency/useSliceUsage';
import { InsideRelay } from '../inside';
import { reportUrl } from '../shell/Milestone';
import { entriesOf } from '../shell/model';
import { routeFromLocation } from '../shell/routes';
import { createSpatialDom, milestone, noop, plan } from '../shell/shellTestKit';
import { RoadmapPage, type RoadmapPageProps } from './RoadmapPage';
import { sliceTokens } from './useTotals';

type Dom = ReturnType<typeof createSpatialDom>;

const MILESTONES: PlanMilestone[] = [milestone()];
const ENTRIES = entriesOf({ ...plan(), milestones: MILESTONES });
const click = (node: any) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

const slice = (tokensRecorded: boolean) => ({ sliceId: 's', specPath: '.relay/a.md', title: 'A', tokensTotal: tokensRecorded ? 1 : 0, tokensRecorded, minutes: 1, retries: 0 });
/** v1's report: 9.4M tokens over its slices. */
const REPORT: MilestoneReport = {
  projectId: 'p1',
  milestoneId: 'v1',
  tokens: { input: 2_000_000, cached: 7_000_000, written: 100_000, output: 300_000 },
  stepMinutes: { build: 1, test: 1, review: 1, merge: 1 },
  slices: [slice(true)],
};
const trace = (investigationTokens: number | null): Trace => ({ investigations: [], decisions: [], investigationTokens });

/** Mounts v1 on the Roadmap, its views answered by `views` (by name); under a router when `router`, which reports where it is. */
async function mounted(views: Record<string, unknown>, run: (dom: Dom, at: () => string) => Promise<void>, extra: Partial<RoadmapPageProps> & { router?: boolean } = {}) {
  const dom = createSpatialDom(extra.mobile ? 390 : 1440, 900);
  const doc = dom.container.ownerDocument as any;
  const bridge = { peekView: (view: string) => views[view.startsWith('trace:') ? 'trace' : view.split(':').slice(0, 2).join(':')], watchView: () => noop };
  let where = '';
  function Where() {
    where = useLocation().pathname;
    return null;
  }
  const page: ReactNode = (
    <InsideRelay.Provider value={{ actions: doc.createElement('div'), title: doc.createElement('div') }}>
      <RoadmapPage
        projectId="p1"
        tab="roadmap"
        milestoneId="v1"
        milestones={MILESTONES}
        entries={ENTRIES}
        actions={{ planMilestone: noop, openChat: noop, build: noop }}
        more={{ retryMilestone: noop, commitFirst: noop } as never}
        board={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
        onTab={noop}
        onMilestone={noop}
        onSlice={noop}
        bridge={bridge as never}
        projectRoot="/w"
        mobile={false}
        {...extra}
      />
      {extra.router ? <Where /> : null}
    </InsideRelay.Provider>
  );
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () => root.render(extra.router ? <MemoryRouter initialEntries={['/p/p1/roadmap/v1']}>{page}</MemoryRouter> : page));
    await run(dom, () => where);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
}

const line = (dom: Dom): any => dom.container.findAll((node: any) => node.className === 'k-meter ms-meter')[0]?.childNodes[1];
const reportLink = (dom: Dom): any => dom.container.findAll((node: any) => node.tagName === 'A' && /Report ›/.test(node.textContent))[0];

suite("A milestone's totals, and a way to its report", () => {
  test('totals-line: merged count, tokens on slices and tokens on questions, with Report ›', async () => {
    await mounted({ 'efficiency:report': REPORT, trace: trace(1_300_000) }, async (dom) => {
      assert.equal(line(dom).textContent, '1 of 8 merged · 9.4M tokens on slices · ◇ 1.3M on questions Report ›');
      assert.equal(reportLink(dom).getAttribute('href'), '/efficiency/reports/p1/p1/v1');
    });
  });

  test('totals-line: no questions with records leaves the second figure out', async () => {
    await mounted({ 'efficiency:report': REPORT, trace: trace(null) }, async (dom) => {
      assert.equal(line(dom).textContent, '1 of 8 merged · 9.4M tokens on slices Report ›');
    });
  });

  test('totals-line: no report, or one whose slices recorded nothing, says no token figure and never 0', async () => {
    for (const report of [null, undefined, { ...REPORT, tokens: { input: 0, cached: 0, written: 0, output: 0 }, slices: [slice(false)] }]) {
      await mounted({ 'efficiency:report': report, trace: trace(null) }, async (dom) => {
        assert.equal(line(dom).textContent, '1 of 8 merged');
        assert.equal(reportLink(dom), undefined);
      });
    }
    await mounted({ 'efficiency:report': null, trace: trace(500_000) }, async (dom) => {
      assert.equal(line(dom).textContent, '1 of 8 merged · ◇ 500k on questions Report ›');
    });
  });

  test('totals-line: without a bridge only the merged count shows', async () => {
    await mounted({}, async (dom) => assert.equal(line(dom).textContent, '1 of 8 merged'), { bridge: undefined });
  });

  test("totals-same: the tokens on slices are the Efficiency report's own total", () => {
    assert.equal(sliceTokens(REPORT), usageTotal(REPORT));
    assert.equal(sliceTokens(null), null);
    assert.equal(sliceTokens(undefined), null);
  });

  test('totals-report: Report › goes to Efficiency › Reports with the milestone chosen, on a phone too', async () => {
    assert.deepEqual(routeFromLocation(reportUrl('p1', 'v1')), { kind: 'efficiency', tab: 'reports', scope: 'p1', report: { projectId: 'p1', milestoneId: 'v1' } });
    for (const mobile of [false, true]) {
      await mounted(
        { 'efficiency:report': REPORT, trace: trace(null) },
        async (dom, at) => {
          await act(async () => click(reportLink(dom)));
          assert.equal(at(), '/efficiency/reports/p1/p1/v1');
        },
        { router: true, mobile },
      );
    }
  });
});
