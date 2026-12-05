import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Decision, Investigation, Trace } from '../../../src/shared/contracts/trace';
import { InsideRelay } from '../inside';
import { entriesOf } from '../shell/model';
import { createSpatialDom, milestone, noop, plan, slices } from '../shell/shellTestKit';
import { decisionDate } from './Decisions';
import { RoadmapPage, type RoadmapPageProps } from './RoadmapPage';
import { traceView } from './useTrace';

type Dom = ReturnType<typeof createSpatialDom>;

const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'roadmap', 'decisions.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const click = (node: any) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

const decision = (n: number, date: string, extra: Partial<Decision> = {}): Decision => ({ id: `v1/d${n}`, n, date, sentence: `Sentence ${n}.`, reason: `Reason ${n}.`, investigationId: null, ...extra });
const question: Investigation = { id: 'v1/i1', n: 1, question: 'Where are the seams?', mode: 'look', state: 'answered', agent: 'Security', working: null, sessionId: null, askedIn: null, answer: 'Here.', shortAnswer: 'Here', reportPath: null, startedAt: 1, answeredAt: 2, tokens: null, minutes: null };
/** Five decisions, newest first, as the `trace:` view gives them; d5 came from Security's question. */
const DECISIONS = [decision(5, '2026-12-04', { investigationId: 'v1/i1' }), decision(4, '2026-12-02'), decision(3, '2026-11-29'), decision(2, '2026-11-27'), decision(1, '2026-11-26')];
const TRACE: Trace = { investigations: [question], decisions: DECISIONS, investigationTokens: null };

/** v1, two of whose slices came from decision 5 and one from decision 1. */
const MILESTONES: PlanMilestone[] = [
  milestone({ slices: slices.map((one, i) => (i === 3 || i === 5 ? { ...one, fromDecision: 'v1/d5' } : i === 4 ? { ...one, fromDecision: 'v1/d1' } : one)) }),
];
const ENTRIES = entriesOf({ ...plan(), milestones: MILESTONES });

interface Seen {
  dom: Dom;
  watched: string[];
  slicesOpened: string[];
  questions: string[];
  scrolled: string[];
}

/** Mounts the page at 1440 wide, its trace read from a fake bridge that answers `trace` for every view it is asked. */
async function mounted(props: Partial<RoadmapPageProps>, trace: Trace | undefined, run: (seen: Seen) => Promise<void>) {
  const dom = createSpatialDom(1440, 900);
  const doc = dom.container.ownerDocument as any;
  const seen: Seen = { dom, watched: [], slicesOpened: [], questions: [], scrolled: [] };
  const proto = Object.getPrototypeOf(dom.container) as { scrollIntoView?: () => void };
  const original = proto.scrollIntoView;
  proto.scrollIntoView = function (this: any) {
    seen.scrolled.push(this.getAttribute?.('data-decision') ?? '');
  };
  const bridge = { peekView: () => trace, watchView: (view: string) => (seen.watched.push(view), noop) };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () =>
      root.render(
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
            onSlice={(specPath) => seen.slicesOpened.push(specPath)}
            onInvestigation={(id) => seen.questions.push(id)}
            bridge={bridge as never}
            projectRoot="/w"
            mobile={false}
            {...props}
          />
        </InsideRelay.Provider>,
      ),
    );
    await run(seen);
  } finally {
    proto.scrollIntoView = original;
    await act(async () => root.unmount());
    dom.restore();
  }
}

/** The nodes of a class under the page, or under one node of it. */
const all = (under: Dom | any, className: string): any[] => ('container' in under ? under.container : under).findAll((node: any) => node.className === className);
const shown = (dom: Dom) => all(dom, 'dec').map((node) => node.getAttribute('data-decision'));
const row = (dom: Dom, id: string): any => all(dom, 'dec').find((node) => node.getAttribute('data-decision') === id);
const buttons = (node: any, text: RegExp) => node.findAll((one: any) => one.tagName === 'BUTTON' && text.test(one.textContent));

suite('Decisions beside a milestone\'s items', () => {
  test('dec-list: newest first with date, sentence and reason; three, then "Show all n" shows them all', async () => {
    await mounted({}, TRACE, async ({ dom, watched }) => {
      assert.ok(watched.includes(traceView('/w', 'v1')), 'read from the view trace:<project folder>:<milestone>');
      assert.equal(traceView('/w', 'v1'), 'trace:/w:v1');
      const column = all(dom, 'dec-col')[0];
      assert.ok(column, 'a column of decisions');
      assert.match(column.textContent, /^Decisions 5/);
      assert.deepEqual(shown(dom), ['v1/d5', 'v1/d4', 'v1/d3']);
      const first = row(dom, 'v1/d5');
      assert.equal(all(first, 'dec-date')[0].textContent, '4 Dec');
      assert.equal(all(first, 'dec-sentence')[0].textContent, 'Sentence 5.');
      assert.equal(all(first, 'dec-why')[0].textContent, 'Reason 5.');
      const more = buttons(column, /^Show all 5$/)[0];
      assert.ok(more, '"Show all 5"');
      await act(async () => click(more));
      assert.deepEqual(shown(dom), ['v1/d5', 'v1/d4', 'v1/d3', 'v1/d2', 'v1/d1']);
      assert.equal(buttons(column, /^Show all/).length, 0, 'gone once all show');
    });
  });

  test('dec-list: a date reads "4 Dec"; one in another shape is left as it is', () => {
    assert.deepEqual([decisionDate('2026-12-04'), decisionDate('2026-01-31'), decisionDate('yesterday')], ['4 Dec', '31 Jan', 'yesterday']);
  });

  test('dec-led-to: "Led to n slices" counts the slices whose plan names it and unfolds them, each opening its drawer; one that led to none has no such link', async () => {
    await mounted({}, TRACE, async ({ dom, slicesOpened, questions }) => {
      const first = row(dom, 'v1/d5');
      const led = buttons(first, /Led to/)[0];
      assert.equal(led.textContent, 'Led to 2 slices ›');
      assert.equal(led.getAttribute('aria-expanded'), 'false');
      assert.equal(all(first, 'dec-slice').length, 0, 'folded until asked');
      await act(async () => click(led));
      const opened = all(first, 'dec-slice');
      assert.deepEqual(opened.map((one: any) => one.textContent), ['04Prompts', '06Voices']);
      await act(async () => click(opened[1]));
      assert.deepEqual(slicesOpened, ['.relay/milestones/v1/06-voices.md']);
      assert.equal(buttons(row(dom, 'v1/d4'), /Led to/).length, 0, 'a decision that led to nothing has no link');
      const from = buttons(first, /From/)[0];
      assert.equal(from.textContent, "◇ From Security's question ›");
      await act(async () => click(from));
      assert.deepEqual(questions, ['v1/i1']);
      assert.equal(buttons(row(dom, 'v1/d4'), /From/).length, 0, 'one with no question has no "From" link');
    });
  });

  test('dec-led-to: one slice reads "Led to 1 slice"', async () => {
    await mounted({}, TRACE, async ({ dom }) => {
      await act(async () => click(buttons(all(dom, 'dec-col')[0], /^Show all/)[0]));
      assert.equal(buttons(row(dom, 'v1/d1'), /Led to/)[0].textContent, 'Led to 1 slice ›');
    });
  });

  test('dec-address: /roadmap/v1/d1 shows v1 with decision 1 marked and scrolled into view, even past the first three', async () => {
    await mounted({ decision: 1 }, TRACE, async ({ dom, scrolled }) => {
      assert.ok(shown(dom).includes('v1/d1'), 'not hidden behind "Show all"');
      assert.equal(row(dom, 'v1/d1').getAttribute('aria-current'), 'true');
      assert.deepEqual(all(dom, 'dec').filter((node: any) => node.getAttribute('aria-current') === 'true').length, 1, 'only that one');
      assert.ok(scrolled.includes('v1/d1'), 'scrolled into view');
    });
  });

  test('dec-address: with no decision in the address none is marked and none scrolls', async () => {
    await mounted({}, TRACE, async ({ dom, scrolled }) => {
      assert.equal(all(dom, 'dec').filter((node: any) => node.getAttribute('aria-current') === 'true').length, 0);
      assert.deepEqual(scrolled.filter(Boolean), []);
    });
  });

  test('dec-none: a milestone with no decisions has no column and no heading', async () => {
    await mounted({}, { investigations: [], decisions: [], investigationTokens: null }, async ({ dom }) => {
      assert.equal(all(dom, 'dec-col').length, 0);
      assert.doesNotMatch(dom.container.textContent, /Decisions/);
      assert.equal(all(dom, 'dec-grid')[0].getAttribute('data-decisions'), 'false', 'the items take the whole width');
      assert.ok(all(dom, 'mi')[0], 'the items still show');
    });
  });

  test('dec-none: before the view arrives, and with no bridge, there is no column', async () => {
    await mounted({}, undefined, async ({ dom }) => assert.equal(all(dom, 'dec-col').length, 0));
    await mounted({ bridge: undefined }, TRACE, async ({ dom, watched }) => {
      assert.equal(all(dom, 'dec-col').length, 0);
      assert.deepEqual(watched, []);
      assert.ok(all(dom, 'mi')[0], 'the items still show');
    });
  });

  test('dec-widths: two columns (items, then 300px behind a hairline) only above 1180px; one under the other at 1180px and narrower', () => {
    const wide = css.match(/@media \(min-width:1181px\)\{([\s\S]*?)\n\}/)?.[1] ?? '';
    assert.match(wide, /\.dec-grid\[data-decisions='true'\]\{[^}]*grid-template-columns:minmax\(0,1fr\) 300px/);
    assert.match(wide, /\.dec-col\{[^}]*border-left:1px solid var\(--r-line\)/);
    const outside = css.replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');
    assert.match(outside, /\.dec-grid\{display:flex;flex-direction:column/, 'stacked unless wide');
    assert.match(css, /\.dec\[aria-current='true'\]\{[^}]*box-shadow:inset 2px 0 0 var\(--accent\)/, 'the marked decision has a 2px accent edge');
  });
});
