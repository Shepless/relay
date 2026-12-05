// The Efficiency page's reader and its two tabs: rows from several projects merged, a project not read, the one project
// over the main bridge, the filter, and the empty and loading states. Each project is read over its own fake line.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { MilestoneRow } from '../../../src/shared/contracts/efficiency';
import type { Bridge } from '../bridge';
import type { ProjectRow } from '../projects';
import { createSpatialDom, noop } from '../shell/shellTestKit';
import { EfficiencyPage } from './EfficiencyPage';
import { useEfficiencyRows, type EfficiencyRows } from './useEfficiency';
import type { EfficiencyRoute, RelayRoute } from '../shell/routes';

type Dom = ReturnType<typeof createSpatialDom>;

const row = (projectId: string, milestoneId: string, finishedAt: number): MilestoneRow => ({
  projectId, milestoneId, name: milestoneId, finishedAt, slicesMerged: 1, firstTryMerged: 1, minutesTotal: 5,
  tokens: { input: 1, cached: 0, written: 0, output: 1 }, tag: milestoneId, allMerged: true,
  measures: { tokensPerSlice: 2, firstTryRate: 1, minutesPerSlice: 5 },
});
const project = (id: string, extra: Partial<ProjectRow> = {}): ProjectRow => ({ id, name: `Project ${id}`, root: `/${id}`, up: true, needs: 0, working: 0, problem: null, ...extra });

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

suite('Efficiency page', () => {
  let dom: Dom;
  let root: Root;
  let seen: EfficiencyRows | undefined;
  let answers: Record<string, MilestoneRow[] | undefined>;
  let opened: string[];
  let closed: string[];

  setup(() => {
    dom = createSpatialDom(1440, 900);
    seen = undefined;
    opened = [];
    closed = [];
    answers = {};
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: 'x', project: 'x', projects: [] }),
        on: () => noop,
        add: noop,
        line: (id: string) => {
          let receive: (message: unknown) => void = noop;
          opened.push(id);
          return {
            postMessage: (message: { type: string; view?: string }) => {
              if (message.type === 'watch' && message.view === 'efficiency:milestones' && answers[id]) {
                const value = answers[id];
                void Promise.resolve().then(() => receive({ type: 'view', view: message.view, version: 1, value }));
              }
            },
            onMessage: (listener: (message: unknown) => void) => (receive = listener),
            getState: () => null,
            setState: noop,
            close: () => void closed.push(id),
          };
        },
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(dom.container as unknown as Element);
    // (the fake DOM has no scrolling: the kit's menu scrolls its active option into view)
    (Object.getPrototypeOf(dom.container) as { scrollIntoView?: () => void }).scrollIntoView = noop;
  });
  teardown(async () => {
    await act(async () => root.unmount());
    delete dom.win.relayApp;
    dom.restore();
  });

  const mainBridge = (rows?: MilestoneRow[]) =>
    ({ peekView: () => rows, watchView: (_view: string, fn: (value: unknown) => void) => (rows ? fn(rows) : undefined, noop) }) as unknown as Bridge;
  const text = () => dom.container.textContent;

  function Probe({ projects, scope, main }: { projects?: ProjectRow[]; scope: string; main: Bridge }) {
    seen = useEfficiencyRows(projects, scope, main);
    return null;
  }
  async function render(node: React.ReactElement) {
    await act(async () => {
      root.render(node);
      await flush();
    });
  }

  test('rows of several projects arrive merged, oldest first, and a project whose engine is down is named (eff-merge)', async () => {
    answers = { m1: [row('m1', 'M2', 300), row('m1', 'M1', 100)], m2: [row('m2', 'M1', 200)] };
    await render(<Probe projects={[project('m1'), project('m2'), project('m3', { up: false })]} scope="all" main={mainBridge()} />);
    assert.deepEqual(seen?.rows.map((r) => `${r.projectId}:${r.milestoneId}`), ['m1:M1', 'm2:M1', 'm1:M2']);
    assert.deepEqual(seen?.unread, ['Project m3']);
    assert.equal(seen?.loading, false);
    assert.ok(seen?.bridgeOf('m1') && !seen?.bridgeOf('m3'));
    assert.deepEqual(opened.sort(), ['m1', 'm2']);
    await act(async () => root.unmount());
    root = (await import('react-dom/client')).createRoot(dom.container as unknown as Element);
    assert.deepEqual(closed.sort(), ['m1', 'm2'], 'its lines are closed when the page leaves');
  });

  test('a scope of one project reads only it (eff-filter)', async () => {
    answers = { f1: [row('f1', 'M1', 100)], f2: [row('f2', 'M1', 200)] };
    await render(<Probe projects={[project('f1'), project('f2')]} scope="f2" main={mainBridge()} />);
    assert.deepEqual(seen?.rows.map((r) => r.projectId), ['f2']);
  });

  test('with no project list the one project is read over the main bridge (eff-one-project)', async () => {
    const main = mainBridge([row('only', 'M1', 100)]);
    await render(<Probe scope="all" main={main} />);
    assert.deepEqual(seen?.rows.map((r) => r.milestoneId), ['M1']);
    assert.equal(seen?.bridgeOf('only'), main);
    assert.deepEqual(opened, []);
  });

  const route: EfficiencyRoute = { kind: 'efficiency', tab: 'trends', scope: 'all' };

  test('with no finished work each tab says so in one line, and while reading it says it is reading (eff-empty)', async () => {
    await render(<EfficiencyPage route={route} projects={undefined} bridge={mainBridge([])} onRoute={noop} />);
    assert.match(text(), /No finished work yet\./);
    await render(<EfficiencyPage route={{ ...route, tab: 'reports' }} projects={undefined} bridge={mainBridge([])} onRoute={noop} />);
    assert.match(text(), /No finished work yet\./);
  });

  test('while reading it shows the loading state and not the empty one (eff-empty)', async () => {
    await render(<EfficiencyPage route={route} projects={undefined} bridge={mainBridge(undefined)} onRoute={noop} />);
    assert.match(text(), /Reading…/);
    assert.doesNotMatch(text(), /No finished work yet\./);
  });

  test('the filter lists All projects and each project, and choosing one or a tab goes to the route (eff-filter)', async () => {
    const went: RelayRoute[] = [];
    answers = { g1: [], g2: [] };
    await render(<EfficiencyPage route={route} projects={[project('g1'), project('g2', { up: false })]} bridge={mainBridge()} onRoute={(next) => void went.push(next)} />);
    assert.match(text(), /Not read: Project g2/);
    const button = (name: RegExp) => dom.container.findAll((n) => n.tagName === 'BUTTON' && name.test(n.textContent))[0];
    await act(async () => button(/^Reports$/).dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 }));
    assert.deepEqual(went.at(-1), { kind: 'efficiency', tab: 'reports', scope: 'all', report: undefined });
    await act(async () => button(/All projects/).dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 }));
    const labels = dom.container.ownerDocument.findAll((n) => n.getAttribute('role') === 'option').map((n) => n.textContent);
    assert.deepEqual(labels.map((l) => l.replace(/^✓/, '').trim()), ['All projects', 'Project g1', 'Project g2']);
    const pick = dom.container.ownerDocument.findAll((n) => n.getAttribute('role') === 'option' && /Project g1/.test(n.textContent))[0];
    await act(async () => pick.dispatchEvent({ type: 'mousedown', bubbles: true, cancelable: true, button: 0 }));
    assert.deepEqual(went.at(-1), { kind: 'efficiency', tab: 'trends', scope: 'g1' });
  });

  test('on the reports tab a milestone panel goes to the report address (rep-route)', async () => {
    const went: unknown[] = [];
    const main = mainBridge([row('only', 'M1', 100), row('only', 'M2', 200)]);
    await render(<EfficiencyPage route={{ ...route, tab: 'reports' }} projects={undefined} bridge={main} onRoute={(next) => void went.push(next)} />);
    const panel = dom.container.findAll((n) => n.tagName === 'BUTTON' && /^M1/.test(`${n.getAttribute('aria-label') ?? ''}${n.textContent}`))[0];
    await act(async () => panel.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 }));
    assert.deepEqual(went.at(-1), { ...route, tab: 'reports', report: { projectId: 'only', milestoneId: 'M1' } });
  });
});
