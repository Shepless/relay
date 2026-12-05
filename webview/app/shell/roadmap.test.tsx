import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { crosses, milestoneGraphLayout } from './mapRoutes';
import { entriesOf } from './model';
import { RoadmapList } from '../next/Roadmap';
import { RoadmapMap, milestoneFilterKind, roadmapMilestoneStanding, sliceRowStatus } from './Roadmap';
import { routeFromLocation, urlForRoute, withDrawer } from './routes';

const noop = () => undefined;
const NOW = new Date(2026, 11, 4, 12, 0).getTime();
const MIN = 60_000;

const record = (state: 'building' | 'checking' | 'reviewing' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({
  id: `rec-${state}`,
  project: '/w',
  specPath: 'x',
  state,
  reason: null,
  runId: `run-${state}`,
  mergeCommit: null,
  mergedInto: null,
  mergedAt: null,
  createdAt: NOW - 60 * MIN,
  updatedAt: NOW - 3 * MIN,
  detail: '',
  tries: null,
  retry: null,
  ...extra,
});

const makeSlice = (msId: string, file: string, title: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({
  specPath: `.relay/milestones/${msId}/${file}`,
  specFile: file,
  title,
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

const makeMilestone = (id: string, tag: string, title: string, slices: PlanSlice[], extra: Partial<PlanMilestone> = {}): PlanMilestone => ({
  id,
  tag,
  title,
  status: 'In progress',
  tone: 'working',
  hint: '',
  summary: [],
  roadmapPath: `.relay/milestones/${id}/roadmap.md`,
  total: slices.length,
  done: slices.filter((s) => s.record?.state === 'done' || s.checked).length,
  canPlan: false,
  ready: slices.filter((s) => !s.record && !s.checked && !s.needs.length).map((s) => s.specPath),
  serial: false,
  next: null,
  planning: null,
  slices,
  record: { branch: `milestone/${id}`, baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
  ...extra,
});

function createDom(width = 1280, height = 800) {
  const listeners = new Map<string, Map<boolean, Set<(e: any) => void>>>();
  class SNode {
    nodeType: number;
    tagName: string;
    ownerDocument: SDoc;
    parentNode: SNode | null = null;
    childNodes: SNode[] = [];
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    nodeValue: string | null = null;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    private own = new Map<string, Map<boolean, Set<(e: any) => void>>>();
    constructor(tag: string, doc: SDoc, type = 1, ns = 'http://www.w3.org/1999/xhtml') {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.nodeType = type;
      this.namespaceURI = ns;
    }
    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(v: string) {
      this.attributes.set('class', v);
    }
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(v: string) {
      this.attributes.set('id', v);
    }
    get textContent(): string {
      if (this.nodeType === 3) {
        return this.nodeValue ?? '';
      }
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this.childNodes = [];
      if (v) {
        this.appendChild(this.ownerDocument.createTextNode(v));
      }
    }
    appendChild(c: SNode): SNode {
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore(c: SNode, ref: SNode | null): SNode {
      if (!ref) {
        return this.appendChild(c);
      }
      c.parentNode = this;
      const i = this.childNodes.indexOf(ref);
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c);
      return c;
    }
    removeChild(c: SNode): SNode {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
      }
      c.parentNode = null;
      return c;
    }
    setAttribute(k: string, v: string) {
      this.attributes.set(k, String(v));
    }
    setAttributeNS(_ns: string, k: string, v: string) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
    }
    hasAttribute(k: string) {
      return this.attributes.has(k);
    }
    addEventListener(type: string, fn: (e: any) => void, opts?: boolean | { capture?: boolean }) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      let m = this.own.get(type);
      if (!m) {
        this.own.set(type, (m = new Map()));
      }
      let s = m.get(cap);
      if (!s) {
        m.set(cap, (s = new Set()));
      }
      s.add(fn);
    }
    removeEventListener(type: string, fn: (e: any) => void, opts?: boolean | { capture?: boolean }) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      this.own.get(type)?.get(cap)?.delete(fn);
    }
    dispatchEvent(evt: any): boolean {
      evt.target ??= this;
      let stopped = false;
      evt.preventDefault ??= () => {
        evt.defaultPrevented = true;
      };
      evt.stopPropagation ??= () => {
        stopped = true;
      };
      const chain: SNode[] = [this];
      while (chain[0].parentNode) {
        chain.unshift(chain[0].parentNode);
      }
      for (const n of chain) {
        if (stopped) {
          break;
        }
        for (const fn of n.own.get(evt.type)?.get(true) ?? []) {
          evt.currentTarget = n;
          fn(evt);
        }
      }
      if (evt.bubbles !== false) {
        for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
          for (const fn of chain[i].own.get(evt.type)?.get(false) ?? []) {
            evt.currentTarget = chain[i];
            fn(evt);
          }
        }
      }
      return !evt.defaultPrevented;
    }
    findAll(pred: (n: SNode) => boolean): SNode[] {
      const out: SNode[] = [];
      const walk = (n: SNode) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1 && pred(c)) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  class SDoc extends SNode {
    body: SNode;
    documentElement: SNode;
    activeElement: SNode | null = null;
    defaultView: any = null;
    oninput: any = null;
    onchange: any = null;
    constructor() {
      super('#document', null as unknown as SDoc, 9);
      this.ownerDocument = this;
      this.documentElement = new SNode('html', this);
      this.body = new SNode('body', this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(t: string) {
      return new SNode(t, this, 1);
    }
    createElementNS(ns: string, t: string) {
      return new SNode(t, this, 1, ns);
    }
    createTextNode(t: string) {
      const n = new SNode('#text', this, 3);
      n.nodeValue = t;
      return n;
    }
    createComment(t: string) {
      const n = new SNode('#comment', this, 8);
      n.nodeValue = t;
      return n;
    }
  }
  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Node: (globalThis as any).Node,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
  };
  const doc = new SDoc();
  const win: any = {
    document: doc,
    innerWidth: width,
    innerHeight: height,
    Node: SNode,
    Element: SNode,
    HTMLElement: SNode,
    HTMLIFrameElement: class {},
    addEventListener: (t: string, fn: (e: any) => void, cap = false) => {
      let m = listeners.get(t);
      if (!m) {
        listeners.set(t, (m = new Map()));
      }
      let s = m.get(Boolean(cap));
      if (!s) {
        m.set(Boolean(cap), (s = new Set()));
      }
      s.add(fn);
    },
    removeEventListener: (t: string, fn: (e: any) => void, cap = false) => {
      listeners.get(t)?.get(Boolean(cap))?.delete(fn);
    },
    dispatchEvent: doc.dispatchEvent.bind(doc),
  };
  doc.defaultView = win;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).Node = SNode;
  (globalThis as any).Element = SNode;
  (globalThis as any).HTMLElement = SNode;
  (globalThis as any).HTMLIFrameElement = win.HTMLIFrameElement;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return {
    container,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete (globalThis as any)[k];
        } else {
          (globalThis as any)[k] = v;
        }
      }
    },
  };
}

function buildSampleRoadmap() {
  const m1Done = makeMilestone(
    'M1',
    'M1',
    'Foundation',
    [
      makeSlice('M1', '01-init.md', 'Init store', { record: record('done', { mergedAt: NOW - 50 * MIN }) as never }),
      makeSlice('M1', '02-api.md', 'Core API', { needs: ['.relay/milestones/M1/01-init.md'], record: record('done', { mergedAt: NOW - 40 * MIN }) as never }),
    ],
    {
      release: { state: 'released', version: 'v1.0.0', notes: '', runs: '', notYet: false, found: null, safe: null, already: null, output: null, releasedAt: NOW - 30 * MIN },
      record: { branch: 'milestone/M1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: NOW - 30 * MIN },
    },
  );
  const m2Active = makeMilestone('M2', 'M2', 'Spatial Focus UI', [
    makeSlice('M2', '01-tokens.md', 'Tokens and primitives', { record: record('done', { mergedAt: NOW - 20 * MIN }) as never, checkSize: 'small' }),
    makeSlice('M2', '02-outline.md', 'Roadmap outline', {
      needs: ['.relay/milestones/M2/01-tokens.md'],
      record: record('building', { detail: 'try 1 of 3' }) as never,
      line: 'Build · try 1 of 3',
      checkSize: 'ui',
    }),
    makeSlice('M2', '03-graph.md', 'Dependency graph', {
      needs: ['.relay/milestones/M2/02-outline.md'],
      line: 'Plan · waits for Roadmap outline',
      checkSize: 'normal',
    }),
  ]);
  const m3Failed = makeMilestone('M3', 'M3', 'Backups & Sync', [
    makeSlice('M3', '01-backup.md', 'Restore backup', {
      record: record('failed', { reason: 'restore timed out after 120 s' }) as never,
      line: 'Failed · restore timed out after 120 s',
    }),
  ]);
  const m4Planned = makeMilestone('M4', 'M4', 'Polish', [makeSlice('M4', '01-polish.md', 'Final polish')]);
  const milestones = [m1Done, m2Active, m3Failed, m4Planned];
  const entries = entriesOf({
    title: 'Relay roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    parallel: true,
    limit: 3,
    check: 'npm test',
    news: [],
    recent: [],
    problems: [],
    total: 7,
    done: 3,
    milestones,
  });
  return { milestones, entries };
}

suite('Roadmap outline + per-milestone graph (Approach B)', () => {
  test('renders Unfinished and Finished collapsible groups, active milestone open, finished folded, filter chips, and inline progress bars', () => {
    const { milestones, entries } = buildSampleRoadmap();
    const html = renderToStaticMarkup(
      <RoadmapMap milestones={milestones} entries={entries} onSlice={noop} onMilestone={noop} covered={0} />,
    );

    // Filter chips: All · Active · Planned · Failed · Done with accurate counts
    const chips = [...html.matchAll(/<button type="button" class="k-fchip" aria-pressed="(true|false)"><span>([^<]+)<\/span><span class="k-fchip-n">(\d+)<\/span><\/button>/g)].map((m) => [m[2], m[3], m[1]]);
    assert.deepEqual(chips, [
      ['All', '4', 'true'],
      ['Active', '1', 'false'],
      ['Planned', '1', 'false'],
      ['Failed', '1', 'false'],
      ['Done', '1', 'false'],
    ]);

    assert.equal(milestoneFilterKind(milestones[0], entries), 'done');
    assert.equal(milestoneFilterKind(milestones[1], entries), 'active');
    assert.equal(milestoneFilterKind(milestones[2], entries), 'failed');
    assert.equal(milestoneFilterKind(milestones[3], entries), 'planned');

    // Unfinished starts expanded; Finished starts collapsed
    assert.match(html, /data-roadmap-group="unfinished"><button type="button" aria-expanded="true"/);
    assert.match(html, /data-roadmap-group="finished"><button type="button" aria-expanded="false"/);
    assert.doesNotMatch(html, /data-milestone-id="M1"/, 'Finished group collapsed by default hides M1 until opened');

    // Active milestone (M2) starts open, others in Unfinished (M3, M4) start folded
    assert.match(html, /data-milestone-id="M2" data-open="true"/);
    assert.match(html, /data-milestone-id="M3" data-open="false"/);
    assert.match(html, /data-milestone-id="M4" data-open="false"/);

    // Progress bar + "n of m merged" count
    assert.match(html, /aria-label="1 of 3 merged"/);
    assert.match(html, /1 of 3 merged/);

    // Show the dependency graph toggle on open milestone
    assert.match(html, /class="k-disc" aria-expanded="false">.*Show the dependency graph/);
  });

  test('group/milestone folding, filter chips, slice/milestone drawer triggers, and Collapse all work interactively', async () => {
    const { milestones, entries } = buildSampleRoadmap();
    const dom = createDom(1280, 800);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const openedSlices: string[] = [];
    const openedMilestones: string[] = [];
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

    try {
      await act(async () => {
        root.render(
          <RoadmapMap
            milestones={milestones}
            entries={entries}
            onSlice={(p) => openedSlices.push(p)}
            onMilestone={(id) => openedMilestones.push(id)}
            covered={0}
          />,
        );
      });

      // Open Finished group -> M1 appears folded by default
      const finBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('Finished'))[0];
      assert.ok(finBtn);
      await act(async () => {
        click(finBtn);
      });
      const m1Box = dom.container.findAll((n) => n.getAttribute('data-milestone-id') === 'M1')[0];
      assert.ok(m1Box);
      assert.equal(m1Box.getAttribute('data-open'), 'false', 'finished milestone starts folded even when Finished group opens');

      // Expand M1 independently
      const m1FoldBtn = m1Box.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Show slices of Foundation')[0];
      assert.ok(m1FoldBtn);
      await act(async () => {
        click(m1FoldBtn);
      });
      assert.equal(m1Box.getAttribute('data-open'), 'true');

      // Click M2 milestone drawer trigger
      const m2OpenBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Open Spatial Focus UI')[0];
      assert.ok(m2OpenBtn);
      await act(async () => {
        click(m2OpenBtn);
      });
      assert.deepEqual(openedMilestones, ['M2']);

      // Click a slice row in M2
      const sliceBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('Roadmap outline'))[0];
      assert.ok(sliceBtn);
      await act(async () => {
        click(sliceBtn);
      });
      assert.deepEqual(openedSlices, ['.relay/milestones/M2/02-outline.md']);

      // Filter to Failed -> only M3 shown
      const failedChip = dom.container.findAll((n) => n.className.includes('k-fchip') && n.textContent.includes('Failed'))[0];
      assert.ok(failedChip);
      await act(async () => {
        click(failedChip);
      });
      assert.equal(dom.container.findAll((n) => n.getAttribute('data-milestone-id') === 'M3').length, 1);
      assert.equal(dom.container.findAll((n) => n.getAttribute('data-milestone-id') === 'M2').length, 0);

      // Reset to All and click Collapse all
      const allChip = dom.container.findAll((n) => n.className.includes('k-fchip') && n.textContent.includes('All'))[0];
      await act(async () => {
        click(allChip);
      });
      const collapseBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Collapse all')[0];
      assert.ok(collapseBtn);
      await act(async () => {
        click(collapseBtn);
      });
      assert.equal(dom.container.findAll((n) => n.getAttribute('data-open') === 'true').length, 0);
      assert.ok(dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Expand all').length > 0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('per-milestone Show the dependency graph renders horizontal SVG on desktop and vertical SVG on mobile with clickable slice nodes', async () => {
    const { milestones, entries } = buildSampleRoadmap();
    // Geometry check for horizontal vs vertical orientation & cycle safety
    const horiz = milestoneGraphLayout(milestones[1].slices, 'horizontal');
    assert.equal(horiz.orientation, 'horizontal');
    assert.equal(horiz.nodes.length, 3);
    assert.equal(horiz.edges.length, 2);
    assert.ok(horiz.nodes[1].x > horiz.nodes[0].x && horiz.nodes[2].x > horiz.nodes[1].x, 'desktop flows left to right');

    const vert = milestoneGraphLayout(milestones[1].slices, 'vertical');
    assert.equal(vert.orientation, 'vertical');
    assert.ok(vert.nodes[1].y > vert.nodes[0].y && vert.nodes[2].y > vert.nodes[1].y, 'mobile flows top to bottom');
    assert.ok(vert.width <= 340, 'mobile vertical graph stays narrow with zero horizontal overflow');

    // Cycle safety
    const cyclic = milestoneGraphLayout(
      [
        makeSlice('C', '01-a.md', 'A', { needs: ['.relay/milestones/C/02-b.md'] }),
        makeSlice('C', '02-b.md', 'B', { needs: ['.relay/milestones/C/01-a.md'] }),
      ],
      'vertical',
    );
    assert.equal(cyclic.nodes.length, 2);

    // Interactive DOM test on desktop and mobile
    const dom = createDom(390, 844);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const opened: string[] = [];
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

    try {
      await act(async () => {
        root.render(
          <RoadmapMap
            milestones={milestones}
            entries={entries}
            onSlice={(p) => opened.push(p)}
            onMilestone={noop}
            covered={0}
            mobile
          />,
        );
      });

      // Mobile bar shows Plan view segmented switch
      const seg = dom.container.findAll((n) => n.className.includes('k-seg'))[0];
      assert.ok(seg && seg.textContent.includes('Board') && seg.textContent.includes('Roadmap'));

      // Toggle "Show the dependency graph"
      const graphToggle = dom.container.findAll((n) => n.className.includes('k-disc') && n.textContent.includes('Show the dependency graph'))[0];
      assert.ok(graphToggle);
      await act(async () => {
        click(graphToggle);
      });

      const graphBox = dom.container.findAll((n) => n.getAttribute('data-milestone-graph') === 'M2')[0];
      assert.ok(graphBox);
      assert.equal(graphBox.getAttribute('data-orientation'), 'vertical');
      assert.ok(graphBox.textContent.includes('Arrows point to what waits'));

      // Click SVG node -> opens slice drawer
      const svgNode = graphBox.findAll((n) => n.getAttribute('data-graph-slice') === '.relay/milestones/M2/03-graph.md')[0];
      assert.ok(svgNode);
      await act(async () => {
        click(svgNode);
      });
      assert.deepEqual(opened, ['.relay/milestones/M2/03-graph.md']);

      // Re-render on desktop -> orientation switches to horizontal
      await act(async () => {
        root.render(
          <RoadmapMap
            milestones={milestones}
            entries={entries}
            onSlice={(p) => opened.push(p)}
            onMilestone={noop}
            covered={0}
            mobile={false}
          />,
        );
      });
      const desktopGraph = dom.container.findAll((n) => n.getAttribute('data-milestone-graph') === 'M2')[0];
      assert.equal(desktopGraph.getAttribute('data-orientation'), 'horizontal');
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('clicking Roadmap slices, graph nodes, and milestones updates URL-backed Slice and Milestone drawers cleanly', async () => {
    const { milestones, entries } = buildSampleRoadmap();
    const dom = createDom(1280, 800);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentUrl = '';
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

    function Harness() {
      const loc = useLocation();
      const navigate = useNavigate();
      currentUrl = `${loc.pathname}${loc.search}`;
      const route = routeFromLocation(currentUrl);
      const selected =
        route.drawer?.kind === 'slice'
          ? { kind: 'slice' as const, specPath: route.drawer.specPath }
          : route.kind === 'project' && route.section === 'roadmap' && route.milestone
            ? { kind: 'milestone' as const, id: route.milestone }
            : undefined;
      return (
        <RoadmapMap
          milestones={milestones}
          entries={entries}
          selected={selected}
          covered={0}
          onSlice={(specPath) => navigate(urlForRoute(withDrawer(route, { kind: 'slice', specPath, tab: 'overview' })))}
          onMilestone={(id) => navigate(urlForRoute({ kind: 'project', projectId: 'p1', section: 'roadmap', milestone: id }))}
        />
      );
    }

    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/roadmap']}>
            <Harness />
          </MemoryRouter>,
        );
      });

      const sliceBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('Roadmap outline'))[0];
      assert.ok(sliceBtn);
      await act(async () => {
        click(sliceBtn);
      });
      assert.equal(currentUrl, '/p/p1/roadmap?slice=.relay%2Fmilestones%2FM2%2F02-outline.md');
      assert.equal(sliceBtn.getAttribute('aria-current'), 'true');

      const msOpenBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Open Spatial Focus UI')[0];
      assert.ok(msOpenBtn);
      await act(async () => {
        click(msOpenBtn);
      });
      assert.equal(currentUrl, '/p/p1/roadmap/M2');
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('classifies milestone merge/release failures and merging states as Unfinished, keeps Finished open when targeted, and fixes mobile slice status flex & phase prefixes', () => {
    const doneSlices = [makeSlice('M1', '01-init.md', 'Init', { record: record('done') as never })];
    const notMerged = makeMilestone('M-nm', 'M1', 'Not merged ms', doneSlices, {
      record: { branch: 'milestone/M-nm', baseBranch: 'main', state: 'failed', reason: 'merge conflict', mergeCommit: null, mergedAt: null },
    });
    const merging = makeMilestone('M-mg', 'M2', 'Merging ms', doneSlices, {
      record: { branch: 'milestone/M-mg', baseBranch: 'main', state: 'merging', reason: null, mergeCommit: null, mergedAt: null },
    });
    const releaseFailed = makeMilestone('M-rf', 'M3', 'Release fail ms', doneSlices, {
      record: { branch: 'milestone/M-rf', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc', mergedAt: NOW },
      release: { state: 'failed', version: 'v1.0.0', notes: '', runs: '', notYet: false, found: 'push failed', safe: true, already: null, output: null, releasedAt: null },
    });
    const zeroMergedFailed = makeMilestone('M-zf', 'M4', 'Failed early', [
      makeSlice('M-zf', '01-fail.md', 'Broken', { record: record('failed', { reason: 'tests failed' }) as never, line: 'Failed · tests failed' }),
    ]);
    const idleInProgress = makeMilestone('M-ip', 'M5', 'Idle partial', [
      makeSlice('M-ip', '01-done.md', 'Done one', { record: record('done') as never, line: 'Done · merged' }),
      makeSlice('M-ip', '02-plan.md', 'Planned next', { line: 'Plan · ready to build' }),
    ]);
    const planning = makeMilestone('M-pl', 'M6', 'Being planned', [], { planning: 'chat-1' });
    const finished = makeMilestone('M-fin', 'M7', 'Shipped', [makeSlice('M-fin', '01-ship.md', 'Shipped slice', { record: record('done') as never, line: 'Done · merged' })], {
      record: { branch: 'milestone/M-fin', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'def', mergedAt: NOW },
    });

    const all = [notMerged, merging, releaseFailed, zeroMergedFailed, idleInProgress, planning, finished];
    const allEntries = entriesOf({
      title: 'Test',
      hasRoadmap: true,
      hasProject: true,
      planning: null,
      parallel: true,
      limit: 3,
      check: 'npm test',
      news: [],
      recent: [],
      problems: [],
      total: 6,
      done: 4,
      milestones: all,
    });

    assert.equal(milestoneFilterKind(notMerged, allEntries), 'failed');
    assert.equal(milestoneFilterKind(merging, allEntries), 'active');
    assert.equal(milestoneFilterKind(releaseFailed, allEntries), 'failed');
    assert.equal(milestoneFilterKind(finished, allEntries), 'done');

    assert.deepEqual(roadmapMilestoneStanding(zeroMergedFailed, allEntries.filter((e) => e.milestone.id === 'M-zf')), { word: 'Failed', tone: 'bad', spin: false });
    assert.deepEqual(roadmapMilestoneStanding(idleInProgress, allEntries.filter((e) => e.milestone.id === 'M-ip')), { word: 'In progress', tone: 'work', spin: false });
    assert.deepEqual(roadmapMilestoneStanding(planning, []), { word: 'Planning', tone: 'work', spin: true });

    // When selected or unfolded targets a finished milestone, Finished group opens automatically even when Unfinished is non-empty
    const targetedHtml = renderToStaticMarkup(
      <RoadmapMap milestones={[idleInProgress, finished]} entries={allEntries} selected={{ kind: 'milestone', id: 'M-fin' }} onSlice={noop} onMilestone={noop} />,
    );
    assert.match(targetedHtml, /data-roadmap-group="finished"><button type="button" aria-expanded="true"/);
    assert.match(targetedHtml, /data-milestone-id="M-fin" data-open="true"/);

    // Slice row status preserves phase prefix and question prompt, and mobile uses flex:none (not flex:1 1 0) so status is never collapsed
    const questionEntry = { ...allEntries.find((e) => e.milestone.id === 'M-zf')!, group: 'needs' as const, question: { key: 'q1', title: 'Coder asks', actions: [] } };
    assert.equal(sliceRowStatus(questionEntry), 'Waits for your answer · Coder asks');
    assert.equal(sliceRowStatus(allEntries.find((e) => e.milestone.id === 'M-zf')!), 'Failed · tests failed');

    const mobileHtml = renderToStaticMarkup(
      <RoadmapMap milestones={[zeroMergedFailed]} entries={allEntries.filter((e) => e.milestone.id === 'M-zf')} onSlice={noop} onMilestone={noop} mobile />,
    );
    assert.match(mobileHtml, /flex:none;min-width:0;max-width:100%;color:var\(--r-faint\)/, 'mobile status span uses flex:none so it never collapses to 0px height');
    assert.match(mobileHtml, /Failed · tests failed/);
    assert.match(mobileHtml, /width:100%;text-align:left;min-width:0/, 'milestone title button spans 100% width for clean ellipsis');
  });

  test('milestoneGraphLayout routes around intermediate nodes in horizontal/vertical modes, keeps back-edges inside viewBox, and falls back to vertical for deep graphs', () => {
    const p = (n: string) => `.relay/milestones/G/${n}.md`;
    // Horizontal skip edge A -> C must avoid intermediate node B in col 1
    const skipSlices = [
      makeSlice('G', 'a.md', 'A'),
      makeSlice('G', 'b.md', 'B', { needs: [p('a')] }),
      makeSlice('G', 'c.md', 'C', { needs: [p('a'), p('b')] }),
    ];
    const hLayout = milestoneGraphLayout(skipSlices, 'horizontal');
    const nodeB = hLayout.nodes.find((n) => n.specPath === p('b'))!;
    const acEdge = hLayout.edges.find((e) => e.id === `${p('a')}->${p('c')}`)!;
    assert.ok(acEdge.points.length >= 4, 'skip edge A->C detours around B');
    for (let i = 1; i < acEdge.points.length; i += 1) {
      assert.equal(crosses(acEdge.points[i - 1], acEdge.points[i], nodeB, 2), false, 'horizontal skip edge never crosses B');
    }

    // Vertical multi-subrow layer (3 slices in layer 0) feeding layer 1 must avoid subRow 1 node
    const multiSubrow = [
      makeSlice('G', '1.md', 'One'),
      makeSlice('G', '2.md', 'Two'),
      makeSlice('G', '3.md', 'Three'),
      makeSlice('G', '4.md', 'Four', { needs: [p('1'), p('3')] }),
    ];
    const vLayout = milestoneGraphLayout(multiSubrow, 'vertical');
    const subRow1Box = vLayout.nodes.find((n) => n.specPath === p('3'))!;
    const oneToFour = vLayout.edges.find((e) => e.id === `${p('1')}->${p('4')}`)!;
    for (let i = 1; i < oneToFour.points.length; i += 1) {
      assert.equal(crosses(oneToFour.points[i - 1], oneToFour.points[i], subRow1Box, 2), false, 'vertical edge never crosses subRow 1 node');
    }

    // Cyclic back-edge points all lie strictly within SVG viewBox
    const cyclicSlices = [
      makeSlice('G', '01-a.md', 'A', { needs: [p('02-b')] }),
      makeSlice('G', '02-b.md', 'B', { needs: [p('01-a')] }),
    ];
    for (const orient of ['horizontal', 'vertical'] as const) {
      const cyc = milestoneGraphLayout(cyclicSlices, orient);
      const [vx, vy, vw, vh] = cyc.viewBox.split(' ').map(Number);
      for (const edge of cyc.edges) {
        for (const pt of edge.points) {
          assert.ok(pt.x >= vx && pt.x <= vx + vw && pt.y >= vy && pt.y <= vy + vh, `${orient} point (${pt.x},${pt.y}) inside viewBox ${cyc.viewBox}`);
        }
      }
    }

    // Deep 6-layer milestone on desktop falls back to vertical orientation in MilestoneGraph so text stays readable
    const deepSlices = [
      makeSlice('D', '01.md', 'Step 1'),
      makeSlice('D', '02.md', 'Step 2', { needs: ['.relay/milestones/D/01.md'] }),
      makeSlice('D', '03.md', 'Step 3', { needs: ['.relay/milestones/D/02.md'] }),
      makeSlice('D', '04.md', 'Step 4', { needs: ['.relay/milestones/D/03.md'] }),
      makeSlice('D', '05.md', 'Step 5', { needs: ['.relay/milestones/D/04.md'] }),
      makeSlice('D', '06.md', 'Step 6', { needs: ['.relay/milestones/D/05.md'] }),
    ];
    const deepMs = makeMilestone('D', 'D', 'Deep', deepSlices);
    const deepEntries = entriesOf({
      title: 'Deep',
      hasRoadmap: true,
      hasProject: true,
      planning: null,
      parallel: true,
      limit: 3,
      check: 'npm test',
      news: [],
      recent: [],
      problems: [],
      total: 6,
      done: 0,
      milestones: [deepMs],
    });
    const dom = createDom(1280, 800);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    return (async () => {
      try {
        await act(async () => {
          root.render(<RoadmapMap milestones={[deepMs]} entries={deepEntries} onSlice={noop} onMilestone={noop} mobile={false} />);
        });
        const toggle = dom.container.findAll((n) => n.className.includes('k-disc') && n.textContent.includes('Show the dependency graph'))[0];
        await act(async () => {
          click(toggle);
        });
        const graphBox = dom.container.findAll((n) => n.getAttribute('data-milestone-graph') === 'D')[0];
        assert.equal(graphBox.getAttribute('data-orientation'), 'vertical', '6-layer graph falls back to vertical to preserve readable node text');
      } finally {
        await act(async () => {
          root.unmount();
        });
        dom.restore();
      }
    })();
  });
});

suite('Roadmap rows: a quiet token total where one was recorded', () => {
  const tokens = { input: 400_000, cacheRead: 300_000, output: 77_000, total: 477_000 };
  const spent = makeSlice('M9', '05-spend.md', 'Spend', { record: record('done', { tokens, mergedAt: NOW - MIN }) as never });
  const none = makeSlice('M9', '06-none.md', 'None', { record: record('building') as never });
  const planActions = { build: noop, tick: noop, open: noop, openChat: noop, planMilestone: noop, planRoadmap: noop };
  const more = { retry: noop, retryMilestone: noop, commitFirst: noop };
  const html = renderToStaticMarkup(<RoadmapList plan={{ title: 'R', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: 2, done: 1, milestones: [makeMilestone('M9', 'M9', 'Spend', [spent, none])] }} actions={planActions} more={more} onSlice={noop} />);
  const row = (title: string) => html.match(new RegExp(`<span class="rm-slice-title">${title}</span><span class="rm-slice-line">(.*?)</span></button>`))?.[1] ?? '';

  test('a slice with recorded spend shows it, short, inside its wrapping status line (never widening the row on a phone)', () => {
    assert.match(row('Spend'), /<span class="rl-muted" title="400k in \(300k from cache\) · 77k out">477k tokens<\/span>$/);
    assert.doesNotMatch(row('Spend'), /style="/);
  });

  test('a slice with none recorded shows nothing of tokens', () => {
    assert.ok(row('None'), 'its row is drawn');
    assert.doesNotMatch(row('None'), /tokens/);
  });
});
