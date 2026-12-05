import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Decision, Investigation, Trace } from '../../../src/shared/contracts/trace';
import { InsideRelay } from '../inside';
import { entriesOf } from '../shell/model';
import { createSpatialDom, milestone, noop, plan, slices } from '../shell/shellTestKit';
import { MilestoneGraph } from './MilestoneGraph';
import { RoadmapPage, type RoadmapPageProps } from './RoadmapPage';

type Dom = ReturnType<typeof createSpatialDom>;

const click = (node: any) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

const question = (n: number, extra: Partial<Investigation> = {}): Investigation => ({
  id: `v1/i${n}`,
  n,
  question: `Question ${n}?`,
  mode: 'look',
  state: 'answered',
  agent: 'Security',
  working: null,
  sessionId: `chat-i${n}`,
  askedIn: 'lead-chat',
  answer: `The whole answer ${n}.`,
  shortAnswer: `Short ${n}`,
  reportPath: `investigations/v1-i${n}.md`,
  startedAt: Date.UTC(2026, 11, 3, 9),
  answeredAt: Date.UTC(2026, 11, 3, 10),
  tokens: 214_000,
  minutes: 22,
  ...extra,
});
/** i1 answered (a look), i2 running (a spike by Researcher, its chat at work), i3 answered with no report file. */
const ANSWERED = question(1);
const RUNNING = question(2, { mode: 'spike', state: 'running', agent: 'Researcher', working: true, answer: null, shortAnswer: null, reportPath: null, answeredAt: null, tokens: null, minutes: null, askedIn: null });
const NO_REPORT = question(3, { reportPath: null });
const DECISION: Decision = { id: 'v1/d1', n: 1, date: '2026-12-04', sentence: 'Agents work in a copy.', reason: 'Safer.', investigationId: 'v1/i1' };
const TRACE: Trace = { investigations: [ANSWERED, RUNNING, NO_REPORT], decisions: [DECISION], investigationTokens: 214_000 };

/** v1: Prompts came from decision 1 (and so from question 1), Arcs straight from question 1, Voices from the running question 2. */
const MILESTONES: PlanMilestone[] = [
  milestone({ slices: slices.map((one, i) => (i === 3 ? { ...one, fromDecision: 'v1/d1' } : i === 4 ? { ...one, fromInvestigation: 'v1/i1' } : i === 5 ? { ...one, fromInvestigation: 'v1/i2' } : one)) }),
];
const ENTRIES = entriesOf({ ...plan(), milestones: MILESTONES });
const DASHBOARD = { now: [{ sessionId: 'chat-i2', root: { agent: 'Researcher', state: 'working', activity: 'Timing each test file', children: [] } }] };

interface Seen {
  dom: Dom;
  milestones: (string | null)[];
  slicesOpened: string[];
  questions: string[];
  decisions: string[];
  chats: string[];
  files: string[];
}

/** Mounts the Milestones tab of v1 at 1440 wide, its trace and the dashboard read from a fake bridge. */
async function mounted(props: Partial<RoadmapPageProps>, run: (seen: Seen) => Promise<void>, trace: Trace = TRACE) {
  const dom = createSpatialDom(1440, 900);
  const doc = dom.container.ownerDocument as any;
  const seen: Seen = { dom, milestones: [], slicesOpened: [], questions: [], decisions: [], chats: [], files: [] };
  const views: Record<string, unknown> = { 'trace:/w:v1': trace, dashboard: DASHBOARD };
  const bridge = { peekView: (view: string) => views[view], watchView: () => noop };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  try {
    await act(async () =>
      root.render(
        <InsideRelay.Provider value={{ actions: doc.createElement('div'), title: doc.createElement('div'), openFile: (file) => seen.files.push(file) }}>
          <RoadmapPage
            projectId="p1"
            tab="roadmap"
            milestoneId="v1"
            milestones={MILESTONES}
            entries={ENTRIES}
            actions={{ planMilestone: noop, openChat: (id) => seen.chats.push(id), build: noop }}
            more={{ retryMilestone: noop, commitFirst: noop } as never}
            board={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
            onTab={noop}
            onMilestone={(id) => seen.milestones.push(id)}
            onSlice={(specPath) => seen.slicesOpened.push(specPath)}
            onInvestigation={(id) => seen.questions.push(id)}
            onDecision={(id) => seen.decisions.push(id)}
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
    await act(async () => root.unmount());
    dom.restore();
  }
}

const all = (under: Dom | any, test: (node: any) => boolean): any[] => ('container' in under ? under.container : under).findAll(test);
const byClass = (under: Dom | any, className: string) => all(under, (node) => node.className === className);
const rowOf = (dom: Dom, id: string) => all(dom, (node) => node.getAttribute?.('data-question') === id)[0];
const drawer = (dom: Dom) => all(dom, (node) => node.getAttribute?.('role') === 'dialog')[0];
const button = (under: any, text: RegExp) => all(under, (node) => node.tagName === 'BUTTON' && text.test(node.textContent))[0];
const kindOf = (row: any) => all(row, (node) => String(node.className).startsWith('k-kd '))[0]?.getAttribute('aria-label');

suite('Questions in the list, and a question\'s drawer', () => {
  test('inv-rows: a running question sits in Now with an outlined diamond, its agent\'s initial and "<agent> · running"; an answered one in Done, filled, with "<short answer> · led to n slices"', async () => {
    await mounted({}, async ({ dom, questions }) => {
      const running = rowOf(dom, 'v1/i2');
      assert.ok(running, 'the running question is listed');
      assert.equal(byClass(running, 'inv-dia inv-dia-run').length, 1, 'an outlined, pulsing diamond');
      assert.equal(byClass(running, 'mi-num')[0].textContent, 'R');
      assert.equal(byClass(running, 'mi-name')[0].textContent, 'Question 2?');
      assert.equal(byClass(running, 'mi-line')[0].textContent, 'Researcher · running');
      const heads = byClass(dom, 'mi-group').map((node: any) => node.textContent);
      assert.match(heads[0], /^Now/);
      const rows = all(dom, (node) => node.className === 'mi-row');
      const nowEnd = rows.findIndex((node: any) => node.getAttribute('data-item') === '.relay/milestones/v1/04-prompts.md');
      assert.ok(rows.indexOf(running) < nowEnd, 'in Now, before Next');
      assert.equal(rowOf(dom, 'v1/i1'), undefined, 'answered ones are folded in Done');
      await act(async () => click(button(dom, /^Show \d+ done$/)));
      const answered = rowOf(dom, 'v1/i1');
      assert.equal(byClass(answered, 'inv-dia').length, 1, 'a filled diamond');
      assert.equal(byClass(answered, 'mi-line')[0].textContent, 'Short 1 · led to 2 slices', 'Prompts through decision 1, and Arcs');
      assert.equal(byClass(rowOf(dom, 'v1/i3'), 'mi-line')[0].textContent, 'Short 3 · led to 0 slices');
      await act(async () => click(answered));
      assert.deepEqual(questions, ['v1/i1']);
    });
  });

  test('inv-marks: a spike reads "spike", a look "question"; both told from slices by a diamond and a word, not colour', async () => {
    await mounted({}, async ({ dom }) => {
      await act(async () => click(button(dom, /^Show \d+ done$/)));
      assert.equal(kindOf(rowOf(dom, 'v1/i2')), 'spike');
      assert.equal(kindOf(rowOf(dom, 'v1/i1')), 'question');
      const slice = all(dom, (node) => node.getAttribute?.('data-item') === '.relay/milestones/v1/04-prompts.md')[0];
      assert.equal(byClass(slice, 'inv-dia').length, 0, 'a slice has no diamond');
      assert.match(rowOf(dom, 'v1/i2').getAttribute('aria-label'), /Researcher · running/);
    });
  });

  test('inv-marks: the kind chips gain Questions, which lists only the questions', async () => {
    const many = { ...TRACE, investigations: Array.from({ length: 6 }, (_, i) => question(i + 1)) };
    await mounted({}, async ({ dom }) => {
      const chip = button(dom, /^Questions6$/);
      assert.ok(chip, 'a Questions chip with its count');
      await act(async () => click(chip));
      assert.equal(all(dom, (node) => node.className === 'mi-row').length, 6);
      assert.equal(all(dom, (node) => node.getAttribute?.('data-item')).length, 0, 'no slice rows');
    }, many);
  });

  test('inv-drawer: /roadmap/v1/i1 opens its drawer; closing returns to /roadmap/v1', async () => {
    await mounted({ investigation: 1 }, async ({ dom, milestones }) => {
      const box = drawer(dom);
      assert.ok(box, 'the drawer is open');
      assert.equal(box.getAttribute('aria-label'), 'Question · v1');
      assert.match(box.textContent, /Question 1\?/);
      assert.equal(rowOf(dom, 'v1/i1').getAttribute('aria-current'), 'true', 'its row is marked, even inside Done');
      await act(async () => click(all(box, (node) => node.getAttribute?.('aria-label') === 'Close')[0]));
      assert.deepEqual(milestones, ['v1']);
    });
    await mounted({}, async ({ dom }) => assert.equal(drawer(dom), undefined, 'no question in the address, no drawer'));
    await mounted({ investigation: 9 }, async ({ dom }) => assert.equal(drawer(dom), undefined, 'one the trace does not have opens nothing'));
  });

  test('inv-chain: the answer, its report, and the chain: the chat it came from, then the decisions and slices it led to, each a working link', async () => {
    await mounted({ investigation: 1 }, async ({ dom, files, chats, decisions, slicesOpened }) => {
      const box = drawer(dom);
      assert.match(box.textContent, /Answered/);
      assert.match(box.textContent, /Security/);
      assert.equal(byClass(box, 'inv-d-meta')[0].textContent, '3 Dec · 22 min · 214k tokens');
      assert.match(byClass(box, 'inv-d-answer')[0].textContent, /The whole answer 1\./);
      await act(async () => click(button(box, /^Read the report$/)));
      assert.deepEqual(files, ['investigations/v1-i1.md']);
      await act(async () => click(button(box, /The chat it was asked in/)));
      assert.deepEqual(chats, ['lead-chat']);
      const links = byClass(box, 'inv-link').map((node: any) => node.textContent);
      assert.deepEqual(links, ['The chat it was asked in ›', 'Agents work in a copy.4 Dec ›', '04 · Prompts ›', '05 · Arcs ›'], 'decisions, then slices');
      await act(async () => click(button(box, /^Agents work in a copy/)));
      assert.deepEqual(decisions, ['v1/d1']);
      await act(async () => click(button(box, /Arcs/)));
      assert.deepEqual(slicesOpened, ['.relay/milestones/v1/05-arcs.md']);
    });
  });

  test('inv-chain: with no report file it offers its chat instead', async () => {
    await mounted({ investigation: 3 }, async ({ dom, chats }) => {
      const box = drawer(dom);
      assert.equal(button(box, /^Read the report$/), undefined);
      await act(async () => click(button(box, /^Open its chat$/)));
      assert.deepEqual(chats, ['chat-i3']);
    });
  });

  test('inv-running: running, it shows its agent\'s working line, "Not yet." and "Nothing yet", and no tokens when none are recorded', async () => {
    await mounted({ investigation: 2 }, async ({ dom }) => {
      const box = drawer(dom);
      assert.match(box.textContent, /Running/);
      assert.equal(byClass(box, 'inv-d-now')[0].textContent, 'Researcher: Timing each test file');
      assert.match(byClass(box, 'inv-d-answer')[0].textContent, /Not yet\./);
      assert.match(box.textContent, /Nothing recorded/, 'it came from no chat that is known');
      assert.doesNotMatch(box.textContent, /tokens/);
      assert.equal(byClass(box, 'inv-d-meta')[0].textContent, '3 Dec');
    });
    const resting = { ...TRACE, investigations: [{ ...RUNNING, working: false }] };
    await mounted({ investigation: 2 }, async ({ dom }) => assert.equal(byClass(drawer(dom), 'inv-d-now')[0].textContent, 'running'), resting);
    const alone = { ...TRACE, investigations: [{ ...RUNNING, id: 'v1/i9' }] };
    await mounted({ investigation: 2 }, async ({ dom }) => assert.match(drawer(dom).textContent, /Nothing yet/), alone);
  });

  test('inv-graph: a running question is a dashed node with a diamond, joined to the slice that names it', () => {
    const todo = ENTRIES.filter((entry) => entry.group !== 'done');
    const paths = new Set(todo.map((entry) => entry.slice.specPath));
    const shown = { ...MILESTONES[0], slices: MILESTONES[0].slices.filter((one) => paths.has(one.specPath)) };
    const plain = renderToStaticMarkup(<MilestoneGraph milestone={shown} entries={todo} mobile={false} onSlice={noop} />);
    const html = renderToStaticMarkup(<MilestoneGraph milestone={shown} entries={todo} mobile={false} onSlice={noop} questions={[RUNNING]} />);
    assert.doesNotMatch(plain, /data-graph-question/);
    assert.match(html, /data-graph-question="v1\/i2" data-shape="question"/);
    assert.match(html, /stroke-dasharray="4 3"/);
    assert.match(html, /Researcher · running/);
    const edges = (markup: string) => (markup.match(/marker-end=/g) ?? []).length;
    assert.equal(edges(html), edges(plain) + 1, 'one arrow, to Voices');
  });

  test('inv-graph: an investigation is never a Board card', async () => {
    await mounted({ tab: 'board' }, async ({ dom }) => {
      assert.doesNotMatch(dom.container.textContent, /Question \d\?/);
      assert.equal(all(dom, (node) => node.getAttribute?.('data-question')).length, 0);
    });
  });
});
