import * as assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { InsideRelay } from '../inside';
import { commandsOf } from '../shell/Shell';
import { entriesOf } from '../shell/model';
import { createSpatialDom, milestone, noop, plan, slices } from '../shell/shellTestKit';
import { defaultMilestone } from './MilestoneList';
import { RoadmapPage, viewKey, type RoadmapPageProps } from './RoadmapPage';

type Dom = ReturnType<typeof createSpatialDom>;

/** Two milestones: v1 (being built, its release ready) and v2 (planned, one slice). */
const MILESTONES: PlanMilestone[] = [
  milestone({ release: { state: 'ready', version: '1.2.0', notes: '# 1.2.0', runs: 'npm publish', notYet: false, found: null, safe: null, already: null, output: null, releasedAt: null } }),
  { ...milestone({ id: 'v2', tag: 'M2', title: 'Second', ready: [], slices: [{ ...slices[3], specPath: '.relay/milestones/v2/01-later.md', specFile: '01-later.md', title: 'Later' }] }), total: 1, done: 0 },
];
const ENTRIES = entriesOf({ ...plan(), milestones: MILESTONES });
const click = (node: any) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

interface Seen {
  dom: Dom;
  /** The page bar's two slots, as Shell gives them. */
  bar: { title: any; actions: any };
  tabs: string[];
  milestones: (string | null)[];
  slicesOpened: string[];
  /** Draws the page again from nothing, as a reload does (the window's storage is kept). */
  reload(): Promise<void>;
}

/** Mounts the page inside a fake page bar, keeping the address (`milestoneId`) in state as Shell's router would. */
async function mounted(props: Partial<RoadmapPageProps>, run: (seen: Seen) => Promise<void>, width = 1440) {
  const dom = createSpatialDom(width, 900);
  const doc = dom.container.ownerDocument as any;
  const bar = { title: doc.createElement('div'), actions: doc.createElement('div') };
  const seen: Seen = { dom, bar, tabs: [], milestones: [], slicesOpened: [], reload: async () => act(async () => root.render(<Page remount={1} />)) };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root: Root = createRoot(dom.container as unknown as Element);
  function Page({ remount }: { remount: number }) {
    const [at, setAt] = useState<string | undefined>(props.milestoneId);
    return (
      <InsideRelay.Provider value={{ actions: bar.actions, title: bar.title }}>
        <RoadmapPage
          key={remount}
          projectId="p1"
          tab="roadmap"
          milestones={MILESTONES}
          entries={ENTRIES}
          actions={{ planMilestone: noop, openChat: noop, build: noop }}
          more={{ retryMilestone: noop, commitFirst: noop } as never}
          board={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
          onTab={(tab) => seen.tabs.push(tab)}
          onSlice={(specPath) => seen.slicesOpened.push(specPath)}
          mobile={width < 900}
          {...props}
          milestoneId={at}
          onMilestone={(id) => (seen.milestones.push(id), setAt(id ?? undefined))}
        />
      </InsideRelay.Provider>
    );
  }
  try {
    await act(async () => root.render(<Page remount={0} />));
    await run(seen);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
}

const rows = (dom: Dom) => dom.container.findAll((node) => node.className === 'k-ld-row');
const heading = (dom: Dom) => dom.container.findAll((node) => node.className === 'k-heading')[0]?.textContent ?? null;
const chosen = (dom: Dom) => dom.container.findAll((node) => node.className === 'k-ld')[0]?.getAttribute('data-chosen');

suite('RoadmapPage: one page, Milestones and Board tabs', () => {
  test('page-tabs: titled Roadmap, with the tabs Milestones and Board; a tab asks for its address', async () => {
    await mounted({}, async ({ dom, bar, tabs }) => {
      assert.equal(bar.title.textContent, 'Roadmap');
      const tablist = dom.container.findAll((node) => node.getAttribute('role') === 'tab');
      assert.deepEqual(tablist.map((node) => `${node.textContent}${node.getAttribute('aria-selected') === 'true' ? '*' : ''}`), ['Milestones*', 'Board']);
      await act(async () => click(tablist[1]));
      assert.deepEqual(tabs, ['board']);
    });
  });

  test('page-tabs: ⌘K still offers both Roadmap and Board for a project, and only once each', () => {
    const labels = commandsOf({ entries: [], chats: [], projectId: 'p1', go: noop, full: noop, narrow: false, inApp: true }).map((command) => command.label);
    assert.deepEqual(labels.filter((label) => label === 'Roadmap' || label === 'Board'), ['Roadmap', 'Board']);
    const went: unknown[] = [];
    commandsOf({ entries: [], chats: [], projectId: 'p1', go: (route) => went.push(route), full: noop, narrow: false, inApp: true }).find((command) => command.label === 'Board')?.run();
    assert.deepEqual(went, [{ kind: 'project', projectId: 'p1', section: 'board' }]);
  });

  test('page-select: with none in the address the default milestone shows, unchosen; picking a row names it', async () => {
    await mounted({}, async (seen) => {
      const fallback = defaultMilestone(MILESTONES, ENTRIES) as PlanMilestone;
      const other = MILESTONES.find((one) => one.id !== fallback.id) as PlanMilestone;
      assert.equal(heading(seen.dom), fallback.title, 'the default milestone is shown');
      assert.equal(chosen(seen.dom), 'false');
      assert.deepEqual(seen.milestones, [], 'the address was not changed');
      const row = rows(seen.dom).find((one: any) => (one.getAttribute('aria-label') ?? '').includes(other.title));
      await act(async () => click(row));
      assert.deepEqual(seen.milestones, [other.id]);
      assert.equal(heading(seen.dom), other.title);
      assert.equal(chosen(seen.dom), 'true');
    });
  });

  test('page-pane: the head, its bar, its release box and its buttons in the page bar, then the items; a row opens the slice', async () => {
    await mounted({ milestoneId: 'v1' }, async ({ dom, bar, slicesOpened }) => {
      const main = dom.container.findAll((node) => node.className === 'k-ld-main')[0];
      assert.ok(main.findAll((node) => node.className.includes('k-meter')).length, 'its bar');
      assert.ok(main.findAll((node) => node.getAttribute('aria-label') === 'Its release').length, 'its release box');
      assert.match(bar.actions.textContent, /Build slice 04/, 'its buttons are in the page bar');
      assert.equal(bar.title.textContent, 'Roadmap', 'no title of its own');
      const items = main.findAll((node) => node.className === 'mi')[0];
      assert.ok(items, 'its items follow');
      assert.equal(main.textContent.includes('Dependency graph'), false, 'the items take the place of the old graph disclosure');
      await act(async () => click(items.findAll((node) => node.className === 'mi-row')[0]));
      assert.equal(slicesOpened.length, 1);
    });
  });

  test('page-remembered: the List / Graph choice is kept for the project across a reload', async () => {
    await mounted({ milestoneId: 'v1' }, async ({ dom, reload }) => {
      const graphShown = () => dom.container.findAll((node) => node.className === 'mi-graph').length > 0;
      assert.equal(graphShown(), false, 'List is the default');
      await act(async () => click(dom.container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Graph')[0]));
      assert.equal(localStorage.getItem(viewKey('p1')), 'graph');
      await reload();
      assert.ok(graphShown(), 'Graph is shown after a reload');
      assert.equal(localStorage.getItem(viewKey('p2')), null, 'kept for this project only');
    });
  });

  test('page-four-widths: on a phone with none named the list shows alone; a milestone opens with "‹ All milestones", which clears it', async () => {
    await mounted(
      {},
      async (seen) => {
        assert.equal(chosen(seen.dom), 'false');
        assert.equal(heading(seen.dom), null, 'no milestone is drawn behind the list');
        assert.equal(seen.bar.actions.textContent, '', 'and none of its buttons are in the page bar');
        await act(async () => click(rows(seen.dom)[0]));
        assert.equal(heading(seen.dom), 'Foundation');
        const back = seen.dom.container.findAll((node) => node.className === 'k-ld-back')[0];
        assert.equal(back.textContent, '‹ All milestones');
        await act(async () => click(back));
        assert.deepEqual(seen.milestones, ['v1', null]);
        assert.equal(chosen(seen.dom), 'false');
      },
      390,
    );
  });
});
