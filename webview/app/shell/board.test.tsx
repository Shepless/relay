import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { InsideRelay } from '../inside';
import { RoadmapPage } from '../roadmap/RoadmapPage';
import { Board, type BoardActions } from './Board';
import { entriesOf } from './model';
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

const makeMilestone = (id: string, tag: string, title: string, slices: PlanSlice[]): PlanMilestone => ({
  id,
  tag,
  title,
  status: 'In progress',
  tone: 'working',
  hint: '',
  summary: [],
  roadmapPath: `.relay/milestones/${id}/roadmap.md`,
  total: slices.length,
  done: slices.filter((s) => s.record?.state === 'done').length,
  canPlan: false,
  ready: slices.filter((s) => !s.record && !s.needs.length).map((s) => s.specPath),
  serial: false,
  next: null,
  planning: null,
  slices,
  record: { branch: `milestone/${id}`, baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
});

function createDom(width = 1280, height = 800) {
  class SNode {
    nodeType: number;
    tagName: string;
    ownerDocument: SDoc;
    parentNode: SNode | null = null;
    childNodes: SNode[] = [];
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    nodeValue: string | null = null;
    private own = new Map<string, Map<boolean, Set<(e: any) => void>>>();
    constructor(tag: string, doc: SDoc, type = 1) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.nodeType = type;
    }
    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(v: string) {
      this.attributes.set('class', v);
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
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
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
    createElementNS(_ns: string, t: string) {
      return new SNode(t, this, 1);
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
    addEventListener: noop,
    removeEventListener: noop,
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

function buildBoardSample() {
  const m1 = makeMilestone('M4', 'M4', 'Backups', [
    makeSlice('M4', '01-docker.md', 'Docker image', { record: record('done', { mergedAt: NOW - 30 * MIN }) as never, checkSize: 'small' }),
    makeSlice('M4', '02-restore.md', 'Restore backup', {
      record: record('failed', { reason: 'restore timed out after 120 s' }) as never,
      checkSize: 'normal',
    }),
  ]);
  const m2 = makeMilestone('M5', 'M5', 'Spatial Focus', [
    makeSlice('M5', '01-strip.md', 'Context strip', { record: record('building') as never, checkSize: 'ui' }),
    makeSlice('M5', '02-board.md', 'Board cards', { checkSize: 'small' }),
    makeSlice('M5', '03-graph.md', 'Graph layout', { needs: ['.relay/milestones/M5/02-board.md'], checkSize: 'risky' }),
  ]);
  const milestones = [m1, m2];
  const entries = entriesOf({
    title: 'Board roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    parallel: true,
    limit: 3,
    check: 'npm test',
    news: [],
    recent: [],
    problems: [],
    total: 5,
    done: 1,
    milestones,
  });
  return { milestones, entries };
}

suite('Board desktop and mobile views (Approach B)', () => {
  test('desktop renders 4 equal hairline-divided columns, fixed 84px cards with red left accent on Failed, Start all in To do, and milestone filter chips', () => {
    const { milestones, entries } = buildBoardSample();
    const html = renderToStaticMarkup(
      <Board
        milestones={milestones}
        entries={entries}
        act={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
      />,
    );

    // 4 equal columns in grid with hairline dividers
    assert.match(html, /class="k-board" style="display:grid;grid-template-columns:repeat\(4, minmax\(0, 1fr\)\);gap:0;padding:0;overflow:hidden/);
    assert.deepEqual([...html.matchAll(/aria-label="([^"]+)" style="[^"]*border-right:/g)].map((m) => m[1]), ['To do', 'In progress', 'Failed', 'Done']);

    // Fixed-height 84px cards with tag + CheckBadge + title + single-line status, and red left accent on Failed
    assert.match(html, /class="k-bcard" style="height:84px;box-sizing:border-box;flex:none;/);
    assert.match(html, /class="k-bcard k-act k-act-failed" style="height:84px;[^"]*border-left:2px solid var\(--k-bad\)/);

    // Milestone filter chips
    const chips = [...html.matchAll(/<button type="button" class="k-fchip" aria-pressed="(true|false)"><span>([^<]+)<\/span><span class="k-fchip-n">(\d+)<\/span><\/button>/g)].map((m) => [m[2], m[3], m[1]]);
    assert.deepEqual(chips, [
      ['All milestones', '5', 'true'],
      ['M4 · Backups', '2', 'false'],
      ['M5 · Spatial Focus', '3', 'false'],
    ]);

    // Start all only in To do
    assert.equal((html.match(/Start all/g) ?? []).length, 1);

    // Desktop cards are draggable; mobile cards disable draggable so touch scroll is uninterrupted
    assert.match(html, /class="k-bcard"[^>]*draggable="true"/);
    const mobileHtml = renderToStaticMarkup(
      <Board
        milestones={milestones}
        entries={entries}
        mobile
        act={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
      />,
    );
    assert.match(mobileHtml, /class="k-bcard"[^>]*draggable="false"/);
    assert.doesNotMatch(mobileHtml, /draggable="true"/);
  });

  test('milestone filter chips, Start all, and card click open work interactively on desktop', async () => {
    const { milestones, entries } = buildBoardSample();
    const dom = createDom(1280, 800);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const built: string[] = [];
    const opened: string[] = [];
    const actHandlers: BoardActions = {
      build: async (specPath) => {
        built.push(specPath);
        return 'moved';
      },
      stop: async () => 'moved',
      retry: async () => 'moved',
      refuse: noop,
      open: (specPath) => opened.push(specPath),
    };
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

    try {
      await act(async () => {
        root.render(<Board milestones={milestones} entries={entries} act={actHandlers} />);
      });

      // Filter to M4 -> To do empties (0 cards), Failed has 1, Done has 1
      const m4Chip = dom.container.findAll((n) => n.className.includes('k-fchip') && n.textContent.includes('M4 · Backups'))[0];
      assert.ok(m4Chip);
      await act(async () => {
        click(m4Chip);
      });
      assert.equal(dom.container.findAll((n) => n.className.split(/\s+/).includes('k-bcard')).length, 2);

      // Reset to All milestones
      const allChip = dom.container.findAll((n) => n.className.includes('k-fchip') && n.textContent.includes('All milestones'))[0];
      await act(async () => {
        click(allChip);
      });
      assert.equal(dom.container.findAll((n) => n.className.split(/\s+/).includes('k-bcard')).length, 5);

      // Click Start all -> builds M5/02 then M5/03 in dependency order
      const startAllBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Start all')[0];
      assert.ok(startAllBtn);
      await act(async () => {
        click(startAllBtn);
      });
      assert.deepEqual(built, ['.relay/milestones/M5/02-board.md', '.relay/milestones/M5/03-graph.md']);

      // Click a card -> opens slice drawer
      const card = dom.container.findAll((n) => n.className.split(/\s+/).includes('k-bcard') && n.textContent.includes('Board cards'))[0];
      assert.ok(card);
      await act(async () => {
        click(card);
      });
      assert.deepEqual(opened, ['.relay/milestones/M5/02-board.md']);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('mobile (<900px): the Roadmap page\'s Board tab shows one column at a time via column chips, under the Milestones · Board tabs', async () => {
    const { milestones, entries } = buildBoardSample();
    const dom = createDom(390, 844);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const switched: string[] = [];
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

    try {
      await act(async () => {
        root.render(
          <InsideRelay.Provider value={{ actions: null, title: null }}>
            <RoadmapPage
              projectId="p1"
              tab="board"
              milestones={milestones}
              entries={entries}
              actions={{ planMilestone: noop, openChat: noop, build: noop }}
              more={{} as never}
              board={{ build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop }}
              onTab={(tab) => switched.push(tab)}
              onMilestone={noop}
              onSlice={noop}
              mobile
            />
          </InsideRelay.Provider>,
        );
      });

      // Only 1 column rendered at a time on mobile (defaults to In progress since it has an active card)
      const cols = dom.container.findAll((n) => n.tagName === 'SECTION' && n.className.split(/\s+/).includes('k-bcol'));
      assert.equal(cols.length, 1);
      assert.equal(cols[0].getAttribute('aria-label'), 'In progress');

      // The page's tabs, Milestones · Board, take the place of the old Board ⇄ Roadmap switch
      assert.equal(dom.container.findAll((n) => n.className.includes('k-seg')).length, 0, 'no Board ⇄ Roadmap switch');
      const tabs = dom.container.findAll((n) => n.getAttribute('role') === 'tab');
      assert.deepEqual(tabs.map((n) => `${n.textContent}${n.getAttribute('aria-selected') === 'true' ? '*' : ''}`), ['Milestones', 'Board*']);
      await act(async () => {
        click(tabs[0]);
      });
      assert.deepEqual(switched, ['roadmap']);

      // Switch to Failed via column chip
      const colToolbar = dom.container.findAll((n) => n.getAttribute('aria-label') === 'Board columns')[0];
      assert.ok(colToolbar);
      const failedColChip = colToolbar.findAll((n) => n.className.includes('k-fchip') && n.textContent.includes('Failed'))[0];
      assert.ok(failedColChip);
      await act(async () => {
        click(failedColChip);
      });
      const afterCols = dom.container.findAll((n) => n.tagName === 'SECTION' && n.className.split(/\s+/).includes('k-bcol'));
      assert.equal(afterCols.length, 1);
      assert.equal(afterCols[0].getAttribute('aria-label'), 'Failed');
      assert.ok(afterCols[0].textContent.includes('Restore backup'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('clicking a Board card opens the URL-backed Slice drawer and marks the card current', async () => {
    const { milestones, entries } = buildBoardSample();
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
      const selected = route.drawer?.kind === 'slice' ? route.drawer.specPath : undefined;
      return (
        <Board
          milestones={milestones}
          entries={entries}
          selected={selected}
          act={{
            build: async () => 'moved',
            stop: async () => 'moved',
            retry: async () => 'moved',
            refuse: noop,
            open: (specPath) => navigate(urlForRoute(withDrawer(route, { kind: 'slice', specPath, tab: 'overview' }))),
          }}
        />
      );
    }

    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/board']}>
            <Harness />
          </MemoryRouter>,
        );
      });

      const card = dom.container.findAll((n) => n.className.split(/\s+/).includes('k-bcard') && n.textContent.includes('Restore backup'))[0];
      assert.ok(card);
      await act(async () => {
        click(card);
      });
      assert.equal(currentUrl, '/p/p1/board?slice=.relay%2Fmilestones%2FM4%2F02-restore.md');
      assert.ok(card.className.includes('k-bcard-current'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });
});
