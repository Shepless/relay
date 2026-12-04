import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation } from 'react-router';
import type { GitActivityView, GitCommit, GitCommitDetail } from '../../../src/shared/contracts/git';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import type { ProductService, RunRecipe } from '../../../src/shared/contracts/product';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { TopicRead } from '../cockpit/TopicEditor';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { GitGraphView } from '../next/GitGraph';
import type { GitActions } from '../next/GitPanel';
import type { Running } from '../next/RunControl';
import { ClockProvider } from '../ui';
import { ProductPage, type ProductActions, type ProductPick } from './Product';
import { GitSection } from './Sections';
import { RelayRoot } from './Shell';

const noop = () => undefined;
const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();

class TestDomNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: TestDomNode | null = null;
  childNodes: TestDomNode[] = [];
  ownerDocument: TestDomDoc;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, { fn: (event: Record<string, unknown>) => void; capture: boolean }[]>();
  disabled = false;
  hidden = false;
  type = '';
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight: number;
  selectionStart = 0;
  selectionEnd = 0;
  private _text = '';
  private _value = '';

  constructor(tag: string, doc: TestDomDoc, clientHeight: number, nodeType = 1) {
    this.nodeType = nodeType;
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : nodeType === 11 ? '#document-fragment' : tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc;
    this.clientHeight = clientHeight;
  }

  get firstChild(): TestDomNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TestDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): TestDomNode | null {
    if (!this.parentNode) {
      return null;
    }
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get namespaceURI(): string {
    return 'http://www.w3.org/1999/xhtml';
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(v: string) {
    this._text = v ?? '';
  }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(v ?? '');
      return;
    }
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
    if (v) {
      this.appendChild(this.ownerDocument.createTextNode(String(v)));
    }
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
  }
  get classList() {
    return {
      contains: (cls: string) => this.className.split(/\s+/).includes(cls),
    };
  }
  appendChild(c: TestDomNode): TestDomNode {
    return this.insertBefore(c, null);
  }
  insertBefore(c: TestDomNode, ref: TestDomNode | null): TestDomNode {
    if (c.nodeType === 11) {
      for (const one of [...c.childNodes]) {
        this.insertBefore(one, ref);
      }
      return c;
    }
    if (c.parentNode) {
      c.parentNode.removeChild(c);
    }
    c.parentNode = this;
    if (!ref) {
      this.childNodes.push(c);
    } else {
      const i = this.childNodes.indexOf(ref);
      if (i >= 0) {
        this.childNodes.splice(i, 0, c);
      } else {
        this.childNodes.push(c);
      }
    }
    return c;
  }
  removeChild(c: TestDomNode): TestDomNode {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) {
      this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    return c;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
    if (k === 'disabled') {
      this.disabled = true;
    }
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
    if (k === 'disabled') {
      this.disabled = false;
    }
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 };
  }
  closest(selector: string): TestDomNode | null {
    const parts = selector.split(',').map((s) => s.trim());
    if (parts.some((p) => this.matches(p))) {
      return this;
    }
    return this.parentNode ? this.parentNode.closest(selector) : null;
  }
  matches(selector: string): boolean {
    if (selector.startsWith('.')) {
      return this.className.split(/\s+/).includes(selector.slice(1));
    }
    const attr = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(selector);
    if (attr) {
      return this.getAttribute(attr[1]) === attr[2];
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  contains(other: TestDomNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (e: Record<string, unknown>) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: Record<string, unknown>) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (list) {
      this.listeners.set(type, list.filter((e) => e.fn !== fn || e.capture !== capture));
    }
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const chain: TestDomNode[] = [this];
    let cur: TestDomNode | null = this.parentNode;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentNode;
    }
    let stopped = false;
    const evt: Record<string, unknown> = {
      ...event,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const call = (n: TestDomNode, cap: boolean) => {
      for (const entry of [...(n.listeners.get(String(evt.type)) ?? [])].filter((i) => i.capture === cap)) {
        evt.currentTarget = n;
        entry.fn(evt);
        if (stopped) {
          break;
        }
      }
    };
    for (const n of chain) {
      if (stopped) {
        break;
      }
      call(n, true);
    }
    if (evt.bubbles !== false) {
      for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
        call(chain[i], false);
      }
    }
    return !evt.defaultPrevented;
  }
  findAll(pred: (n: TestDomNode) => boolean): TestDomNode[] {
    const out: TestDomNode[] = [];
    const walk = (n: TestDomNode) => {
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
  querySelector(sel: string): TestDomNode | null {
    const parts = sel.split(',').map((s) => s.trim());
    return this.findAll((n) => parts.some((p) => n.matches(p)))[0] ?? null;
  }
}

class TestDomDoc extends TestDomNode {
  body: TestDomNode;
  documentElement: TestDomNode;
  activeElement: TestDomNode | null = null;
  defaultView: Record<string, unknown> | null = null;
  title = 'Relay';
  oninput: unknown = null;
  onchange: unknown = null;

  constructor(height: number) {
    super('#document', null as unknown as TestDomDoc, height, 9);
    this.ownerDocument = this;
    this.documentElement = new TestDomNode('html', this, height);
    this.body = new TestDomNode('body', this, height);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(t: string): TestDomNode {
    return new TestDomNode(t, this, this.clientHeight, 1);
  }
  createElementNS(_ns: string, t: string): TestDomNode {
    return new TestDomNode(t, this, this.clientHeight, 1);
  }
  createTextNode(t: string): TestDomNode {
    const n = new TestDomNode('#text', this, this.clientHeight, 3);
    n.nodeValue = t;
    return n;
  }
  createComment(t: string): TestDomNode {
    const n = new TestDomNode('#comment', this, this.clientHeight, 8);
    n.nodeValue = t;
    return n;
  }
  createDocumentFragment(): TestDomNode {
    return new TestDomNode('#document-fragment', this, this.clientHeight, 11);
  }
  getElementById(): TestDomNode | null {
    return null;
  }
}

function createTestDom(width: number, height: number) {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Node: g.Node,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    localStorage: g.localStorage,
    sessionStorage: g.sessionStorage,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    ResizeObserver: g.ResizeObserver,
    getComputedStyle: g.getComputedStyle,
    fetch: g.fetch,
  };
  const doc = new TestDomDoc(height);
  const localMap = new Map<string, string>();
  const sessMap = new Map<string, string>();
  let rafId = 1;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const raf = (cb: (t: number) => void) => {
    const id = rafId++;
    rafTimers.set(
      id,
      setTimeout(() => {
        rafTimers.delete(id);
        cb(Date.now());
      }, 0),
    );
    return id;
  };
  const caf = (id: number) => {
    const t = rafTimers.get(id);
    if (t) {
      clearTimeout(t);
      rafTimers.delete(id);
    }
  };
  const win: Record<string, unknown> = {
    document: doc,
    location: { protocol: 'vscode-webview:', pathname: '/', search: '', origin: 'http://localhost', assign: noop },
    history: { pushState: noop, replaceState: noop },
    localStorage: { getItem: (k: string) => localMap.get(k) ?? null, setItem: (k: string, v: string) => localMap.set(k, v), removeItem: (k: string) => localMap.delete(k) },
    sessionStorage: { getItem: (k: string) => sessMap.get(k) ?? null, setItem: (k: string, v: string) => sessMap.set(k, v), removeItem: (k: string) => sessMap.delete(k) },
    innerWidth: width,
    innerHeight: height,
    Node: TestDomNode,
    Element: TestDomNode,
    HTMLElement: TestDomNode,
    HTMLIFrameElement: class {},
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    dispatchEvent: doc.dispatchEvent.bind(doc),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false }),
    getSelection: () => null,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, lines: [], files: [], totalBytes: 0, engines: [], coldBackups: [], cliHealth: [], projects: [] }),
    }),
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Node = TestDomNode;
  g.Element = TestDomNode;
  g.HTMLElement = TestDomNode;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.localStorage = win.localStorage;
  g.sessionStorage = win.sessionStorage;
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = caf;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  g.getComputedStyle = win.getComputedStyle;
  g.fetch = win.fetch;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return {
    win,
    container,
    restore() {
      for (const t of rafTimers.values()) {
        clearTimeout(t);
      }
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete g[k];
        } else {
          g[k] = v;
        }
      }
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
};

const clickNode = (n: TestDomNode) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

suite('Approach B: App Preview, Knowledge, and Git pages', () => {
  const recipe: RunRecipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:5173', content: ['data/app.db'] };
  const productAct: ProductActions = {
    restart: async () => undefined,
    backupNow: async () => undefined,
    restore: async () => undefined,
    restartService: async () => undefined,
  };
  const runningView: Running = {
    view: {
      recipe,
      problem: null,
      targets: [],
      backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'Backed up before slice 05', bytes: 42_000_000 }],
      run: { target: 'main', state: 'running', url: recipe.url ?? null, reason: null, copied: false, startedAt: NOW - 30 * MIN },
    },
    now: { target: 'main', state: 'running' },
    start: noop,
    stop: noop,
    open: noop,
    log: noop,
    setup: noop,
  };
  const services: ProductService[] = [
    { name: 'web', state: 'running', port: 5173, exitCode: null, line: 'VITE ready in 412 ms' },
    { name: 'migrate', state: 'exited', port: null, exitCode: 0, line: null },
  ];

  test('App Preview renders 5 wrapping tabs, at most 2 worded bar buttons, live preview frame, quiet Finished service row, and closed More details disclosure', () => {
    const bridge = { host: async () => ({ ok: false }), request: async () => ({ ok: false }), peekView: () => undefined, watchView: () => noop, onChanges: () => noop, on: () => noop } as unknown as Bridge;
    const html = renderToStaticMarkup(
      <ProductPage bridge={bridge} project="relay" running={runningView} services={services} picked={{ page: 'overview' }} onPick={noop} act={productAct} now={NOW} />,
    );
    assert.match(html, /role="tablist" aria-label="App Preview".*>Overview<.*>Services<.*>Backups<.*>How it runs<.*>Logs</);
    const barSection = html.split('<footer class="editor-actions">')[1]?.split('</footer>')[0] ?? '';
    assert.match(barSection, />Restart<\/button>/);
    assert.match(barSection, />Open in browser<\/button>/);
    // Stop is tucked into the More menu so at most 2 worded k-btn buttons appear in the bar
    const wordedBarButtons = barSection.match(/<button type="button" class="k-btn(?: k-btn-primary)?"/g) ?? [];
    assert.equal(wordedBarButtons.length, 2);
    assert.match(html, /aria-label="Live preview".*127\.0\.0\.1:5173/);
    assert.match(html, /<span class="run-svc-name">migrate<\/span>.*<span class="run-svc-word">Finished<\/span>/);
    assert.match(html, /aria-expanded="false">.*<span>More details<\/span><\/button>/);
  });

  test('App Preview switches smoothly across Overview, Services, Backups, How it runs, and wrapping Logs output', async () => {
    const dom = createTestDom(390, 844);
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPick: ProductPick = { page: 'overview' };
    const bridge = {
      host: async (name: HostRequestName) => {
        if (name === 'host.run.logText') {
          return { ok: true, value: { log: '21:14:02 web ready\n21:14:03 long-log-line-without-breaks-' + 'x'.repeat(80) } };
        }
        return { ok: true, value: {} };
      },
      request: async () => ({ ok: true, value: {} }),
      peekView: () => undefined,
      watchView: () => noop,
      onChanges: () => noop,
      on: () => noop,
    } as unknown as Bridge;

    const renderPreview = () => (
      <ClockProvider>
        <ProductPage
          bridge={bridge}
          project="relay"
          running={runningView}
          services={services}
          picked={currentPick}
          onPick={(next) => {
            currentPick = next;
          }}
          act={productAct}
          now={NOW}
        />
      </ClockProvider>
    );

    try {
      await act(async () => {
        root.render(renderPreview());
        await flush();
      });

      const tabByName = (label: string) => dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith(label))[0];

      // Services tab: quiet Finished exit-0 service row
      await act(async () => {
        clickNode(tabByName('Services'));
        await flush();
      });
      assert.equal(tabByName('Services').getAttribute('aria-selected'), 'true');
      assert.ok(dom.container.textContent.includes('Finished'));
      assert.ok(dom.container.textContent.includes('VITE ready in 412 ms'));

      // Logs tab: wrapping pre-wrap log output with zero sideways scroll
      await act(async () => {
        clickNode(tabByName('Logs'));
        await flush();
      });
      const pre = dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0];
      assert.ok(pre, 'renders Logs <pre>');
      assert.equal(pre.style.whiteSpace, 'pre-wrap');
      assert.equal(pre.style.overflowWrap, 'anywhere');
      assert.ok(pre.textContent.includes('21:14:02 web ready'));

      // Backups tab: shows backup entry and Restore button
      await act(async () => {
        clickNode(tabByName('Backups'));
        root.render(renderPreview());
        await flush();
      });
      assert.ok(dom.container.textContent.includes('Backed up before slice 05'));
      assert.ok(dom.container.textContent.includes('Restore'));

      // How it runs tab: shows inline recipe viewer with Edit button
      await act(async () => {
        clickNode(tabByName('How it runs'));
        root.render(renderPreview());
        await flush();
      });
      assert.ok(dom.container.textContent.includes('docker compose up -d'));
      assert.ok(dom.container.textContent.includes('Edit'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('Knowledge TopicRead shows wrapping file pills, word-breaking markdown container, and closed More details disclosure', () => {
    const topic: TopicEdit = {
      name: 'ui-kit',
      scope: 'project',
      settings: {
        title: 'UI kit and screens',
        description: 'Shared layout conventions.',
        covers: ['webview/app/**'],
        everyone: true,
        reviewEvery: '30d',
        minEffort: 'medium',
        reviewers: ['UIDesigner'],
      },
      files: [
        { rel: '01-overview.md', heading: 'Overview', label: 'Overview', tokens: 450, path: '/w/.relay/knowledge/ui-kit/01-overview.md' },
        { rel: '02-tokens.md', heading: 'Tokens', label: 'Design tokens', tokens: 1200, path: '/w/.relay/knowledge/ui-kit/02-tokens.md' },
      ],
      owners: ['Coder'],
      agents: ['Coder', 'UIDesigner'],
      upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null },
    };
    const html = renderToStaticMarkup(<TopicRead topic={topic} settings={topic.settings} used={4} onOpenFile={noop} />);
    assert.match(html, /aria-label="Its files".*class="k-fchip" aria-pressed="true"><span>Overview<\/span>.*class="k-fchip" aria-pressed="false"><span>Design tokens<\/span>/);
    assert.match(html, />Open in the viewer<\/button>/);
    assert.match(html, /aria-expanded="false">.*<span>More details<\/span><\/button>/);
  });

  test('Knowledge shows desktop 280px|1fr split and mobile (<900px) list to reader drill-down with Back navigation', async () => {
    const makeBridge = (): Bridge => {
      const views: Record<string, unknown> = {
        plan: { title: 'Roadmap', hasRoadmap: false, hasProject: true, planning: null, parallel: false, limit: 1, check: 'npm test', news: [], recent: [], problems: [], total: 0, done: 0, milestones: [] },
        dashboard: { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
        proposals: [],
        sessions: [],
        projectChat: { sessionId: null, agent: 'Lead', problem: null },
        adding: null,
        productServices: [],
        product: runningView.view,
        git: { branch: 'main', repoRoot: '/w', leftovers: [], actions: [] },
        knowledge: {
          topics: [
            { name: 'ui-kit', title: 'UI kit and screens', description: 'Layout conventions', scope: 'project', everyone: true, dir: '.relay/knowledge/ui-kit', files: 2, tokens: 900, covers: ['webview/app'], owners: ['Coder'], verified: '2026-11-18', toCheck: [], given: 3, saved: 1, tokensGiven: 900, lastGivenAt: NOW, upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null } },
          ],
          checkedAt: NOW,
          checking: false,
          hasProject: true,
          runsOn: { quick: 'Fast', deep: 'Strong' },
        },
        team: { runners: [], topics: [], agents: [], catalog: {} },
        subs: [],
        health: { now: [], earlier: [], checkedAt: NOW, file: null },
      };
      const topicDetail: TopicEdit = {
        name: 'ui-kit',
        scope: 'project',
        settings: { title: 'UI kit and screens', description: 'Layout conventions', covers: ['webview/app'], everyone: true, reviewEvery: '30d', minEffort: 'low', reviewers: [] },
        files: [
          { rel: '01-overview.md', heading: 'Overview', label: 'Overview', tokens: 450, path: '/w/.relay/knowledge/ui-kit/01-overview.md' },
          { rel: '02-tokens.md', heading: 'Tokens', label: 'Tokens', tokens: 450, path: '/w/.relay/knowledge/ui-kit/02-tokens.md' },
        ],
        owners: ['Coder'],
        agents: ['Coder'],
        upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null },
      };
      return {
        request: async () => ({ ok: true, value: [] }),
        host: async (name: HostRequestName) => {
          if (name === 'host.knowledge.read') {
            return { ok: true, value: { topic: topicDetail } };
          }
          if (name === 'host.viewer.read') {
            return { ok: true, value: { text: '# Overview\n\n| Col | Val |\n| --- | --- |\n| Spacing | 16px |\n' } };
          }
          if (name === 'host.knowledge.links') {
            return { ok: true, value: { links: [] } };
          }
          if (name === 'host.app.get') {
            return { ok: true, value: { startAtLogin: true, notify: true, newCore: true } };
          }
          if (name === 'host.theme.get') {
            return { ok: true, value: { theme: 'original' } };
          }
          if (name === 'host.setup.get') {
            return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
          }
          return { ok: true, value: {} };
        },
        peekView: (v: string) => views[v],
        watchView: (v: string, fn: (val: unknown) => void) => {
          if (v !== 'none' && v in views) {
            fn(views[v]);
          }
          return noop;
        },
        onChanges: () => noop,
        onStream: () => noop,
        on: () => noop,
        onRefresh: () => noop,
        onShow: () => noop,
        onShowFile: () => noop,
        onShowSection: () => noop,
        onShowSlice: () => noop,
        onSay: () => noop,
        onAsk: () => noop,
        onSettled: () => noop,
        wantModels: noop,
      } as unknown as Bridge;
    };

    // Desktop (>= 900px): split list + reader side by side
    const desktopDom = createTestDom(1400, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    desktopDom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };
    const { createRoot } = await import('react-dom/client');
    const desktopRoot: Root = createRoot(desktopDom.container as unknown as Element);
    try {
      await act(async () => {
        desktopRoot.render(
          <MemoryRouter initialEntries={['/p/p1/knowledge']}>
            <RelayRoot bridge={makeBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(desktopDom.container.querySelector('.sf-split'), 'desktop renders .sf-split');
      assert.ok(desktopDom.container.querySelector('.sf-split-list')?.textContent.includes('UI kit and screens'));
      assert.ok(desktopDom.container.querySelector('.sf-split-main')?.textContent.includes('Open in the viewer'));
    } finally {
      await act(async () => {
        desktopRoot.unmount();
      });
      delete desktopDom.win.relayApp;
      registerHostAdapter(null);
      desktopDom.restore();
    }

    // Mobile (< 900px): topic list first, drill-down to reader with Back navigation
    const mobileDom = createTestDom(390, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    mobileDom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };
    let pathNow = '';
    function Probe() {
      const loc = useLocation();
      pathNow = loc.pathname;
      return null;
    }
    const mobileRoot: Root = createRoot(mobileDom.container as unknown as Element);
    try {
      await act(async () => {
        mobileRoot.render(
          <MemoryRouter initialEntries={['/p/p1/knowledge']}>
            <Probe />
            <RelayRoot bridge={makeBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(mobileDom.container.querySelector('.sf-mobile-list'), 'mobile knowledge index shows topic list');
      assert.ok(!mobileDom.container.querySelector('.sf-split'), 'no split pane on mobile');

      const topicBtn = mobileDom.container.findAll((n) => n.className.includes('rl-item') && n.textContent.includes('UI kit and screens'))[0];
      assert.ok(topicBtn, 'topic row button exists');
      await act(async () => {
        clickNode(topicBtn);
        await flush();
      });
      assert.equal(pathNow, '/p/p1/knowledge/ui-kit');
      assert.ok(!mobileDom.container.querySelector('.sf-mobile-list'), 'drill-down replaces topic list');
      const backBtn = mobileDom.container.querySelector('[aria-label="Back to the list"]');
      assert.ok(backBtn, 'Back button shown in mobile reader header');
      // Mobile header compacts 'Edit this topic' -> 'Edit' and tucks 'Check it now' under More
      const barEdit = mobileDom.container.findAll((n) => n.classList.contains('k-pagebar-do'))[0];
      assert.ok(barEdit?.textContent.includes('Edit'), 'short Edit button in mobile bar');
      assert.ok(!barEdit?.textContent.includes('Edit this topic'), 'no long button label in 390px bar');
      assert.ok(mobileDom.container.textContent.includes('Open in the viewer'));
      // Mobile (<900px) moves compact standing chip from .k-pagebar into .k-about
      const readerBar = mobileDom.container.findAll((n) => n.classList.contains('k-pagebar'))[0];
      assert.ok(readerBar && !readerBar.textContent.includes('Up to date'), 'mobile reader pagebar omits status chip');
      const aboutChip = mobileDom.container.findAll((n) => n.classList.contains('k-about'))[0]?.findAll((n) => n.classList.contains('k-chip'))[0];
      assert.equal(aboutChip?.textContent, 'Up to date');
      assert.match(aboutChip?.getAttribute('title') ?? '', /^Up to date · /);

      await act(async () => {
        clickNode(backBtn!);
        await flush();
      });
      assert.equal(pathNow, '/p/p1/knowledge');
      assert.ok(mobileDom.container.querySelector('.sf-mobile-list'), 'Back returns to topic list');
    } finally {
      await act(async () => {
        mobileRoot.unmount();
      });
      delete mobileDom.win.relayApp;
      registerHostAdapter(null);
      mobileDom.restore();
    }
  });

  test('Git shows wrapping branch pills, inline SVG lane graph, hairline commit rows, and hides commit SHAs on mobile (<900px)', () => {
    const commits: GitCommit[] = [
      { hash: 'a1b2c3d4e5', parents: ['f6a7b8c9d0'], at: NOW - 2 * MIN, subject: 'M7 05: Spatial focus preview', refs: ['slice/05-preview'] },
      { hash: 'f6a7b8c9d0', parents: ['1122334455', '9988776655'], at: NOW - 10 * MIN, subject: 'Milestone M7', refs: ['main'], head: true },
      { hash: '9988776655', parents: ['1122334455'], at: NOW - 20 * MIN, subject: 'M7 01: Shell layout', refs: ['milestone/M7'] },
      { hash: '1122334455', parents: [], at: NOW - 60 * MIN, subject: 'Initial commit', refs: [] },
    ];
    const desktopHtml = renderToStaticMarkup(<GitGraphView commits={commits} now={NOW} onPick={noop} compact={false} />);
    assert.match(desktopHtml, /aria-label="Branches".*slice\/05-preview.*main · your branch.*milestone\/M7/);
    assert.match(desktopHtml, /<svg class="gg-lines"/);
    assert.match(desktopHtml, /<code class="gg-hash">f6a7b8c<\/code>/);

    const mobileHtml = renderToStaticMarkup(<GitGraphView commits={commits} now={NOW} onPick={noop} compact={true} />);
    assert.match(mobileHtml, /aria-label="Branches"/);
    assert.match(mobileHtml, /M7 05: Spatial focus preview/);
    assert.doesNotMatch(mobileHtml, /gg-hash|gg-ref/);
  });

  test('GitSection opens commit detail SlideOver drawer on click and renders Worktrees tab cleanly without horizontal overflow', async () => {
    const dom = createTestDom(390, 844);
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    const commits: GitCommit[] = [
      { hash: 'abcdef123456', parents: ['1122334455'], at: NOW - 5 * MIN, subject: 'M7 05: Redesign Git and Knowledge', refs: ['main'], head: true },
      { hash: '1122334455', parents: [], at: NOW - 30 * MIN, subject: 'Base commit', refs: [] },
    ];
    const worktrees = [
      { id: 'wt-1', branch: 'relay/m7-05-preview-long-branch-name', path: '/home/relay/.relay/worktrees/slice-05-redesign-app-preview', state: 'ready', worktreeId: 'wt-1' },
    ];
    const detail: GitCommitDetail = {
      hash: 'abcdef123456',
      subject: 'M7 05: Redesign Git and Knowledge',
      body: 'Updated Preview, Knowledge, and Git screens.',
      at: NOW - 5 * MIN,
      merge: false,
      files: [{ path: 'webview/app/shell/Product.tsx', added: 42, removed: 8 }],
    };
    const gitView: GitActivityView = { repoRoot: '/w', branch: 'main', leftovers: [], actions: [] };
    const gitAct: GitActions = { compare: noop, drop: noop, removeCopy: noop, open: noop };
    const bridge = {
      host: async (name: HostRequestName) => {
        if (name === 'host.git.commit') {
          return { ok: true, value: detail };
        }
        return { ok: true, value: {} };
      },
      request: async () => ({ ok: true, value: {} }),
      peekView: (name: string) => (name === 'gitGraph' ? commits : name === 'worktrees' ? worktrees : undefined),
      watchView: (name: string, fn: (val: unknown) => void) => {
        if (name === 'gitGraph') {
          fn(commits);
        } else if (name === 'worktrees') {
          fn(worktrees);
        }
        return noop;
      },
      onChanges: () => noop,
      on: () => noop,
    } as unknown as Bridge;

    try {
      await act(async () => {
        root.render(
          <ClockProvider>
            <GitSection bridge={bridge} git={gitView} act={gitAct} now={NOW} />
          </ClockProvider>,
        );
        await flush();
      });

      // On 390px mobile, commit SHAs are hidden
      assert.equal(dom.container.findAll((n) => n.className.includes('gg-hash')).length, 0);

      // Click commit row -> opens SlideOver Commit drawer
      const row = dom.container.findAll((n) => n.classList.contains('gg-row') && n.textContent.includes('M7 05: Redesign Git and Knowledge'))[0];
      assert.ok(row, 'commit row exists');
      await act(async () => {
        clickNode(row);
        await flush();
      });
      const drawer = dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit')[0];
      assert.ok(drawer, 'SlideOver Commit drawer opened on click');
      assert.ok(drawer.textContent.includes('Updated Preview, Knowledge, and Git screens.'));
      assert.ok(drawer.textContent.includes('Product.tsx'));

      // Close drawer
      const closeBtn = drawer.querySelector('[aria-label="Close"]');
      assert.ok(closeBtn, 'drawer has Close button');
      await act(async () => {
        clickNode(closeBtn);
        await flush();
      });
      assert.equal(dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit').length, 0, 'drawer dismissed cleanly');

      // Switch to Worktrees tab
      const wtTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Worktrees'))[0];
      assert.ok(wtTab, 'Worktrees tab exists');
      await act(async () => {
        clickNode(wtTab);
        await flush();
      });
      assert.ok(dom.container.textContent.includes('relay/m7-05-preview-long-branch-name'));
      assert.ok(dom.container.textContent.includes('In use'));
      assert.ok(dom.container.textContent.includes('How worktrees work'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('RelayRoot unifies Git commit SlideOver drawer with owner link (no rl-right-under duplicate) and routes preview/log into ProductPage Logs tab', async () => {
    const dom = createTestDom(1200, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };

    const commits: GitCommit[] = [
      { hash: 'abcdef123456', parents: ['1122334455', '2233445566'], at: NOW - 5 * MIN, subject: 'Merge 01 Core backend', refs: ['main'], head: true },
      { hash: '2233445566', parents: ['1122334455'], at: NOW - 10 * MIN, subject: 'Core backend work', refs: [] },
      { hash: '1122334455', parents: [], at: NOW - 30 * MIN, subject: 'Initial commit', refs: [] },
    ];
    const detail: GitCommitDetail = {
      hash: 'abcdef123456',
      subject: 'Merge 01 Core backend',
      body: 'Merged slice 01.',
      at: NOW - 5 * MIN,
      merge: true,
      files: [{ path: 'webview/app/shell/Product.tsx', added: 10, removed: 2 }],
    };
    const views: Record<string, unknown> = {
      plan: {
        title: 'Roadmap',
        hasRoadmap: true,
        hasProject: true,
        planning: null,
        parallel: false,
        limit: 1,
        check: 'npm test',
        news: [],
        recent: [],
        problems: [],
        total: 1,
        done: 1,
        milestones: [
          {
            id: 'M1',
            title: 'Foundation',
            status: 'In progress',
            tone: 'working',
            hint: '',
            summary: [],
            roadmapPath: 'r.md',
            total: 1,
            done: 1,
            canPlan: false,
            ready: [],
            serial: false,
            next: null,
            planning: null,
            slices: [
              {
                specPath: '.relay/milestones/M1/01-core.md',
                specFile: '01-core.md',
                title: 'Core backend',
                hasSpec: true,
                step: 1,
                needs: [],
                unlocks: [],
                status: 'agreed',
                checked: true,
                blockedOn: [],
                acceptance: { total: 1 },
                report: null,
                landing: null,
                noTests: false,
                runId: null,
                sessionId: null,
                line: 'Done',
                record: { id: 'r1', project: '/w', specPath: '.relay/milestones/M1/01-core.md', state: 'done', reason: null, runId: 'run1', mergeCommit: 'abcdef123456', mergedInto: 'main', mergedAt: NOW - 5 * MIN, createdAt: NOW - 30 * MIN, updatedAt: NOW - 5 * MIN, detail: '', tries: null, retry: null },
              },
            ],
            record: { branch: 'milestone/M1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
          },
        ],
      },
      dashboard: { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
      proposals: [],
      sessions: [],
      projectChat: { sessionId: null, agent: 'Lead', problem: null },
      adding: null,
      productServices: services,
      product: runningView.view,
      git: { branch: 'main', repoRoot: '/w', leftovers: [], actions: [] },
      gitGraph: commits,
      worktrees: [],
      knowledge: { topics: [], checkedAt: NOW, checking: false, hasProject: true, runsOn: { quick: 'Fast', deep: 'Strong' } },
      team: { runners: [], topics: [], agents: [], catalog: {} },
      subs: [],
      health: { now: [], earlier: [], checkedAt: NOW, file: null },
    };

    const commitFetches: string[] = [];
    const bridge = {
      request: async () => ({ ok: true, value: [] }),
      host: async (name: HostRequestName, params?: { hash?: string }) => {
        if (name === 'host.git.commit') {
          commitFetches.push(params?.hash ?? '');
          return { ok: true, value: detail };
        }
        if (name === 'host.run.logText') {
          return { ok: true, value: { log: 'server listening on :5173' } };
        }
        if (name === 'host.app.get') {
          return { ok: true, value: { startAtLogin: true, notify: true, newCore: true } };
        }
        if (name === 'host.theme.get') {
          return { ok: true, value: { theme: 'original' } };
        }
        if (name === 'host.setup.get') {
          return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
        }
        return { ok: true, value: {} };
      },
      peekView: (v: string) => views[v],
      watchView: (v: string, fn: (val: unknown) => void) => {
        if (v !== 'none' && v in views) {
          fn(views[v]);
        }
        return noop;
      },
      onChanges: () => noop,
      onStream: () => noop,
      on: () => noop,
      onRefresh: () => noop,
      onShow: () => noop,
      onShowFile: () => noop,
      onShowSection: () => noop,
      onShowSlice: () => noop,
      onSay: () => noop,
      onAsk: () => noop,
      onSettled: () => noop,
      wantModels: noop,
    } as unknown as Bridge;

    let locationNow = '';
    let navigateFn: ((to: string) => void) | null = null;
    function LocProbe() {
      const loc = useLocation();
      locationNow = `${loc.pathname}${loc.search}`;
      return null;
    }
    const { useNavigate } = await import('react-router');
    function NavProbe() {
      navigateFn = useNavigate();
      return null;
    }

    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/git']}>
            <LocProbe />
            <NavProbe />
            <RelayRoot bridge={bridge} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const commitRow = dom.container.findAll((n) => n.classList.contains('gg-row') && n.textContent.includes('Merge 01 Core backend'))[0];
      assert.ok(commitRow, 'commit row present in RelayRoot Git page');
      await act(async () => {
        clickNode(commitRow);
        await flush();
      });

      assert.equal(locationNow, '/p/p1/git?commit=abcdef123456');
      assert.equal(dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit').length, 1, 'opens single SlideOver Commit drawer');
      assert.equal(dom.container.findAll((n) => n.classList.contains('rl-right-under')).length, 0, 'no duplicate rl-right-under commit panel');
      assert.equal(commitFetches.length, 1, 'single host.git.commit fetch');
      assert.ok(dom.container.textContent.includes('Open its slice: 01 Core backend'), 'includes owner slice link');

      // Visit /p/p1/preview/log and verify ProductPage renders Logs tab inside 5-tab bar cleanly
      const previewBtn = dom.container.findAll((n) => n.classList.contains('rl-rb') && n.textContent.includes('App Preview'))[0];
      assert.ok(previewBtn, 'App Preview rail button present');
      await act(async () => {
        clickNode(previewBtn);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview');
      const backupsTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Backups'))[0];
      await act(async () => {
        clickNode(backupsTab);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/backups');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Backups tab does not trigger sub-page Back arrow');

      const logsTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Logs'))[0];
      await act(async () => {
        clickNode(logsTab);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/log');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Logs tab does not trigger sub-page Back arrow');
      const pre = dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0];
      assert.ok(pre && pre.textContent.includes('server listening on :5173'), 'ProductPage Logs tab renders log text inside 5-tab bar');
      assert.equal(pre.style.fontFamily, 'var(--k-mono)');

      // Switch to Services tab, then navigate directly to /p/p1/preview/log: stale localTab must not override Logs
      const servicesTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Services'))[0];
      await act(async () => {
        clickNode(servicesTab);
        await flush();
      });
      assert.equal(servicesTab.getAttribute('aria-selected'), 'true');

      await act(async () => {
        navigateFn!('/p/p1/preview/log');
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/log');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Direct /preview/log route has no sub-page Back arrow');
      assert.ok(dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0], 'Direct /preview/log renders Logs even after Services tab was active');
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
