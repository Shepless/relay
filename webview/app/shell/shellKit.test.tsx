import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { Disclosure, FilterChip, KeyValue, MemoryRing, SegControl, SlideOver } from '../kit';
import { NARROW_PX, RelayRoot, routeFromOpen } from './Shell';
import { noop, createSpatialDom, makeShellTestBridge } from './shellTestKit';

suite('Spatial Focus kit primitives, responsive desktop/mobile frame, and Esc layer ordering', () => {
  test('renders tokenized Spatial Focus kit primitives (k-fchip, k-disc, k-seg, k-kv, k-ring, bottom-sheet SlideOver)', () => {
    const fchip = renderToStaticMarkup(<FilterChip active count={3} onClick={noop}>Active</FilterChip>);
    assert.match(fchip, /<button type="button" class="k-fchip" aria-pressed="true"><span>Active<\/span><span class="k-fchip-n">3<\/span><\/button>/);

    const disc = renderToStaticMarkup(<Disclosure open label="Open more…" openLabel="Show less"><div>Extra</div></Disclosure>);
    assert.match(disc, /<button type="button" class="k-disc" aria-expanded="true">.*Show less.*<div>Extra<\/div>/s);

    const seg = renderToStaticMarkup(<SegControl label="Plan view" value="board" options={[{ value: 'board', label: 'Board' }, { value: 'roadmap', label: 'Roadmap' }]} onChange={noop} full />);
    assert.match(seg, /class="k-seg k-seg-full".*aria-pressed="true">Board<\/button>.*aria-pressed="false">Roadmap<\/button>/);

    const kv = renderToStaticMarkup(<KeyValue rows={[['Branch', 'main'], ['Node', '22.11']]} />);
    assert.match(kv, /<dl class="k-kv"><div style="display:contents"><dt>Branch<\/dt><dd>main<\/dd><\/div><div style="display:contents"><dt>Node<\/dt><dd>22\.11<\/dd><\/div><\/dl>/);

    const ringNormal = renderToStaticMarkup(<MemoryRing percent={42} label="42% memory" />);
    assert.match(ringNormal, /class="k-ring".*aria-label="42% memory"/);
    const ringWarn = renderToStaticMarkup(<MemoryRing percent={80} />);
    assert.match(ringWarn, /class="k-ring k-ring-needs"/);
    const ringBad = renderToStaticMarkup(<MemoryRing percent={95} />);
    assert.match(ringBad, /class="k-ring k-ring-bad"/);

    const drawer = renderToStaticMarkup(
      <SlideOver label="Sheet" auto sheet onClose={noop} foot={<><button type="button" className="k-btn">Cancel</button><button type="button" className="k-btn k-btn-primary">Save</button></>}>
        {() => <div>Body</div>}
      </SlideOver>,
    );
    assert.match(drawer, /class="k-scrim k-scrim-sheet"/);
    assert.match(drawer, /class="k-slide k-slide-auto k-sheet"/);
    assert.match(drawer, /class="k-slide-grab"/);
    assert.match(drawer, /class="k-slide-foot"/);
  });

  test('desktop (>=900px) renders Spatial Focus collapsible rail, 48px command header, full-bleed canvas, and persisted strip toggle', async () => {
    assert.equal(NARROW_PX, 900);
    const dom = createSpatialDom(1400, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w/relay', up: true, needs: 2, working: 2, problem: null }, { id: 'p2', name: 'second', root: '/w/second', up: true, needs: 0, working: 0, problem: null }] }),
        on: () => noop, switchTo: noop, add: noop,
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPath = '';
    function Probe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }
    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1']}>
            <Probe />
            <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const app = dom.container.querySelector('.sf-app');
      assert.ok(app, 'renders .sf-app');
      assert.ok(!app!.className.includes('sf-mobile'), 'desktop does not have .sf-mobile');
      assert.ok(!app!.className.includes('sf-wide'), 'rail starts collapsed (56px)');
      assert.equal(dom.container.findAll((n) => n.className.split(/\s+/).includes('rl-list')).length, 0, 'no shell list column');
      assert.ok(dom.container.querySelector('.sf-rail'), 'renders .sf-rail');
      assert.ok(dom.container.querySelector('.sf-head'), 'renders .sf-head');
      assert.ok(dom.container.querySelector('.sf-canvas'), 'renders .sf-canvas');

      // Command header pieces: project pill, crumb, cmdk trigger, Preview dot, Needs indicator, active builds indicator, Lead strip toggle
      assert.ok(dom.container.querySelector('.sf-crumb')?.textContent.includes('/ Lead'));
      assert.ok(dom.container.querySelector('.sf-cmdk-trig')?.textContent.includes('⌘K'));
      assert.ok(dom.container.querySelector('.sf-live-done'), 'live preview dot');
      assert.ok(dom.container.querySelector('.sf-hd-needs'), 'amber needs indicator');
      assert.ok(dom.container.querySelector('.sf-hd-work'), 'blue active builds indicator');
      const stripToggle = dom.container.querySelector('[aria-label="Hide the context strip"]');
      assert.ok(stripToggle, 'Lead context-strip toggle present on Lead');

      // Toggling rail expands to 204px (.sf-wide) and persists
      const railToggle = dom.container.querySelector('.sf-rail-toggle')!;
      await act(async () => {
        click(railToggle);
        await flush();
      });
      assert.ok(dom.container.querySelector('.sf-app')!.className.includes('sf-wide'));
      assert.equal(dom.localMap.get('relay.railWide'), '1');

      // Toggling strip hides context strip and persists
      await act(async () => {
        click(stripToggle);
        await flush();
      });
      assert.ok(dom.container.querySelector('.sf-canvas')!.className.includes('sf-strip-hidden'));
      assert.equal(dom.localMap.get('relay.leadStrip:p1'), '0');

      // Clicking amber Needs indicator navigates to /p/p1/needs
      await act(async () => {
        click(dom.container.querySelector('.sf-hd-needs'));
        await flush();
      });
      assert.equal(currentPath, '/p/p1/needs');
      assert.ok(dom.container.querySelector('.sf-crumb')?.textContent.includes('/ Needs you'));
      assert.ok(!dom.container.querySelector('[aria-label="Hide the context strip"], [aria-label="Show the context strip"]'), 'strip toggle hidden off Lead');
      assert.deepEqual(routeFromOpen('needs', 'p1', false), { kind: 'project', projectId: 'p1', section: 'needs' }, 'routeFromOpen handles needs');

      // Listed desktop section (Knowledge) fills edge-to-edge (.rl-centre-fill + .sf-split) without .rl-av fallback class
      assert.ok(!dom.container.querySelector('.sf-proj .rl-av'), 'uses k-pmark rather than obsolete rl-av');
      const knowledgeNav = dom.container.findAll((n) => n.className.split(/\s+/).includes('rl-rb') && n.textContent.includes('Knowledge'))[0];
      assert.ok(knowledgeNav, 'Knowledge rail button present');
      await act(async () => {
        click(knowledgeNav);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/knowledge');
      assert.ok(dom.container.querySelector('.sf-canvas')!.className.includes('rl-centre-fill'), 'desktop split fills canvas edge-to-edge');
      assert.ok(dom.container.querySelector('.sf-split'), 'desktop split rendered inside filled canvas');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete dom.win.relayApp;
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('mobile (<900px) renders 52px header, 4-tab bottom dock, Switch Project & More bottom sheets, and Esc closes top layer in order', async () => {
    const dom = createSpatialDom(390, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w/relay', up: true, needs: 2, working: 1, problem: null }, { id: 'p2', name: 'storefront', root: '/w/storefront', up: true, needs: 0, working: 0, problem: null }] }),
        on: () => noop, switchTo: noop, add: noop,
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPath = '';
    function Probe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }
    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1?file=src%2Findex.ts']}>
            <Probe />
            <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const app = dom.container.querySelector('.sf-app');
      assert.ok(app!.className.includes('sf-mobile'), 'mobile class active at 390px');
      assert.ok(!dom.container.querySelector('.sf-rail'), 'no desktop rail on mobile');
      assert.ok(dom.container.querySelector('.sf-head'), '52px mobile header');
      assert.ok(dom.container.querySelector('[aria-label="App Preview"]'), 'preview dot button in mobile header');
      assert.ok(dom.container.querySelector('[aria-label="Search"]'), 'search button in mobile header');

      const dockBtns = dom.container.findAll((n) => n.className.split(/\s+/).includes('sf-dk'));
      assert.deepEqual(dockBtns.map((b) => b.findAll((c) => c.tagName === 'SPAN' && !c.className)[0]?.textContent), ['Lead', 'Needs', 'Roadmap', 'More']);
      assert.ok(dockBtns[1].querySelector('.sf-bdg'), 'Needs tab has badge');

      // Esc order with FileModal + More sheet + ⌘K open at once: ⌘K -> sheet -> file viewer
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-sheet'), 'More sheet open over FileModal');
      assert.ok(dom.container.querySelector('.k-fmodal'), 'FileModal open');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'k', metaKey: true, bubbles: true });
        await flush();
      });
      assert.ok(dom.container.querySelector('.cmd-wrap'), '⌘K opened');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.cmd-wrap'), '1st Esc closed ⌘K');
      assert.ok(dom.container.querySelector('.k-sheet'), 'More sheet stays open');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'), '2nd Esc closed More sheet');
      assert.ok(dom.container.querySelector('.k-fmodal'), 'FileModal stays open after sheet closed');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-fmodal'), '3rd Esc closed FileModal');

      // Tap Roadmap -> the Roadmap page, with its Milestones · Board tabs (no Board ⇄ Roadmap switch in the page bar);
      // its Board tab opens the Board, and Roadmap in the dock again returns to Milestones
      const pageTabs = () => dom.container.findAll((n) => n.getAttribute('role') === 'tab');
      await act(async () => {
        click(dockBtns[2]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/roadmap');
      assert.equal(dockBtns[2].getAttribute('aria-current'), 'page', 'the dock marks Roadmap');
      assert.deepEqual(pageTabs().map((n) => `${n.textContent}${n.getAttribute('aria-selected') === 'true' ? '*' : ''}`), ['Milestones*', 'Board']);
      assert.ok(!dom.container.querySelector('.k-pagebar .k-seg'), 'no Board/Roadmap segmented control in the mobile page bar');
      await act(async () => {
        click(pageTabs()[1]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/board');
      assert.equal(dockBtns[2].getAttribute('aria-current'), 'page', 'the Board tab is still the Roadmap in the dock');
      await act(async () => {
        click(dockBtns[2]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/roadmap');

      // Tap project pill in mobile header -> opens Switch Project bottom sheet
      await act(async () => {
        click(dom.container.querySelector('.sf-proj'));
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-sheet')?.textContent.includes('storefront'), 'Switch Project sheet lists projects');

      // Tap More dock button -> opens More bottom sheet with project switcher, 4 tiles, Agents, Subscriptions, Settings, All Projects
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      const sheetText = dom.container.querySelector('.k-sheet')?.textContent ?? '';
      for (const expected of ['Switch project', 'App Preview', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Settings', 'All Projects']) {
        assert.ok(sheetText.includes(expected), `More sheet includes ${expected}`);
      }
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'));

      // Open ?earlier=1 drawer and verify clicking .k-scrim-sheet closes ONLY the sheet while leaving drawer open, then Esc closes drawer
      await act(async () => {
        click(dockBtns[0]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1');
      const earlierBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Earlier chats')[0];
      assert.ok(earlierBtn, 'Earlier chats button present');
      await act(async () => {
        click(earlierBtn);
        await flush();
      });
      assert.equal(currentPath, '/p/p1?earlier=1');
      assert.ok(dom.container.querySelector('.k-slide'), 'Earlier chats drawer opened');
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      const sheetScrim = dom.container.querySelector('.k-scrim-sheet');
      assert.ok(sheetScrim && dom.container.querySelector('.k-sheet'), 'More sheet scrim opened over drawer');
      await act(async () => {
        sheetScrim!.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10, bubbles: true });
        sheetScrim!.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10, bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'), 'scrim tap closed sheet');
      assert.equal(currentPath, '/p/p1?earlier=1', 'underlying drawer stays open after sheet scrim tap');
      assert.ok(dom.container.querySelector('.k-slide'), 'Earlier chats drawer still mounted');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.equal(currentPath, '/p/p1');
      assert.ok(!dom.container.querySelector('.k-slide'), '4th Esc closed drawer');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete dom.win.relayApp;
      registerHostAdapter(null);
      dom.restore();
    }
  });
});
